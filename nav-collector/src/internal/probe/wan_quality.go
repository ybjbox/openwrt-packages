/* 宽带质量探针：周期性轻量级 Ping 测量延迟（ms）与丢包率（%），后台异步缓存不阻塞 15s 主采集循环 */
package probe

import (
	"context"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	wanQualityTTL       = 60 * time.Second
	wanQualityFailRetry = 20 * time.Second
	wanQualityTimeout   = 6 * time.Second
)

var (
	rePingLoss = regexp.MustCompile(`(\d+(?:\.\d+)?)%\s+packet\s+loss`)
	rePingRTT  = regexp.MustCompile(`=\s*[\d.]+/([\d.]+)/[\d.]+`)
)

type WanQualityProbe struct {
	targets    []string
	ttl        time.Duration
	now        func() time.Time
	mu         sync.Mutex
	avgMs      float64
	lossPct    *float64
	updatedAt  time.Time
	attemptAt  time.Time
	refreshing bool
}

func NewWanQuality() *WanQualityProbe {
	targets := []string{"223.5.5.5", "119.29.29.29"}
	if custom := strings.TrimSpace(os.Getenv("NAV_PING_TARGET")); custom != "" {
		targets = []string{custom, "223.5.5.5"}
	}
	return &WanQualityProbe{
		targets: targets,
		ttl:     wanQualityTTL,
		now:     time.Now,
	}
}

// Collect 非阻塞返回最近一次宽带质量缓存，过期时后台单飞刷新
func (p *WanQualityProbe) Collect() (float64, *float64) {
	return p.collect(false)
}

// CollectSync 同步采集一次宽带质量（供 --once 使用）
func (p *WanQualityProbe) CollectSync() (float64, *float64) {
	return p.collect(true)
}

func (p *WanQualityProbe) collect(syncRun bool) (float64, *float64) {
	p.mu.Lock()
	now := p.now()
	stale := p.updatedAt.IsZero() || now.Sub(p.updatedAt) >= p.ttl
	canRetry := p.attemptAt.IsZero() || now.Sub(p.attemptAt) >= wanQualityFailRetry
	shouldRun := (stale && canRetry) || (syncRun && p.updatedAt.IsZero())
	alreadyRunning := p.refreshing
	if shouldRun && !alreadyRunning {
		p.refreshing = true
		p.attemptAt = now
	}
	p.mu.Unlock()

	if shouldRun && !alreadyRunning {
		if syncRun {
			p.refresh()
		} else {
			go p.refresh()
		}
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	if p.lossPct == nil {
		return 0, nil
	}
	loss := *p.lossPct
	return p.avgMs, &loss
}

func (p *WanQualityProbe) refresh() {
	defer func() {
		p.mu.Lock()
		p.refreshing = false
		p.mu.Unlock()
	}()

	var bestAvg, bestLoss float64
	var gotAny bool
	for _, host := range p.targets {
		ctx, cancel := context.WithTimeout(context.Background(), wanQualityTimeout)
		out, err := exec.CommandContext(ctx, "ping", "-c", "4", "-W", "1", "-q", host).CombinedOutput()
		cancel()
		avg, loss, ok := parsePingOutput(string(out))
		if !ok && err != nil {
			continue
		}
		if ok {
			bestAvg, bestLoss, gotAny = avg, loss, true
			if loss < 100 {
				break
			}
		}
	}
	if !gotAny {
		return
	}

	p.mu.Lock()
	p.avgMs = bestAvg
	loss := bestLoss
	p.lossPct = &loss
	p.updatedAt = p.now()
	p.mu.Unlock()
}

// parsePingOutput 兼容 BusyBox (`round-trip min/avg/max = ...`) 与 iputils (`rtt min/avg/max/mdev = ...`) 输出
func parsePingOutput(raw string) (avgMs float64, lossPct float64, ok bool) {
	lm := rePingLoss.FindStringSubmatch(raw)
	if len(lm) < 2 {
		return 0, 0, false
	}
	loss, err := strconv.ParseFloat(lm[1], 64)
	if err != nil {
		return 0, 0, false
	}
	rm := rePingRTT.FindStringSubmatch(raw)
	if len(rm) >= 2 {
		if avg, rerr := strconv.ParseFloat(rm[1], 64); rerr == nil {
			return avg, loss, true
		}
	}
	// 100% 丢包时 ping 通常不打印 RTT 统计行，仍属于有效测量结果
	return 0, loss, true
}
