/* NAV 采集器：路由器本机指标 + 设备探针（OpenClash / NAS SSH）+ 服务探活 + 告警 + 云端推送
 *
 * 部署形态：OpenWrt 路由器插件，仅出站 HTTPS（零监听端口），运行状态原子写入 status.json 供 LuCI 展示。
 */
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"nav/collector/internal/alert"
	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
	"nav/collector/internal/notify"
	"nav/collector/internal/probe"
	"nav/collector/internal/push"
	"nav/collector/internal/version"
)

// 云端下发的动态配置（探活目标 + 阈值）
type remoteConfig struct {
	ConfigVersion float64 `json:"config_version"`
	Checks        []struct {
		Name         string `json:"name"`
		Type         string `json:"type"`
		Host         string `json:"host"`
		Port         int    `json:"port"`
		URL          string `json:"url"`
		ExpectStatus int    `json:"expect_status"`
	} `json:"checks"`
	Thresholds *struct {
		CPU  float64 `json:"cpu"`
		Mem  float64 `json:"mem"`
		Disk float64 `json:"disk"`
		Temp float64 `json:"temp"`
		Conn float64 `json:"conn"`
	} `json:"thresholds"`
}

func main() {
	cfgPath := flag.String("config", "/var/run/nav/config.yaml", "配置文件路径")
	statusPath := flag.String("status-file", os.Getenv("NAV_STATUS_FILE"), "运行时脱敏状态文件路径（供 LuCI 读取）")
	once := flag.Bool("once", false, "只采集一轮并打印完整快照 JSON（CLI 验证用）")
	testMode := flag.Bool("test", false, "执行一轮采集与推送并输出脱敏诊断摘要 JSON（供 LuCI 一键测试用）")
	keygenPath := flag.String("keygen", "", "生成或读取指定路径的 OpenSSH Ed25519 密钥对并输出公钥")
	flag.Parse()

	if strings.TrimSpace(*keygenPath) != "" {
		pubLine, _, err := ensureSSHKey(*keygenPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "nav keygen: %v\n", err)
			os.Exit(1)
		}
		fmt.Println(pubLine)
		return
	}

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatalf("配置加载失败: %v", err)
	}

	startedAt := time.Now()
	engine := alert.NewEngine(cfg)
	notifier := notify.New(&cfg.Alerts)
	pusher := push.New(cfg.Push)
	checker := probe.NewChecker(60 * time.Second)

	// 远程动态配置缓存（复用 http.Client，并发防重入）
	remoteClient := &http.Client{Timeout: 10 * time.Second}
	var remoteMu sync.Mutex
	var remote remoteConfig
	var remoteInfo RemoteInfo
	var remoteRefreshing atomic.Bool

	var lastSnapMu sync.Mutex
	var lastSnap *metrics.Snapshot

	setRemoteInfo := func(info RemoteInfo) {
		remoteMu.Lock()
		remoteInfo = info
		remoteMu.Unlock()
	}

	getRemoteInfo := func() RemoteInfo {
		remoteMu.Lock()
		defer remoteMu.Unlock()
		return remoteInfo
	}

	flushStatus := func(snap *metrics.Snapshot) {
		if strings.TrimSpace(*statusPath) == "" {
			return
		}
		if snap != nil {
			lastSnapMu.Lock()
			lastSnap = snap
			lastSnapMu.Unlock()
		} else {
			lastSnapMu.Lock()
			snap = lastSnap
			lastSnapMu.Unlock()
		}
		trafficIface, wanMasked, devs, svcs, activeAlerts := summarizeSnapshot(snap, cfg.Self.ID)
		if trafficIface == "" {
			trafficIface = cfg.Self.TrafficIface
		}
		now := time.Now()
		source := cfg.Push.Source
		if source == "" {
			source = cfg.Self.ID
		}
		st := RuntimeStatus{
			Version:      version.Version,
			PID:          os.Getpid(),
			StartedAt:    startedAt.UnixMilli(),
			UpdatedAt:    now.UnixMilli(),
			UptimeMs:     now.Sub(startedAt).Milliseconds(),
			Source:       source,
			IntervalSec:  int(cfg.Push.Interval.Seconds()),
			PushURL:      cfg.Push.URL,
			AuthMode:     pusher.AuthMode(),
			TrafficIface: trafficIface,
			WanIPsMasked: wanMasked,
			Push:         pusher.Status.Snapshot(version.Version),
			Remote:       getRemoteInfo(),
			Devices:      devs,
			Services:     svcs,
			AlertsCount:  len(activeAlerts),
			Alerts:       activeAlerts,
		}
		if err := writeStatusFile(*statusPath, st); err != nil {
			log.Printf("status-file: 写入失败: %v", err)
		}
	}

	refreshRemote := func() {
		if cfg.Push.URL == "" || pusher.AuthMode() == "none" {
			return
		}
		if !remoteRefreshing.CompareAndSwap(false, true) {
			return
		}
		defer remoteRefreshing.Store(false)

		base, err := url.Parse(cfg.Push.URL)
		if err != nil {
			return
		}
		base.Path = "/api/collector-config"
		for attempt := 0; attempt < 2; attempt++ {
			auth, err := pusher.AuthHeader()
			if err != nil {
				setRemoteInfo(RemoteInfo{LastFetchOK: false, LastError: err.Error(), LastFetchAt: time.Now().UnixMilli()})
				log.Printf("remote-config: 认证失败: %v", err)
				return
			}
			req, err := http.NewRequest(http.MethodGet, base.String(), nil)
			if err != nil {
				return
			}
			req.Header.Set("authorization", auth)
			resp, err := remoteClient.Do(req)
			if err != nil {
				setRemoteInfo(RemoteInfo{LastFetchOK: false, LastError: err.Error(), LastFetchAt: time.Now().UnixMilli()})
				log.Printf("remote-config: 拉取失败: %v", err)
				return
			}
			if resp.StatusCode == 401 && attempt == 0 && pusher.AuthMode() == "account" {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
				resp.Body.Close()
				pusher.InvalidateToken()
				continue
			}
			if resp.StatusCode == 200 {
				var rc remoteConfig
				if err := json.NewDecoder(resp.Body).Decode(&rc); err == nil {
					remoteMu.Lock()
					changed := !remoteInfo.LastFetchOK || rc.ConfigVersion != remote.ConfigVersion || len(rc.Checks) != len(remote.Checks)
					remote = rc
					remoteMu.Unlock()
					if rc.Thresholds != nil {
						// 并发安全更新告警引擎阈值（仅覆盖有效正值）
						nt := engine.Thresholds()
						if rc.Thresholds.CPU > 0 {
							nt.CPU = rc.Thresholds.CPU
						}
						if rc.Thresholds.Mem > 0 {
							nt.Mem = rc.Thresholds.Mem
						}
						if rc.Thresholds.Disk > 0 {
							nt.Disk = rc.Thresholds.Disk
						}
						if rc.Thresholds.Temp > 0 {
							nt.Temp = rc.Thresholds.Temp
						}
						if rc.Thresholds.Conn > 0 {
							nt.Conn = rc.Thresholds.Conn
						}
						engine.SetThresholds(nt)
					}
					setRemoteInfo(RemoteInfo{
						ConfigVersion: rc.ConfigVersion,
						Checks:        len(rc.Checks),
						LastFetchOK:   true,
						LastFetchAt:   time.Now().UnixMilli(),
					})
					if changed {
						log.Printf("remote-config: 已同步 (v%.0f, %d 个探活目标)", rc.ConfigVersion, len(rc.Checks))
					}
				}
			} else if resp.StatusCode >= 300 {
				setRemoteInfo(RemoteInfo{
					LastFetchOK: false,
					LastError:   fmt.Sprintf("HTTP %d", resp.StatusCode),
					LastFetchAt: time.Now().UnixMilli(),
				})
			}
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			return
		}
	}

	// 本机探针（插件模式即路由器自身；fwx=true 时用本地 ubus 增强）
	var local *probe.LocalProbe
	var fwx *probe.FwxLocalProbe
	if cfg.Self.ID != "" && cfg.Self.HostProc != "" {
		local = probe.NewLocal(cfg.Self)
		if cfg.Self.Fwx {
			fwx = probe.NewFwxLocal()
		}
	}

	// 设备探针（SSH/Ping/ubus/OpenClash）
	type deviceProbe struct {
		cfg   config.DeviceConfig
		ssh   *probe.SSHProbe
		ping  *probe.PingProbe
		ubus  *probe.UbusProbe
		clash *probe.ClashProbe
	}
	devices := make([]deviceProbe, 0, len(cfg.Devices))
	for _, d := range cfg.Devices {
		dp := deviceProbe{cfg: d}
		switch d.Type {
		case "ssh":
			dp.ssh = probe.NewSSH(d)
		case "ping":
			dp.ping = probe.NewPing(d)
		case "ubus":
			dp.ubus = probe.NewUbus(d)
		case "openclash":
			dp.clash = probe.NewClash(d)
		}
		devices = append(devices, dp)
	}

	// 路由器本机出口公网 IP 探针（优先 ubus/WAN 口，缺失协议栈时绕过代理直连探测，5 分钟缓存）
	reportWan := cfg.Push.WanIPsEnabled()
	if v := os.Getenv("NAV_REPORT_WAN_IPS"); v != "" {
		if b, perr := strconv.ParseBool(v); perr == nil {
			reportWan = b
		}
	}
	var wanProbe *probe.WanIPProbe
	if reportWan {
		wanProbe = probe.NewWanIP(probe.WanIPOptions{
			WANIface: cfg.Self.TrafficIface,
			UseUbus:  cfg.Self.Fwx || cfg.Self.Kind == "router",
		})
	}

	// 宽带质量 Ping 探测默认关闭，避免周期性 fork ping 子进程；仅在显式开启时启用
	enableWanQuality := cfg.Self.WanQuality
	if v := os.Getenv("NAV_WAN_QUALITY"); v != "" {
		if b, perr := strconv.ParseBool(v); perr == nil {
			enableWanQuality = b
		}
	}
	var wanQuality *probe.WanQualityProbe
	if enableWanQuality && local != nil && (cfg.Self.Kind == "router" || cfg.Self.Fwx) {
		wanQuality = probe.NewWanQuality()
	}

	// 设备离线判定（连续失败）与日志采集节流/去重（2 分钟采一次，内容变化或每 10 分钟保活才随快照上传）
	offlineCount := map[string]int{}
	logGate := probe.NewLogGate(2*time.Minute, 10*time.Minute)

	collect := func(syncRun bool) *metrics.Snapshot {
		now := time.Now().UnixMilli()
		source := cfg.Push.Source
		if source == "" {
			source = cfg.Self.ID
		}
		collectLogs := logGate.ShouldCollect(syncRun)
		if collectLogs {
			logGate.MarkCollected()
		}
		snap := &metrics.Snapshot{TS: now, Source: source, Devices: []metrics.DeviceSample{}, Services: []metrics.ServiceStatus{}}
		if wanProbe != nil {
			if syncRun {
				snap.WanIPs = wanProbe.CollectSync()
			} else {
				snap.WanIPs = wanProbe.Collect()
			}
		}

		// 本机（插件模式：self 即路由器自身；fwx 增强 FanchmWrt 状态）
		if local != nil {
			selfSample := local.Collect()
			if fwx != nil {
				fwx.Enrich(selfSample)
			}
			if cfg.Self.Kind == "router" || cfg.Self.Fwx {
				probe.EnrichRouterExtra(selfSample)
			}
			if wanQuality != nil {
				var avgMs float64
				var lossPtr *float64
				if syncRun {
					avgMs, lossPtr = wanQuality.CollectSync()
				} else {
					avgMs, lossPtr = wanQuality.Collect()
				}
				if lossPtr != nil {
					selfSample.NetLatencyMs = avgMs
					selfSample.NetLossPct = lossPtr
				}
			}
			snap.Devices = append(snap.Devices, *selfSample)
			if collectLogs {
				snap.Logs = probe.CollectRouterLogs()
			}
		}

		// 设备（并行）
		var wg sync.WaitGroup
		var mu sync.Mutex
		for i := range devices {
			dp := &devices[i]
			wg.Add(1)
			go func() {
				defer wg.Done()
				var (
					s       *metrics.DeviceSample
					nasLogs []string
					err     error
				)
				switch {
				case dp.ssh != nil:
					s, err = dp.ssh.Collect()
					if err == nil && collectLogs && dp.cfg.Logs {
						nasLogs = dp.ssh.CollectLogs()
					}
				case dp.ping != nil:
					s, err = dp.ping.Collect()
				case dp.ubus != nil:
					s, err = dp.ubus.Collect()
				case dp.clash != nil:
					s, err = dp.clash.Collect()
				default:
					return
				}
				mu.Lock()
				defer mu.Unlock()
				if err != nil {
					offlineCount[dp.cfg.ID]++
					log.Printf("device %s: %v（连续失败 %d）", dp.cfg.ID, err, offlineCount[dp.cfg.ID])
					if s == nil {
						s = &metrics.DeviceSample{ID: dp.cfg.ID, Name: dp.cfg.Name, Kind: dp.cfg.Kind}
					}
					if offlineCount[dp.cfg.ID] >= cfg.Alerts.FailThreshold {
						s.Status = "offline"
					} else {
						s.Status = "degraded"
					}
				} else {
					offlineCount[dp.cfg.ID] = 0
				}
				if len(nasLogs) > 0 {
					if snap.Logs == nil {
						snap.Logs = &metrics.LogPayload{}
					}
					snap.Logs.NAS = nasLogs
				}
				snap.Devices = append(snap.Devices, *s)
			}()
		}
		wg.Wait()

		// 服务探活（云端下发目标；正常 60s 复检，异常/慢响应每轮复测，syncRun 时强制全量复测）
		runChecks := true
		if v := os.Getenv("NAV_CHECKS"); v != "" {
			if b, err := strconv.ParseBool(v); err == nil {
				runChecks = b
			}
		}
		remoteMu.Lock()
		checks := make([]probe.CheckTarget, 0, len(remote.Checks))
		for _, c := range remote.Checks {
			checks = append(checks, probe.CheckTarget{
				Name:         c.Name,
				Type:         c.Type,
				Host:         c.Host,
				Port:         c.Port,
				URL:          c.URL,
				ExpectStatus: c.ExpectStatus,
			})
		}
		remoteMu.Unlock()
		timeout := 5 * time.Second
		if runChecks {
			res := checker.Run(checks, timeout, syncRun)
			if res != nil {
				snap.Services = res
			}
		} else {
			snap.Services = []metrics.ServiceStatus{}
		}

		// 告警评估
		active, resolved, fresh := engine.Evaluate(snap.Devices, snap.Services)
		snap.Alerts = active
		ids := make([]string, 0, len(resolved))
		for _, a := range resolved {
			ids = append(ids, a.ID)
		}
		snap.ResolvedAlertIDs = ids
		for _, a := range fresh {
			notifier.Send(a, false)
		}
		for _, a := range resolved {
			notifier.Send(a, true)
		}
		if collectLogs {
			snap.Logs = logGate.FilterChanged(snap.Logs, syncRun)
		}
		return snap
	}

	if *testMode {
		t0 := time.Now()
		refreshRemote()
		snap := collect(true)
		ver, pushErr := pusher.SendNow(snap)
		flushStatus(snap)
		trafficIface, wanMasked, devs, svcs, activeAlerts := summarizeSnapshot(snap, cfg.Self.ID)
		res := TestOnceResult{
			OK:            pushErr == nil,
			ElapsedMs:     time.Since(t0).Milliseconds(),
			Version:       version.Version,
			PushOK:        pushErr == nil,
			ConfigVersion: ver,
			TrafficIface:  trafficIface,
			WanIPsMasked:  wanMasked,
			Devices:       devs,
			Services:      svcs,
			AlertsCount:   len(activeAlerts),
			Alerts:        activeAlerts,
		}
		if pushErr != nil {
			res.PushError = pushErr.Error()
		}
		out, _ := json.Marshal(res)
		fmt.Println(string(out))
		return
	}

	if *once {
		refreshRemote()
		snap := collect(true)
		out, _ := json.MarshalIndent(snap, "", "  ")
		fmt.Println(string(out))
		_, _ = pusher.SendNow(snap)
		flushStatus(snap)
		return
	}

	log.Printf("NAV 采集器 %s 启动：推送 %s（间隔 %s），设备 %d 个（纯出站模式，无本地监听端口）",
		version.Version, cfg.Push.URL, cfg.Push.Interval, len(devices))
	if wanProbe != nil {
		// 后台预热直连出口 IP 缓存，不阻塞主循环首轮采集
		wanProbe.Collect()
	}
	if wanQuality != nil {
		wanQuality.Collect()
	}
	refreshRemote()
	flushStatus(nil)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		t := time.NewTicker(10 * time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				refreshRemote()
				flushStatus(nil)
			}
		}
	}()

	t := time.NewTicker(cfg.Push.Interval)
	defer t.Stop()
	for {
		snap := collect(false)
		if ver := pusher.Send(snap); ver > 0 {
			remoteMu.Lock()
			curVer := remote.ConfigVersion
			remoteMu.Unlock()
			if ver != curVer {
				go func() {
					refreshRemote()
					flushStatus(nil)
				}()
			}
		}
		flushStatus(snap)
		select {
		case <-ctx.Done():
			log.Println("采集器退出")
			return
		case <-t.C:
		}
	}
}
