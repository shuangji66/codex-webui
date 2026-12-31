// Package manager 管 `codex app-server` 子进程与 thread 池。
//
// 一个 manager 持有**一个** app-server 进程（单进程多 thread，见 tech-selection §3），
// 维护 threadId → *thread.Thread 的运行时映射，负责：
//   - 拉起进程、initialize 握手、读循环；
//   - thread 的 start / resume / unsubscribe（订阅/退订）；
//   - 空闲回收（app-server 不会自动释放 thread，见 tech-selection §3.3）；
//   - 把服务端通知与审批请求按 threadId 分派到对应 thread。
package manager

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/appserver"
	"codexwebui/backend/internal/thread"
)

// 默认参数。
const (
	// defaultCallTimeout 是普通 RPC 的超时。
	defaultCallTimeout = 30 * time.Second
	// initTimeout 是 initialize 握手的超时。
	initTimeout = 20 * time.Second
	// MaxLoadedThreads 是并发已加载 thread 的软上限（超了卸载最久没动的）。
	// 参考 ccweb 的池默认 8；codex 每 thread 约 1–3 MB，留点余量。
	MaxLoadedThreads = 12
)

// Emitter 是 manager 向上层（hub）广播事件的最小接口。
type Emitter interface {
	Emit(threadID, kind string, data any)
}

// Options 是 manager 的启动参数。
type Options struct {
	Binary string
	Args   []string
	Dir    string
	Env    []string
	// Emitter 是事件广播出口（可为 nil，单测用）。
	Emitter Emitter
	// ClientVersion 是 clientInfo.version。
	ClientVersion string
	// BinaryProvider 是可选的动态二进制解析器：每次 Start/Restart 时调用，
	// 返回当前生效的 codex 可执行文件路径。nil 时回退到 Options.Binary。
	BinaryProvider func() string
	// EnvProvider 是可选的动态环境变量解析器：每次 Start/Restart 调用。nil 时用 Options.Env。
	EnvProvider func() []string
	// ExperimentalApi 决定 initialize 时是否声明 experimentalApi。
	// 必须为 true 才能用 turn/start.collaborationMode（Plan 模式）。
	ExperimentalApi bool
}

// Manager 管一个 app-server 进程和它的 thread 池。
type Manager struct {
	opts Options

	mu          sync.Mutex
	client      *appserver.Client
	lastBinary  string
	freshClient *appserver.Client
	freshBinary string
	threads     map[string]*thread.Thread
	// lastResume 记录 thread 上次活跃时间（回收用）。
	lastActive map[string]time.Time
	// subagents 是子代理 thread → 父 thread 的映射。
	//
	// 子代理 thread 不单独订阅（前端只订阅顶层会话），但它的审批请求会带着自己的
	// threadId 从同一条 stdio 连接发过来——不记这张表，manager 会按「没有对应 thread」
	// 回 -32601，审批直接被拒（design.md §5 标为未验证的那条）。
	subagents map[string]string
	closed    bool

	// earlyUsage 暂存「thread 还没在池子里时收到的 tokenUsage 通知」：
	// `thread/resume` 之后 codex 会立刻重放一条 `thread/tokenUsage/updated`，
	// 而它跑在 app-server 读循环 goroutine 上、`ensureThread` 跑在调用方 goroutine 上，
	// 两者有竞态——通知先到时 th 还是 nil，直接丢掉的话打开旧会话就没有上下文占用
	// （要等下一次请求才有）。这里按 threadId 暂存最后一条，ensureThread 建好后回填。
	earlyUsage map[string]json.RawMessage

	// globalNotif 接收**没有 threadId** 的通知（如 mcpServer/oauthLogin/completed、
	// account/login/completed），由网关装配（见 SetGlobalNotification）。
	//
	// 实现必须非阻塞、不能同步发 RPC：它跑在 app-server 读循环的 goroutine 上，
	// 同步等一个响应会等来一个只有这条读循环才能送到的包 → 死锁。
	globalNotif func(method string, params json.RawMessage)
	// notifHook 是任意带 threadId 通知的附加观察器（网关用来驱动本地消息队列：
	// turn/completed 后自动派发下一条）。实现必须非阻塞（内部异步处理），
	// 同样跑在 app-server 读循环 goroutine 上。
	notifHook func(threadID, method string, params json.RawMessage)
}

// New 创建 manager（尚未拉起进程）。
func New(opts Options) *Manager {
	if opts.ClientVersion == "" {
		opts.ClientVersion = "0.0.1"
	}
	if opts.Binary == "" {
		opts.Binary = "codex"
	}
	return &Manager{
		opts:       opts,
		threads:    make(map[string]*thread.Thread),
		lastActive: make(map[string]time.Time),
		subagents:  make(map[string]string),
		earlyUsage: make(map[string]json.RawMessage),
	}
}

// Start 拉起 app-server、完成 initialize 握手、启动读循环。
func (m *Manager) Start() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return errors.New("manager: 已关闭")
	}
	if m.client != nil {
		m.mu.Unlock()
		return nil
	}
	m.mu.Unlock()

	bin := m.opts.Binary
	if m.opts.BinaryProvider != nil {
		if resolved := m.opts.BinaryProvider(); resolved != "" {
			bin = resolved
		}
	}
	proc, err := appserver.Start(appserver.Config{
		Binary: bin,
		Args:   m.opts.Args,
		Dir:    m.opts.Dir,
		Env:    m.processEnv(),
	})
	if err != nil {
		return err
	}

	client := appserver.New(proc, m)
	go client.Run()

	// 客户端必须先发 initialize，再发 initialized 通知（顺序错了会死锁）。
	params := map[string]any{
		"clientInfo": map[string]any{
			"name":    "codex-webui",
			"version": m.opts.ClientVersion,
			"title":   "codex-webui",
		},
	}
	if m.opts.ExperimentalApi {
		params["capabilities"] = map[string]any{"experimentalApi": true}
	}
	if _, err := client.Call("initialize", params, initTimeout); err != nil {
		// 带上 stderr 尾部：codex 启动失败（如 CODEX_HOME 不可写、SQLite 打不开）会先把原因打到 stderr，
		// 只报 EOF 会让用户完全看不出该改哪里。
		tail := proc.StderrTail()
		_ = client.Close()
		if len(tail) > 0 {
			return fmt.Errorf("manager: initialize 失败: %w；stderr: %s", err, strings.Join(lastNLines(tail, 5), " | "))
		}
		return fmt.Errorf("manager: initialize 失败: %w", err)
	}
	if err := client.Notify("initialized", nil); err != nil {
		_ = client.Close()
		return fmt.Errorf("manager: initialized 通知失败: %w", err)
	}

	m.mu.Lock()
	m.client = client
	m.lastBinary = bin
	m.mu.Unlock()
	return nil
}

// Close 关闭 app-server 进程并清空 thread 池。
func (m *Manager) Close() error {
	m.mu.Lock()
	m.closed = true
	client := m.client
	m.client = nil
	m.threads = make(map[string]*thread.Thread)
	m.subagents = make(map[string]string)
	m.mu.Unlock()
	if client != nil {
		return client.Close()
	}
	return nil
}

// BinaryInUse 返回当前运行中的 app-server 二进制路径（未启动返回空串）。
func (m *Manager) BinaryInUse() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.client != nil && m.client.Process() != nil {
		// 记录启动时用的路径：存在 lastBinary 字段里。
		return m.lastBinary
	}
	return ""
}

// Restart 重启 app-server 子进程（用于切换 codex 版本或改进程级配置）。
//
// 采用「先起新、握手成功后再关旧」：
//   - 新版本若起不来（如二进制损坏、CODEX_HOME 不可写），旧进程继续服务，绝不把用户晾在离线状态；
//   - 新进程起来时不自动 resume 任何 thread（首次打开会话才 resume），因此与旧进程不会撞写者锁；
//     交接前把已加载 thread 逐一 unsubscribe 是多余的，直接关掉旧进程即可释放它的写者锁。
func (m *Manager) Restart() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return errors.New("manager: 已关闭")
	}
	old := m.client
	m.mu.Unlock()

	if err := m.startFresh(); err != nil {
		return err
	}

	m.mu.Lock()
	m.client = m.freshClient
	m.lastBinary = m.freshBinary
	m.freshClient = nil
	m.threads = make(map[string]*thread.Thread)
	m.lastActive = make(map[string]time.Time)
	m.subagents = make(map[string]string)
	m.mu.Unlock()

	if old != nil {
		_ = old.Close()
	}
	if m.opts.Emitter != nil {
		m.opts.Emitter.Emit("*", "app-server/restarted", map[string]any{"time": time.Now().UnixMilli()})
	}
	return nil
}

func (m *Manager) startFresh() error {
	bin := m.opts.Binary
	if m.opts.BinaryProvider != nil {
		if resolved := m.opts.BinaryProvider(); resolved != "" {
			bin = resolved
		}
	}
	proc, err := appserver.Start(appserver.Config{
		Binary: bin,
		Args:   m.opts.Args,
		Dir:    m.opts.Dir,
		Env:    m.processEnv(),
	})
	if err != nil {
		return err
	}
	client := appserver.New(proc, m)
	go client.Run()

	params := map[string]any{
		"clientInfo": map[string]any{"name": "codex-webui", "version": m.opts.ClientVersion, "title": "codex-webui"},
	}
	if m.opts.ExperimentalApi {
		params["capabilities"] = map[string]any{"experimentalApi": true}
	}
	if _, err := client.Call("initialize", params, initTimeout); err != nil {
		tail := proc.StderrTail()
		_ = client.Close()
		if len(tail) > 0 {
			return fmt.Errorf("新版本启动握手失败: %w；stderr: %s", err, strings.Join(lastNLines(tail, 5), " | "))
		}
		return fmt.Errorf("新版本启动握手失败: %w", err)
	}
	if err := client.Notify("initialized", nil); err != nil {
		_ = client.Close()
		return err
	}
	m.mu.Lock()
	m.freshClient = client
	m.freshBinary = bin
	m.mu.Unlock()
	return nil
}

// Client 返回底层客户端（未启动返回 nil）。
func (m *Manager) Client() *appserver.Client {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.client
}

// Alive 报告 app-server 是否在跑。
func (m *Manager) Alive() bool {
	m.mu.Lock()
	c := m.client
	m.mu.Unlock()
	if c == nil {
		return false
	}
	select {
	case <-c.Done():
		return false
	default:
		return true
	}
}

// ---- appserver.Handler 实现 ----

// SetGlobalNotification 注册「没有 threadId 的通知」的接收方（网关装配时调用一次）。
//
// 这类通知（mcpServer/oauthLogin/completed、account/login/completed）不带 threadId，
// 按 threadId 分派会被丢掉，但事件本身与任何会话都无关（比如 OAuth 授权完成）。
func (m *Manager) SetGlobalNotification(fn func(method string, params json.RawMessage)) {
	m.mu.Lock()
	m.globalNotif = fn
	m.mu.Unlock()
}

// SetThreadNotificationHook 注册 thread 通知的附加观察器（不替代原有分派）。
func (m *Manager) SetThreadNotificationHook(fn func(threadID, method string, params json.RawMessage)) {
	m.mu.Lock()
	m.notifHook = fn
	m.mu.Unlock()
}

// OnNotification 把通知按 threadId 分派给对应 thread；没有对应 thread 的丢弃。
func (m *Manager) OnNotification(method string, params json.RawMessage) {
	tid := extractThreadID(params)
	if tid == "" {
		m.mu.Lock()
		fn := m.globalNotif
		m.mu.Unlock()
		if fn != nil {
			fn(method, params)
		}
		return
	}
	m.mu.Lock()
	th := m.threads[tid]
	parent := m.threads[m.subagents[tid]]
	hook := m.notifHook
	m.mu.Unlock()
	if th == nil {
		// 子代理 thread 的通知：只有「服务端自己解掉了挂起请求」这一条要管——
		// 它的审批挂在父 thread 上，不转发的话那张卡片会一直留在界面上。
		if parent != nil && method == "serverRequest/resolved" {
			parent.HandleNotification(method, params)
		}
		// resume 后重放的 tokenUsage 通知：此时 thread 可能还没被 ensureThread 建出来
		// （读循环 goroutine 与调用方 goroutine 的竞态），暂存最后一条，建好后回填。
		if method == "thread/tokenUsage/updated" {
			m.mu.Lock()
			if m.earlyUsage == nil {
				m.earlyUsage = make(map[string]json.RawMessage)
			}
			m.earlyUsage[tid] = append(json.RawMessage(nil), params...)
			m.mu.Unlock()
		}
		// 其余未订阅的 thread 的通知：忽略（订阅后靠 snapshot 补全）。
		return
	}
	th.HandleNotification(method, params)
	// 在 Thread 状态更新完之后通知观察器：此时读 Snapshot 拿到的是本轮终态。
	if hook != nil {
		hook(tid, method, params)
	}
}

// OnRequest 把服务端请求（审批）分派给对应 thread；找不到的立刻回错误。
func (m *Manager) OnRequest(id json.RawMessage, method string, params json.RawMessage) {
	tid := extractThreadID(params)
	if tid != "" {
		m.mu.Lock()
		th := m.threads[tid]
		parentID := m.subagents[tid]
		parent := m.threads[parentID]
		client := m.client
		m.mu.Unlock()
		if th != nil && th.HandleRequest(id, method, params) {
			return
		}
		// 子代理 thread 的请求：交给父 thread 挂起展示（前端只订阅顶层会话）。
		if parent != nil && parent.HandleChildRequest(id, method, params, tid) {
			return
		}
		if client != nil {
			_ = client.ReplyError(id, -32601, "没有对应的 thread 处理该请求")
		}
		return
	}
	// 没有 threadId 的请求：回错误，别让 codex 干等。
	m.mu.Lock()
	client := m.client
	m.mu.Unlock()
	if client != nil {
		_ = client.ReplyError(id, -32601, "未识别的服务端请求: "+method)
	}
}

// extractThreadID 从 params 里取 threadId（不同方法字段名基本一致）。
func extractThreadID(params json.RawMessage) string {
	if len(params) == 0 {
		return ""
	}
	var p struct {
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(params, &p)
	return p.ThreadID
}

// ---- thread 池 ----

// getThread 返回已订阅的 thread（没有返回 nil）。
func (m *Manager) getThread(id string) *thread.Thread {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.threads[id]
}

// Thread 返回 thread 状态对象（可能为 nil）。
func (m *Manager) Thread(id string) *thread.Thread { return m.getThread(id) }

// threadSender 把 thread 的调用转给当前 client。
// 每次调用都重新取 client（重连后旧 sender 仍能用）。
type threadSender struct{ m *Manager }

func (s threadSender) Call(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	c := s.m.Client()
	if c == nil {
		return nil, errors.New("manager: app-server 未启动")
	}
	return c.Call(method, params, timeout)
}

func (s threadSender) Notify(method string, params any) error {
	c := s.m.Client()
	if c == nil {
		return errors.New("manager: app-server 未启动")
	}
	return c.Notify(method, params)
}

func (s threadSender) Reply(id json.RawMessage, result any) error {
	c := s.m.Client()
	if c == nil {
		return errors.New("manager: app-server 未启动")
	}
	return c.Reply(id, result)
}

func (s threadSender) ReplyError(id json.RawMessage, code int, message string) error {
	c := s.m.Client()
	if c == nil {
		return errors.New("manager: app-server 未启动")
	}
	return c.ReplyError(id, code, message)
}

// ensureThread 返回（或创建）thread 状态对象，并登记活跃时间。
func (m *Manager) ensureThread(id string) *thread.Thread {
	m.mu.Lock()
	th := m.threads[id]
	var early json.RawMessage
	if th == nil {
		th = thread.New(id, threadSender{m: m}, m.opts.Emitter)
		// 在这个 thread 的 item 里发现子代理 thread id 时登记归属：
		// 子代理的审批请求随后会带着自己的 threadId 过来，OnRequest 靠这张表转给父 thread。
		parent := id
		th.SetSubagentHook(func(childID string) { m.registerSubagent(parent, childID) })
		m.threads[id] = th
		// 取出「thread 还没建出来时先到的」tokenUsage 通知（resume 重放的那条）。
		if early = m.earlyUsage[id]; len(early) > 0 {
			delete(m.earlyUsage, id)
		}
	}
	m.lastActive[id] = time.Now()
	m.mu.Unlock()
	// 回填放在锁外：HandleNotification 会触发事件广播（Emitter 可能做阻塞操作），
	// 不能在持着 m.mu 时调。
	if len(early) > 0 {
		th.HandleNotification("thread/tokenUsage/updated", early)
	}
	return th
}

// registerSubagent 登记「子代理 thread → 父 thread」的归属关系。
//
// 子代理 thread 不订阅、不进 m.threads（它没有自己的前端会话），只记这张表：
// OnRequest 靠它把子代理发来的审批请求转到父 thread 上挂起。
// 同一个子代理 id 反复出现（item/started 与 item/completed 各带一次）是常态，
// 幂等即可。
func (m *Manager) registerSubagent(parentID, childID string) {
	if parentID == "" || childID == "" || parentID == childID {
		return
	}
	m.mu.Lock()
	m.subagents[childID] = parentID
	m.mu.Unlock()
}

// forgetThread 把 thread 从池里删掉（unsubscribe 后调）。
func (m *Manager) forgetThread(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.threads, id)
	delete(m.lastActive, id)
	delete(m.earlyUsage, id)
	// 它名下的子代理归属一起清掉（父 thread 不在了，留着会指向空对象）。
	for child, parent := range m.subagents {
		if parent == id {
			delete(m.subagents, child)
		}
	}
	delete(m.subagents, id)
}

// LoadedIDs 返回当前订阅（已加载）的 thread id 列表。
func (m *Manager) LoadedIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.threads))
	for id := range m.threads {
		out = append(out, id)
	}
	return out
}

// ReclaimIdle 回收超过 idle 没有活动的 thread（发 thread/unsubscribe）。
// app-server 不会自动释放 thread；unsubscribe 后约 60 秒 grace period 才 unload。
func (m *Manager) ReclaimIdle(idle time.Duration) []string {
	cutoff := time.Now().Add(-idle)
	m.mu.Lock()
	var victims []string
	for id, at := range m.lastActive {
		if at.Before(cutoff) {
			victims = append(victims, id)
		}
	}
	m.mu.Unlock()

	for _, id := range victims {
		// unsubscribe 失败也无所谓：下一轮还会再试。
		_, _ = threadSender{m: m}.Call("thread/unsubscribe", map[string]any{"threadId": id}, defaultCallTimeout)
		m.forgetThread(id)
	}
	return victims
}

// Caller 返回一个惰性 Caller（每次调用取当前 client），给 history 这类
// 「构造时机早于 app-server 启动」的依赖用。
func (m *Manager) Caller() Caller { return managerCaller{m: m} }

// Caller 是 manager 对 appserver 客户端的最小依赖（history 用）。
type Caller interface {
	Call(method string, params any, timeout time.Duration) (json.RawMessage, error)
}

type managerCaller struct{ m *Manager }

func (c managerCaller) Call(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	cl := c.m.Client()
	if cl == nil {
		return nil, errors.New("manager: app-server 未启动")
	}
	return cl.Call(method, params, timeout)
}

func lastNLines(lines []string, n int) []string {
	var nonEmpty []string
	for _, l := range lines {
		l = strings.TrimSpace(l)
		if l != "" {
			nonEmpty = append(nonEmpty, l)
		}
	}
	if len(nonEmpty) > n {
		return nonEmpty[len(nonEmpty)-n:]
	}
	return nonEmpty
}

func (m *Manager) processEnv() []string {
	if m.opts.EnvProvider != nil {
		if env := m.opts.EnvProvider(); len(env) > 0 {
			return env
		}
	}
	return m.opts.Env
}
