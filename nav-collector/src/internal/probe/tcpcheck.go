/* 服务入口探活：支持 TCP 端口探活与 HTTP/HTTPS 状态码 + SSL 证书过期检测 */
package probe

import (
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

func runHTTPCheck(t CheckTarget, timeout time.Duration) metrics.ServiceStatus {
	tr := &http.Transport{
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: true}, // 允许检测自托管自签 HTTPS 证书剩余天数
		DisableKeepAlives: true,
	}
	client := &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}

	r := metrics.ServiceStatus{
		Name:      t.Name,
		CheckType: "http",
	}
	req, err := http.NewRequest(http.MethodGet, t.URL, nil)
	if err != nil {
		r.Status = "offline"
		return r
	}
	req.Header.Set("user-agent", "nav-collector/healthcheck")

	start := time.Now()
	resp, err := client.Do(req)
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

// RunChecks 并发执行服务探活（HTTP/HTTPS >1.5s 视为 slow；TCP >1s 视为 slow）
func RunChecks(targets []CheckTarget, timeout time.Duration) []metrics.ServiceStatus {
	if len(targets) == 0 {
		return nil
	}
	results := make([]metrics.ServiceStatus, len(targets))
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Add(1)
		go func(i int, t CheckTarget) {
			defer wg.Done()
			if strings.EqualFold(strings.TrimSpace(t.Type), "http") && strings.TrimSpace(t.URL) != "" {
				results[i] = runHTTPCheck(t, timeout)
				return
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
			results[i] = r
		}(i, t)
	}
	wg.Wait()
	return results
}
