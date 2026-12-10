package notify

import (
	"encoding/json"
	"testing"
)

func TestRenderWebhookBodyEscapesSpecialChars(t *testing.T) {
	tpl := `{"title":"{{title}}","message":"{{message}}","device":"{{device}}","severity":"{{severity}}"}`
	out := renderWebhookBody(
		tpl,
		`[NAV] "router"\main 触发`,
		"line1\n\"quoted\"\\path",
		`主"路由`,
		"critical",
	)
	var parsed map[string]string
	if err := json.Unmarshal([]byte(out), &parsed); err != nil {
		t.Fatalf("rendered webhook JSON invalid: %v; raw=%s", err, out)
	}
	if parsed["device"] != `主"路由` || parsed["severity"] != "critical" {
		t.Fatalf("unexpected decoded webhook payload: %+v", parsed)
	}
}
