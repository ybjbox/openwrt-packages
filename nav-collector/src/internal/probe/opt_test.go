package probe

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"

	"golang.org/x/crypto/ssh"
)

func TestReadTempFromSysThermalAndHwmonFallback(t *testing.T) {
	// 1. hwmon coretemp 优先回退（当 thermal_zone 不存在时）
	sys1 := t.TempDir()
	hw0 := filepath.Join(sys1, "class", "hwmon", "hwmon0")
	hw1 := filepath.Join(sys1, "class", "hwmon", "hwmon1")
	_ = os.MkdirAll(hw0, 0o755)
	_ = os.MkdirAll(hw1, 0o755)
	_ = os.WriteFile(filepath.Join(hw0, "name"), []byte("nvme\n"), 0o644)
	_ = os.WriteFile(filepath.Join(hw0, "temp1_input"), []byte("68000\n"), 0o644)
	_ = os.WriteFile(filepath.Join(hw1, "name"), []byte("coretemp\n"), 0o644)
	_ = os.WriteFile(filepath.Join(hw1, "temp1_input"), []byte("54500\n"), 0o644)
	_ = os.WriteFile(filepath.Join(hw1, "temp2_input"), []byte("255000\n"), 0o644) // 异常读数应忽略

	if got := readTempFromSys(sys1); got < 54.4 || got > 54.6 {
		t.Fatalf("expected preferred coretemp 54.5C, got %v", got)
	}

	// 2. thermal_zone 存在有效读数时优先 thermal_zone
	tz0 := filepath.Join(sys1, "class", "thermal", "thermal_zone0")
	_ = os.MkdirAll(tz0, 0o755)
	_ = os.WriteFile(filepath.Join(tz0, "temp"), []byte("61200\n"), 0o644)
	if got := readTempFromSys(sys1); got < 61.1 || got > 61.3 {
		t.Fatalf("expected thermal_zone 61.2C, got %v", got)
	}
}

func TestPickAutoTrafficIfaceAndClampWanUptime(t *testing.T) {
	stats := map[string]uint64{
		"lo":        1000,
		"br-lan":    999999,
		"Meta":      500000,
		"eth0":      20000,
		"pppoe-wan": 15000,
	}
	if got := pickAutoTrafficIface(stats, "pppoe-wan", "eth0"); got != "pppoe-wan" {
		t.Fatalf("expected ubus l3_device pppoe-wan, got %q", got)
	}
	if got := pickAutoTrafficIface(stats, "", ""); got != "pppoe-wan" {
		t.Fatalf("expected pppoe-wan fallback without ubus, got %q", got)
	}
	delete(stats, "pppoe-wan")
	if got := pickAutoTrafficIface(stats, "", ""); got != "eth0" {
		t.Fatalf("expected physical eth0 over br-lan/Meta, got %q", got)
	}

	s := &metrics.DeviceSample{UptimeS: 3600, WanUptimeS: 4200}
	clampWanUptime(s)
	if s.WanUptimeS != 3600 {
		t.Fatalf("expected WanUptimeS clamped to UptimeS=3600, got %v", s.WanUptimeS)
	}
	s2 := &metrics.DeviceSample{UptimeS: 3600, WanUptimeS: 1800}
	clampWanUptime(s2)
	if s2.WanUptimeS != 1800 {
		t.Fatalf("expected normal WanUptimeS=1800 untouched, got %v", s2.WanUptimeS)
	}
}

func TestSSHProbeTimeoutDoesNotHang(t *testing.T) {
	// 写一把临时合法 OpenSSH 私钥
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pemBlock, err := ssh.MarshalPrivateKey(priv, "test")
	if err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(t.TempDir(), "id_ed25519")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(pemBlock), 0o600); err != nil {
		t.Fatal(err)
	}

	// 启动一个接受连接但永不回复的假 SSH 端点（模拟半开/卡死）
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			c, aerr := ln.Accept()
			if aerr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				<-done
			}(c)
		}
	}()

	p := NewSSH(config.DeviceConfig{
		ID:      "nas",
		Name:    "NAS",
		Kind:    "nas",
		Type:    "ssh",
		Host:    ln.Addr().String(),
		User:    "monitor",
		KeyFile: keyFile,
		Timeout: 250 * time.Millisecond,
	})

	start := time.Now()
	_, err = p.Collect()
	elapsed := time.Since(start)
	if err == nil {
		t.Fatalf("expected timeout error from stalling SSH endpoint")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("SSH Collect hung too long: %v", elapsed)
	}
}

func TestClashProbeCachesSlowEndpointsAndResetsOnError(t *testing.T) {
	var verHits, rulesHits, proxiesHits atomic.Int32
	var failConns atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/connections":
			if failConns.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			_, _ = w.Write([]byte(`{"downloadTotal":1000,"uploadTotal":500,"connections":[{"id":"1"}]}`))
		case "/version":
			verHits.Add(1)
			_, _ = w.Write([]byte(`{"version":"mihomo-1.19.2"}`))
		case "/memory":
			_, _ = w.Write([]byte(`{"inuse":12345}`))
		case "/configs":
			_, _ = w.Write([]byte(`{"mode":"Rule"}`))
		case "/rules":
			rulesHits.Add(1)
			_, _ = w.Write([]byte(`{"rules":[{},{}]}`))
		case "/proxies":
			proxiesHits.Add(1)
			_, _ = w.Write([]byte(`{"proxies":{"GLOBAL":{"name":"GLOBAL","type":"Selector","all":["Proxy"],"now":"Proxy"},"Proxy":{"name":"Proxy","type":"Selector","all":["JP"],"now":"JP"},"JP":{"name":"JP","type":"Shadowsocks","history":[{"delay":42}]}}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	p := NewClash(config.DeviceConfig{ID: "openclash", Name: "OpenClash", Kind: "service", Type: "openclash", Host: u.Host})

	if _, err := p.Collect(); err != nil {
		t.Fatalf("tick 1 failed: %v", err)
	}
	if _, err := p.Collect(); err != nil {
		t.Fatalf("tick 2 failed: %v", err)
	}
	if verHits.Load() != 1 || rulesHits.Load() != 1 || proxiesHits.Load() != 1 {
		t.Fatalf("expected slow endpoints cached on tick 2, got ver=%d rules=%d proxies=%d", verHits.Load(), rulesHits.Load(), proxiesHits.Load())
	}

	// /connections 失败后缓存应清空，恢复后立刻重新拉取
	failConns.Store(true)
	if _, err := p.Collect(); err == nil {
		t.Fatalf("expected error when /connections returns 500")
	}
	failConns.Store(false)
	if _, err := p.Collect(); err != nil {
		t.Fatalf("recovery tick failed: %v", err)
	}
	if verHits.Load() != 2 || rulesHits.Load() != 2 || proxiesHits.Load() != 2 {
		t.Fatalf("expected cache cleared after error, got ver=%d rules=%d proxies=%d", verHits.Load(), rulesHits.Load(), proxiesHits.Load())
	}
}

func TestCheckerAdaptiveThrottleAndForce(t *testing.T) {
	var okHits, badHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			okHits.Add(1)
			w.WriteHeader(http.StatusOK)
		case "/bad":
			badHits.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC)
	c := NewChecker(60 * time.Second)
	c.now = func() time.Time { return now }

	targets := []CheckTarget{
		{Name: "svc-ok", Type: "http", URL: srv.URL + "/ok"},
		{Name: "svc-bad", Type: "http", URL: srv.URL + "/bad"},
	}

	r1 := c.Run(targets, 2*time.Second, false)
	if len(r1) != 2 || r1[0].Status != "online" || r1[1].Status != "offline" {
		t.Fatalf("unexpected r1: %+v", r1)
	}
	if okHits.Load() != 1 || badHits.Load() != 1 {
		t.Fatalf("expected 1 hit each, got ok=%d bad=%d", okHits.Load(), badHits.Load())
	}

	// 15 秒后：健康目标复用缓存不请求，异常目标立即重试
	now = now.Add(15 * time.Second)
	r2 := c.Run(targets, 2*time.Second, false)
	if r2[0].Status != "online" || r2[1].Status != "offline" {
		t.Fatalf("unexpected r2: %+v", r2)
	}
	if okHits.Load() != 1 || badHits.Load() != 2 {
		t.Fatalf("expected ok cached (1) & bad retried (2), got ok=%d bad=%d", okHits.Load(), badHits.Load())
	}

	// force=true 强制全量复测
	_ = c.Run(targets, 2*time.Second, true)
	if okHits.Load() != 2 || badHits.Load() != 3 {
		t.Fatalf("expected force run to probe both, got ok=%d bad=%d", okHits.Load(), badHits.Load())
	}
}
