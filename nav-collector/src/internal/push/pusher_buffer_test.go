package push

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
)

func TestPusherBacklogOrderPartialFlushAndConfigVersion(t *testing.T) {
	var mu sync.Mutex
	var gotTS []int64
	failOnCall := 0
	calls := 0
	serverCfgVer := 7.0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/collector/login":
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"token":"tok","expires_in":3600}`))
		case "/api/ingest":
			raw, _ := io.ReadAll(r.Body)
			var snap metrics.Snapshot
			_ = json.Unmarshal(raw, &snap)

			mu.Lock()
			calls++
			c := calls
			fail := failOnCall > 0 && c == failOnCall
			ver := serverCfgVer
			if !fail {
				gotTS = append(gotTS, snap.TS)
			}
			mu.Unlock()

			if fail {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"busy"}`))
				return
			}
			w.Header().Set("content-type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "config_version": ver})
		}
	}))
	defer srv.Close()

	p := New(config.PushConfig{
		URL:      srv.URL + "/api/ingest",
		Username: "admin",
		Password: "secret",
		Source:   "router",
		Timeout:  3 * time.Second,
	})

	// 1. 两次失败入缓冲（ts=1, ts=2）
	mu.Lock()
	failOnCall = 1
	mu.Unlock()
	if ver := p.Send(&metrics.Snapshot{TS: 1, Source: "router", Devices: []metrics.DeviceSample{}, Services: []metrics.ServiceStatus{}, Alerts: []metrics.Alert{}}); ver != 0 {
		t.Fatalf("expected ver 0 on failure, got %v", ver)
	}
	mu.Lock()
	failOnCall = 2
	mu.Unlock()
	if ver := p.Send(&metrics.Snapshot{TS: 2, Source: "router", Devices: []metrics.DeviceSample{}, Services: []metrics.ServiceStatus{}, Alerts: []metrics.Alert{}}); ver != 0 {
		t.Fatalf("expected ver 0 on failure, got %v", ver)
	}
	if len(p.buf) != 2 {
		t.Fatalf("expected 2 buffered snapshots, got %d", len(p.buf))
	}

	// 2. 第三次恢复时，先发 ts=1 成功，在 ts=2 再次失败；已发掉的 ts=1 必须被移除，只保留 [ts=2, ts=3]
	mu.Lock()
	failOnCall = 4 // call 3 = ts=1(ok), call 4 = ts=2(fail)
	mu.Unlock()
	if ver := p.Send(&metrics.Snapshot{TS: 3, Source: "router", Devices: []metrics.DeviceSample{}, Services: []metrics.ServiceStatus{}, Alerts: []metrics.Alert{}}); ver != 0 {
		t.Fatalf("expected ver 0 on partial flush fail, got %v", ver)
	}
	if len(p.buf) != 2 {
		t.Fatalf("expected remaining buffer length 2 ([ts=2, ts=3]), got %d", len(p.buf))
	}

	// 3. 第四次全部恢复，按 ts=2, ts=3, ts=4 严格顺序送达（不能先发 ts=4 再发 ts=2）
	mu.Lock()
	failOnCall = 0
	serverCfgVer = 12
	mu.Unlock()
	ver := p.Send(&metrics.Snapshot{TS: 4, Source: "router", Devices: []metrics.DeviceSample{}, Services: []metrics.ServiceStatus{}, Alerts: []metrics.Alert{}})
	if ver != 12 {
		t.Fatalf("expected config_version=12, got %v", ver)
	}
	if len(p.buf) != 0 {
		t.Fatalf("expected empty backlog after full flush, got %d", len(p.buf))
	}

	wantOrder := []int64{1, 2, 3, 4}
	mu.Lock()
	defer mu.Unlock()
	if len(gotTS) != len(wantOrder) {
		t.Fatalf("got timestamps %v, want %v", gotTS, wantOrder)
	}
	for i := range wantOrder {
		if gotTS[i] != wantOrder[i] {
			t.Fatalf("order mismatch at %d: got %v, want %v", i, gotTS, wantOrder)
		}
	}
}
