package probe

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestFilterPublicIPs(t *testing.T) {
	raw := []string{
		" 113.88.10.2 ",
		"192.168.1.1",        // RFC1918
		"10.0.0.1",           // RFC1918
		"172.16.5.4",         // RFC1918
		"100.64.12.3",        // CGNAT
		"100.127.255.254",    // CGNAT
		"169.254.1.2",        // link-local IPv4
		"127.0.0.1",          // loopback
		"0.0.0.0",            // unspecified
		"203.0.113.77",       // TEST-NET-3
		"198.51.100.1",       // TEST-NET-2
		"192.0.2.10",         // TEST-NET-1
		"fe80::1",            // IPv6 link-local
		"fc00::1",            // ULA
		"fd12:3456:789a::1",  // ULA
		"::1",                // IPv6 loopback
		"2001:db8::1",        // documentation IPv6
		"113.88.10.2:443",    // 带端口（应拒绝）
		"113.88.10.0/24",     // CIDR（应拒绝）
		"https://1.1.1.1",    // 带协议（应拒绝）
		"240e:3b0:1234::1",   // 合法电信 IPv6
		"[240e:3b0:1234::1]", // 去重后应合并
		"::ffff:113.88.10.2", // 映射后与 113.88.10.2 去重
		"223.5.5.5",
		"1.1.1.1",
		"8.8.8.8",
		"9.9.9.9",
		"114.114.114.114",
		"119.29.29.29",
		"180.76.76.76", // 第 9 个公网 IP，应按上限 8 个截断
	}
	got := FilterPublicIPs(raw)
	want := []string{
		"113.88.10.2",
		"240e:3b0:1234::1",
		"223.5.5.5",
		"1.1.1.1",
		"8.8.8.8",
		"9.9.9.9",
		"114.114.114.114",
		"119.29.29.29",
	}
	if len(got) != len(want) {
		t.Fatalf("len=%d, want %d; got=%v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("idx %d = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestMaskIPPrivacy(t *testing.T) {
	if got := MaskIP("113.88.10.2"); got != "113.88.*.*" {
		t.Fatalf("MaskIP v4 = %q", got)
	}
	if got := MaskIP("240e:3b0:1234::1"); got != "240e:3b0:*:*" {
		t.Fatalf("MaskIP v6 = %q", got)
	}
	if got := MaskIP("not-an-ip"); got != "***" {
		t.Fatalf("MaskIP invalid = %q", got)
	}
}

func TestParseUbusInterfaceIPs(t *testing.T) {
	wanJSON := []byte(`{
		"up": true,
		"ipv4-address": [
			{"address": "100.64.2.8", "mask": 10},
			{"address": "113.88.10.2", "mask": 32}
		],
		"ipv6-address": [
			{"address": "fe80::1", "mask": 64},
			{"address": "240e:3b0:1234::1", "mask": 64}
		]
	}`)
	got := ParseUbusInterfaceIPs(wanJSON)
	if len(got) != 2 || got[0] != "113.88.10.2" || got[1] != "240e:3b0:1234::1" {
		t.Fatalf("ParseUbusInterfaceIPs = %v", got)
	}

	downJSON := []byte(`{"up": false, "ipv4-address": [{"address": "113.88.10.2"}]}`)
	if d := ParseUbusInterfaceIPs(downJSON); len(d) != 0 {
		t.Fatalf("expected empty when interface down, got %v", d)
	}
}

func TestParseExternalIPBody(t *testing.T) {
	if ip, ok := ParseExternalIPBody(" 113.88.10.2 \n"); !ok || ip != "113.88.10.2" {
		t.Fatalf("plain ip parse failed: ok=%v ip=%q", ok, ip)
	}
	trace := "fl=100f1\nh=1.1.1.1\nip=240e:3b0:1234::9\nts=1796000000\n"
	if ip, ok := ParseExternalIPBody(trace); !ok || ip != "240e:3b0:1234::9" {
		t.Fatalf("trace ip parse failed: ok=%v ip=%q", ok, ip)
	}
	if _, ok := ParseExternalIPBody("192.168.1.50"); ok {
		t.Fatalf("private ip must be rejected")
	}
}

func TestWanIPProbeLocalPriorityNoExternalCall(t *testing.T) {
	var extCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		extCalls.Add(1)
		_, _ = w.Write([]byte("1.2.3.4"))
	}))
	defer srv.Close()

	p := NewWanIP(WanIPOptions{
		UseUbus: true,
		UbusCall: func(object, method string) ([]byte, error) {
			if object == "network.interface.wan" {
				return []byte(`{"up":true,"ipv4-address":[{"address":"113.88.10.2"}]}`), nil
			}
			if object == "network.interface.wan6" {
				return []byte(`{"up":true,"ipv6-address":[{"address":"240e:3b0:1234::1"}]}`), nil
			}
			return nil, errors.New("not found")
		},
		IfaceAddrs:  func(string) []string { return nil },
		V4Endpoints: []string{srv.URL},
		V6Endpoints: []string{srv.URL},
	})

	got := p.CollectSync()
	if len(got) != 2 || got[0] != "113.88.10.2" || got[1] != "240e:3b0:1234::1" {
		t.Fatalf("got=%v", got)
	}
	if extCalls.Load() != 0 {
		t.Fatalf("expected 0 external calls when local ubus has dual-stack IPs, got %d", extCalls.Load())
	}
}

func TestWanIPProbeCacheAndRetainOnFailure(t *testing.T) {
	now := time.Date(2026, 12, 1, 18, 0, 0, 0, time.UTC)
	var failMode atomic.Bool
	var v4Calls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v4Calls.Add(1)
		if failMode.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte("113.88.10.9"))
	}))
	defer srv.Close()

	p := NewWanIP(WanIPOptions{
		UseUbus:     false,
		IfaceAddrs:  func(string) []string { return nil },
		V4Endpoints: []string{srv.URL},
		V6Endpoints: []string{"http://127.0.0.1:1/unreachable"},
		TTL:         5 * time.Minute,
		Timeout:     500 * time.Millisecond,
		Now:         func() time.Time { return now },
	})

	got := p.CollectSync()
	if len(got) != 1 || got[0] != "113.88.10.9" {
		t.Fatalf("initial CollectSync = %v", got)
	}
	if v4Calls.Load() != 1 {
		t.Fatalf("expected 1 external call, got %d", v4Calls.Load())
	}

	// TTL 未过期时不重查外网
	now = now.Add(2 * time.Minute)
	got = p.CollectSync()
	if len(got) != 1 || got[0] != "113.88.10.9" || v4Calls.Load() != 1 {
		t.Fatalf("cache hit failed: got=%v calls=%d", got, v4Calls.Load())
	}

	// TTL 过期且外网临时失败时，保留上次有效缓存值
	failMode.Store(true)
	now = now.Add(4 * time.Minute)
	got = p.CollectSync()
	if len(got) != 1 || got[0] != "113.88.10.9" {
		t.Fatalf("expected cached value retained on failure, got %v", got)
	}
	if v4Calls.Load() != 2 {
		t.Fatalf("expected refresh attempt after TTL, got %d", v4Calls.Load())
	}
}

func TestWanIPProbeIPv6DirectDialWhenAvailable(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("IPv6 loopback unavailable: %v", err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("fl=1\nip=240e:3b0:8888::1\n"))
	}))
	srv.Listener = ln
	srv.Start()
	defer srv.Close()

	p := NewWanIP(WanIPOptions{
		IfaceAddrs:  func(string) []string { return nil },
		V4Endpoints: []string{"http://127.0.0.1:1/unreachable"},
		V6Endpoints: []string{srv.URL},
		Timeout:     800 * time.Millisecond,
	})
	got := p.CollectSync()
	if len(got) != 1 || got[0] != "240e:3b0:8888::1" {
		t.Fatalf("got IPv6 = %v", got)
	}
}
