package probe

import (
	"net/http"
	"net/http/httptest"
	"net/url"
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
