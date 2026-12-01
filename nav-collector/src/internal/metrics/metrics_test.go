package metrics

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSnapshotWanIPsSerialization(t *testing.T) {
	// 1. 携带 wan_ips 时正确序列化
	withIPs := Snapshot{
		TS:       1796000000000,
		Source:   "router",
		Devices:  []DeviceSample{},
		Services: []ServiceStatus{{Name: "Alist", Status: "online", LatencyMs: 12}},
		Alerts:   []Alert{},
		WanIPs:   []string{"113.88.10.2", "240e:3b0:1234::1"},
	}
	raw, err := json.Marshal(withIPs)
	if err != nil {
		t.Fatalf("Marshal failed: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("Unmarshal failed: %v", err)
	}
	ips, ok := decoded["wan_ips"].([]any)
	if !ok || len(ips) != 2 || ips[0] != "113.88.10.2" || ips[1] != "240e:3b0:1234::1" {
		t.Fatalf("unexpected wan_ips JSON: %s", string(raw))
	}

	// 2. 未获取到时省略 wan_ips 字段，保持向后兼容
	withoutIPs := Snapshot{
		TS:       1796000000000,
		Source:   "nas",
		Devices:  []DeviceSample{},
		Services: []ServiceStatus{},
		Alerts:   []Alert{},
	}
	rawEmpty, err := json.Marshal(withoutIPs)
	if err != nil {
		t.Fatalf("Marshal empty failed: %v", err)
	}
	if strings.Contains(string(rawEmpty), `"wan_ips"`) {
		t.Fatalf("expected wan_ips omitted when empty, got: %s", string(rawEmpty))
	}
}
