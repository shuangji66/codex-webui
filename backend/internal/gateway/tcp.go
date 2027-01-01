package gateway

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/settings"
)

// TCPListenHost 是「端口访问」监听的地址：**只监听 IPv4**（0.0.0.0）。
//
// 不写 ":1618" 是因为那样在双栈机器上会同时绑 IPv6（[::]），等于把入口也开到
// IPv6 网络上；很多 NAS 的 IPv6 防火墙策略与 IPv4 不一致，用户以为「只开了内网」，
// 实际从 IPv6 也能进。要改绑定地址属于部署决策，不开放成设置项。
const TCPListenHost = "0.0.0.0"

// tcpState 是 TCP 直连通道（「端口访问」）的监听状态。
//
// 端口来自设置（默认 1618），可以在运行期改：新端口先 bind 成功，才切换过去，
// 所以「端口被占用 / 权限不足」不会把已经在用的入口弄丢。
type tcpState struct {
	mu sync.Mutex
	// ln 是当前正在接受的 listener；nil 表示没有在监听。
	ln net.Listener
	// srv 是当前 listener 对应的 http.Server；关闭端口访问时要连活动连接一起断开。
	srv *http.Server
	// retired 是换端口时留下的旧 http.Server：旧连接还挂在上面，
	// 关闭端口访问时要一并 Close（只关 listener 的话这些页面会继续可用）。
	retired []*http.Server
	// port 是当前正在监听的端口（不是设置里的目标端口）。
	port int
	// lastErr 是最近一次 bind 失败的原因；成功后清空。
	lastErr string

	// conns 按 http.Server 记录已 hijack 的 TCP WebSocket 底层连接：
	// http.Server.Close() 不会关闭 StateHijacked 连接，关闭端口访问时必须显式关掉它们，
	// 且只关属于旧 srv 的连接，避免延迟关闭期间重开的新连接被误杀。
	conns   map[*http.Server]map[net.Conn]struct{}
	connsMu sync.Mutex
}

// configuredTCPPort 返回设置里要求的 TCP 端口。
func (s *Server) configuredTCPPort() int {
	if s.deps.Settings != nil {
		return s.deps.Settings.TCPPort()
	}
	return settings.DefaultTCPPort
}

// TCPStatus 返回正在监听的端口、是否在监听，以及最近一次绑定失败的原因。
// 供 /api/info 给「设置 → 访问」展示真实状态。
func (s *Server) TCPStatus() (port int, listening bool, errText string) {
	s.tcp.mu.Lock()
	defer s.tcp.mu.Unlock()
	return s.tcp.port, s.tcp.ln != nil, s.tcp.lastErr
}

// bindTCP 只在指定端口上 bind（不开始服务、不改监听状态）。
//
// 拆出它是因为「开启端口访问」必须**先 bind 校验、再落盘访问密码、最后才开始服务**：
// 直接 ListenTCP 会先开始接请求，而密码摘要还没写进设置（Guard 现读设置，此时
// 密码为空 = 该通道免密）——新端口会有一小段免密窗口。
func (s *Server) bindTCP(port int) (net.Listener, error) {
	if !settings.ValidTCPPort(port) {
		return nil, fmt.Errorf("gateway: TCP 端口 %d 越界（%d–%d）", port, settings.MinTCPPort, settings.MaxTCPPort)
	}
	addr := net.JoinHostPort(TCPListenHost, strconv.Itoa(port))
	ln, err := net.Listen("tcp4", addr)
	if err != nil {
		s.tcp.mu.Lock()
		s.tcp.lastErr = err.Error()
		s.tcp.mu.Unlock()
		return nil, fmt.Errorf("gateway: 监听 TCP %s: %w", addr, err)
	}
	return ln, nil
}

// serveTCP 接管一个已经 bind 好的 listener：切换监听状态、开始服务并关掉旧 listener。
func (s *Server) serveTCP(port int, ln net.Listener) {
	var srv *http.Server
	srv = &http.Server{
		Handler:           s.ChannelHandler(ChannelTCP, ""),
		ReadHeaderTimeout: 10 * time.Second,
		ConnContext: func(ctx context.Context, _ net.Conn) context.Context {
			// 记录连接所属的 *http.Server，关闭旧 server 时只断它的 WS 连接。
			return context.WithValue(ctx, tcpServerKey{}, srv)
		},
	}

	s.tcp.mu.Lock()
	oldLn, oldSrv := s.tcp.ln, s.tcp.srv
	s.tcp.ln = ln
	s.tcp.srv = srv
	s.tcp.port = port
	s.tcp.lastErr = ""
	if oldSrv != nil {
		s.tcp.retired = append(s.tcp.retired, oldSrv)
	}
	s.tcp.mu.Unlock()

	go func() {
		err := srv.Serve(ln)
		// 换端口时我们会主动关掉旧 listener，那属于正常路径，不要刷日志。
		if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			log.Printf("TCP 访问端口 %d 退出: %v", port, err)
		}
	}()
	if oldLn != nil {
		_ = oldLn.Close()
	}
}

// ListenTCP 在指定端口上（重新）监听 HTTP 服务（只绑 IPv4）。
//
// 关键取舍：先 bind 新端口，成功后才关掉旧 listener。端口冲突或权限不足时
// 旧入口继续可用，用户还能从设置页改回去；失败原因记进 TCPStatus。
// 只关 listener、不关旧 http.Server：已经打开的页面与 WebSocket 不因为换端口
// 被踢下线（旧连接自然结束），旧 server 记进 retired 等关闭端口访问时统一清理。
func (s *Server) ListenTCP(port int) error {
	ln, err := s.bindTCP(port)
	if err != nil {
		return err
	}
	s.serveTCP(port, ln)
	return nil
}

// detachTCP 把当前监听状态整体摘下，交给调用方关闭。
//
// 先把状态清空再关：调用方拿到的是一份快照，之后即使有人立刻重新开启端口，
// 也不会被这次关闭误伤（旧 http.Server 与新 server 是两个对象）。
func (s *Server) detachTCP() (net.Listener, []*http.Server) {
	s.tcp.mu.Lock()
	defer s.tcp.mu.Unlock()
	ln := s.tcp.ln
	srvs := append([]*http.Server(nil), s.tcp.retired...)
	if s.tcp.srv != nil {
		srvs = append(srvs, s.tcp.srv)
	}
	s.tcp.ln = nil
	s.tcp.srv = nil
	s.tcp.retired = nil
	s.tcp.port = 0
	s.tcp.lastErr = ""
	return ln, srvs
}

// CloseTCP 立即停止端口访问：关闭监听并断开全部已建立的 TCP 连接（含 WebSocket）。
//
// 关闭端口访问是安全动作，不能只停 listener：那样已经打开的页面会继续可用，
// 直到自己断开为止。换端口走的是 ListenTCP（只关旧 listener），不要混用。
func (s *Server) CloseTCP() {
	ln, srvs := s.detachTCP()
	if ln != nil {
		_ = ln.Close()
	}
	// 先关 tracked hijacked WS（含会话与终端通道），再关普通连接。
	s.closeTrackedTCPConns(srvs)
	for _, srv := range srvs {
		// Close 会关闭 listener 与普通活动连接，正好是「关掉端口访问」的语义。
		_ = srv.Close()
	}
}

// StopTCPGracefully 立即停止接受新连接（释放端口），延迟断开已有连接。
//
// 关闭端口访问时用：先把 listener 关掉、端口立刻可再次绑定，已有连接再活
// delay 这段时间——足够让「保存成功」的响应送出去，也避免立刻重开端口时
// 旧的延迟关闭把新 listener 一起带走。
func (s *Server) StopTCPGracefully(delay time.Duration) {
	ln, srvs := s.detachTCP()
	if ln != nil {
		_ = ln.Close()
	}
	if len(srvs) == 0 {
		return
	}
	go func() {
		time.Sleep(delay)
		// 只关属于旧 srvs 的 tracked 连接：delay 期间若用户重开了端口，
		// 新 server 的新连接不在列表里，不会被这次延迟关闭误伤。
		s.closeTrackedTCPConns(srvs)
		for _, srv := range srvs {
			_ = srv.Close()
		}
	}()
}

// trackTCPConn 把一条 TCP 通道上的 hijacked WebSocket 连接登记到它所属的 http.Server 名下。
func (s *Server) trackTCPConn(r *http.Request, conn net.Conn) {
	if channelOf(r) != ChannelTCP || conn == nil {
		return
	}
	srv, _ := r.Context().Value(tcpServerKey{}).(*http.Server)
	if srv == nil {
		return
	}
	s.tcp.connsMu.Lock()
	defer s.tcp.connsMu.Unlock()
	if s.tcp.conns == nil {
		s.tcp.conns = make(map[*http.Server]map[net.Conn]struct{})
	}
	m := s.tcp.conns[srv]
	if m == nil {
		m = make(map[net.Conn]struct{})
		s.tcp.conns[srv] = m
	}
	m[conn] = struct{}{}
}

type tcpServerKey struct{}

func (s *Server) untrackTCPConn(conn net.Conn) {
	s.tcp.connsMu.Lock()
	defer s.tcp.connsMu.Unlock()
	for srv, m := range s.tcp.conns {
		delete(m, conn)
		if len(m) == 0 {
			delete(s.tcp.conns, srv)
		}
	}
}

func (s *Server) closeTrackedTCPConns(srvs []*http.Server) {
	targets := make(map[*http.Server]bool, len(srvs))
	for _, srv := range srvs {
		targets[srv] = true
	}
	s.tcp.connsMu.Lock()
	var conns []net.Conn
	for srv, m := range s.tcp.conns {
		if !targets[srv] {
			continue
		}
		for c := range m {
			conns = append(conns, c)
		}
		delete(s.tcp.conns, srv)
	}
	s.tcp.connsMu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
}

// loginSource 取限流用的来源标识：**只认 TCP 连接的 RemoteAddr**。
//
// 不看 X-Forwarded-For / X-Real-IP：端口访问是浏览器直连本进程，这些头是客户端
// 随手写的——认了它，攻击者每次换一个头就是一条新记录，限流形同虚设。
func loginSource(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || host == "" {
		return r.RemoteAddr
	}
	return host
}

// authzChannelOf 把网关通道映射到 authz.Channel（鉴权规则按通道判定）。
func authzChannelOf(r *http.Request) authz.Channel {
	switch channelOf(r) {
	case ChannelUnix:
		return authz.ChannelUnix
	case ChannelDebug:
		return authz.ChannelDebug
	default:
		return authz.ChannelTCP
	}
}
