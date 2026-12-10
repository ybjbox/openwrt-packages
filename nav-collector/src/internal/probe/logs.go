/* OpenWrt 系统日志（logread）与 OpenClash 运行日志采集与本地脱敏 */
package probe

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"

	"nav/collector/internal/metrics"
)

const (
	maxLogLines    = 150
	maxLineRunes   = 400
	tailReadBytes  = 64 * 1024
)

var (
	reSensitiveKV  = regexp.MustCompile(`(?i)(password|passwd|pwd|secret|token|key|auth)=([^\s&"']+)`)
	reBearerToken  = regexp.MustCompile(`(?i)(Bearer\s+)[A-Za-z0-9._\-]+`)
	reSubURL       = regexp.MustCompile(`(?i)https?://[^\s"'<>]+?\?(?:[^\s"'<>]*?(?:token|key|auth|sub|password)=)[^\s"'<>]+`)
	openclashPaths = []string{
		"/tmp/openclash.log",
		"/var/log/openclash.log",
		"/etc/openclash/openclash.log",
	}
)

func sanitizeLine(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\r", ""))
	if s == "" {
		return ""
	}
	s = reSensitiveKV.ReplaceAllString(s, "$1=***")
	s = reBearerToken.ReplaceAllString(s, "$1***")
	s = reSubURL.ReplaceAllString(s, "[已脱敏URL]")
	runes := []rune(s)
	if len(runes) > maxLineRunes {
		s = string(runes[:maxLineRunes])
	}
	return s
}

func cleanLines(raw string, limit int) []string {
	rawLines := strings.Split(raw, "\n")
	if len(rawLines) > limit*2 {
		rawLines = rawLines[len(rawLines)-limit*2:]
	}
	out := make([]string, 0, limit)
	for _, l := range rawLines {
		if cleaned := sanitizeLine(l); cleaned != "" {
			out = append(out, cleaned)
		}
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

func readTailFile(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err == nil && info.Size() > tailReadBytes {
		_, _ = f.Seek(-tailReadBytes, io.SeekEnd)
	}
	buf, err := io.ReadAll(io.LimitReader(f, tailReadBytes))
	if err != nil {
		return ""
	}
	return string(buf)
}

func readOpenWrtLogs() []string {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if path, err := exec.LookPath("logread"); err == nil {
		cmd := exec.CommandContext(ctx, path, "-l", "150")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := cmd.Run(); err == nil && out.Len() > 0 {
			return cleanLines(out.String(), maxLogLines)
		}
	}
	for _, p := range []string{"/var/log/messages", "/tmp/syslog"} {
		if s := readTailFile(p); s != "" {
			return cleanLines(s, maxLogLines)
		}
	}
	return nil
}

func readOpenClashLogs() []string {
	for _, p := range openclashPaths {
		if s := readTailFile(p); s != "" {
			return cleanLines(s, maxLogLines)
		}
	}
	return nil
}

// CollectRouterLogs 采集路由器与 OpenClash 最近日志并本地脱敏；无日志时返回 nil。
func CollectRouterLogs() *metrics.LogPayload {
	ow := readOpenWrtLogs()
	oc := readOpenClashLogs()
	if len(ow) == 0 && len(oc) == 0 {
		return nil
	}
	return &metrics.LogPayload{
		OpenWrt:   ow,
		OpenClash: oc,
	}
}

// LogGate 对日志采集与上报执行周期节流和内容哈希去重，避免高频率上报时重复抓取与传输相同日志。
type LogGate struct {
	minInterval   time.Duration
	forceResend   time.Duration
	now           func() time.Time
	mu            sync.Mutex
	lastCollectAt time.Time
	lastSentAt    time.Time
	lastHash      [32]byte
	hasSent       bool
}

func NewLogGate(minInterval, forceResend time.Duration) *LogGate {
	if minInterval <= 0 {
		minInterval = 2 * time.Minute
	}
	if forceResend <= 0 {
		forceResend = 10 * time.Minute
	}
	return &LogGate{
		minInterval: minInterval,
		forceResend: forceResend,
		now:         time.Now,
	}
}

// ShouldCollect 判断本轮是否需要采集系统日志。
func (g *LogGate) ShouldCollect(force bool) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if force || g.lastCollectAt.IsZero() {
		return true
	}
	return g.now().Sub(g.lastCollectAt) >= g.minInterval
}

// MarkCollected 记录一次日志采集触发时间。
func (g *LogGate) MarkCollected() {
	g.mu.Lock()
	g.lastCollectAt = g.now()
	g.mu.Unlock()
}

// FilterChanged 若日志与上次已上报内容相同且未到保活重发周期，返回 nil 以跳过重复传输。
func (g *LogGate) FilterChanged(p *metrics.LogPayload, force bool) *metrics.LogPayload {
	if p == nil || (len(p.OpenWrt) == 0 && len(p.OpenClash) == 0 && len(p.NAS) == 0) {
		return nil
	}
	sum := hashLogPayload(p)
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	if !force && g.hasSent && sum == g.lastHash && now.Sub(g.lastSentAt) < g.forceResend {
		return nil
	}
	g.lastHash = sum
	g.lastSentAt = now
	g.hasSent = true
	return p
}

func hashLogPayload(p *metrics.LogPayload) [32]byte {
	h := sha256.New()
	writeLines := func(tag string, lines []string) {
		h.Write([]byte(tag))
		h.Write([]byte{0})
		for _, l := range lines {
			h.Write([]byte(l))
			h.Write([]byte{'\n'})
		}
	}
	writeLines("ow", p.OpenWrt)
	writeLines("oc", p.OpenClash)
	writeLines("nas", p.NAS)
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}
