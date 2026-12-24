/* 家庭宽带直连出口 IP 采集：
 * 1) 优先从路由器/本机 WAN 接口与 OpenWrt ubus (network.interface.wan/wan6) 读取全局公网 IPv4/IPv6；
 * 2) 当本地接口未能同时拿到双栈公网 IP（例如 NAS 部署或上游拨号未下放公网地址）时，
 *    绕过 HTTP_PROXY/HTTPS_PROXY 环境变量直连轻量化探针接口分别以 tcp4 / tcp6 探测公网出口；
 * 3) 外网探测默认 5 分钟缓存，失败保留上次有效值，常规采集周期内采用非阻塞后台刷新；
 * 4) 所有返回值经 netip 严格过滤 RFC1918 / CGNAT / fe80 / ULA，去重最多 8 个；日志仅打印脱敏形式。
 */
package probe

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

const (
	maxWanIPs            = 8
	wanLocalCacheTTL     = 60 * time.Second
	wanExternalTTL       = 5 * time.Minute
	wanExternalTimeout   = 4 * time.Second
	wanExternalFailRetry = 30 * time.Second
)

var (
	cgnatPrefix    = netip.MustParsePrefix("100.64.0.0/10")
	thisNetPrefix  = netip.MustParsePrefix("0.0.0.0/8")
	ietfProtoPref  = netip.MustParsePrefix("192.0.0.0/24")
	testNet1Prefix = netip.MustParsePrefix("192.0.2.0/24")
	benchPrefix    = netip.MustParsePrefix("198.18.0.0/15")
	testNet2Prefix = netip.MustParsePrefix("198.51.100.0/24")
	testNet3Prefix = netip.MustParsePrefix("203.0.113.0/24")
	reservedV4Pref = netip.MustParsePrefix("240.0.0.0/4")
	docV6Prefix    = netip.MustParsePrefix("2001:db8::/32")
	teredoV6Prefix = netip.MustParsePrefix("2001::/32")
	sixTo4V6Prefix = netip.MustParsePrefix("2002::/16")
)

var (
	defaultV4Endpoints = []string{
		"https://4.ipw.cn",
		"https://api4.ipify.org",
		"https://1.1.1.1/cdn-cgi/trace",
	}
	defaultV6Endpoints = []string{
		"https://6.ipw.cn",
		"https://api6.ipify.org",
		"https://[2606:4700:4700::1111]/cdn-cgi/trace",
	}
)

// IsPublicWanIP 判断 netip.Addr 是否为合法的公网单播 IPv4 / IPv6（过滤私网、CGNAT、链路本地、ULA 等）
func IsPublicWanIP(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	addr = addr.Unmap()
	if addr.IsUnspecified() || addr.IsLoopback() || addr.IsMulticast() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsPrivate() {
		return false
	}
	if addr.Is4() {
		if cgnatPrefix.Contains(addr) || thisNetPrefix.Contains(addr) ||
			ietfProtoPref.Contains(addr) || testNet1Prefix.Contains(addr) ||
			benchPrefix.Contains(addr) || testNet2Prefix.Contains(addr) ||
			testNet3Prefix.Contains(addr) || reservedV4Pref.Contains(addr) ||
			addr == netip.AddrFrom4([4]byte{255, 255, 255, 255}) {
			return false
		}
		return addr.IsGlobalUnicast()
	}
	if docV6Prefix.Contains(addr) || teredoV6Prefix.Contains(addr) || sixTo4V6Prefix.Contains(addr) {
		return false
	}
	return addr.IsGlobalUnicast()
}

// NormalizePublicIP 校验并规范化纯 IP 文本（拒绝端口、CIDR 与非公网地址）
func NormalizePublicIP(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 64 || strings.Contains(s, "/") || strings.Contains(s, "://") {
		return "", false
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		s = s[1 : len(s)-1]
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return "", false
	}
	addr = addr.Unmap().WithZone("")
	if !IsPublicWanIP(addr) {
		return "", false
	}
	return addr.String(), true
}

// FilterPublicIPs 过滤非公网/非法 IP，保持顺序去重并限制最多 8 个
func FilterPublicIPs(raws []string) []string {
	if len(raws) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(raws))
	out := make([]string, 0, min(len(raws), maxWanIPs))
	for _, r := range raws {
		ip, ok := NormalizePublicIP(r)
		if !ok {
			continue
		}
		if _, dup := seen[ip]; dup {
			continue
		}
		seen[ip] = struct{}{}
		out = append(out, ip)
		if len(out) >= maxWanIPs {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// MaskIP 脱敏公网 IP，避免完整明文出口地址进入日志
func MaskIP(raw string) string {
	ip, ok := NormalizePublicIP(raw)
	if !ok {
		return "***"
	}
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return "***"
	}
	if addr.Is4() {
		b := addr.As4()
		return strings.Join([]string{itoaByte(b[0]), itoaByte(b[1]), "*", "*"}, ".")
	}
	parts := strings.Split(addr.StringExpanded(), ":")
	if len(parts) >= 2 {
		return strings.TrimLeft(parts[0], "0") + ":" + strings.TrimLeft(parts[1], "0") + ":*:*"
	}
	return "*:*"
}

// MaskIPs 将 IP 列表脱敏格式化为日志可读字符串
func MaskIPs(ips []string) string {
	if len(ips) == 0 {
		return "[]"
	}
	masked := make([]string, 0, len(ips))
	for _, ip := range ips {
		masked = append(masked, MaskIP(ip))
	}
	return "[" + strings.Join(masked, ", ") + "]"
}

func itoaByte(v byte) string {
	if v == 0 {
		return "0"
	}
	var buf [3]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = '0' + v%10
		v /= 10
	}
	return string(buf[i:])
}

// ParseUbusInterfaceIPs 解析 OpenWrt `ubus call network.interface.<name> status` 返回的全局公网 IP
func ParseUbusInterfaceIPs(raw []byte) []string {
	var st struct {
		Up          bool `json:"up"`
		IPv4Address []struct {
			Address string `json:"address"`
		} `json:"ipv4-address"`
		IPv6Address []struct {
			Address string `json:"address"`
		} `json:"ipv6-address"`
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil
	}
	if !st.Up {
		return nil
	}
	cands := make([]string, 0, len(st.IPv4Address)+len(st.IPv6Address))
	for _, a := range st.IPv4Address {
		cands = append(cands, a.Address)
	}
	for _, a := range st.IPv6Address {
		cands = append(cands, a.Address)
	}
	return FilterPublicIPs(cands)
}

// ParseExternalIPBody 解析纯文本或 Cloudflare `/cdn-cgi/trace` 响应体中的客户端 IP
func ParseExternalIPBody(body string) (string, bool) {
	trimmed := strings.TrimSpace(body)
	if trimmed == "" {
		return "", false
	}
	for _, line := range strings.Split(trimmed, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "ip=") {
			return NormalizePublicIP(strings.TrimPrefix(line, "ip="))
		}
	}
	if ip, ok := NormalizePublicIP(trimmed); ok {
		return ip, true
	}
	return "", false
}

// WanIPOptions 允许在测试与不同部署环境中覆盖探测源
type WanIPOptions struct {
	WANIface    string
	UseUbus     bool
	UbusCall    func(object, method string) ([]byte, error)
	IfaceAddrs  func(ifaceHint string) []string
	V4Endpoints []string
	V6Endpoints []string
	TTL         time.Duration
	Timeout     time.Duration
	Now         func() time.Time
}

// WanIPProbe 采集家庭宽带真实直连公网出口 IPv4/IPv6（本地 WAN 优先 + 绕过代理直连兜底缓存）
type WanIPProbe struct {
	opts         WanIPOptions
	clientV4     *http.Client
	clientV6     *http.Client
	mu           sync.Mutex
	localIPs     []string
	localAt      time.Time
	extV4        string
	extV6        string
	extAt        time.Time
	extAttemptAt time.Time
	refreshing   bool
	lastLogged   string
}

// NewWanIP 创建直连出口 IP 探针；所有外网请求显式设置 Proxy: nil 以绕过环境代理
func NewWanIP(opts WanIPOptions) *WanIPProbe {
	if opts.TTL <= 0 {
		opts.TTL = wanExternalTTL
	}
	if opts.Timeout <= 0 {
		opts.Timeout = wanExternalTimeout
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if len(opts.V4Endpoints) == 0 {
		opts.V4Endpoints = append([]string(nil), defaultV4Endpoints...)
	}
	if len(opts.V6Endpoints) == 0 {
		opts.V6Endpoints = append([]string(nil), defaultV6Endpoints...)
	}
	if opts.UbusCall == nil && opts.UseUbus {
		opts.UbusCall = defaultUbusStatusCall
	}
	if opts.IfaceAddrs == nil {
		opts.IfaceAddrs = readHostInterfacePublicIPs
	}

	return &WanIPProbe{
		opts:     opts,
		clientV4: newDirectHTTPClient("tcp4", opts.Timeout),
		clientV6: newDirectHTTPClient("tcp6", opts.Timeout),
	}
}

func newDirectHTTPClient(network string, timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: timeout}
	tr := &http.Transport{
		Proxy: nil, // 显式禁用代理（忽略 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY）
		DialContext: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, addr)
		},
		DisableKeepAlives: true,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
	}
}

func defaultUbusStatusCall(object, method string) ([]byte, error) {
	cmdName := os.Getenv("NAV_UBUS_CMD")
	if cmdName == "" {
		cmdName = "ubus"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, cmdName, "call", object, method).Output()
}

func readHostInterfacePublicIPs(ifaceHint string) []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	want := strings.TrimSpace(ifaceHint)
	if strings.EqualFold(want, "auto") {
		want = ""
	}
	var priority []string
	var secondary []string
	for _, ifc := range ifaces {
		if (ifc.Flags&net.FlagUp) == 0 || (ifc.Flags&net.FlagLoopback) != 0 {
			continue
		}
		name := ifc.Name
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "br-") || strings.HasPrefix(lower, "docker") ||
			strings.HasPrefix(lower, "veth") || strings.HasPrefix(lower, "tun") ||
			strings.HasPrefix(lower, "tap") || strings.Contains(lower, "clash") ||
			strings.Contains(lower, "utun") || strings.Contains(lower, "wg") {
			continue
		}
		addrs, err := ifc.Addrs()
		if err != nil {
			continue
		}
		isPriority := (want != "" && name == want) ||
			strings.HasPrefix(lower, "pppoe") ||
			lower == "wan" || lower == "wan6"
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil {
				continue
			}
			if ip, valid := NormalizePublicIP(ipNet.IP.String()); valid {
				if isPriority {
					priority = append(priority, ip)
				} else {
					secondary = append(secondary, ip)
				}
			}
		}
	}
	if len(priority) > 0 {
		return FilterPublicIPs(append(priority, secondary...))
	}
	return FilterPublicIPs(secondary)
}

func (p *WanIPProbe) readLocalIPs() []string {
	var raw []string
	if p.opts.UbusCall != nil {
		for _, obj := range []string{"network.interface.wan", "network.interface.wan6", "network.interface.wan_6"} {
			if out, err := p.opts.UbusCall(obj, "status"); err == nil {
				raw = append(raw, ParseUbusInterfaceIPs(out)...)
			}
		}
	}
	if p.opts.IfaceAddrs != nil {
		raw = append(raw, p.opts.IfaceAddrs(p.opts.WANIface)...)
	}
	return FilterPublicIPs(raw)
}

func hasFamilySplit(ips []string) (hasV4 bool, hasV6 bool) {
	for _, raw := range ips {
		addr, err := netip.ParseAddr(raw)
		if err != nil {
			continue
		}
		if addr.Is4() {
			hasV4 = true
		} else if addr.Is6() {
			hasV6 = true
		}
	}
	return hasV4, hasV6
}

// Collect 非阻塞采集直连公网出口 IP：先读本地接口，缺少协议栈时触发后台直连探测并立即返回当前可用值
func (p *WanIPProbe) Collect() []string {
	return p.collect(false)
}

// CollectSync 同步采集一次（用于 --once 验证，会等待必要的外网直连探测完成）
func (p *WanIPProbe) CollectSync() []string {
	return p.collect(true)
}

func (p *WanIPProbe) collect(syncExternal bool) []string {
	var localIPs []string
	now := p.opts.Now()
	if !syncExternal {
		p.mu.Lock()
		if !p.localAt.IsZero() && now.Sub(p.localAt) < wanLocalCacheTTL {
			localIPs = append([]string(nil), p.localIPs...)
		}
		p.mu.Unlock()
	}
	if localIPs == nil {
		localIPs = p.readLocalIPs()
		p.mu.Lock()
		p.localIPs = append([]string(nil), localIPs...)
		p.localAt = now
		p.mu.Unlock()
	}
	localHasV4, localHasV6 := hasFamilySplit(localIPs)

	needV4 := !localHasV4
	needV6 := !localHasV6

	if needV4 || needV6 {
		p.mu.Lock()
		now := p.opts.Now()
		stale := p.extAt.IsZero() || now.Sub(p.extAt) >= p.opts.TTL
		canRetry := p.extAttemptAt.IsZero() || now.Sub(p.extAttemptAt) >= wanExternalFailRetry
		shouldFetch := (stale && canRetry) || (syncExternal && p.extAt.IsZero())
		alreadyRunning := p.refreshing
		if shouldFetch && !alreadyRunning {
			p.refreshing = true
			p.extAttemptAt = now
		}
		p.mu.Unlock()

		if shouldFetch && !alreadyRunning {
			if syncExternal {
				p.refreshExternal(needV4, needV6)
			} else {
				go p.refreshExternal(needV4, needV6)
			}
		}
	}

	p.mu.Lock()
	cachedV4, cachedV6 := p.extV4, p.extV6
	p.mu.Unlock()

	combined := make([]string, 0, len(localIPs)+2)
	combined = append(combined, localIPs...)
	if needV4 && cachedV4 != "" {
		combined = append(combined, cachedV4)
	}
	if needV6 && cachedV6 != "" {
		combined = append(combined, cachedV6)
	}
	res := FilterPublicIPs(combined)
	p.logSummaryIfChanged(res)
	return res
}

func (p *WanIPProbe) refreshExternal(needV4, needV6 bool) {
	defer func() {
		p.mu.Lock()
		p.refreshing = false
		p.mu.Unlock()
	}()

	var wg sync.WaitGroup
	var gotV4, gotV6 string
	if needV4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			gotV4 = queryFirstPublicIP(p.clientV4, p.opts.V4Endpoints, true)
		}()
	}
	if needV6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			gotV6 = queryFirstPublicIP(p.clientV6, p.opts.V6Endpoints, false)
		}()
	}
	wg.Wait()

	p.mu.Lock()
	if gotV4 != "" {
		p.extV4 = gotV4
		p.extAt = p.opts.Now()
	}
	if gotV6 != "" {
		p.extV6 = gotV6
		p.extAt = p.opts.Now()
	}
	p.mu.Unlock()
}

func queryFirstPublicIP(client *http.Client, endpoints []string, wantV4 bool) string {
	for _, ep := range endpoints {
		req, err := http.NewRequest(http.MethodGet, ep, nil)
		if err != nil {
			continue
		}
		req.Header.Set("user-agent", "nav-collector/wan-ip")
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		raw, rerr := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if rerr != nil || resp.StatusCode >= 300 {
			continue
		}
		ip, ok := ParseExternalIPBody(string(raw))
		if !ok {
			continue
		}
		addr, perr := netip.ParseAddr(ip)
		if perr != nil {
			continue
		}
		if (wantV4 && addr.Is4()) || (!wantV4 && addr.Is6()) {
			return ip
		}
	}
	return ""
}

func (p *WanIPProbe) logSummaryIfChanged(ips []string) {
	sig := strings.Join(ips, ",")
	p.mu.Lock()
	changed := sig != p.lastLogged
	if changed {
		p.lastLogged = sig
	}
	p.mu.Unlock()
	if changed && len(ips) > 0 {
		log.Printf("wan-ip: 已识别 %d 个直连公网出口 %s", len(ips), MaskIPs(ips))
	}
}
