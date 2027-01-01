package gateway

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"codexwebui/backend/internal/fsapi"
	"codexwebui/backend/internal/workspace"
)

// DirAuth 是飞牛「用户授权目录」读写接口（trimapi.Client）。
type DirAuth interface {
	List(uid int) ([]string, error)
	Remove(uid int, path string) error
}

// WorkspacesStore 是网关对工作区白名单的依赖（便于单测替身）。
type WorkspacesStore interface {
	List() []workspace.Entry
	Current() string
	Paths() []string
	Allows(abs string) bool
	Add(raw string) (workspace.Entry, error)
	Remove(raw string) error
	Rename(raw, name string) (workspace.Entry, error)
	SetCurrent(raw string) error
	Reorder(paths []string) error
}

type dirsPayload struct {
	Dirs      []string `json:"dirs"`
	UID       int      `json:"uid,omitempty"`
	Protected []string `json:"protected,omitempty"`
	Error     string   `json:"error,omitempty"`
}

// gatewayUID 取当前飞牛用户 uid：**只认 unix socket 通道上的 X-Trim-Userid**。
//
// 安全边界：飞牛网关校验登录态后才注入这个头；TCP 直连通道前面没有飞牛网关，
// 浏览器想写什么就写什么——认它就能伪造别人的 uid 去撤销别人目录的授权。
func gatewayUID(r *http.Request) (int, bool) {
	if channelOf(r) != ChannelUnix {
		return 0, false
	}
	v := strings.TrimSpace(r.Header.Get("X-Trim-Userid"))
	if v == "" {
		return 0, false
	}
	uid, err := strconv.Atoi(v)
	if err != nil || uid <= 0 {
		return 0, false
	}
	return uid, true
}

// ProtectedDirs 计算撤销后会让本应用「自断手脚」的目录 realpath。
func ProtectedDirs(dataDir, codexHome string) []string {
	out := make([]string, 0, 4)
	add := func(p string) {
		if strings.TrimSpace(p) == "" {
			return
		}
		real, err := filepath.EvalSymlinks(p)
		if err != nil {
			real = p
		}
		real = filepath.Clean(real)
		for _, have := range out {
			if have == real {
				return
			}
		}
		out = append(out, real)
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		add(dir)
		add(filepath.Dir(dir))
	}
	add(dataDir)
	add(codexHome)
	add(filepath.Join(dataDir, "codex-home"))
	return out
}

func (s *Server) protectedConflict(path string) (string, bool) {
	cleaned := filepath.Clean(path)
	for _, p := range s.deps.DirsProtected {
		guard := filepath.Clean(p)
		if guard == "" {
			continue
		}
		if cleaned == guard || isAncestorDir(cleaned, guard) || isAncestorDir(guard, cleaned) {
			return guard, true
		}
	}
	return "", false
}

func isAncestorDir(parent, child string) bool {
	if parent == child {
		return false
	}
	// 根目录 `/` 是任何绝对路径的祖先（单独处理，避免 "//" 匹配不上）。
	if parent == string(filepath.Separator) {
		return filepath.IsAbs(child)
	}
	return strings.HasPrefix(child, parent+string(filepath.Separator))
}

// handleListDirs 返回当前飞牛用户授权给本应用的目录。
func (s *Server) handleListDirs(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	uid, ok := gatewayUID(r)
	if !ok {
		writeJSON(w, http.StatusOK, dirsPayload{
			Dirs:  []string{},
			Error: "拿不到当前飞牛用户：请从飞牛桌面或 App 打开本应用（直连端口访问没有用户身份）",
		})
		return
	}
	if s.deps.DirAuth == nil {
		writeJSON(w, http.StatusOK, dirsPayload{
			Dirs: []string{}, UID: uid, Protected: s.deps.DirsProtected,
			Error: "本部署没有接飞牛目录接口",
		})
		return
	}
	dirs, err := s.deps.DirAuth.List(uid)
	if err != nil {
		writeJSON(w, http.StatusOK, dirsPayload{
			Dirs: []string{}, UID: uid, Protected: s.deps.DirsProtected, Error: err.Error(),
		})
		return
	}
	writeJSON(w, http.StatusOK, dirsPayload{Dirs: dirs, UID: uid, Protected: s.deps.DirsProtected})
}

// handleRemoveDir 撤销一个目录的授权（应用自身目录受保护，不可撤）。
func (s *Server) handleRemoveDir(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败"})
		return
	}
	p := filepath.Clean(strings.TrimSpace(req.Path))
	if !filepath.IsAbs(p) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "path 必须是绝对路径"})
		return
	}
	uid, ok := gatewayUID(r)
	if !ok {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "拿不到当前飞牛用户（请从飞牛桌面或 App 打开）"})
		return
	}
	if s.deps.DirAuth == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "本部署没有接飞牛目录接口"})
		return
	}
	if guard, blocked := s.protectedConflict(p); blocked {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "这是应用自己的目录（" + guard + "），不能撤销授权"})
		return
	}
	if err := s.deps.DirAuth.Remove(uid, p); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	dirs, err := s.deps.DirAuth.List(uid)
	if err != nil {
		writeJSON(w, http.StatusOK, dirsPayload{Dirs: []string{}, UID: uid, Protected: s.deps.DirsProtected, Error: err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, dirsPayload{Dirs: dirs, UID: uid, Protected: s.deps.DirsProtected})
}

// ---- 工作区路由 ----

func (s *Server) handleWorkspaces(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Workspaces == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "工作区存储未启用"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"data": s.deps.Workspaces.List(), "current": s.deps.Workspaces.Current()})
	case http.MethodPost:
		var body struct {
			Path string `json:"path"`
		}
		if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.Path) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "path 不能为空"})
			return
		}
		entry, err := s.deps.Workspaces.Add(body.Path)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": entry, "current": s.deps.Workspaces.Current()})
	case http.MethodDelete:
		p := r.URL.Query().Get("path")
		if err := s.deps.Workspaces.Remove(p); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "current": s.deps.Workspaces.Current()})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

func (s *Server) handleWorkspaceCurrent(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) || s.deps.Workspaces == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权或不可用"})
		return
	}
	var body struct {
		Path string `json:"path"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if err := s.deps.Workspaces.SetCurrent(body.Path); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "current": body.Path})
}

// handleWorkspaceOrder 重排工作区白名单（侧栏拖拽 / 菜单上移下移）。
func (s *Server) handleWorkspaceOrder(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) || s.deps.Workspaces == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权或不可用"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Paths []string `json:"paths"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if err := s.deps.Workspaces.Reorder(body.Paths); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": s.deps.Workspaces.List(), "current": s.deps.Workspaces.Current()})
}

func (s *Server) handleWorkspaceRename(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) || s.deps.Workspaces == nil {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权或不可用"})
		return
	}
	var body struct {
		Path string `json:"path"`
		Name string `json:"name"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	entry, err := s.deps.Workspaces.Rename(body.Path, body.Name)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": entry})
}

// ---- fs 浏览 / 可写探测 / 新建目录（不限工作区围栏，但要求绝对路径 + 登录） ----

// handleFSAccess 探测目录是否真实可写（落临时文件再删）。
func (s *Server) handleFSAccess(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Path string `json:"path"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	p := strings.TrimSpace(body.Path)
	if !filepath.IsAbs(p) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "path 必须是绝对路径"})
		return
	}
	// 若应用用户连父目录都无法穿越（trim_acl 未授），先返回不可读。
	if _, err := fsapi.Stat(p); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"exists": false, "writable": false, "error": err.Error()})
		return
	}
	err := workspace.ProbeWritable(p)
	res := map[string]any{"exists": true, "writable": err == nil}
	if err != nil {
		res["error"] = err.Error()
	}
	writeJSON(w, http.StatusOK, res)
}

// handleFSBrowse 列出服务器上的子目录，供「选择工作目录」的目录浏览器使用。
//
// 敏感接口（能枚举宿主机目录），因此同样挂 s.authorized；路径不限在工作区白名单内，
// 否则「把任意目录加为工作区」就无从操作。真正拦住越权的是会话 cwd 的白名单校验，
// 浏览本身只读。与 /api/fs（右侧栏文件树）的区别：只回目录、带 parent、带 hidden 开关。
func (s *Server) handleFSBrowse(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	q := r.URL.Query()
	p := strings.TrimSpace(q.Get("path"))
	if p == "" {
		p = s.defaultBrowsePath()
	}
	hidden := false
	if v := q.Get("hidden"); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			hidden = b
		}
	}
	res, err := fsapi.Browse(p, hidden, fsapi.DefaultBrowseLimit)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// defaultBrowsePath 是目录浏览器的起点：当前工作区 → 设置里的默认 cwd → 根目录。
func (s *Server) defaultBrowsePath() string {
	if s.deps.Workspaces != nil {
		if cur := s.deps.Workspaces.Current(); cur != "" {
			return cur
		}
	}
	if s.deps.Settings != nil {
		if p := s.deps.Settings.Get().DefaultCwd; p != "" {
			return p
		}
	}
	return string(filepath.Separator)
}

// handleFSMkdir 创建一层目录（只收单层名字，禁止分隔符、.、..）。
func (s *Server) handleFSMkdir(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Parent string `json:"parent"`
		Name   string `json:"name"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	parent := strings.TrimSpace(body.Parent)
	if !filepath.IsAbs(parent) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "parent 必须是绝对路径"})
		return
	}
	target, err := fsapi.Mkdir(parent, body.Name)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": target})
}

// effectiveBase 返回本次请求应暴露给前端 HTML 的 base 前缀（TCP 与调试通道恒为 ""）。
func (s *Server) effectiveBase(r *http.Request) string {
	if channelOf(r) != ChannelUnix {
		return ""
	}
	return s.baseOf(r)
}

// rewriteBaseHref 往 index.html 注入 <base href="{base}/">。
//
// 为什么必须注入：飞牛网关挂在 `/app/<name>` 前缀下，且 SPA 路由可能多级
// （`/app/<name>/callback`），没有 `<base>` 时 `./assets/x.js` 会按文档目录解析而 404。
// TCP 通道也要注入 `<base href="/">`，保证 `/callback` 下相对资源仍然对。
func rewriteBaseHref(b []byte, base string) []byte {
	base = strings.TrimRight(base, "/")
	href := base + "/"
	return []byte(strings.Replace(string(b), "<head>", "<head>\n    <base href=\""+href+"\">", 1))
}
