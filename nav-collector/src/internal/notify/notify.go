/* 告警通知：Bark / Telegram / 通用 Webhook */
package notify

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"nav/collector/internal/config"
	"nav/collector/internal/metrics"
)

type Notifier struct {
	cfg    *config.AlertsConfig
	client *http.Client
}

func New(cfg *config.AlertsConfig) *Notifier {
	return &Notifier{cfg: cfg, client: &http.Client{Timeout: 10 * time.Second}}
}

// Send 触发/恢复都会调用；resolved=true 表示恢复
func (n *Notifier) Send(a metrics.Alert, resolved bool) {
	verb := "触发"
	if resolved {
		verb = "恢复"
	}
	title := fmt.Sprintf("[NAV] %s %s", a.Device, verb)
	body := a.Message

	if n.cfg.Channels.Bark.URL != "" && n.cfg.Channels.Bark.Key != "" {
		go n.postJSON(strings.TrimRight(n.cfg.Channels.Bark.URL, "/")+"/push", map[string]string{
			"device_key": n.cfg.Channels.Bark.Key,
			"title":      title,
			"body":       body,
			"group":      "nav",
		})
	}
	if n.cfg.Channels.Telegram.Token != "" && n.cfg.Channels.Telegram.ChatID != "" {
		url := fmt.Sprintf("https://api.telegram.org/bot%s/sendMessage", n.cfg.Channels.Telegram.Token)
		go n.postJSON(url, map[string]string{
			"chat_id": n.cfg.Channels.Telegram.ChatID,
			"text":    title + "\n" + body,
		})
	}
	if n.cfg.Channels.Webhook.URL != "" {
		tpl := n.cfg.Channels.Webhook.Template
		if tpl == "" {
			tpl = `{"title":"{{title}}","message":"{{message}}","device":"{{device}}","severity":"{{severity}}"}`
		}
		go n.postRaw(n.cfg.Channels.Webhook.URL, renderWebhookBody(tpl, title, body, a.Device, a.Severity))
	}
}

func renderWebhookBody(tpl, title, body, device, severity string) string {
	r := strings.NewReplacer(
		"{{title}}", escapeJSONStringContent(title),
		"{{message}}", escapeJSONStringContent(body),
		"{{device}}", escapeJSONStringContent(device),
		"{{severity}}", escapeJSONStringContent(severity),
	)
	return r.Replace(tpl)
}

func escapeJSONStringContent(s string) string {
	b, err := json.Marshal(s)
	if err != nil || len(b) < 2 {
		return ""
	}
	return string(b[1 : len(b)-1])
}

func (n *Notifier) postJSON(url string, body map[string]string) {
	raw, err := json.Marshal(body)
	if err != nil {
		log.Printf("notify: 编码 JSON 失败: %v", err)
		return
	}
	n.postRawBytes(url, raw)
}

func (n *Notifier) postRaw(url, body string) {
	n.postRawBytes(url, []byte(body))
}

func (n *Notifier) postRawBytes(url string, body []byte) {
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		log.Printf("notify: 构造请求失败: %v", err)
		return
	}
	req.Header.Set("content-type", "application/json")
	resp, err := n.client.Do(req)
	if err != nil {
		log.Printf("notify: 发送失败 %s: %v", url, err)
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode >= 300 {
		log.Printf("notify: %s 返回 %d", url, resp.StatusCode)
	}
}
