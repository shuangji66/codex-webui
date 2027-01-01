package gateway

import (
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/settings"
)

// handleSettings 处理 /api/settings：
//   - GET  返回脱敏后的配置（密码只回「是否已设置」）；
//   - POST 局部更新（settings.Patch，nil 字段 = 不改）。
//
// 端口访问的开关/端口是监听状态，必须**先 bind 成功再落盘**：否则开关写进
// settings.json 却监听失败，下次启动还是坏的，用户也不知道该改哪里。
func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.deps.Settings.Public())
	case http.MethodPost:
		s.saveSettings(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

// handleApplyProxy 保存「加速」页的设置（HTTP 代理 + npm 镜像源）并重启 app-server。
//
// 两者都是 codex 子进程的**启动环境变量**（`HTTPS_PROXY` / `npm_config_registry`，
// 见 codexenv.WithProxy），改完必须换进程才生效：这里落盘成功后立刻
// `Manager.Restart()`（先起新握手成功再关旧，失败时保留旧进程并把设置回滚，
// 免得界面上显示「已保存」而实际跑的还是旧环境）。
//
// 与面板自己的请求 / git 子进程的关系：它们逐次现读设置（netproxy.DynamicFunc、
// gitctl.proxySource），不必重启就生效。
func (s *Server) handleApplyProxy(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		ProxyURL  string  `json:"proxyUrl"`
		NpmMirror *string `json:"npmMirror"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	prev := s.deps.Settings.Get()
	patch := settings.Patch{ProxyURL: &body.ProxyURL, NpmMirror: body.NpmMirror}
	pub, err := s.deps.Settings.Apply(patch)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	// 只有真的改了（或旧进程在跑）才重启：设置没变时保存按钮本来就是禁用的，
	// 这里再判一次是防「同一份值重复保存」把正在跑的会话平白打断。
	changed := prev.ProxyURL != pub.ProxyURL || prev.NpmMirrorValue() != pub.NpmMirror
	restarted := false
	// 只有 app-server 正在跑才需要重启：它没在跑时（启动失败 / 单测）落盘即可，
	// 下次拉起进程自然会带上新环境——不能因为「重启不了」让用户改不动代理。
	if changed && s.deps.Manager != nil && s.deps.Manager.Alive() {
		if err := s.deps.Manager.Restart(); err != nil {
			// 新进程起不来：把设置退回旧值，旧进程继续服务（不能留一份「已保存但没生效」的配置）。
			prevMirror := prevNpmMirror(prev)
			_, _ = s.deps.Settings.Apply(settings.Patch{ProxyURL: &prev.ProxyURL, NpmMirror: &prevMirror})
			writeJSON(w, http.StatusBadGateway, map[string]any{
				"error": "重启 codex app-server 失败（设置已回滚，旧进程继续服务）: " + err.Error(),
			})
			return
		}
		restarted = true
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": pub, "restarted": restarted})
}

// prevNpmMirror 取「回滚用的 npm 镜像源」：老配置里没有这个字段时（nil）回落到
// 默认值，而不是空串——空串的语义是「用户显式选了不注入」。
func prevNpmMirror(prev settings.Settings) string { return prev.NpmMirrorValue() }

func (s *Server) saveSettings(w http.ResponseWriter, r *http.Request) {
	var patch settings.Patch
	if err := readJSON(r, &patch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}

	// 只有请求真的碰了端口访问设置才动监听：其它页面的保存不该因为
	// 「上次端口没绑上」被连带报错。访问页每次都会带上开关与端口，
	// 所以它按保存键本身就能重试失败的监听。
	//
	// 串行化整段「监听调整 + 落盘」：两个标签页同时保存时，监听和
	// settings.json 不能各自保留不同请求的结果。
	touchingTCP := patch.TCPEnabled != nil || patch.TCPPort != nil
	if touchingTCP {
		s.tcpOpMu.Lock()
		defer s.tcpOpMu.Unlock()
	}

	prevPort, prevListening, _ := s.TCPStatus()
	// pendingLn 是「先 bind 好、等设置落盘成功后才开始服务」的新 listener。
	// 不能先 serve 再 Apply：Guard 现读设置里的密码摘要，落盘前摘要还是旧的（首次
	// 开启时甚至是空 = 免密），新端口会有一小段免密窗口。
	var pendingLn net.Listener
	pendingPort := 0
	disabling := false

	if touchingTCP {
		cur := s.deps.Settings.Get()
		enabled := cur.TCPEnabled
		if patch.TCPEnabled != nil {
			enabled = *patch.TCPEnabled
		}
		port := cur.TCPPort
		if patch.TCPPort != nil {
			port = *patch.TCPPort
		}
		if !settings.ValidTCPPort(port) {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": fmt.Sprintf("TCP 端口必须在 %d–%d 之间", settings.MinTCPPort, settings.MaxTCPPort),
			})
			return
		}
		// 密码与开关在同一个补丁里时以补丁为准（Apply 里还会真正哈希）。
		hasPassword := cur.TCPPasswordHash != ""
		if patch.TCPPassword != nil && *patch.TCPPassword != "" {
			if err := authz.ValidatePassword(*patch.TCPPassword); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "访问密码不符合要求：" + err.Error()})
				return
			}
			hasPassword = true
		}
		if enabled && !hasPassword {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "开启端口访问前请先设置访问密码"})
			return
		}
		if enabled {
			if !prevListening || prevPort != port {
				ln, err := s.bindTCP(port)
				if err != nil {
					// 保存前真的 bind 一次：端口被别的程序占用时直接 400，
					// 设置不落盘、旧监听也不受影响。
					writeJSON(w, http.StatusBadRequest, map[string]any{
						"error": "TCP 端口无法监听（可能已被其它程序占用）：" + err.Error(),
					})
					return
				}
				pendingLn = ln
				pendingPort = port
			}
		} else {
			// 关闭端口访问：落盘成功后才真正断开（见下面）。
			disabling = true
		}
	}

	pub, err := s.deps.Settings.Apply(patch)
	if err != nil {
		// 设置没落盘：关掉刚 bind 的新 listener，旧监听从未被动过。
		if pendingLn != nil {
			_ = pendingLn.Close()
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if pendingLn != nil {
		// 密码摘要（以及其它设置）已经落盘生效，现在才开始接受新端口的请求。
		s.serveTCP(pendingPort, pendingLn)
	}

	if disabling && prevListening {
		// 只关监听与已有连接，**不清登录会话**：关闭期间一个请求都进不来
		// （listener 已经 detach），会话留着没有任何暴露面；而清掉的话，
		// 用户「关一下再开」（换端口、排查问题）就得在每台设备上重新输密码。
		// 真要踢人请改访问密码——令牌指纹就是密码摘要，改了立刻全部失效。
		// 已有连接再活 500ms——足够让「保存成功」的响应送出去。
		s.StopTCPGracefully(500 * time.Millisecond)
	}
	writeJSON(w, http.StatusOK, pub)
}

// ---- 调试通道（-addr，只绑回环、免访问密码） ----

// debugState 是调试通道的监听状态。
//
// 与 tcpState 分开而不是复用：调试通道**不参与设置页的开关与端口编辑**，它的生命周期
// 就是「进程启动时按启动参数开一次」，运行期不改也不关。混进 tcpState 会让
// 「关闭端口访问」顺手把调试入口一起断掉，反过来「换端口」也可能把它顶掉。
type debugState struct {
	mu sync.Mutex
	ln net.Listener
	// addr 是**实际**监听的地址（端口写 0 时由内核分配，只有这里知道真实值），
	// 启动日志与 /api/info 都用它。
	addr string
}

// DebugStatus 返回调试通道的监听地址与是否在监听；供启动日志与 /api/info。
func (s *Server) DebugStatus() (addr string, listening bool) {
	s.debug.mu.Lock()
	defer s.debug.mu.Unlock()
	return s.debug.addr, s.debug.ln != nil
}

// NormalizeDebugAddr 把用户给的调试监听地址收敛成「回环地址:端口」。
//
// 规则（任何一条都不做模糊放行，因为放行等于把免密入口开到局域网）：
//   - 空串 → 返回空串（调试模式关闭）；
//   - 只有端口（`8787`）→ `127.0.0.1:8787`；
//   - 主机不是回环（`0.0.0.0` / 局域网 IP / 任意域名）→ 改写成 `127.0.0.1:` 并保留端口。
//     改写而不是报错：用户想表达的是「开调试、端口随机」，地址那一半没有可接受的
//     非回环取值；
//   - 端口非法（非数字 / 越界）→ 返回错误，让启动失败而不是悄悄换成随机端口。
func NormalizeDebugAddr(raw string) (string, error) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", nil
	}
	host, portStr, splitErr := net.SplitHostPort(v)
	if splitErr != nil {
		// 只给了端口（或一个不带冒号的裸值）：当作端口处理。
		p, convErr := strconv.Atoi(v)
		if convErr != nil {
			return "", fmt.Errorf("gateway: 调试监听地址 %q 既不是 host:port 也不是端口号", raw)
		}
		if !settings.ValidTCPPort(p) && p != 0 {
			return "", fmt.Errorf("gateway: 调试监听端口 %d 越界（0 或 %d–%d）", p, settings.MinTCPPort, settings.MaxTCPPort)
		}
		return net.JoinHostPort("127.0.0.1", strconv.Itoa(p)), nil
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return "", fmt.Errorf("gateway: 调试监听端口 %q 非法", portStr)
	}
	if !settings.ValidTCPPort(port) && port != 0 {
		return "", fmt.Errorf("gateway: 调试监听端口 %d 越界（0 或 %d–%d）", port, settings.MinTCPPort, settings.MaxTCPPort)
	}
	if !IsLoopbackHost(host) {
		host = "127.0.0.1"
	}
	if host == "localhost" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, strconv.Itoa(port)), nil
}

// ListenDebug 在 addr 上监听调试通道。
//
// addr 必须已经过 NormalizeDebugAddr（装配层负责）：这里只再核一次主机是不是回环，
// **不做改写**——到了这一步还拿到非回环地址，说明规范化被绕过了，静默改写会把一个
// 安全缺陷藏起来，所以直接拒绝。
//
// 端口写 0 时由内核分配，真实端口记进 debugState（启动日志会打印）。
func (s *Server) ListenDebug(addr string) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("gateway: 调试监听地址 %q 非法: %w", addr, err)
	}
	if !IsLoopbackHost(host) {
		// 免密入口只许落在回环上：暴露到局域网等于把宿主文件系统探测面
		// 与对话/终端能力一并交出去。
		return fmt.Errorf("gateway: 调试通道只允许监听回环地址，拒绝 %q", addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || (!settings.ValidTCPPort(port) && port != 0) {
		return fmt.Errorf("gateway: 调试监听端口 %q 非法", portStr)
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return fmt.Errorf("gateway: 监听调试通道 %s: %w", addr, err)
	}
	actual := ln.Addr().(*net.TCPAddr).Port
	srv := &http.Server{
		Handler:           s.ChannelHandler(ChannelDebug, ""),
		ReadHeaderTimeout: 10 * time.Second,
	}

	s.debug.mu.Lock()
	old := s.debug.ln
	s.debug.ln = ln
	s.debug.addr = net.JoinHostPort(host, strconv.Itoa(actual))
	s.debug.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}

	go func() {
		// 监听失败只记日志：调试入口不该影响主入口。
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed && err != net.ErrClosed {
			s.log.Printf("调试通道已停止（%s）: %v", net.JoinHostPort(host, strconv.Itoa(actual)), err)
		}
	}()
	return nil
}

// CloseDebug 关闭调试通道（进程退出时用）。
func (s *Server) CloseDebug() {
	s.debug.mu.Lock()
	ln := s.debug.ln
	s.debug.ln = nil
	s.debug.mu.Unlock()
	if ln != nil {
		_ = ln.Close()
	}
}
