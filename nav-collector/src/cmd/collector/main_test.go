package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nav/collector/internal/metrics"

	"golang.org/x/crypto/ssh"
)

func TestEnsureSSHKeyGenerateReuseAndRejectCorrupt(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "nas_ed25519")

	pub1, created1, err := ensureSSHKey(keyPath)
	if err != nil {
		t.Fatalf("ensureSSHKey create failed: %v", err)
	}
	if !created1 || !strings.HasPrefix(pub1, "ssh-ed25519 ") {
		t.Fatalf("unexpected generated key: created=%v pub=%q", created1, pub1)
	}

	rawPriv, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read private key: %v", err)
	}
	if _, err := ssh.ParsePrivateKey(rawPriv); err != nil {
		t.Fatalf("generated private key must parse with x/crypto/ssh: %v", err)
	}
	rawPub, err := os.ReadFile(keyPath + ".pub")
	if err != nil || strings.TrimSpace(string(rawPub)) != pub1 {
		t.Fatalf("unexpected .pub content: err=%v raw=%q", err, string(rawPub))
	}

	// 二次调用复用同一把密钥，不覆盖
	pub2, created2, err := ensureSSHKey(keyPath)
	if err != nil || created2 || pub2 != pub1 {
		t.Fatalf("expected reuse of existing key: created=%v err=%v pub2=%q", created2, err, pub2)
	}

	// 非 OpenSSH 格式（如旧版 dropbearkey 二进制私钥）返回明确报错
	badPath := filepath.Join(dir, "dropbear_key")
	if err := os.WriteFile(badPath, []byte("not-an-openssh-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ensureSSHKey(badPath); err == nil {
		t.Fatalf("expected error for invalid non-OpenSSH private key")
	}
}

func TestWriteStatusFileAndSummarizeSnapshot(t *testing.T) {
	snap := &metrics.Snapshot{
		TS:     1798000000000,
		Source: "router",
		WanIPs: []string{"113.88.10.2", "240e:3b0:1234::1"},
		Devices: []metrics.DeviceSample{
			{ID: "router", Name: "主路由", Kind: "router", Status: "online", CPU: 12.5, Mem: 44.0, Temp: 56.2, Traffic: &metrics.TrafficInfo{Iface: "pppoe-wan"}},
			{ID: "openclash", Name: "OpenClash", Kind: "service", Status: "online"},
		},
		Services: []metrics.ServiceStatus{
			{Name: "a", Status: "online"},
			{Name: "b", Status: "slow"},
			{Name: "c", Status: "offline"},
		},
		Alerts: []metrics.Alert{{ID: "a1"}},
	}

	iface, wanMasked, devs, svcs, alertsCnt := summarizeSnapshot(snap, "router")
	if iface != "pppoe-wan" {
		t.Fatalf("expected traffic_iface=pppoe-wan, got %q", iface)
	}
	if len(wanMasked) != 2 || wanMasked[0] != "113.88.*.*" || wanMasked[1] != "240e:3b0:*:*" {
		t.Fatalf("expected masked WAN IPs, got %v", wanMasked)
	}
	if len(devs) != 2 || svcs.Total != 3 || svcs.Online != 1 || svcs.Slow != 1 || svcs.Offline != 1 || alertsCnt != 1 {
		t.Fatalf("unexpected summaries: devs=%+v svcs=%+v alerts=%d", devs, svcs, alertsCnt)
	}

	statusPath := filepath.Join(t.TempDir(), "run", "status.json")
	st := RuntimeStatus{
		Version:      "0.3.0-1",
		PID:          42,
		TrafficIface: iface,
		WanIPsMasked: wanMasked,
		Devices:      devs,
		Services:     svcs,
		AlertsCount:  alertsCnt,
	}
	if err := writeStatusFile(statusPath, st); err != nil {
		t.Fatalf("writeStatusFile failed: %v", err)
	}
	raw, err := os.ReadFile(statusPath)
	if err != nil {
		t.Fatalf("read status.json: %v", err)
	}
	if strings.Contains(string(raw), "113.88.10.2") || strings.Contains(string(raw), "1234::1") {
		t.Fatalf("status.json must not contain unmasked public IPs: %s", string(raw))
	}
	var decoded RuntimeStatus
	if err := json.Unmarshal(raw, &decoded); err != nil || decoded.TrafficIface != "pppoe-wan" {
		t.Fatalf("decode status.json failed: err=%v decoded=%+v", err, decoded)
	}
}
