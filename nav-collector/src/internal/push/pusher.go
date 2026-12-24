/* 推送器：账号密码登录换取临时令牌 + 快照推送云端（指数退避重试 + 断网本地缓冲） */
package push

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"sync"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
)

const (
	maxBuffer       = 20              // 断网期间最多缓存 20 条（15s 周期 ≈ 5 分钟，匹配云端 300s 时钟窗口）
	maxBacklogAge   = 5 * time.Minute // 超过 5 分钟的陈旧积压快照丢弃，避免云端时钟夹断覆盖最新时间点
	maxFlushPerTick = 8               // 单轮最多先冲刷 8 条积压，避免长时间阻塞采集主循环
	flushDelay      = 50 * time.Millisecond
)

type queuedSnapshot struct {
	body       []byte
	enqueuedAt time.Time
}

type httpStatusError struct {
	status int
	msg    string
}

func (e *httpStatusError) Error() string { return e.msg }

type Pusher struct {
	cfg         config.PushConfig
	client      *http.Client
	buf         []queuedSnapshot // 待重发快照（JSON）
	Status      Status           // 连接状态（运行时状态文件与 LuCI 展示）
	now         func() time.Time
	nextRetryAt time.Time
	backoffStep int

	authMu   sync.Mutex
	token    string
	tokenExp time.Time
}

func New(cfg config.PushConfig) *Pusher {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return &Pusher{
		cfg:    cfg,
		client: &http.Client{Timeout: timeout},
		now:    time.Now,
	}
}

// AuthMode 返回当前云端认证方式：account | none
func (p *Pusher) AuthMode() string {
	if p.cfg.Username != "" && p.cfg.Password != "" {
		return "account"
	}
	return "none"
}

// InvalidateToken 清空缓存的云端会话令牌（遇到 401 时触发重新登录）
func (p *Pusher) InvalidateToken() {
	p.authMu.Lock()
	p.token = ""
	p.tokenExp = time.Time{}
	p.authMu.Unlock()
}

// AuthHeader 返回可用的 Authorization 请求头；账号密码模式会自动登录并缓存临时 JWT
func (p *Pusher) AuthHeader() (string, error) {
	if p.cfg.Username != "" && p.cfg.Password != "" {
		p.authMu.Lock()
		defer p.authMu.Unlock()
		if p.token != "" && p.now().Before(p.tokenExp.Add(-5*time.Minute)) {
			return "Bearer " + p.token, nil
		}
		if err := p.loginLocked(); err != nil {
			return "", err
		}
		return "Bearer " + p.token, nil
	}
	return "", fmt.Errorf("未配置云端推送账号密码")
}

func (p *Pusher) loginLocked() error {
	base, err := url.Parse(p.cfg.URL)
	if err != nil {
		return fmt.Errorf("push.url 无效: %w", err)
	}
	base.Path = "/api/collector/login"
	base.RawQuery = ""
	payload, _ := json.Marshal(map[string]string{
		"username": p.cfg.Username,
		"password": p.cfg.Password,
		"source":   p.cfg.Source,
	})
	req, err := http.NewRequest(http.MethodPost, base.String(), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	resp, err := p.client.Do(req)
	if err != nil {
		return fmt.Errorf("采集器登录请求失败: %w", err)
	}
	defer resp.Body.Close()
	var res struct {
		OK        bool   `json:"ok"`
		Token     string `json:"token"`
		ExpiresIn int64  `json:"expires_in"`
		Error     string `json:"error"`
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = json.Unmarshal(raw, &res)
	if resp.StatusCode >= 300 || res.Token == "" {
		msg := fmt.Sprintf("登录失败: HTTP %d", resp.StatusCode)
		if res.Error != "" {
			msg = fmt.Sprintf("登录失败(%d): %s", resp.StatusCode, res.Error)
		}
		return &httpStatusError{status: resp.StatusCode, msg: msg}
	}
	ttl := res.ExpiresIn
	if ttl <= 0 {
		ttl = 86400
	}
	p.token = res.Token
	p.tokenExp = p.now().Add(time.Duration(ttl) * time.Second)
	return nil
}

// Send 推送一个快照（遵循失败指数退避）；若存在断网积压，按从旧到新顺序先冲刷再发当前快照。
// 返回云端响应中的最新 config_version（失败或未返回时为 0）。
func (p *Pusher) Send(snap *metrics.Snapshot) float64 {
	ver, _ := p.send(snap, false)
	return ver
}

// SendNow 忽略退避立即推送一次快照（供 -once / -test 手动诊断使用）
func (p *Pusher) SendNow(snap *metrics.Snapshot) (float64, error) {
	return p.send(snap, true)
}

func (p *Pusher) computeBackoff(err error, step int) time.Duration {
	if p.cfg.Interval <= 0 {
		return 0
	}
	var se *httpStatusError
	if errors.As(err, &se) && (se.status == 401 || se.status == 403 || se.status == 429) {
		// 认证失败或触发限流时立即加大退避，避免持续触发 /api/collector/login 限流
		steps := []time.Duration{
			60 * time.Second,
			120 * time.Second,
			300 * time.Second,
			600 * time.Second,
		}
		idx := step - 1
		if idx < 0 {
			idx = 0
		}
		if idx >= len(steps) {
			idx = len(steps) - 1
		}
		return steps[idx]
	}
	// 首次瞬时网络/5xx 失败不额外跳过下一轮；连续失败 >=2 起指数退避，上限 5 分钟
	if step <= 1 {
		return 0
	}
	d := p.cfg.Interval
	for i := 1; i < step && d < 5*time.Minute; i++ {
		d *= 2
	}
	if d > 5*time.Minute {
		d = 5 * time.Minute
	}
	return d
}

func (p *Pusher) recordFailureAndBackoff(err error, now time.Time) {
	p.Status.RecordFail(err.Error())
	p.backoffStep++
	wait := p.computeBackoff(err, p.backoffStep)
	if wait > 0 {
		p.nextRetryAt = now.Add(wait)
		p.Status.SetNextRetryAt(p.nextRetryAt)
	} else {
		p.nextRetryAt = time.Time{}
		p.Status.SetNextRetryAt(time.Time{})
	}
}

func (p *Pusher) pruneExpiredBacklog(now time.Time) {
	if len(p.buf) == 0 {
		return
	}
	keep := p.buf[:0]
	for _, item := range p.buf {
		if !item.enqueuedAt.IsZero() && now.Sub(item.enqueuedAt) > maxBacklogAge {
			continue
		}
		keep = append(keep, item)
	}
	p.buf = keep
}

func (p *Pusher) send(snap *metrics.Snapshot, force bool) (float64, error) {
	body, err := json.Marshal(snap)
	if err != nil {
		log.Printf("push: 序列化失败: %v", err)
		return 0, err
	}

	now := p.now()
	if !force && !p.nextRetryAt.IsZero() && now.Before(p.nextRetryAt) {
		p.pruneExpiredBacklog(now)
		p.buf = capBacklog(append(p.buf, queuedSnapshot{body: body, enqueuedAt: now}))
		p.Status.SetBacklog(len(p.buf))
		return 0, fmt.Errorf("退避等待中（剩余 %s）", p.nextRetryAt.Sub(now).Round(time.Second))
	}

	p.pruneExpiredBacklog(now)

	var latestVer float64
	if len(p.buf) > 0 {
		limit := len(p.buf)
		partialCap := false
		if !force && limit > maxFlushPerTick {
			limit = maxFlushPerTick
			partialCap = true
		}
		log.Printf("push: 先冲刷 %d/%d 条积压快照", limit, len(p.buf))
		sent := 0
		for i := 0; i < limit; i++ {
			ver, perr := p.post(p.buf[i].body)
			if perr != nil {
				log.Printf("push: 冲刷积压失败（已发送 %d/%d）: %v", sent, len(p.buf), perr)
				p.recordFailureAndBackoff(perr, p.now())
				remaining := append([]queuedSnapshot(nil), p.buf[sent:]...)
				remaining = append(remaining, queuedSnapshot{body: body, enqueuedAt: now})
				p.buf = capBacklog(remaining)
				p.Status.SetBacklog(len(p.buf))
				return 0, perr
			}
			if ver > 0 {
				latestVer = ver
			}
			sent++
			if i+1 < limit {
				time.Sleep(flushDelay)
			}
		}
		if partialCap {
			// 本轮已达单次冲刷上限：保留余下积压并把当前快照排在队尾，下一轮继续按序送达
			remaining := append([]queuedSnapshot(nil), p.buf[sent:]...)
			remaining = append(remaining, queuedSnapshot{body: body, enqueuedAt: now})
			p.buf = capBacklog(remaining)
			p.backoffStep = 0
			p.nextRetryAt = time.Time{}
			p.Status.RecordOK()
			p.Status.SetBacklog(len(p.buf))
			return latestVer, nil
		}
		p.buf = nil
	}

	ver, err := p.post(body)
	if err != nil {
		log.Printf("push: 推送失败: %v", err)
		p.recordFailureAndBackoff(err, p.now())
		p.buf = capBacklog(append(p.buf, queuedSnapshot{body: body, enqueuedAt: now}))
		p.Status.SetBacklog(len(p.buf))
		return 0, err
	}
	if ver > 0 {
		latestVer = ver
	}
	p.backoffStep = 0
	p.nextRetryAt = time.Time{}
	p.Status.RecordOK()
	p.Status.SetBacklog(0)
	return latestVer, nil
}

func capBacklog(buf []queuedSnapshot) []queuedSnapshot {
	if len(buf) <= maxBuffer {
		return buf
	}
	out := make([]queuedSnapshot, maxBuffer)
	copy(out, buf[len(buf)-maxBuffer:])
	return out
}

func (p *Pusher) post(body []byte) (float64, error) {
	for attempt := 0; attempt < 2; attempt++ {
		auth, err := p.AuthHeader()
		if err != nil {
			return 0, err
		}
		req, err := http.NewRequest(http.MethodPost, p.cfg.URL, bytes.NewReader(body))
		if err != nil {
			return 0, err
		}
		req.Header.Set("content-type", "application/json")
		req.Header.Set("authorization", auth)
		resp, err := p.client.Do(req)
		if err != nil {
			return 0, err
		}
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode == 401 && attempt == 0 && p.AuthMode() == "account" {
			// 令牌可能已过期或云端密码已更新：清缓存立即重登再试一次
			p.InvalidateToken()
			continue
		}
		if resp.StatusCode == 401 {
			log.Println("push: 认证失败（401），请检查云端推送账号密码")
		}
		if resp.StatusCode >= 300 {
			return 0, &httpStatusError{
				status: resp.StatusCode,
				msg:    fmt.Sprintf("HTTP %d", resp.StatusCode),
			}
		}
		var res struct {
			ConfigVersion float64 `json:"config_version"`
		}
		_ = json.Unmarshal(respBytes, &res)
		return res.ConfigVersion, nil
	}
	return 0, fmt.Errorf("推送失败")
}
