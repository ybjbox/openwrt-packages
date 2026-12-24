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

func TestPusherExponentialBackoffAndPruneExpired(t *testing.T) {
	var loginHits, ingestHits int
	var mu sync.Mutex
	loginStatus := http.StatusUnauthorized

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.URL.Path {
		case "/api/collector/login":
			loginHits++
			if loginStatus != http.StatusOK {
				w.WriteHeader(loginStatus)
				_, _ = w.Write([]byte(`{"error":"bad credentials"}`))
				return
			}
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"token":"tok","expires_in":3600}`))
		case "/api/ingest":
			ingestHits++
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"config_version":5}`))
		}
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 25, 8, 0, 0, 0, time.UTC)
	p := New(config.PushConfig{
		URL:      srv.URL + "/api/ingest",
		Username: "admin",
		Password: "wrong",
		Source:   "router",
		Interval: 15 * time.Second,
		Timeout:  3 * time.Second,
	})
	p.now = func() time.Time { return now }

	mkSnap := func(ts int64) *metrics.Snapshot {
		return &metrics.Snapshot{TS: ts, Source: "router", Devices: []metrics.DeviceSample{}, Services: []metrics.ServiceStatus{}, Alerts: []metrics.Alert{}}
	}

	// 1. 401 认证失败应立即退避 60s，15s 后不会重复撞 /api/collector/login
	p.Send(mkSnap(100))
	now = now.Add(15 * time.Second)
	p.Send(mkSnap(200))
	now = now.Add(15 * time.Second)
	p.Send(mkSnap(300))

	mu.Lock()
	gotLogins := loginHits
	mu.Unlock()
	if gotLogins != 1 {
		t.Fatalf("expected 401 backoff to avoid hammering login (want 1 hit, got %d)", gotLogins)
	}
	st := p.Status.Snapshot("test")
	if st.Connected || st.Backlog != 3 || st.NextRetryAt == 0 {
		t.Fatalf("unexpected backoff status: %+v", st)
	}

	// 2. 超过 5 分钟后重试并恢复：陈旧积压应被清理，仅推送新快照
	mu.Lock()
	loginStatus = http.StatusOK
	mu.Unlock()
	now = now.Add(6 * time.Minute)
	ver := p.Send(mkSnap(400))
	if ver != 5 {
		t.Fatalf("expected recovery config_version=5, got %v", ver)
	}
	mu.Lock()
	gotIngests := ingestHits
	mu.Unlock()
	if gotIngests != 1 {
		t.Fatalf("expected expired backlog (>5m) pruned before replay, got %d ingest calls", gotIngests)
	}
	st2 := p.Status.Snapshot("test")
	if !st2.Connected || st2.Backlog != 0 || st2.NextRetryAt != 0 {
		t.Fatalf("expected clean recovered status, got %+v", st2)
	}
}
