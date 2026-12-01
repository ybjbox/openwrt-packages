package push

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
	"nav/collector/internal/probe"
)

func TestIngestPayloadWanIPsWithoutAndWithProxy(t *testing.T) {
	var received []metrics.Snapshot
	var proxyHitDirect atomic.Bool
	var proxyHitIngest atomic.Bool

	// 模拟家庭宽带直连 IP 接口（真实直连出口）
	directIPSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("113.88.10.2"))
	}))
	defer directIPSrv.Close()

	// 模拟 Cloudflare Worker (/api/collector/login + /api/ingest)
	workerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/collector/login":
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"token":"jwt-test-token","expires_in":3600}`))
		case "/api/ingest":
			if got := r.Header.Get("authorization"); got != "Bearer jwt-test-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			body, err := io.ReadAll(r.Body)
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var snap metrics.Snapshot
			if err := json.Unmarshal(body, &snap); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			received = append(received, snap)
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer workerSrv.Close()

	// 模拟 HTTP 代理：若采集器错误地走代理查出口 IP 会暴露为假 IP "8.8.4.4" 并命中 proxyHitDirect；
	// 推送 /api/ingest 到 Worker 时则允许经过代理转发（模拟路由器/容器开启代理上云端）。
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		target := r.RequestURI
		if target == directIPSrv.URL || r.Host == mustHost(t, directIPSrv.URL) {
			proxyHitDirect.Store(true)
			_, _ = w.Write([]byte("8.8.4.4"))
			return
		}
		proxyHitIngest.Store(true)
		targetURL := workerSrv.URL + r.URL.Path
		req, err := http.NewRequest(r.Method, targetURL, r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		for k, vals := range r.Header {
			for _, v := range vals {
				req.Header.Add(k, v)
			}
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	defer proxySrv.Close()

	runScenario := func(name string, withProxy bool) {
		t.Run(name, func(t *testing.T) {
			if withProxy {
				t.Setenv("HTTP_PROXY", proxySrv.URL)
				t.Setenv("HTTPS_PROXY", proxySrv.URL)
				t.Setenv("ALL_PROXY", proxySrv.URL)
			} else {
				t.Setenv("HTTP_PROXY", "")
				t.Setenv("HTTPS_PROXY", "")
				t.Setenv("ALL_PROXY", "")
			}
			proxyHitDirect.Store(false)
			proxyHitIngest.Store(false)

			wanProbe := probe.NewWanIP(probe.WanIPOptions{
				IfaceAddrs:  func(string) []string { return nil },
				V4Endpoints: []string{directIPSrv.URL},
				V6Endpoints: []string{"http://127.0.0.1:1/unreachable"},
				Timeout:     800 * time.Millisecond,
			})
			wanIPs := wanProbe.CollectSync()
			if len(wanIPs) != 1 || wanIPs[0] != "113.88.10.2" {
				t.Fatalf("unexpected wanIPs=%v (proxyHitDirect=%v)", wanIPs, proxyHitDirect.Load())
			}
			if proxyHitDirect.Load() {
				t.Fatalf("WanIPProbe leaked through HTTP_PROXY instead of direct dial")
			}

			pusher := New(config.PushConfig{
				URL:      workerSrv.URL + "/api/ingest",
				Username: "admin",
				Password: "secret",
				Source:   "router",
				Timeout:  3 * time.Second,
			})
			if withProxy {
				proxyURL, _ := url.Parse(proxySrv.URL)
				pusher.client = &http.Client{
					Timeout:   3 * time.Second,
					Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
				}
			}

			snap := &metrics.Snapshot{
				TS:       1796000000000,
				Source:   "router",
				Devices:  []metrics.DeviceSample{{ID: "router", Name: "主路由", Kind: "router", Status: "online"}},
				Services: []metrics.ServiceStatus{{Name: "飞牛 fnOS", Status: "online", LatencyMs: 4}},
				Alerts:   []metrics.Alert{},
				WanIPs:   wanIPs,
			}
			before := len(received)
			pusher.Send(snap)
			if len(received) != before+1 {
				t.Fatalf("expected worker to receive 1 ingest payload, got %d", len(received)-before)
			}
			gotSnap := received[len(received)-1]
			if len(gotSnap.WanIPs) != 1 || gotSnap.WanIPs[0] != "113.88.10.2" {
				t.Fatalf("worker received wrong wan_ips: %v", gotSnap.WanIPs)
			}
			if withProxy && !proxyHitIngest.Load() {
				t.Fatalf("expected pusher to traverse proxy when proxy enabled")
			}
		})
	}

	runScenario("without_proxy", false)
	runScenario("with_proxy", true)
}

func mustHost(t *testing.T, raw string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Host
}
