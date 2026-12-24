/* FanchmWrt 本机 ubus 增强（插件在路由器上运行时）：
 * 直接 shell 调用 `ubus call fwx common ...`（本地 ubus socket，无需 HTTP RPC/会话）。
 * 为 self 设备补充：conntrack 连接数、WAN 连通状态、固件与 OAF 版本。
 * 失败不影响本机 /proc 指标（非 FanchmWrt 固件关闭 fwx 开关即可）。
 */
package probe

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"nav/collector/internal/metrics"
)

const (
	oafVersionCacheTTL = 10 * time.Minute
	wanStatusCacheTTL  = 10 * time.Second
)

type FwxLocalProbe struct {
	mu     sync.Mutex
	oafVer string
	oafAt  time.Time
}

func NewFwxLocal() *FwxLocalProbe { return &FwxLocalProbe{} }

func callLocalUbus(object, method, payload string) ([]byte, error) {
	cmdName := os.Getenv("NAV_UBUS_CMD")
	if cmdName == "" {
		cmdName = "ubus"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if payload == "" {
		return exec.CommandContext(ctx, cmdName, "call", object, method).Output()
	}
	return exec.CommandContext(ctx, cmdName, "call", object, method, payload).Output()
}

func (p *FwxLocalProbe) callUbus(object, method, payload string) ([]byte, error) {
	return callLocalUbus(object, method, payload)
}

func (p *FwxLocalProbe) call(api string) (map[string]any, error) {
	out, err := p.callUbus("fwx", "common", fmt.Sprintf(`{"api":"%s","data":{}}`, api))
	if err != nil {
		return nil, err
	}
	var inner struct {
		Code int            `json:"code"`
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(out, &inner); err != nil {
		return nil, err
	}
	if inner.Code != 2000 {
		return nil, fmt.Errorf("fwx %s code=%d", api, inner.Code)
	}
	return inner.Data, nil
}

type wanIfCacheEntry struct {
	up       bool
	uptimeS  float64
	l3Device string
	device   string
	at       time.Time
}

var (
	wanIfCacheMu sync.Mutex
	wanIfCache   wanIfCacheEntry
)

func parseWanInterfaceStatus(raw []byte) (up bool, uptimeS float64, l3Device, device string) {
	var st struct {
		Up       bool    `json:"up"`
		Uptime   float64 `json:"uptime"`
		L3Device string  `json:"l3_device"`
		Device   string  `json:"device"`
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return false, 0, "", ""
	}
	return st.Up, st.Uptime, strings.TrimSpace(st.L3Device), strings.TrimSpace(st.Device)
}

func cachedWanInterfaceStatus() (up bool, uptimeS float64, l3Device, device string) {
	wanIfCacheMu.Lock()
	if !wanIfCache.at.IsZero() && time.Since(wanIfCache.at) < wanStatusCacheTTL {
		c := wanIfCache
		wanIfCacheMu.Unlock()
		return c.up, c.uptimeS, c.l3Device, c.device
	}
	wanIfCacheMu.Unlock()

	out, err := callLocalUbus("network.interface.wan", "status", "")
	if err != nil {
		return false, 0, "", ""
	}
	up, uptimeS, l3Device, device = parseWanInterfaceStatus(out)
	wanIfCacheMu.Lock()
	wanIfCache = wanIfCacheEntry{
		up:       up,
		uptimeS:  uptimeS,
		l3Device: l3Device,
		device:   device,
		at:       time.Now(),
	}
	wanIfCacheMu.Unlock()
	return up, uptimeS, l3Device, device
}

func clampWanUptime(s *metrics.DeviceSample) {
	if s == nil {
		return
	}
	if s.UptimeS > 0 && s.WanUptimeS > s.UptimeS {
		s.WanUptimeS = s.UptimeS
	}
}

// Enrich 为本机样本补充 FanchmWrt 信息（尽力而为，失败静默）
func (p *FwxLocalProbe) Enrich(s *metrics.DeviceSample) {
	dash, err := p.call("get_dashboard_common")
	if err != nil {
		return
	}
	sys, _ := dash["system_status"].(map[string]any)
	net, _ := dash["network_status"].(map[string]any)
	if sys != nil {
		if c := asFloat(sys["connections"]); c > 0 {
			s.Connections = int(c)
		}
		if clients := asFloat(sys["online_user_count"]); clients > 0 {
			s.Clients = int(clients)
		} else if clients := asFloat(sys["client_num"]); clients > 0 {
			s.Clients = int(clients)
		}
		if v, ok := sys["openwrt_version"].(string); ok && v != "" {
			s.Version = v
		}
	}
	wanUp, wanUptime, _, _ := cachedWanInterfaceStatus()
	if wanUp && wanUptime > 0 {
		s.WanUptimeS = wanUptime
		clampWanUptime(s)
	}
	if net != nil {
		if internet, ok := net["internet"].(float64); ok {
			up := internet == 1
			if !up {
				// FanchmWrt 内置联网探测易受 OpenClash/Fake-IP 干扰返回 0，结合 WAN 口与 IP 真实状态兜底
				wan, _ := net["wan"].(map[string]any)
				wanIP, _ := wan["ip"].(string)
				portUp := false
				if ports, ok := net["port_status"].([]any); ok {
					for _, raw := range ports {
						pm, _ := raw.(map[string]any)
						if role, _ := pm["role"].(string); role == "wan" {
							portUp = asFloat(pm["up"]) == 1
							break
						}
					}
				}
				if (strings.TrimSpace(wanIP) != "" && portUp) || wanUp {
					up = true
				}
			}
			s.Internet = &up
		}
	}
	p.mu.Lock()
	needOAF := p.oafAt.IsZero() || time.Since(p.oafAt) >= oafVersionCacheTTL
	oafVer := p.oafVer
	p.mu.Unlock()
	if needOAF {
		if oaf, err := p.call("get_oaf_status"); err == nil {
			if ver, ok := oaf["engine_version"].(string); ok {
				oafVer = strings.TrimSpace(ver)
			}
			p.mu.Lock()
			p.oafVer = oafVer
			p.oafAt = time.Now()
			p.mu.Unlock()
		}
	}
	if oafVer != "" {
		if s.Version != "" {
			s.Version += " · OAF " + oafVer
		} else {
			s.Version = "OAF " + oafVer
		}
	}
}

// EnrichRouterExtra 为通用 OpenWrt 路由器补充在线终端数与 WAN 口真实在线时长（不依赖 FanchmWrt）
func EnrichRouterExtra(s *metrics.DeviceSample) {
	if s == nil {
		return
	}
	if s.WanUptimeS <= 0 || s.Internet == nil {
		if up, uptime, _, _ := cachedWanInterfaceStatus(); up {
			if s.WanUptimeS <= 0 && uptime > 0 {
				s.WanUptimeS = uptime
			}
			if s.Internet == nil {
				s.Internet = &up
			}
		}
	}
	clampWanUptime(s)
	if s.Clients <= 0 {
		s.Clients = countLanClients()
	}
}

func countLanClients() int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "ip", "-4", "neigh", "show", "dev", "br-lan").Output(); err == nil {
		if n := parseIPNeighCount(string(out)); n > 0 {
			return n
		}
	}
	if b, err := os.ReadFile("/proc/net/arp"); err == nil {
		if n := parseProcArpCount(string(b)); n > 0 {
			return n
		}
	}
	if b, err := os.ReadFile("/tmp/dhcp.leases"); err == nil {
		n := 0
		for _, line := range strings.Split(string(b), "\n") {
			if strings.TrimSpace(line) != "" {
				n++
			}
		}
		if n > 0 {
			return n
		}
	}
	return 0
}

func parseIPNeighCount(raw string) int {
	seen := map[string]struct{}{}
	for _, line := range strings.Split(raw, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		ip := fields[0]
		state := strings.ToUpper(fields[len(fields)-1])
		switch state {
		case "REACHABLE", "DELAY", "PROBE", "STALE":
			seen[ip] = struct{}{}
		}
	}
	return len(seen)
}

func parseProcArpCount(raw string) int {
	seen := map[string]struct{}{}
	lines := strings.Split(raw, "\n")
	for i, line := range lines {
		if i == 0 || strings.TrimSpace(line) == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		ip, flags, mac, dev := fields[0], fields[2], fields[3], fields[5]
		if dev == "lo" || flags == "0x0" || mac == "00:00:00:00:00:00" {
			continue
		}
		if _, err := strconv.ParseInt(strings.TrimPrefix(flags, "0x"), 16, 64); err != nil {
			continue
		}
		seen[ip] = struct{}{}
	}
	return len(seen)
}
