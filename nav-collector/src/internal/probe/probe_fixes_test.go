package probe

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
)

func TestSSHAndUbusApplyTrafficSetPrevAt(t *testing.T) {
	sshProbe := NewSSH(config.DeviceConfig{ID: "nas", Name: "NAS", Kind: "nas", Type: "ssh"})
	s1 := &metrics.DeviceSample{ID: "nas"}
	sshProbe.applyTraffic(s1, "eth0", 1000, 500)
	if s1.Traffic != nil {
		t.Fatalf("expected nil Traffic on first sample")
	}
	sshProbe.prevAt = time.Now().Add(-2 * time.Second)
	s2 := &metrics.DeviceSample{ID: "nas"}
	sshProbe.applyTraffic(s2, "eth0", 3000, 1500)
	if s2.Traffic == nil || s2.Traffic.RxBps <= 0 || len(s2.Spark) != 1 {
		t.Fatalf("expected populated SSH Traffic & Spark on 2nd tick, got %+v", s2.Traffic)
	}

	ubusProbe := NewUbus(config.DeviceConfig{ID: "r2", Name: "R2", Kind: "router", Type: "ubus"})
	u1 := &metrics.DeviceSample{ID: "r2"}
	ubusProbe.applyTraffic(u1, "wan", 2000, 1000)
	if u1.Traffic != nil {
		t.Fatalf("expected nil Traffic on first ubus sample")
	}
	ubusProbe.prevAt = time.Now().Add(-2 * time.Second)
	u2 := &metrics.DeviceSample{ID: "r2"}
	ubusProbe.applyTraffic(u2, "wan", 6000, 3000)
	if u2.Traffic == nil || u2.Traffic.RxBps <= 0 || len(u2.Spark) != 1 {
		t.Fatalf("expected populated ubus Traffic & Spark on 2nd tick, got %+v", u2.Traffic)
	}
}

func TestClashProbeTypedDecodeAndTraffic(t *testing.T) {
	connsJSON := `{"downloadTotal":1000,"uploadTotal":500,"connections":[{"id":"1","metadata":{"host":"a.com"}},{"id":"2","metadata":{"host":"b.com"}}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/version":
			_, _ = w.Write([]byte(`{"version":"mihomo-1.19.0"}`))
		case "/connections":
			_, _ = w.Write([]byte(connsJSON))
		case "/memory":
			_, _ = w.Write([]byte(`{"inuse":24680000}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	p := NewClash(config.DeviceConfig{
		ID:   "openclash",
		Name: "OpenClash",
		Kind: "service",
		Type: "openclash",
		Host: u.Host,
	})

	s1, err := p.Collect()
	if err != nil {
		t.Fatalf("Collect 1 failed: %v", err)
	}
	if s1.Version != "mihomo-1.19.0" || s1.Connections != 2 || s1.Load1 != 24680000 {
		t.Fatalf("unexpected Clash sample 1: %+v", s1)
	}

	connsJSON = `{"downloadTotal":5000,"uploadTotal":2500,"connections":[{"id":"1"}]}`
	p.prevAt = time.Now().Add(-2 * time.Second)
	s2, err := p.Collect()
	if err != nil {
		t.Fatalf("Collect 2 failed: %v", err)
	}
	if s2.Connections != 1 || s2.Traffic == nil || s2.Traffic.RxBps <= 0 {
		t.Fatalf("expected populated Clash traffic on tick 2, got %+v", s2)
	}
}

func TestLogGateThrottleDedupAndForceResend(t *testing.T) {
	now := time.Unix(1700000000, 0)
	g := NewLogGate(2*time.Minute, 10*time.Minute)
	g.now = func() time.Time { return now }

	if !g.ShouldCollect(false) {
		t.Fatalf("expected first ShouldCollect=true")
	}
	g.MarkCollected()
	if g.ShouldCollect(false) {
		t.Fatalf("expected throttled within 2m")
	}
	if !g.ShouldCollect(true) {
		t.Fatalf("expected force ShouldCollect=true")
	}

	p1 := &metrics.LogPayload{OpenWrt: []string{"line 1", "line 2"}}
	if got := g.FilterChanged(p1, false); got == nil {
		t.Fatalf("expected initial logs sent")
	}

	now = now.Add(3 * time.Minute)
	if !g.ShouldCollect(false) {
		t.Fatalf("expected ShouldCollect=true after 3m")
	}
	// 内容未变且未满 10m -> 去重跳过
	if got := g.FilterChanged(&metrics.LogPayload{OpenWrt: []string{"line 1", "line 2"}}, false); got != nil {
		t.Fatalf("expected identical logs skipped within 10m")
	}

	// 内容变化 -> 立即发送
	if got := g.FilterChanged(&metrics.LogPayload{OpenWrt: []string{"line 1", "line 3"}}, false); got == nil {
		t.Fatalf("expected changed logs sent")
	}

	// 满 10m 保活重发
	now = now.Add(11 * time.Minute)
	if got := g.FilterChanged(&metrics.LogPayload{OpenWrt: []string{"line 1", "line 3"}}, false); got == nil {
		t.Fatalf("expected periodic keepalive resend after 10m")
	}
}

func TestParseCPUStatXIowait(t *testing.T) {
	// user=100 nice=0 system=50 idle=800 iowait=50 -> total=1000, idle=850
	st, err := parseCPUStatX("cpu  100 0 50 800 50 0 0 0")
	if err != nil {
		t.Fatalf("parseCPUStatX err: %v", err)
	}
	if st.total != 1000 || st.idle != 850 {
		t.Fatalf("expected total=1000 idle=850 (idle+iowait), got %+v", st)
	}
	if !strings.Contains("cpu  100", "cpu ") {
		t.Fatal("unreachable")
	}
}

func TestSSHProbeParseSampleOutputMemAndDisks(t *testing.T) {
	p := NewSSH(config.DeviceConfig{ID: "nas", Name: "飞牛 NAS", Kind: "nas", Type: "ssh", WANIface: "enp2s0"})
	raw1 := strings.Join([]string{
		"Inter-|   Receive                                                |  Transmit",
		" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
		"    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0",
		"enp2s0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0",
		"---LOAD---",
		"0.42 0.35 0.30 1/200 1234",
		"---UP---",
		"86400.50 100000.00",
		"---STAT---",
		"cpu  100 0 50 800 50 0 0 0",
		"---MEM---",
		"MemTotal:       16000000 kB",
		"MemFree:         2000000 kB",
		"MemAvailable:    8000000 kB",
		"Buffers:          500000 kB",
		"Cached:          5500000 kB",
		"---DISK---",
		"/ 68719476736 34359738368 34359738368",
		"/vol2 4398046511104 1099511627776 3298534883328",
		"/vol1 2199023255552 1099511627776 1099511627776",
		"---TEMP---",
		"45500",
	}, "\n")

	s1 := p.parseSampleOutput(raw1)
	if s1.Mem < 49.9 || s1.Mem > 50.1 {
		t.Fatalf("expected Mem ~50%%, got %v", s1.Mem)
	}
	if s1.Load1 != 0.42 || s1.UptimeS != 86400.5 || s1.Temp != 45.5 {
		t.Fatalf("unexpected load/uptime/temp: %+v", s1)
	}
	if len(s1.Disks) != 2 || s1.Disks[0].Mount != "/vol1" || s1.Disks[1].Mount != "/vol2" {
		t.Fatalf("expected /vol1 and /vol2 sorted and preferred over /, got %+v", s1.Disks)
	}
	if s1.Disks[0].UsedPct < 49.9 || s1.Disks[0].UsedPct > 50.1 || s1.Disks[0].TotalGB < 2047 {
		t.Fatalf("unexpected /vol1 disk metrics: %+v", s1.Disks[0])
	}

	// 2nd tick + MemAvailable absent fallback + root disk fallback when no /vol* exists
	p.prevAt = time.Now().Add(-2 * time.Second)
	raw2 := strings.Join([]string{
		"enp2s0: 5000 20 0 0 0 0 0 0 2500 10 0 0 0 0 0 0",
		"---STAT---",
		"cpu  200 0 100 1500 50 0 0 0",
		"---MEM---",
		"MemTotal:       10000000 kB",
		"MemFree:         1000000 kB",
		"Buffers:          500000 kB",
		"Cached:          1500000 kB",
		"---DISK---",
		"/ 107374182400 26843545600 80530636800",
	}, "\n")

	s2 := p.parseSampleOutput(raw2)
	if s2.Traffic == nil || s2.Traffic.Iface != "enp2s0" || s2.Traffic.RxBps <= 0 {
		t.Fatalf("expected enp2s0 traffic on 2nd tick, got %+v", s2.Traffic)
	}
	if s2.CPU <= 0 {
		t.Fatalf("expected non-zero CPU delta on 2nd tick, got %v", s2.CPU)
	}
	if s2.Mem < 69.9 || s2.Mem > 70.1 {
		t.Fatalf("expected Mem fallback ~70%%, got %v", s2.Mem)
	}
	if len(s2.Disks) != 1 || s2.Disks[0].Mount != "/" || s2.Disks[0].UsedPct < 24.9 || s2.Disks[0].UsedPct > 25.1 {
		t.Fatalf("expected / fallback 25%%, got %+v", s2.Disks)
	}
}

func TestParsePingAndLanClients(t *testing.T) {
	busybox := `PING 223.5.5.5 (223.5.5.5): 56 data bytes

--- 223.5.5.5 ping statistics ---
4 packets transmitted, 4 packets received, 0% packet loss
round-trip min/avg/max = 14.200/15.145/16.300 ms`
	avg, loss, ok := parsePingOutput(busybox)
	if !ok || loss != 0 || avg < 15.1 || avg > 15.2 {
		t.Fatalf("busybox parse failed: avg=%v loss=%v ok=%v", avg, loss, ok)
	}

	iputils := `4 packets transmitted, 3 received, 25% packet loss, time 3004ms
rtt min/avg/max/mdev = 10.100/12.345/14.500/1.200 ms`
	avg, loss, ok = parsePingOutput(iputils)
	if !ok || loss != 25 || avg < 12.3 || avg > 12.4 {
		t.Fatalf("iputils parse failed: avg=%v loss=%v ok=%v", avg, loss, ok)
	}

	fullLoss := `4 packets transmitted, 0 packets received, 100% packet loss`
	avg, loss, ok = parsePingOutput(fullLoss)
	if !ok || loss != 100 || avg != 0 {
		t.Fatalf("100%% loss parse failed: avg=%v loss=%v ok=%v", avg, loss, ok)
	}

	neigh := `10.0.0.2 lladdr 84:a9:3e:66:bb:8e REACHABLE
10.0.0.7 lladdr e2:5d:dd:13:3b:79 DELAY
10.0.0.18 lladdr e4:fe:43:08:c1:a6 STALE
10.0.0.99 FAILED
10.0.0.2 lladdr 84:a9:3e:66:bb:8e REACHABLE`
	if n := parseIPNeighCount(neigh); n != 3 {
		t.Fatalf("expected 3 unique neigh clients, got %d", n)
	}

	arp := `IP address       HW type     Flags       HW address            Mask     Device
10.0.0.2         0x1         0x2         84:a9:3e:66:bb:8e     *        br-lan
10.0.0.9         0x1         0x0         00:00:00:00:00:00     *        br-lan
10.0.0.12        0x1         0x2         aa:bb:cc:dd:ee:ff     *        br-lan`
	if n := parseProcArpCount(arp); n != 2 {
		t.Fatalf("expected 2 ARP clients, got %d", n)
	}
}

func TestClashProbeModeRulesAndSmartExtraDelay(t *testing.T) {
	mode := "Rule"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/version":
			_, _ = w.Write([]byte(`{"version":"mihomo-1.19.1"}`))
		case "/connections":
			_, _ = w.Write([]byte(`{"downloadTotal":1000,"uploadTotal":500,"connections":[{"id":"1"}]}`))
		case "/memory":
			_, _ = w.Write([]byte(`{"inuse":12345678}`))
		case "/configs":
			_, _ = fmt.Fprintf(w, `{"mode":%q}`, mode)
		case "/rules":
			_, _ = w.Write([]byte(`{"rules":[{},{},{}]}`))
		case "/proxies":
			_, _ = w.Write([]byte(`{"proxies":{
				"GLOBAL":{"name":"GLOBAL","type":"Selector","all":["DIRECT","国外流量"],"now":"国外流量"},
				"国外流量":{"name":"国外流量","type":"Selector","all":["日本智能","手动选择"],"now":"日本智能"},
				"日本智能":{"name":"日本智能","type":"Smart","all":["日本节点01"],"extra":{"https://www.gstatic.com/generate_204":{"history":[{"time":"2026-12-11T00:44:29Z","delay":188}]}}}
			}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	p := NewClash(config.DeviceConfig{ID: "openclash", Name: "OpenClash", Kind: "service", Type: "openclash", Host: u.Host})
	s, err := p.Collect()
	if err != nil {
		t.Fatalf("Clash Collect failed: %v", err)
	}
	if s.ProxyMode != "rule" || s.ProxyRules != 3 || s.ProxyNode != "日本智能" || s.ProxyDelayMs != 188 {
		t.Fatalf("unexpected Clash mode/rules/node/delay: %+v", s)
	}

	mode = "Direct"
	s2, err := p.Collect()
	if err != nil {
		t.Fatalf("Clash Collect direct failed: %v", err)
	}
	if s2.ProxyMode != "direct" || s2.ProxyNode != "DIRECT" {
		t.Fatalf("unexpected direct mode result: %+v", s2)
	}
}

func TestRunChecksTCPHTTPAndTLS(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp: %v", err)
	}
	defer ln.Close()
	go func() {
		for {
			c, aerr := ln.Accept()
			if aerr != nil {
				return
			}
			_ = c.Close()
		}
	}()
	tcpPort, _ := strconv.Atoi(strings.Split(ln.Addr().String(), ":")[1])

	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			w.WriteHeader(http.StatusNoContent)
		case "/bad":
			w.WriteHeader(http.StatusBadGateway)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer httpSrv.Close()

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer tlsSrv.Close()

	res := RunChecks([]CheckTarget{
		{Name: "tcp-ok", Type: "tcp", Host: "127.0.0.1", Port: tcpPort},
		{Name: "http-204", Type: "http", URL: httpSrv.URL + "/ok", ExpectStatus: 204},
		{Name: "http-502", Type: "http", URL: httpSrv.URL + "/bad"},
		{Name: "https-tls", Type: "http", URL: tlsSrv.URL + "/"},
	}, 2*time.Second)

	if len(res) != 4 {
		t.Fatalf("expected 4 results, got %d", len(res))
	}
	if res[0].Status != "online" || res[0].CheckType != "tcp" {
		t.Fatalf("tcp-ok unexpected: %+v", res[0])
	}
	if res[1].Status != "online" || res[1].CheckType != "http" || res[1].StatusCode != 204 {
		t.Fatalf("http-204 unexpected: %+v", res[1])
	}
	if res[2].Status != "offline" || res[2].StatusCode != 502 {
		t.Fatalf("http-502 unexpected: %+v", res[2])
	}
	if res[3].Status != "online" || res[3].StatusCode != 200 || res[3].CertDays == nil || *res[3].CertDays < 0 {
		t.Fatalf("https-tls unexpected: %+v", res[3])
	}
}
