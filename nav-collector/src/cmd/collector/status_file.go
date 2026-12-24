/* 运行时脱敏状态快照：原子写入 /var/run/nav/status.json，供 LuCI rpcd 读取展示 */
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"nav/collector/internal/metrics"
	"nav/collector/internal/probe"
	"nav/collector/internal/push"
)

type RemoteInfo struct {
	ConfigVersion float64 `json:"config_version"`
	Checks        int     `json:"checks"`
	LastFetchOK   bool    `json:"last_fetch_ok"`
	LastFetchAt   int64   `json:"last_fetch_at,omitempty"`
	LastError     string  `json:"last_error,omitempty"`
}

type DeviceStatusSummary struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	Kind   string  `json:"kind"`
	Status string  `json:"status"`
	Iface  string  `json:"iface,omitempty"`
	CPU    float64 `json:"cpu,omitempty"`
	Mem    float64 `json:"mem,omitempty"`
	Temp   float64 `json:"temp,omitempty"`
}

type ServiceSummary struct {
	Total   int `json:"total"`
	Online  int `json:"online"`
	Slow    int `json:"slow"`
	Offline int `json:"offline"`
}

type RuntimeStatus struct {
	Version      string                `json:"version"`
	PID          int                   `json:"pid"`
	StartedAt    int64                 `json:"started_at"`
	UpdatedAt    int64                 `json:"updated_at"`
	UptimeMs     int64                 `json:"uptime_ms"`
	Source       string                `json:"source"`
	IntervalSec  int                   `json:"interval_sec"`
	PushURL      string                `json:"push_url"`
	AuthMode     string                `json:"auth_mode"`
	TrafficIface string                `json:"traffic_iface,omitempty"`
	WanIPsMasked []string              `json:"wan_ips_masked,omitempty"`
	Push         push.StatusSnapshot   `json:"push"`
	Remote       RemoteInfo            `json:"remote"`
	Devices      []DeviceStatusSummary `json:"devices,omitempty"`
	Services     ServiceSummary        `json:"services"`
	AlertsCount  int                   `json:"alerts_count"`
}

type TestOnceResult struct {
	OK            bool                  `json:"ok"`
	ElapsedMs     int64                 `json:"elapsed_ms"`
	Version       string                `json:"version"`
	PushOK        bool                  `json:"push_ok"`
	PushError     string                `json:"push_error,omitempty"`
	ConfigVersion float64               `json:"config_version,omitempty"`
	TrafficIface  string                `json:"traffic_iface,omitempty"`
	WanIPsMasked  []string              `json:"wan_ips_masked,omitempty"`
	Devices       []DeviceStatusSummary `json:"devices"`
	Services      ServiceSummary        `json:"services"`
	AlertsCount   int                   `json:"alerts_count"`
}

func summarizeSnapshot(snap *metrics.Snapshot, selfID string) (trafficIface string, wanMasked []string, devs []DeviceStatusSummary, svcs ServiceSummary, alertsCnt int) {
	if snap == nil {
		return "", nil, nil, ServiceSummary{}, 0
	}
	if len(snap.WanIPs) > 0 {
		wanMasked = make([]string, 0, len(snap.WanIPs))
		for _, ip := range snap.WanIPs {
			wanMasked = append(wanMasked, probe.MaskIP(ip))
		}
	}
	devs = make([]DeviceStatusSummary, 0, len(snap.Devices))
	for _, d := range snap.Devices {
		iface := ""
		if d.Traffic != nil {
			iface = d.Traffic.Iface
		}
		if d.ID == selfID && iface != "" {
			trafficIface = iface
		}
		devs = append(devs, DeviceStatusSummary{
			ID:     d.ID,
			Name:   d.Name,
			Kind:   d.Kind,
			Status: d.Status,
			Iface:  iface,
			CPU:    d.CPU,
			Mem:    d.Mem,
			Temp:   d.Temp,
		})
	}
	svcs.Total = len(snap.Services)
	for _, s := range snap.Services {
		switch s.Status {
		case "online":
			svcs.Online++
		case "slow":
			svcs.Slow++
		default:
			svcs.Offline++
		}
	}
	alertsCnt = len(snap.Alerts)
	return trafficIface, wanMasked, devs, svcs, alertsCnt
}

func writeStatusFile(path string, st RuntimeStatus) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
