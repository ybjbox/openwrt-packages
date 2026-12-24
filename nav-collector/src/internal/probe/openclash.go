/* OpenClash 探针：Clash External Controller REST API
 * GET /version（核心版本）、GET /connections（连接数 + 累计代理流量差分）、GET /memory
 * 服务运行状态以 API 可达为准；secret 在 OpenClash「外部控制」设置里查看。
 */
package probe

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
)

const (
	clashVersionTTL = 10 * time.Minute
	clashRulesTTL   = 60 * time.Second
	clashProxiesTTL = 45 * time.Second
)

type ClashProbe struct {
	cfg    config.DeviceConfig
	client *http.Client
	mu     sync.Mutex

	prevDown, prevUp uint64
	prevAt           time.Time
	spark            []float64

	versionStr   string
	versionAt    time.Time
	rulesCount   int
	rulesAt      time.Time
	proxiesCache map[string]clashProxyEntry
	proxiesAt    time.Time
}

func NewClash(cfg config.DeviceConfig) *ClashProbe {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 8 * time.Second
	}
	tr := &http.Transport{
		MaxIdleConns:        4,
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     60 * time.Second,
	}
	return &ClashProbe{cfg: cfg, client: &http.Client{Timeout: timeout, Transport: tr}}
}

func (p *ClashProbe) get(path string, out any) error {
	host := p.cfg.Host
	if !strings.Contains(host, ":") {
		port := p.cfg.ApiPort
		if port <= 0 {
			port = 9090
		}
		host = host + ":" + strconv.Itoa(port)
	}
	url := "http://" + host + path
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	if p.cfg.ApiSecret != "" {
		req.Header.Set("authorization", "Bearer "+p.cfg.ApiSecret)
	}
	resp, err := p.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == 401 {
		return fmt.Errorf("clash API 鉴权失败（检查 api_secret）")
	}
	if resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("clash API %s 返回 %d", path, resp.StatusCode)
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, 16*1024*1024))
	err = dec.Decode(out)
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
	return err
}

type clashVersionResp struct {
	Version string `json:"version"`
}

type clashConnectionsResp struct {
	DownloadTotal float64    `json:"downloadTotal"`
	UploadTotal   float64    `json:"uploadTotal"`
	Connections   []struct{} `json:"connections"`
}

type clashMemoryResp struct {
	Inuse float64 `json:"inuse"`
}

type clashConfigsResp struct {
	Mode string `json:"mode"`
}

type clashRulesResp struct {
	Rules []struct{} `json:"rules"`
}

type clashDelayPoint struct {
	Time  string `json:"time"`
	Delay int    `json:"delay"`
}

type clashProxyExtra struct {
	History []clashDelayPoint `json:"history"`
}

type clashProxyEntry struct {
	Name    string                     `json:"name"`
	Type    string                     `json:"type"`
	Now     string                     `json:"now"`
	All     []string                   `json:"all"`
	History []clashDelayPoint          `json:"history"`
	Extra   map[string]clashProxyExtra `json:"extra"`
}

type clashProxiesResp struct {
	Proxies map[string]clashProxyEntry `json:"proxies"`
}

func latestPositiveDelay(pts []clashDelayPoint) (delay int, ts string) {
	for i := len(pts) - 1; i >= 0; i-- {
		if pts[i].Delay > 0 {
			return pts[i].Delay, pts[i].Time
		}
	}
	return 0, ""
}

func extractProxyDelay(entry clashProxyEntry) int {
	if d, _ := latestPositiveDelay(entry.History); d > 0 {
		return d
	}
	bestDelay := 0
	bestTime := ""
	for _, ex := range entry.Extra {
		if d, ts := latestPositiveDelay(ex.History); d > 0 {
			if bestDelay == 0 || ts > bestTime {
				bestDelay = d
				bestTime = ts
			}
		}
	}
	return bestDelay
}

func isBuiltinProxyName(name string) bool {
	switch strings.ToUpper(strings.TrimSpace(name)) {
	case "", "DIRECT", "REJECT", "REJECT-DROP", "COMPATIBLE", "PASS", "PASSRULE":
		return true
	}
	return false
}

func pickPrimaryProxyGroup(proxies map[string]clashProxyEntry) string {
	preferred := []string{"国外流量", "节点选择", "Proxy", "PROXY", "ProxyGroup", "Select", "代理", "手动选择"}
	for _, cand := range preferred {
		if e, ok := proxies[cand]; ok && (len(e.All) > 0 || e.Now != "") {
			return cand
		}
	}
	if global, ok := proxies["GLOBAL"]; ok {
		for _, member := range global.All {
			if isBuiltinProxyName(member) {
				continue
			}
			lower := strings.ToLower(member)
			if strings.Contains(member, "节点选择") || strings.Contains(member, "国外流量") || strings.Contains(lower, "proxy") {
				if _, exists := proxies[member]; exists {
					return member
				}
			}
		}
		for _, member := range global.All {
			if isBuiltinProxyName(member) {
				continue
			}
			if e, exists := proxies[member]; exists && strings.EqualFold(e.Type, "Selector") {
				return member
			}
		}
	}
	return ""
}

func resolveActiveProxy(mode string, proxies map[string]clashProxyEntry) (node string, delayMs int) {
	normMode := strings.ToLower(strings.TrimSpace(mode))
	if normMode == "direct" {
		return "DIRECT", 0
	}
	start := ""
	if normMode == "global" {
		start = "GLOBAL"
	} else {
		start = pickPrimaryProxyGroup(proxies)
		if start == "" {
			start = "GLOBAL"
		}
	}
	cur, ok := proxies[start]
	if !ok {
		return "", 0
	}

	visited := map[string]bool{start: true}
	lastDelay := extractProxyDelay(cur)
	curName := start
	for hop := 0; hop < 8; hop++ {
		if d := extractProxyDelay(cur); d > 0 {
			lastDelay = d
		}
		nextName := strings.TrimSpace(cur.Now)
		if nextName == "" || visited[nextName] {
			break
		}
		visited[nextName] = true
		curName = nextName
		nextEntry, exists := proxies[nextName]
		if !exists {
			break
		}
		cur = nextEntry
	}
	if d := extractProxyDelay(cur); d > 0 {
		lastDelay = d
	}
	if lastDelay == 0 && len(cur.All) > 0 {
		for _, m := range cur.All {
			if sub, exists := proxies[m]; exists {
				if d := extractProxyDelay(sub); d > 0 {
					lastDelay = d
					break
				}
			}
		}
	}
	return curName, lastDelay
}

func (p *ClashProbe) Collect() (*metrics.DeviceSample, error) {
	s := &metrics.DeviceSample{
		ID:     p.cfg.ID,
		Name:   p.cfg.Name,
		Kind:   p.cfg.Kind,
		Status: "online",
	}

	var conns clashConnectionsResp
	if err := p.get("/connections", &conns); err != nil {
		// 核心离线或重启：清空慢变缓存，恢复后立即重新拉取版本/规则/节点
		p.mu.Lock()
		p.versionAt = time.Time{}
		p.rulesAt = time.Time{}
		p.proxiesAt = time.Time{}
		p.mu.Unlock()
		return nil, err
	}
	s.Connections = len(conns.Connections)
	down := conns.DownloadTotal
	up := conns.UploadTotal
	now := time.Now()

	p.mu.Lock()
	{
		prevAt := p.prevAt
		p.prevAt = now
		pd, pu := p.prevDown, p.prevUp
		p.prevDown, p.prevUp = uint64(down), uint64(up)
		if !prevAt.IsZero() && prevAt.Before(now) && down >= float64(pd) && up >= float64(pu) {
			dt := now.Sub(prevAt).Seconds()
			if dt > 0.5 {
				s.Traffic = &metrics.TrafficInfo{
					Iface:   "clash",
					RxBps:   (down - float64(pd)) / dt, // 代理下载
					TxBps:   (up - float64(pu)) / dt,   // 代理上传
					RxTotal: uint64(down),
					TxTotal: uint64(up),
				}
				p.spark = append(p.spark, s.Traffic.RxBps)
				if len(p.spark) > 48 {
					p.spark = p.spark[len(p.spark)-48:]
				}
				s.Spark = append([]float64(nil), p.spark...)
			}
		}
	}
	needVer := p.versionAt.IsZero() || now.Sub(p.versionAt) >= clashVersionTTL
	cachedVer := p.versionStr
	needRules := p.rulesAt.IsZero() || now.Sub(p.rulesAt) >= clashRulesTTL
	cachedRules := p.rulesCount
	needProxies := p.proxiesAt.IsZero() || now.Sub(p.proxiesAt) >= clashProxiesTTL
	cachedProxies := p.proxiesCache
	p.mu.Unlock()

	if needVer {
		var ver clashVersionResp
		if err := p.get("/version", &ver); err == nil {
			cachedVer = ver.Version
			p.mu.Lock()
			p.versionStr = cachedVer
			p.versionAt = now
			p.mu.Unlock()
		}
	}
	if cachedVer != "" {
		s.Version = cachedVer
	}

	var mem clashMemoryResp
	if err := p.get("/memory", &mem); err == nil && mem.Inuse > 0 {
		s.Load1 = mem.Inuse // 借位承载 Clash 内存字节数（不直接展示）
	}

	var cfgs clashConfigsResp
	if err := p.get("/configs", &cfgs); err == nil && cfgs.Mode != "" {
		s.ProxyMode = strings.ToLower(strings.TrimSpace(cfgs.Mode))
	}

	if needRules {
		var rules clashRulesResp
		if err := p.get("/rules", &rules); err == nil {
			cachedRules = len(rules.Rules)
			p.mu.Lock()
			p.rulesCount = cachedRules
			p.rulesAt = now
			p.mu.Unlock()
		}
	}
	if cachedRules > 0 {
		s.ProxyRules = cachedRules
	}

	if s.ProxyMode == "direct" {
		s.ProxyNode = "DIRECT"
	} else {
		if needProxies || len(cachedProxies) == 0 {
			var proxies clashProxiesResp
			if err := p.get("/proxies", &proxies); err == nil && len(proxies.Proxies) > 0 {
				cachedProxies = proxies.Proxies
				p.mu.Lock()
				p.proxiesCache = cachedProxies
				p.proxiesAt = now
				p.mu.Unlock()
			}
		}
		if len(cachedProxies) > 0 {
			node, delay := resolveActiveProxy(s.ProxyMode, cachedProxies)
			if node != "" {
				s.ProxyNode = node
			}
			if delay > 0 {
				s.ProxyDelayMs = delay
			}
		}
	}

	return s, nil
}
