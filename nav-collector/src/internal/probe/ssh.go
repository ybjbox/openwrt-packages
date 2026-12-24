/* SSH 探针：读取 NAS/远端 Linux 的网卡流量、负载、内存、磁盘容量、CPU、运行时长与温度 */
package probe

import (
	"errors"
	"fmt"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"

	"golang.org/x/crypto/ssh"
)

const sshScript = `
cat /proc/net/dev
echo "---LOAD---"
cat /proc/loadavg
echo "---UP---"
cat /proc/uptime
echo "---STAT---"
head -1 /proc/stat
echo "---MEM---"
grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached):' /proc/meminfo 2>/dev/null
echo "---DISK---"
df -PB1 2>/dev/null | awk 'NR>1 && ($6 ~ /^\/vol[0-9]+$/ || $6 == "/") {print $6, $2, $3, $4}'
echo "---TEMP---"
cat /sys/class/thermal/thermal_zone*/temp /sys/class/hwmon/hwmon*/temp*_input 2>/dev/null | awk '$1 > 0 && $1 < 150000' | sort -n | tail -1
`

// 只读抓取 NAS（Debian/fnOS）最近 150 行系统日志；若仅配置了指标受限账号则静默返回空
const sshLogScript = `
if command -v journalctl >/dev/null 2>&1; then
  journalctl -n 150 --no-pager -o short-iso 2>/dev/null || journalctl -n 150 --no-pager 2>/dev/null
elif [ -r /var/log/syslog ]; then
  tail -n 150 /var/log/syslog
elif [ -r /var/log/messages ]; then
  tail -n 150 /var/log/messages
else
  dmesg -T 2>/dev/null | tail -n 150 || dmesg 2>/dev/null | tail -n 150
fi
`

type SSHProbe struct {
	cfg     config.DeviceConfig
	mu      sync.Mutex
	conn    net.Conn
	client  *ssh.Client
	prevCPU *cpuStatX
	prevNet map[string]*netStatX
	prevAt  time.Time
	spark   []float64
}

type cpuStatX struct{ total, idle uint64 }
type netStatX struct{ rx, tx uint64 }

func NewSSH(cfg config.DeviceConfig) *SSHProbe {
	return &SSHProbe{cfg: cfg, prevNet: map[string]*netStatX{}}
}

func (p *SSHProbe) timeout() time.Duration {
	if p.cfg.Timeout > 0 {
		return p.cfg.Timeout
	}
	return 10 * time.Second
}

func (p *SSHProbe) resetConn() {
	if p.client != nil {
		_ = p.client.Close()
		p.client = nil
	}
	if p.conn != nil {
		_ = p.conn.Close()
		p.conn = nil
	}
}

func (p *SSHProbe) dial() (*ssh.Client, error) {
	timeout := p.timeout()
	if p.client != nil && p.conn != nil {
		kaTimeout := 3 * time.Second
		if timeout < kaTimeout {
			kaTimeout = timeout
		}
		_ = p.conn.SetDeadline(time.Now().Add(kaTimeout))
		_, _, err := p.client.SendRequest("keepalive@openssh.com", true, nil)
		if err == nil {
			_ = p.conn.SetDeadline(time.Time{})
			return p.client, nil
		}
		p.resetConn()
	}
	host := p.cfg.Host
	if _, _, err := net.SplitHostPort(host); err != nil {
		host = net.JoinHostPort(host, "22")
	}
	key, err := os.ReadFile(p.cfg.KeyFile)
	if err != nil {
		return nil, fmt.Errorf("读取私钥失败: %w", err)
	}
	signer, err := ssh.ParsePrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("解析私钥失败: %w", err)
	}
	cfgS := &ssh.ClientConfig{
		User:            p.cfg.User,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(signer)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), // 内网固定设备；如需严格校验可提供 known_hosts
		Timeout:         timeout,
	}
	rawConn, err := net.DialTimeout("tcp", host, timeout)
	if err != nil {
		return nil, err
	}
	_ = rawConn.SetDeadline(time.Now().Add(timeout))
	cc, chans, reqs, err := ssh.NewClientConn(rawConn, host, cfgS)
	if err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	_ = rawConn.SetDeadline(time.Time{})
	p.conn = rawConn
	p.client = ssh.NewClient(cc, chans, reqs)
	return p.client, nil
}

func (p *SSHProbe) execScript(script string, timeout time.Duration) ([]byte, error) {
	client, err := p.dial()
	if err != nil {
		return nil, err
	}
	if p.conn != nil {
		_ = p.conn.SetDeadline(time.Now().Add(timeout))
	}
	sess, err := client.NewSession()
	if err != nil {
		p.resetConn()
		return nil, err
	}
	defer sess.Close()
	out, err := sess.CombinedOutput(script)
	if err != nil {
		var exitErr *ssh.ExitError
		if !errors.As(err, &exitErr) {
			p.resetConn()
		} else if p.conn != nil {
			_ = p.conn.SetDeadline(time.Time{})
		}
		return nil, err
	}
	if p.conn != nil {
		_ = p.conn.SetDeadline(time.Time{})
	}
	return out, nil
}

// Collect 返回设备指标；status 由调用方依据错误判定
func (p *SSHProbe) Collect() (*metrics.DeviceSample, error) {
	p.mu.Lock()
	defer p.mu.Unlock()

	out, err := p.execScript(sshScript, p.timeout())
	if err != nil {
		return nil, fmt.Errorf("执行命令失败: %w", err)
	}
	return p.parseSampleOutput(string(out)), nil
}

func (p *SSHProbe) parseSampleOutput(raw string) *metrics.DeviceSample {
	s := &metrics.DeviceSample{
		ID:     p.cfg.ID,
		Name:   p.cfg.Name,
		Kind:   p.cfg.Kind,
		Status: "online",
	}
	section := ""
	trafficHandled := false
	var memLines []string
	volDisks := map[string]metrics.DiskInfo{}
	var rootDisk *metrics.DiskInfo

	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimRight(line, "\r")
		switch line {
		case "---LOAD---", "---UP---", "---STAT---", "---MEM---", "---DISK---", "---TEMP---":
			section = line
			continue
		}
		if strings.Contains(line, ":") && section == "" {
			if trafficHandled {
				continue
			}
			parts := strings.SplitN(line, ":", 2)
			iface := strings.TrimSpace(parts[0])
			fields := strings.Fields(parts[1])
			if len(fields) < 9 {
				continue
			}
			rx, _ := strconv.ParseUint(fields[0], 10, 64)
			tx, _ := strconv.ParseUint(fields[8], 10, 64)
			// WAN 口优先，否则取首个非回环网卡，每轮仅采样一次以维持 prevAt 精确
			isWan := p.cfg.WANIface != "" && iface == p.cfg.WANIface
			if isWan || (p.cfg.WANIface == "" && iface != "lo") {
				p.applyTraffic(s, iface, rx, tx)
				trafficHandled = true
			}
			continue
		}
		switch section {
		case "---LOAD---":
			if f := strings.Fields(line); len(f) > 0 {
				s.Load1, _ = strconv.ParseFloat(f[0], 64)
			}
		case "---UP---":
			if f := strings.Fields(line); len(f) > 0 {
				v, _ := strconv.ParseFloat(f[0], 64)
				s.UptimeS = v
			}
		case "---STAT---":
			if strings.HasPrefix(line, "cpu ") {
				if cs, perr := parseCPUStatX(line); perr == nil {
					if p.prevCPU != nil {
						dt := cs.total - p.prevCPU.total
						di := cs.idle - p.prevCPU.idle
						if dt > 0 {
							s.CPU = (1 - float64(di)/float64(dt)) * 100
						}
					}
					p.prevCPU = &cs
				}
			}
		case "---MEM---":
			if strings.TrimSpace(line) != "" {
				memLines = append(memLines, line)
			}
		case "---DISK---":
			f := strings.Fields(line)
			if len(f) < 4 {
				continue
			}
			mount := f[0]
			total, err1 := strconv.ParseUint(f[1], 10, 64)
			avail, err2 := strconv.ParseUint(f[3], 10, 64)
			if err1 != nil || err2 != nil || total == 0 {
				continue
			}
			usedPct := (1 - float64(avail)/float64(total)) * 100
			if usedPct < 0 {
				usedPct = 0
			} else if usedPct > 100 {
				usedPct = 100
			}
			di := metrics.DiskInfo{
				Mount:   mount,
				UsedPct: usedPct,
				TotalGB: float64(total) / 1024 / 1024 / 1024,
			}
			if mount == "/" {
				if rootDisk == nil {
					cp := di
					rootDisk = &cp
				}
			} else if strings.HasPrefix(mount, "/vol") {
				volDisks[mount] = di
			}
		case "---TEMP---":
			if v, perr := strconv.ParseFloat(strings.TrimSpace(line), 64); perr == nil && v > 0 {
				if v > 200 {
					v = v / 1000
				}
				if v > 0 && v < 150 {
					s.Temp = v
				}
			}
		}
	}

	if len(memLines) > 0 {
		if memPct, merr := parseMemInfoText(strings.Join(memLines, "\n")); merr == nil {
			s.Mem = memPct
		}
	}
	if len(volDisks) > 0 {
		mounts := make([]string, 0, len(volDisks))
		for m := range volDisks {
			mounts = append(mounts, m)
		}
		sort.Strings(mounts)
		for _, m := range mounts {
			s.Disks = append(s.Disks, volDisks[m])
		}
	} else if rootDisk != nil {
		s.Disks = append(s.Disks, *rootDisk)
	}
	return s
}

func parseMemInfoText(raw string) (float64, error) {
	var total, avail, free, buffers, cached float64
	var hasAvail bool
	parseVal := func(line string) float64 {
		f := strings.Fields(line)
		if len(f) < 2 {
			return 0
		}
		v, _ := strconv.ParseFloat(f[1], 64)
		return v
	}
	for _, line := range strings.Split(raw, "\n") {
		switch {
		case strings.HasPrefix(line, "MemTotal:"):
			total = parseVal(line)
		case strings.HasPrefix(line, "MemAvailable:"):
			avail = parseVal(line)
			hasAvail = true
		case strings.HasPrefix(line, "MemFree:"):
			free = parseVal(line)
		case strings.HasPrefix(line, "Buffers:"):
			buffers = parseVal(line)
		case strings.HasPrefix(line, "Cached:"):
			cached = parseVal(line)
		}
	}
	if total <= 0 {
		return 0, fmt.Errorf("meminfo 缺少 MemTotal")
	}
	if !hasAvail {
		avail = free + buffers + cached
	}
	pct := (total - avail) / total * 100
	if pct < 0 {
		return 0, nil
	}
	if pct > 100 {
		return 100, nil
	}
	return pct, nil
}

// CollectLogs 在开启独立日志开关时抓取 NAS 最近 150 行系统日志并做本地脱敏；失败不影响在线判定
func (p *SSHProbe) CollectLogs() []string {
	if !p.cfg.Logs {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	out, err := p.execScript(sshLogScript, p.timeout())
	if err != nil || len(out) == 0 {
		return nil
	}
	return cleanLines(string(out), maxLogLines)
}

func (p *SSHProbe) applyTraffic(s *metrics.DeviceSample, iface string, rx, tx uint64) {
	now := time.Now()
	prev, ok := p.prevNet[iface]
	prevAt := p.prevAt
	p.prevNet[iface] = &netStatX{rx: rx, tx: tx}
	p.prevAt = now
	if !ok || prevAt.IsZero() || !prevAt.Before(now) {
		return
	}
	dt := now.Sub(prevAt).Seconds()
	if rx < prev.rx || tx < prev.tx || dt < 0.5 {
		return
	}
	s.Traffic = &metrics.TrafficInfo{
		Iface:   iface,
		RxBps:   float64(rx-prev.rx) / dt,
		TxBps:   float64(tx-prev.tx) / dt,
		RxTotal: rx,
		TxTotal: tx,
	}
	p.spark = append(p.spark, s.Traffic.RxBps)
	if len(p.spark) > 48 {
		p.spark = p.spark[len(p.spark)-48:]
	}
	s.Spark = append([]float64(nil), p.spark...)
}

func parseCPUStatX(line string) (cpuStatX, error) {
	fields := strings.Fields(line)
	if len(fields) < 5 {
		return cpuStatX{}, fmt.Errorf("bad stat")
	}
	var total, idle uint64
	for i, f := range fields[1:] {
		v, err := strconv.ParseUint(f, 10, 64)
		if err != nil {
			continue
		}
		total += v
		if i == 3 || i == 4 { // idle + iowait
			idle += v
		}
	}
	return cpuStatX{total: total, idle: idle}, nil
}
