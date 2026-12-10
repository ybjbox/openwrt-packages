/* 数据模型：与云端 /api/ingest 契约一致 */
package metrics

type DiskInfo struct {
	Mount   string  `json:"mount"`
	UsedPct float64 `json:"used_pct"`
	TotalGB float64 `json:"total_gb"`
}

type TrafficInfo struct {
	Iface   string  `json:"iface,omitempty"`
	RxBps   float64 `json:"rx_bps"`
	TxBps   float64 `json:"tx_bps"`
	RxTotal uint64  `json:"rx_total,omitempty"`
	TxTotal uint64  `json:"tx_total,omitempty"`
}

type DeviceSample struct {
	ID      string     `json:"id"`
	Name    string     `json:"name"`
	Kind    string     `json:"kind"` // router | nas | service | other
	Status  string     `json:"status"` // online | offline | degraded
	CPU     float64    `json:"cpu,omitempty"`
	Mem     float64    `json:"mem,omitempty"`
	Load1   float64    `json:"load1,omitempty"`
	Temp    float64    `json:"temp,omitempty"`
	UptimeS float64    `json:"uptime_s,omitempty"`
	Version      string       `json:"version,omitempty"`        // 固件/核心版本
	Connections  int          `json:"connections,omitempty"`    // conntrack / Clash 连接数
	Internet     *bool        `json:"internet,omitempty"`       // 路由器 WAN 连通性（nil = 未知）
	Clients      int          `json:"clients,omitempty"`        // 路由器在线终端数
	WanUptimeS   float64      `json:"wan_uptime_s,omitempty"`   // WAN 口真实在线时长（秒）
	NetLatencyMs float64      `json:"net_latency_ms,omitempty"` // 宽带质量延迟（ms）
	NetLossPct   *float64     `json:"net_loss_pct,omitempty"`   // 宽带质量丢包率（0-100%）
	ProxyNode    string       `json:"proxy_node,omitempty"`     // OpenClash 当前选中节点/智能组
	ProxyDelayMs int          `json:"proxy_delay_ms,omitempty"` // OpenClash 节点延迟（ms）
	ProxyMode    string       `json:"proxy_mode,omitempty"`     // OpenClash 运行模式（rule/global/direct）
	ProxyRules   int          `json:"proxy_rules,omitempty"`    // OpenClash 规则条数
	Disks        []DiskInfo   `json:"disks,omitempty"`
	Traffic      *TrafficInfo `json:"traffic,omitempty"`
	Spark        []float64    `json:"spark,omitempty"`
}

type ServiceStatus struct {
	Name       string `json:"name"`
	Status     string `json:"status"` // online | offline | slow
	LatencyMs  int64  `json:"latency_ms,omitempty"`
	Fails      int    `json:"fails,omitempty"`
	CheckType  string `json:"check_type,omitempty"`  // tcp | http
	StatusCode int    `json:"status_code,omitempty"` // HTTP/HTTPS 状态码
	CertDays   *int   `json:"cert_days,omitempty"`   // HTTPS 证书剩余天数
}

type Alert struct {
	ID       string `json:"id"`
	Device   string `json:"device"`
	Rule     string `json:"rule"`
	Severity string `json:"severity"` // warn | critical
	Message  string `json:"message"`
	FirstSeen int64 `json:"first_seen"` // unix ms
	LastSeen  int64 `json:"last_seen"`
}

type LogPayload struct {
	OpenWrt   []string `json:"openwrt,omitempty"`
	OpenClash []string `json:"openclash,omitempty"`
	NAS       []string `json:"nas,omitempty"`
}

type Snapshot struct {
	TS               int64           `json:"ts"` // unix ms
	Source           string          `json:"source,omitempty"` // 采集器实例标识（router/nas/…）
	Devices          []DeviceSample  `json:"devices"`
	Services         []ServiceStatus `json:"services"`
	Alerts           []Alert         `json:"alerts"`
	ResolvedAlertIDs []string        `json:"resolved_alert_ids,omitempty"`
	Logs             *LogPayload     `json:"logs,omitempty"`
	WanIPs           []string        `json:"wan_ips,omitempty"`
}
