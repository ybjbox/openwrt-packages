package alert

import (
	"sync"
	"testing"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
)

func TestEngineSetThresholdsConcurrencyAndEvaluation(t *testing.T) {
	cfg := &config.Config{
		Alerts: config.AlertsConfig{Sustain: 1},
		Thresholds: config.Thresholds{
			CPU: 90, Mem: 90, Disk: 90, Temp: 80, Conn: 30000,
		},
	}
	eng := NewEngine(cfg)

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 50; i++ {
			eng.SetThresholds(config.Thresholds{CPU: 50, Mem: 90, Disk: 90, Temp: 80, Conn: 30000})
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 50; i++ {
			eng.Evaluate([]metrics.DeviceSample{{
				ID: "router", Name: "主路由", Kind: "router", Status: "online", CPU: 60,
			}}, nil)
		}
	}()
	wg.Wait()

	active, _, _ := eng.Evaluate([]metrics.DeviceSample{{
		ID: "router", Name: "主路由", Kind: "router", Status: "online", CPU: 60,
	}}, nil)
	if len(active) != 1 || active[0].Rule != "cpu_high" {
		t.Fatalf("expected cpu_high active after updated threshold=50, got %+v", active)
	}
}
