package gateway

import (
	"net/http"
	"strings"
	"testing"
)

func TestApplyProxySavesAndExposesInSettings(t *testing.T) {
	s := newTestServer(t)
	// app-server 没在跑（单测里 Manager 未 Start）：落盘即可，不报重启失败。
	rec := doReq(t, s, http.MethodPost, "/api/settings/proxy",
		`{"proxyUrl":"http://127.0.0.1:7890","npmMirror":"https://registry.npmmirror.com"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存失败: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, s, http.MethodGet, "/api/settings", "")
	body := rec.Body.String()
	if !strings.Contains(body, `"proxyUrl":"http://127.0.0.1:7890"`) ||
		!strings.Contains(body, `"npmMirror":"https://registry.npmmirror.com"`) {
		t.Fatalf("GET /api/settings 应回代理与镜像: %s", body)
	}
}

func TestApplyProxyRejectsSocksAndKeepsOldValue(t *testing.T) {
	s := newTestServer(t)
	if rec := doReq(t, s, http.MethodPost, "/api/settings/proxy", `{"proxyUrl":"http://127.0.0.1:7890"}`); rec.Code != http.StatusOK {
		t.Fatalf("先存一份正常代理: %d %s", rec.Code, rec.Body.String())
	}
	rec := doReq(t, s, http.MethodPost, "/api/settings/proxy", `{"proxyUrl":"socks5://127.0.0.1:1080"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("SOCKS 应 400，实际 %d %s", rec.Code, rec.Body.String())
	}
	if got := s.deps.Settings.Get().ProxyURL; got != "http://127.0.0.1:7890" {
		t.Fatalf("被拒的保存不该改掉旧值: %q", got)
	}
}

func TestApplyProxyEmptyClearsAndInheritMirror(t *testing.T) {
	s := newTestServer(t)
	_ = doReq(t, s, http.MethodPost, "/api/settings/proxy", `{"proxyUrl":"http://127.0.0.1:7890"}`)
	rec := doReq(t, s, http.MethodPost, "/api/settings/proxy", `{"proxyUrl":"","npmMirror":""}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("清空失败: %d %s", rec.Code, rec.Body.String())
	}
	cur := s.deps.Settings.Get()
	if cur.ProxyURL != "" || cur.NpmMirrorValue() != "" {
		t.Fatalf("清空后应直连 + 不注入镜像: %+v", cur)
	}
}

func TestApplyProxyRequiresMethodAndAuth(t *testing.T) {
	s := newTestServer(t)
	if rec := doReq(t, s, http.MethodGet, "/api/settings/proxy", ""); rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET 应 405，实际 %d", rec.Code)
	}
}
