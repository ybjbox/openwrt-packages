/* 推送状态追踪（供运行时状态文件与 LuCI 后台展示 Cloudflare 连接状态） */
package push

import (
	"sync"
	"time"
)

type Status struct {
	mu               sync.Mutex
	LastAttemptAt    time.Time
	LastOKAt         time.Time
	LastError        string
	ConsecutiveFails int
	TotalOK          uint64
	TotalFail        uint64
	Backlog          int
	NextRetryAt      time.Time
}

func (s *Status) RecordOK() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	s.LastAttemptAt = now
	s.LastOKAt = now
	s.LastError = ""
	s.ConsecutiveFails = 0
	s.NextRetryAt = time.Time{}
	s.TotalOK++
}

func (s *Status) RecordFail(errMsg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.LastAttemptAt = time.Now()
	s.LastError = errMsg
	s.ConsecutiveFails++
	s.TotalFail++
}

func (s *Status) SetBacklog(n int) {
	s.mu.Lock()
	s.Backlog = n
	s.mu.Unlock()
}

func (s *Status) SetNextRetryAt(t time.Time) {
	s.mu.Lock()
	s.NextRetryAt = t
	s.mu.Unlock()
}

type StatusSnapshot struct {
	Version          string `json:"version"`
	LastAttemptAt    int64  `json:"last_attempt_at,omitempty"` // unix ms
	LastOKAt         int64  `json:"last_ok_at,omitempty"`
	LastError        string `json:"last_error,omitempty"`
	ConsecutiveFails int    `json:"consecutive_fails"`
	TotalOK          uint64 `json:"total_ok"`
	TotalFail        uint64 `json:"total_fail"`
	Backlog          int    `json:"backlog"`
	NextRetryAt      int64  `json:"next_retry_at,omitempty"` // unix ms
	Connected        bool   `json:"connected"`               // 最近一次推送是否成功
}

func (s *Status) Snapshot(version string) StatusSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return StatusSnapshot{
		Version:          version,
		LastAttemptAt:    timeToMs(s.LastAttemptAt),
		LastOKAt:         timeToMs(s.LastOKAt),
		LastError:        s.LastError,
		ConsecutiveFails: s.ConsecutiveFails,
		TotalOK:          s.TotalOK,
		TotalFail:        s.TotalFail,
		Backlog:          s.Backlog,
		NextRetryAt:      timeToMs(s.NextRetryAt),
		Connected:        !s.LastOKAt.IsZero() && (s.LastError == "" || s.LastOKAt.After(s.LastAttemptAt)) && s.ConsecutiveFails == 0,
	}
}

func timeToMs(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}
