package gateway

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/settings"
)

const testTCPPassword = "s3cret-123"

// freePort 找一个空闲的高位端口（避免与正在运行的服务冲突）。
func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Skipf("当前环境不能监听 TCP: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

// setTCP 直接写设置（不走 HTTP），用来准备鉴权/端口状态。
func setTCP(t *testing.T, srv *Server, enabled bool, pwd string, port int) {
	t.Helper()
	patch := settings.Patch{TCPEnabled: &enabled, TCPPort: &port}
	if pwd != "" {
		patch.TCPPassword = &pwd
	}
	if _, err := srv.deps.Settings.Apply(patch); err != nil {
		t.Fatalf("Apply TCP 设置: %v", err)
	}
}

func infoBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析 /api/info: %v（body=%s）", err, rec.Body.String())
	}
	return body
}

// login 走 /api/auth/login，返回状态码与会话令牌。
func login(t *testing.T, h http.Handler, pwd string) (int, string) {
	t.Helper()
	payload, _ := json.Marshal(map[string]string{"password": pwd})
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(string(payload)))
	req.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec, req)
	var body struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return rec.Code, body.Token
}

// TCP 通道必须登录；unix socket 与调试通道免访问密码。
// 密码本身不能当 Bearer 用——必须先换会话令牌。
func TestTCPChannelRequiresLoginUnixBypasses(t *testing.T) {
	srv := newTestServer(t)
	setTCP(t, srv, true, testTCPPassword, settings.DefaultTCPPort)

	tcp := srv.ChannelHandler(ChannelTCP, "")

	// /api/info 免鉴权（登录页要先读它才知道要不要登录），但如实回「未授权」。
	rec := httptest.NewRecorder()
	tcp.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("TCP /api/info 应 200，实际 %d", rec.Code)
	}
	if b := infoBody(t, rec); b["authorized"] != false || b["authRequired"] != true {
		t.Fatalf("未登录时 /api/info = %v/%v", b["authorized"], b["authRequired"])
	}

	// TCP 无凭据访问业务接口：401
	rec = httptest.NewRecorder()
	tcp.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("TCP 无凭据 = %d, want 401", rec.Code)
	}

	// 密码本身不能当 Bearer 用
	req := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+testTCPPassword)
	rec = httptest.NewRecorder()
	tcp.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("TCP 直接带密码 = %d, want 401", rec.Code)
	}

	// 错误密码登录：401
	if code, _ := login(t, tcp, "wrong-pass-1"); code != http.StatusUnauthorized {
		t.Fatalf("错误密码登录 = %d, want 401", code)
	}

	// 正确密码换令牌
	code, token := login(t, tcp, testTCPPassword)
	if code != http.StatusOK || token == "" {
		t.Fatalf("登录 = %d token=%q", code, token)
	}

	// 带会话令牌访问
	req = httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	tcp.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("TCP 登录后 = %d: %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	tcp.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	body := infoBody(t, rec)
	if body["authRequired"] != true || body["authMode"] != "password" || body["channel"] != "tcp" {
		t.Fatalf("TCP info = %v/%v/%v", body["authRequired"], body["authMode"], body["channel"])
	}
	if body["authorized"] != false {
		t.Fatal("未带凭据的 /api/info 不该显示已授权")
	}

	// query 上的令牌（WS 只能走 query）
	rec = httptest.NewRecorder()
	tcp.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/settings?token="+token, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("TCP query 令牌 = %d, want 200", rec.Code)
	}

	// unix socket 免密放行
	rec = httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/info", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("unix 无凭据 = %d, want 200（socket 不应校验访问密码）", rec.Code)
	}
	body = infoBody(t, rec)
	if body["authRequired"] != false || body["authMode"] != "none" || body["channel"] != "unix" {
		t.Fatalf("unix info = %v/%v/%v", body["authRequired"], body["authMode"], body["channel"])
	}
}

// 端口访问关闭时登录接口必须拒绝（没有可登录的入口）。
func TestLoginRequiresEnabledPort(t *testing.T) {
	srv := newTestServer(t)
	pw := testTCPPassword
	if _, err := srv.deps.Settings.Apply(settings.Patch{TCPPassword: &pw}); err != nil {
		t.Fatalf("设置密码: %v", err)
	}
	if code, _ := login(t, srv.ChannelHandler(ChannelTCP, ""), testTCPPassword); code != http.StatusConflict {
		t.Fatalf("关闭端口访问时登录 = %d, want 409", code)
	}
}

// 连续输错密码会触发限流（保护 PBKDF2 不被爆破/打满 CPU）。
func TestLoginRateLimited(t *testing.T) {
	srv := newTestServer(t)
	setTCP(t, srv, true, testTCPPassword, settings.DefaultTCPPort)
	tcp := srv.ChannelHandler(ChannelTCP, "")
	for i := 0; i < 4; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"wrong-pass-1"}`))
		req.RemoteAddr = "10.0.0.9:1234"
		rec := httptest.NewRecorder()
		tcp.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("第 %d 次错误密码 = %d, want 401", i+1, rec.Code)
		}
	}
	// 第 5 次失败即触发锁定（按来源计数，不影响别人）。
	req5 := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"wrong-pass-1"}`))
	req5.RemoteAddr = "10.0.0.9:1234"
	rec5 := httptest.NewRecorder()
	tcp.ServeHTTP(rec5, req5)
	if rec5.Code != http.StatusTooManyRequests {
		t.Fatalf("第 5 次错误密码 = %d, want 429", rec5.Code)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"password":"`+testTCPPassword+`"}`))
	req.RemoteAddr = "10.0.0.9:1234"
	rec := httptest.NewRecorder()
	tcp.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("锁定后应 429，实际 %d: %s", rec.Code, rec.Body.String())
	}
	// 另一个来源不受影响（按来源计数，不全局锁）。
	code, token := login(t, tcp, testTCPPassword)
	if code != http.StatusOK || token == "" {
		t.Fatalf("其它来源应能登录: %d %q", code, token)
	}
}

// 开关默认关闭；打开必须同时给密码；关闭后监听断开，但已登录的会话保留。
func TestPutSettingsEnableDisableTCP(t *testing.T) {
	srv := newTestServer(t)
	t.Cleanup(srv.CloseTCP)
	port := freePort(t)

	// 没有密码就开启：400
	rec := httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings",
		strings.NewReader(`{"tcpEnabled":true,"tcpPort":`+strconv.Itoa(port)+`}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("无密码开启 = %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if _, listening, _ := srv.TCPStatus(); listening {
		t.Fatal("校验失败不应开始监听")
	}

	// 打开 + 设密码
	body := `{"tcpEnabled":true,"tcpPort":` + strconv.Itoa(port) + `,"tcpPassword":"` + testTCPPassword + `"}`
	rec = httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("开启 = %d: %s", rec.Code, rec.Body.String())
	}
	if got, listening, errText := srv.TCPStatus(); !listening || got != port {
		t.Fatalf("监听状态 = %d/%v/%q, want %d/true", got, listening, errText, port)
	}
	if cur := srv.deps.Settings.Get(); !cur.TCPEnabled || cur.TCPPort != port || cur.TCPPasswordHash == "" {
		t.Fatalf("设置 = %+v", cur)
	}
	// 响应里绝不能带密码摘要/明文，只回「已设置」。
	if strings.Contains(rec.Body.String(), testTCPPassword) || strings.Contains(rec.Body.String(), "PasswordHash") {
		t.Fatalf("设置响应泄露了密码信息: %s", rec.Body.String())
	}

	// 新端口要求登录（/api/info 免鉴权，但业务接口要令牌）
	res, err := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/api/settings")
	if err != nil {
		t.Fatalf("访问新端口: %v", err)
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("新端口 /api/settings = %d, want 401", res.StatusCode)
	}

	code, token := login(t, srv.ChannelHandler(ChannelTCP, ""), testTCPPassword)
	if code != http.StatusOK || token == "" {
		t.Fatalf("登录 = %d token=%q", code, token)
	}

	// 关闭：响应先到，随后监听断开（会话不清）
	rec = httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings",
		strings.NewReader(`{"tcpEnabled":false,"tcpPort":`+strconv.Itoa(port)+`}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("关闭 = %d: %s", rec.Code, rec.Body.String())
	}
	if cur := srv.deps.Settings.Get(); cur.TCPEnabled {
		t.Fatal("设置里仍显示开启")
	}
	waitNoListener(t, srv)

	// 关闭端口访问**不清会话**：重开之后不用每台设备重新输密码。
	req := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	srv.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("关闭端口访问后旧会话 = %d, want 200（不该清会话）", rec.Code)
	}
	if err := srv.ListenTCP(port); err != nil {
		t.Fatalf("重新监听: %v", err)
	}
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	srv.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("重开端口访问后旧会话 = %d, want 200", rec.Code)
	}
}

func waitNoListener(t *testing.T, srv *Server) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, listening, _ := srv.TCPStatus(); !listening {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("端口访问关闭后监听仍在")
}

// 只监听 IPv4：listener 必须绑在 0.0.0.0 上（不是双栈的 [::]）。
func TestListenTCPIPv4Only(t *testing.T) {
	srv := newTestServer(t)
	t.Cleanup(srv.CloseTCP)
	port := freePort(t)
	if err := srv.ListenTCP(port); err != nil {
		t.Fatalf("ListenTCP(%d): %v", port, err)
	}
	srv.tcp.mu.Lock()
	addr := srv.tcp.ln.Addr()
	srv.tcp.mu.Unlock()
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		t.Fatalf("listener 地址 %q 解析失败: %v", addr.String(), err)
	}
	if host != "0.0.0.0" {
		t.Fatalf("端口访问应只监听 IPv4（0.0.0.0），实际 %q", host)
	}
	if ip := net.ParseIP(host); ip == nil || ip.To4() == nil {
		t.Fatalf("绑定地址不是 IPv4: %q", host)
	}
}

// 换端口：新端口可用，旧端口停止接受新连接。
func TestPutSettingsRebindsTCPPort(t *testing.T) {
	srv := newTestServer(t)
	t.Cleanup(srv.CloseTCP)
	first := freePort(t)
	setTCP(t, srv, true, testTCPPassword, first)
	if err := srv.ListenTCP(first); err != nil {
		t.Fatalf("监听首个端口: %v", err)
	}

	second := freePort(t)
	rec := httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings",
		strings.NewReader(`{"tcpPort":`+strconv.Itoa(second)+`}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("换端口 = %d: %s", rec.Code, rec.Body.String())
	}
	if got, listening, _ := srv.TCPStatus(); !listening || got != second {
		t.Fatalf("新监听 = %d/%v, want %d", got, listening, second)
	}
	if cur := srv.deps.Settings.Get(); cur.TCPPort != second {
		t.Fatalf("设置里的端口 = %d, want %d", cur.TCPPort, second)
	}
	// 旧端口不再接受新连接。
	if conn, err := net.DialTimeout("tcp4", "127.0.0.1:"+strconv.Itoa(first), 300*time.Millisecond); err == nil {
		_ = conn.Close()
		t.Fatal("旧端口仍在接受连接")
	}
}

// 端口被占用：保存失败、设置不落盘、旧监听不受影响。
func TestPutSettingsBusyPortKeepsOldListener(t *testing.T) {
	srv := newTestServer(t)
	t.Cleanup(srv.CloseTCP)
	first := freePort(t)
	setTCP(t, srv, true, testTCPPassword, first)
	if err := srv.ListenTCP(first); err != nil {
		t.Fatalf("监听首个端口: %v", err)
	}

	busy, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Skipf("不能占端口: %v", err)
	}
	defer busy.Close()
	busyPort := busy.Addr().(*net.TCPAddr).Port

	rec := httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings",
		strings.NewReader(`{"tcpPort":`+strconv.Itoa(busyPort)+`}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("占用端口应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if cur := srv.deps.Settings.Get(); cur.TCPPort != first {
		t.Fatalf("失败的保存不该落盘: tcpPort=%d, want %d", cur.TCPPort, first)
	}
	if got, listening, _ := srv.TCPStatus(); !listening || got != first {
		t.Fatalf("旧监听应保持: %d/%v, want %d", got, listening, first)
	}
}

// 重启进程不能把已登录的设备踢下线：会话表落盘，同一个数据目录再造一个网关
// （等于重启）后旧令牌照样有效。
func TestLoginSessionSurvivesRestart(t *testing.T) {
	dataDir := t.TempDir()
	first := newTestServerWith(t, dataDir)
	setTCP(t, first, true, testTCPPassword, settings.DefaultTCPPort)
	code, token := login(t, first.ChannelHandler(ChannelTCP, ""), testTCPPassword)
	if code != http.StatusOK || token == "" {
		t.Fatalf("登录 = %d token=%q", code, token)
	}

	second := newTestServerWith(t, dataDir)
	req := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	second.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("重启后旧会话 = %d, want 200（会话表应落盘）", rec.Code)
	}

	// 注销仍然有效：注销落盘，再重启也不复活。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	second.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	third := newTestServerWith(t, dataDir)
	req = httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	third.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("注销后重启 = %d, want 401", rec.Code)
	}
}

// 改访问密码：旧会话立刻失效（令牌指纹就是密码摘要）。
func TestChangePasswordInvalidatesSessions(t *testing.T) {
	srv := newTestServer(t)
	setTCP(t, srv, true, testTCPPassword, settings.DefaultTCPPort)
	tcp := srv.ChannelHandler(ChannelTCP, "")
	code, token := login(t, tcp, testTCPPassword)
	if code != http.StatusOK || token == "" {
		t.Fatalf("登录 = %d", code)
	}
	// 用 unix 通道改密码（TCP 通道改完自己也要重新登录）。
	rec := httptest.NewRecorder()
	srv.ChannelHandler(ChannelUnix, "").ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/settings",
		strings.NewReader(`{"tcpPassword":"n3w-secret-9"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("改密码 = %d: %s", rec.Code, rec.Body.String())
	}
	req := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec = httptest.NewRecorder()
	tcp.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("改密码后旧会话 = %d, want 401", rec.Code)
	}
	if code, _ := login(t, tcp, "n3w-secret-9"); code != http.StatusOK {
		t.Fatalf("新密码登录 = %d, want 200", code)
	}
}

// 调试通道（-addr）：只允许回环地址，非回环会被改写成 127.0.0.1；免访问密码，
// 但 Host 必须是回环（防 DNS rebinding）、跨源请求被拒。
func TestDebugChannelFence(t *testing.T) {
	srv := newTestServer(t)
	setTCP(t, srv, true, testTCPPassword, settings.DefaultTCPPort)

	// 回环 Host：免密 200（即使 TCP 通道要密码）。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "127.0.0.1:18080"
	srv.ChannelHandler(ChannelDebug, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("调试通道回环 Host 应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}
	body := infoBody(t, rec)
	if body["authRequired"] != false || body["authMode"] != "none" || body["channel"] != "debug" {
		t.Fatalf("调试通道 info = %v/%v/%v", body["authRequired"], body["authMode"], body["channel"])
	}

	// 非回环 Host（DNS rebinding 形态）拒绝。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "evil.example:18080"
	srv.ChannelHandler(ChannelDebug, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("非回环 Host 应 403，实际 %d", rec.Code)
	}

	// 跨源 Origin 拒绝（即使 Host 是回环）。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/settings", strings.NewReader(`{}`))
	req.Host = "127.0.0.1:18080"
	req.Header.Set("Origin", "http://evil.example")
	srv.ChannelHandler(ChannelDebug, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("跨源 Origin 应 403，实际 %d", rec.Code)
	}

	// TCP 通道的跨源请求同样拒绝。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "nas.local:1618"
	req.Header.Set("Origin", "http://evil.example")
	srv.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("TCP 跨源 Origin 应 403，实际 %d", rec.Code)
	}
}

func TestNormalizeDebugAddr(t *testing.T) {
	cases := map[string]string{
		"":                  "",
		"8787":              "127.0.0.1:8787",
		"127.0.0.1:8787":    "127.0.0.1:8787",
		"localhost:8787":    "127.0.0.1:8787",
		"0.0.0.0:8787":      "127.0.0.1:8787", // 非回环改写成回环（免密入口不能开到局域网）
		"192.168.1.9:9000":  "127.0.0.1:9000",
		"127.0.0.1:0":       "127.0.0.1:0",
		"[::1]:8787":        "[::1]:8787",
		" 127.0.0.1:8787 ":  "127.0.0.1:8787",
		"evil.example:8787": "127.0.0.1:8787",
	}
	for in, want := range cases {
		got, err := NormalizeDebugAddr(in)
		if err != nil {
			t.Fatalf("NormalizeDebugAddr(%q) 报错: %v", in, err)
		}
		if got != want {
			t.Fatalf("NormalizeDebugAddr(%q) = %q, 期望 %q", in, got, want)
		}
	}
	for _, bad := range []string{"abc", "127.0.0.1:99999", "127.0.0.1:abc", "80"} {
		if _, err := NormalizeDebugAddr(bad); err == nil {
			t.Fatalf("NormalizeDebugAddr(%q) 应报错", bad)
		}
	}
}

// ListenDebug 拒绝非回环地址（即使有人绕过 NormalizeDebugAddr）。
func TestListenDebugRejectsNonLoopback(t *testing.T) {
	srv := newTestServer(t)
	if err := srv.ListenDebug("0.0.0.0:18081"); err == nil {
		srv.CloseDebug()
		t.Fatal("调试通道不该允许绑非回环地址")
	}
}

// newTestServerWith 用指定数据目录构造网关（模拟「同一个数据目录重启进程」）。
func newTestServerWith(t *testing.T, dir string) *Server {
	t.Helper()
	st, err := settings.Open(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	convs, err := conversation.Open(filepath.Join(dir, "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	g := authz.New()
	// 装配层在 main.go 里做的两件事，这里照着做：会话表落盘。
	if err := g.SetSessionStore(filepath.Join(dir, "access_sessions.json")); err != nil {
		t.Fatal(err)
	}
	return New(Deps{
		Settings:      st,
		Guard:         g,
		Manager:       manager.New(manager.Options{}),
		Conversations: convs,
	})
}
