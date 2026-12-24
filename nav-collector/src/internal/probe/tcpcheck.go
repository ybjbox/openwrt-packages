/* 服务入口探活：支持 TCP 端口探活与 HTTP/HTTPS 状态码 + SSL 证书过期检测
 * 复用共享 HTTP Transport + 并发上限 8 + 健康目标自适应节流（正常 60s 复检，异常/慢响应保持 15s 快速重试） */
package probe

import (
	"context"
	"crypto/tls"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"nav/collector/internal/metrics"
)

const (
	maxCheckConcurrency = 8
	defaultHealthyTTL   = 60 * time.Second
)

type CheckTarget struct {
	Name         string
	Type         string // tcp | http
	Host         string
	Port         int
	URL          string
	ExpectStatus int
}

type CheckResult struct {
	Name      string
	Status    string // online | offline | slow
	LatencyMs int64
}

var (
	sharedHTTPCheckTransport = &http.Transport{
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: true}, // 允许检测自托管自签 HTTPS 证书剩余天数
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 2,
		IdleConnTimeout:     30 * time.Second,
		TLSHandshakeTimeout: 5 * time.Second,
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
	}
	sharedHTTPCheckClient = &http.Client{
		Transport: sharedHTTPCheckTransport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
)

func runHTTPCheck(t CheckTarget, timeout time.Duration) metrics.ServiceStatus {
	r := metrics.ServiceStatus{
		Name:      t.Name,
		CheckType: "http",
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.URL, nil)
	if err != nil {
		r.Status = "offline"
		return r
	}
	req.Header.Set("user-agent", "nav-collector/healthcheck")

	start := time.Now()
	resp, err := sharedHTTPCheckClient.Do(req)
	lat := time.Since(start).Milliseconds()
	if err != nil {
		r.Status = "offline"
		return r
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()

	r.LatencyMs = lat
	r.StatusCode = resp.StatusCode
	if resp.TLS != nil && len(resp.TLS.PeerCertificates) > 0 {
		days := int(math.Floor(time.Until(resp.TLS.PeerCertificates[0].NotAfter).Hours() / 24))
		r.CertDays = &days
	}

	okStatus := resp.StatusCode < 400
	if t.ExpectStatus > 0 {
		okStatus = resp.StatusCode == t.ExpectStatus
	}
	switch {
	case !okStatus:
		r.Status = "offline"
	case lat > 1500:
		r.Status = "slow"
	default:
		r.Status = "online"
	}
	return r
}

func runSingleCheck(t CheckTarget, timeout time.Duration) metrics.ServiceStatus {
	if strings.EqualFold(strings.TrimSpace(t.Type), "http") && strings.TrimSpace(t.URL) != "" {
		return runHTTPCheck(t, timeout)
	}
	start := time.Now()
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(t.Host, strconv.Itoa(t.Port)), timeout)
	lat := time.Since(start).Milliseconds()
	if conn != nil {
		_ = conn.Close()
	}
	r := metrics.ServiceStatus{
		Name:      t.Name,
		CheckType: "tcp",
	}
	switch {
	case err != nil:
		r.Status = "offline"
	case lat > 1000:
		r.Status = "slow"
		r.LatencyMs = lat
	default:
		r.Status = "online"
		r.LatencyMs = lat
	}
	return r
}

type cachedCheckEntry struct {
	status    metrics.ServiceStatus
	checkedAt time.Time
}

// Checker 带自适应节流的服务探活器：健康目标在 healthyTTL 内复用缓存，异常/慢目标每轮立刻重试
type Checker struct {
	healthyTTL time.Duration
	now        func() time.Time
	mu         sync.Mutex
	cache      map[string]cachedCheckEntry
}

func NewChecker(healthyTTL time.Duration) *Checker {
	if healthyTTL <= 0 {
		healthyTTL = defaultHealthyTTL
	}
	return &Checker{
		healthyTTL: healthyTTL,
		now:        time.Now,
		cache:      map[string]cachedCheckEntry{},
	}
}

func checkTargetKey(t CheckTarget) string {
	return strings.ToLower(strings.TrimSpace(t.Type)) + "|" +
		strings.TrimSpace(t.Name) + "|" +
		strings.TrimSpace(t.Host) + "|" +
		strconv.Itoa(t.Port) + "|" +
		strings.TrimSpace(t.URL) + "|" +
		strconv.Itoa(t.ExpectStatus)
}

// Run 执行本轮服务探活；force=true 时跳过健康缓存强制全量复测
func (c *Checker) Run(targets []CheckTarget, timeout time.Duration, force bool) []metrics.ServiceStatus {
	if len(targets) == 0 {
		c.mu.Lock()
		c.cache = map[string]cachedCheckEntry{}
		c.mu.Unlock()
		return nil
	}

	now := c.now()
	results := make([]metrics.ServiceStatus, len(targets))
	keys := make([]string, len(targets))
	activeKeys := make(map[string]struct{}, len(targets))
	toProbe := make([]int, 0, len(targets))

	c.mu.Lock()
	for i, t := range targets {
		k := checkTargetKey(t)
		keys[i] = k
		activeKeys[k] = struct{}{}
		if !force {
			if ent, ok := c.cache[k]; ok && ent.status.Status == "online" && now.Sub(ent.checkedAt) < c.healthyTTL {
				results[i] = ent.status
				continue
			}
		}
		toProbe = append(toProbe, i)
	}
	// 清理已从云端配置移除的旧缓存条目
	for k := range c.cache {
		if _, ok := activeKeys[k]; !ok {
			delete(c.cache, k)
		}
	}
	c.mu.Unlock()

	if len(toProbe) == 0 {
		return results
	}

	sem := make(chan struct{}, maxCheckConcurrency)
	var wg sync.WaitGroup
	for _, idx := range toProbe {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			res := runSingleCheck(targets[i], timeout)
			results[i] = res
			c.mu.Lock()
			c.cache[keys[i]] = cachedCheckEntry{status: res, checkedAt: c.now()}
			c.mu.Unlock()
		}(idx)
	}
	wg.Wait()
	return results
}

// RunChecks 立即并发执行全量服务探活（HTTP/HTTPS >1.5s 视为 slow；TCP >1s 视为 slow）
func RunChecks(targets []CheckTarget, timeout time.Duration) []metrics.ServiceStatus {
	if len(targets) == 0 {
		return nil
	}
	results := make([]metrics.ServiceStatus, len(targets))
	sem := make(chan struct{}, maxCheckConcurrency)
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Add(1)
		go func(i int, t CheckTarget) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			results[i] = runSingleCheck(t, timeout)
		}(i, t)
	}
	wg.Wait()
	return results
}
