package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReportWanIPsDefaultAndExplicitDisable(t *testing.T) {
	dir := t.TempDir()

	// 1. 未写 report_wan_ips 时默认开启
	omittedPath := filepath.Join(dir, "omitted.yaml")
	if err := os.WriteFile(omittedPath, []byte("push:\n  url: https://nav.403333.xyz/api/ingest\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(omittedPath)
	if err != nil {
		t.Fatalf("Load omitted: %v", err)
	}
	if !cfg.Push.WanIPsEnabled() {
		t.Fatalf("expected WanIPsEnabled() true by default")
	}
	if cfg.Push.Interval != 15*time.Second {
		t.Fatalf("expected default Push.Interval=15s, got %v", cfg.Push.Interval)
	}

	// 2. 显式设为 false 时关闭
	disabledPath := filepath.Join(dir, "disabled.yaml")
	if err := os.WriteFile(disabledPath, []byte("push:\n  url: https://nav.403333.xyz/api/ingest\n  report_wan_ips: false\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg2, err := Load(disabledPath)
	if err != nil {
		t.Fatalf("Load disabled: %v", err)
	}
	if cfg2.Push.WanIPsEnabled() {
		t.Fatalf("expected WanIPsEnabled() false when report_wan_ips: false")
	}
}

func TestWanQualityDefaultOffAndLegacyUIIgnored(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "legacy.yaml")
	content := `push:
  url: https://nav.403333.xyz/api/ingest
self:
  id: router
  traffic_iface: auto
ui:
  listen: ":12900"
  username: admin
  password: secret
`
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(p)
	if err != nil {
		t.Fatalf("expected legacy yaml with ui section to load cleanly: %v", err)
	}
	if cfg.Self.WanQuality {
		t.Fatalf("expected self.wan_quality false by default")
	}
	if cfg.Self.TrafficIface != "auto" {
		t.Fatalf("expected traffic_iface=auto, got %q", cfg.Self.TrafficIface)
	}
}
