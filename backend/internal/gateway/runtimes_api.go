// 「设置 → 运行时」：内置托管运行时的统一门面（对齐 ccweb 的注册制接口）。
//
// ## 为什么单独一组接口而不是塞进「部署」页
//
// 「部署」页管的是 codex 自己的二进制（换版本要重启 app-server）；这里管的是
// 本应用依赖的运行时（Node.js / Python / 浏览器 / Office 引擎 / 中文字体 /
// 可选 CLI）。两者的下载源、版本线与生效方式都不同，混在一起会让人以为装
// codex 顺带把这些也装了。
//
// ## 门面层不动底层安装器
//
// 各运行时各有验证过的下载器与后台任务状态机（runtimebin / browserbin /
// officebin / officefonts / clitool），统一只发生在 internal/runtimereg 这一层：
// 对界面暴露同一种 BuiltinItem 结构与一组动作（install / cancel / check /
// update / prune / remove）。
//
// **本应用不托管命令沙箱依赖（bubblewrap）**：codex 自己的沙箱由它 vendor 树里
// 自带的 bwrap 提供（见 codexbin），不需要面板再装一份。
//
// **自定义运行时暂不做**：ccweb 那套「模型下载 + runtime_register 落位」需要
// 配套的 MCP 工具与审批链路，codex-webui 目前没有内置 MCP 服务，先不引入。
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"codexwebui/backend/internal/browserbin"
	"codexwebui/backend/internal/clitool"
	"codexwebui/backend/internal/officebin"
	"codexwebui/backend/internal/runtimebin"
	"codexwebui/backend/internal/runtimepath"
	"codexwebui/backend/internal/runtimereg"
)

// registrySnapshot 是运行时页一次性拉走的全量快照。
type registrySnapshot struct {
	Builtin []runtimereg.BuiltinItem `json:"builtin"`
	// Supported 与内置语言运行时一致：Linux x64 / arm64 才有预编译运行时。
	Supported bool `json:"supported"`
	// NodeReady / PythonReady 给将来的 MCP 工具判断底座可用性用（前端可不读）。
	NodeReady   bool `json:"node_ready,omitempty"`
	PythonReady bool `json:"python_ready,omitempty"`
}

// managedPathDirs 返回该软链进稳定 bin 目录的**真实命令目录**（按优先级）。
//
// **Python venv 的 bin 不在这里**：CPython 靠 sys.executable 向上找 pyvenv.cfg
// 判定自己是不是在 venv 里，经软链启动会退回基础解释器（`import docx` 报
// ModuleNotFoundError，实测）。所以 Python 那条目录由装配层**原样**放进 PATH
// （venv 路径 `python/office-venv` 固定，升级 Python 只是换里面的符号链接），
// 只有 node 与可选 CLI 走稳定 bin 目录的软链。
//
// **顺序有意义**：语言运行时在前，可选 CLI 在后——第三方命令绝不顶掉托管底座。
func (s *Server) managedPathDirs() []string {
	var dirs []string
	if s.deps.Runtimes != nil {
		dirs = append(dirs, s.deps.Runtimes.LinkedPathDirs()...)
	}
	for _, m := range []*clitool.Manager{s.deps.GH, s.deps.Glab, s.deps.LarkCLI, s.deps.DWS, s.deps.WeComCLI} {
		if m != nil {
			dirs = append(dirs, m.PathDirs()...)
		}
	}
	return dirs
}

// syncRuntimePath 把当前生效的可执行文件重刷进稳定 bin 目录（见 internal/runtimepath）。
//
// **PATH 里放的是那个稳定目录**（装配层注入），所以装完 / 升级 / 删除运行时之后
// 只要重刷软链就立即生效——不必重启 app-server（那会打断正在跑的会话）。
// 失败只记日志：软链没刷上只影响「新装的命令能不能直接敲」，不影响运行时本身。
func (s *Server) syncRuntimePath() {
	if s.deps.RuntimeBinDir == "" {
		return
	}
	if _, err := runtimepath.Sync(s.deps.RuntimeBinDir, s.managedPathDirs()); err != nil {
		s.log.Printf("刷新托管运行时命令目录失败（新装的命令可能需要重启进程才能直接敲）: %v", err)
	}
}

// runtimeReg 组装统一门面注册表（允许单测只往 deps 塞部分 Manager）。
func (s *Server) runtimeReg() *runtimereg.Registry {
	return runtimereg.New(runtimereg.Deps{
		Lang:    s.deps.Runtimes,
		Browser: s.deps.Browser,
		Office:  s.deps.Office,
		GH:      s.deps.GH,
		Glab:    s.deps.Glab,
		Lark:    s.deps.LarkCLI,
		DWS:     s.deps.DWS,
		WeCom:   s.deps.WeComCLI,
	})
}

// handleRuntimeRegistry 对应 GET /api/runtimes/registry（挂 s.authed）。
func (s *Server) handleRuntimeRegistry(w http.ResponseWriter, r *http.Request) {
	// 每次拉快照顺手重刷软链：安装是后台任务，装完时前端正在轮询这个接口，
	// 于是「装好」与「命令可直接敲」之间没有额外延迟，也不需要重启进程。
	s.syncRuntimePath()
	snap := registrySnapshot{
		Builtin:   s.runtimeReg().Builtin(r.Context()),
		Supported: runtimebin.Supported(),
	}
	if s.deps.Runtimes != nil {
		snap.NodeReady = s.deps.Runtimes.NodeInstalled()
		snap.PythonReady = s.deps.Runtimes.PyInstalled()
	}
	writeJSON(w, http.StatusOK, snap)
}

// handleBuiltinRuntimeAction 对应 POST /api/runtimes/builtin/{action}
// （action = install / cancel / check / update / prune；挂 s.authed）。
func (s *Server) handleBuiltinRuntimeAction(w http.ResponseWriter, r *http.Request) {
	action := strings.TrimPrefix(r.URL.Path, "/api/runtimes/builtin/")
	if action == r.URL.Path || strings.Contains(action, "/") {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作"})
		return
	}
	var body struct {
		ID string `json:"id"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败: " + err.Error()})
			return
		}
	}
	id := strings.TrimSpace(body.ID)
	reg := s.runtimeReg()
	ctx := r.Context()
	// 「检查更新」不带 id = 查全部已安装项（页头那个按钮走这条）。
	if action == "check" && id == "" {
		// 总超时 60 秒：与 runtimereg.CheckTimeout 一致，避免客户端断开后任务挂死。
		cctx, cancel := context.WithTimeout(ctx, runtimereg.CheckTimeout)
		defer cancel()
		reg.CheckAll(cctx)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	var err error
	switch action {
	case "install":
		err = reg.Install(ctx, id)
	case "cancel":
		err = reg.Cancel(id)
	case "check":
		err = reg.CheckOne(ctx, id)
	case "update":
		err = reg.Update(ctx, id)
	case "prune":
		err = reg.Prune(id)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未知操作: " + action})
		return
	}
	if err != nil {
		writeBuiltinRegistryError(w, err)
		return
	}
	s.syncRuntimePath()
	s.syncBuiltinMCP()
	s.broadcastRuntimesChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleBuiltinRuntimeRemove 对应 DELETE /api/runtimes/builtin?id=...（也兼容 body {id}）。
func (s *Server) handleBuiltinRuntimeRemove(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" && r.Body != nil {
		var body struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body)
		id = strings.TrimSpace(body.ID)
	}
	if err := s.runtimeReg().RemoveFiles(id); err != nil {
		writeBuiltinRegistryError(w, err)
		return
	}
	s.syncRuntimePath()
	s.syncBuiltinMCP()
	s.broadcastRuntimesChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// syncBuiltinMCP 在运行时安装 / 删除之后同步内置 MCP 服务（Office 装好才注册、
// 删掉就摘掉）。失败只记日志：注册状态同步不上不影响运行时本身的结论。
func (s *Server) syncBuiltinMCP() {
	if err := s.EnsureBuiltinMCP(); err != nil {
		s.log.Printf("同步内置 MCP 服务失败: %v", err)
	}
}

func writeBuiltinRegistryError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, runtimereg.ErrUnknownID), errors.Is(err, runtimebin.ErrBadTarget),
		errors.Is(err, runtimebin.ErrUnsupported):
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
	case errors.Is(err, runtimereg.ErrUnsupportedAction), errors.Is(err, runtimebin.ErrBusy),
		errors.Is(err, runtimebin.ErrNotReady), errors.Is(err, runtimebin.ErrNoUpdate),
		errors.Is(err, browserbin.ErrBusy), errors.Is(err, browserbin.ErrNoNode),
		errors.Is(err, officebin.ErrBusy), errors.Is(err, officebin.ErrNoNode),
		errors.Is(err, officebin.ErrNoNpm), errors.Is(err, clitool.ErrBusy),
		errors.Is(err, clitool.ErrNotReady), errors.Is(err, clitool.ErrNoUpdate):
		writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
	case errors.Is(err, runtimebin.ErrChecksum):
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
	default:
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
	}
}

// broadcastRuntimesChanged 通知所有设备「运行时清单变了，重拉一次」（不带载荷）。
//
// 走 hub.BroadcastAll（系统级通知，不按 topic）：一条 WS 只维护一个会话 topic，
// 而运行时页是全局的——订阅了任意会话的连接都该收到。
func (s *Server) broadcastRuntimesChanged() {
	if s.deps.Hub != nil {
		s.deps.Hub.BroadcastAll("runtimes.changed", nil)
	}
}
