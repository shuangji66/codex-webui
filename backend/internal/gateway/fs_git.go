package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"codexwebui/backend/internal/fsapi"
	"codexwebui/backend/internal/gitctl"
)

// errCwdForbidden 区分「目录不存在」与「目录未授权」，前者 400、后者 403。
var errCwdForbidden = errors.New("目录未授权")

// authorizedCwd 校验请求里的 cwd：先确认是真实目录，再确认落在授权工作区内。
//
// 返回的是**解析符号链接后的真实路径**：围栏必须以真实路径为锚点。
func (s *Server) authorizedCwd(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("缺少 cwd")
	}
	if !filepath.IsAbs(raw) {
		return "", errors.New("cwd 必须是绝对路径")
	}
	real, err := filepath.EvalSymlinks(filepath.Clean(raw))
	if err != nil {
		return "", err
	}
	st, err := os.Stat(real)
	if err != nil {
		return "", err
	}
	if !st.IsDir() {
		return "", fmt.Errorf("%s 不是目录", real)
	}
	if err := s.ensureCwdAuthorized(real); err != nil {
		return "", errCwdForbidden
	}
	return real, nil
}

// ensureCwdAuthorized 确认一个（已解析符号链接的）绝对路径落在授权范围内。
//
// 授权口径与 `fencePath` 一致：AllowedRoots（「设置 → CLI」的路径围栏）为空时不限制
// （本机自托管默认）；配了围栏时路径必须落在某个 AllowedRoots 里，或者命中工作区
// 白名单（workspaces.json，侧栏里显式添加过的目录）。
//
// **不要把工作区白名单单独当成围栏**：会话 cwd 可以来自外部 CLI 建的 thread
// （syncExternalThreads），那样右栏会整片 403；围栏的判定口径必须只有一份。
func (s *Server) ensureCwdAuthorized(abs string) error {
	roots := s.deps.Settings.Get().AllowedRoots
	if len(roots) == 0 {
		return nil
	}
	for _, root := range roots {
		if withinAnyRoot(abs, root) {
			return nil
		}
	}
	if s.deps.Workspaces != nil && s.deps.Workspaces.Allows(abs) {
		return nil
	}
	return errForbiddenPath
}

func withinAnyRoot(abs, root string) bool {
	root = strings.TrimSpace(root)
	if root == "" {
		return false
	}
	r, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	if rr, err := filepath.EvalSymlinks(r); err == nil {
		r = rr
	}
	return abs == r || strings.HasPrefix(abs, r+string(os.PathSeparator))
}

func (s *Server) writeCwdError(w http.ResponseWriter, err error) {
	code := http.StatusBadRequest
	if errors.Is(err, errCwdForbidden) {
		code = http.StatusForbidden
		err = errors.New("目录未授权：请先在左侧「工作区」里添加该目录")
	}
	writeJSON(w, code, map[string]any{"error": err.Error()})
}

// fencePath 校验并解析一个路径（供会话 cwd 等「路径可能不存在」的场景用）。
//   - 必须在 AllowedRoots 里（若配置了围栏）；
//   - 先 EvalSymlinks 再比对（防软链接越界）。
func (s *Server) fencePath(raw string) (string, error) {
	if raw == "" {
		return "", errEmptyPath
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	real := evalSymlinksAllowMissing(abs)
	roots := s.deps.Settings.Get().AllowedRoots
	if len(roots) == 0 {
		return real, nil
	}
	for _, root := range roots {
		if withinAnyRoot(real, root) {
			return real, nil
		}
	}
	return "", errForbiddenPath
}

// evalSymlinksAllowMissing 解析路径里的符号链接；目标可能还不存在时，把最深已存在
// 祖先解析掉再把剩余分量拼回去。直接对不存在的路径 EvalSymlinks 会失败并回落到
// 原路径，那样「授权目录里的软链 → 外部目录 / 还不存在的子路径」就会绕过围栏。
func evalSymlinksAllowMissing(abs string) string {
	if real, err := filepath.EvalSymlinks(abs); err == nil {
		return real
	}
	cur := filepath.Clean(abs)
	var tail []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(abs)
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			return filepath.Join(append([]string{real}, tail...)...)
		}
	}
}

func (s *Server) openFsRoot(w http.ResponseWriter, r *http.Request) (*fsapi.Root, bool) {
	cwd, err := s.authorizedCwd(r.URL.Query().Get("cwd"))
	if err != nil {
		s.writeCwdError(w, err)
		return nil, false
	}
	root, err := fsapi.OpenRoot(cwd)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return nil, false
	}
	return root, true
}

// ---- 文件 API ----

// handleFsTree 列出工作区内的一层目录（懒加载的树每次只请求一层）。
func (s *Server) handleFsTree(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	hidden := boolQuery(r, "hidden")
	listing, err := root.List(r.URL.Query().Get("path"), hidden, intQuery(r, "limit"))
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, listing)
}

// handleFsSearch 是文件页顶部的搜索：按名字/相对路径子串在工作区里找。
func (s *Server) handleFsSearch(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	listing, err := root.Search(r.Context(), r.URL.Query().Get("q"), boolQuery(r, "hidden"), intQuery(r, "limit"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, listing)
}

// handleFsFile 返回文本预览；超大文件截断，二进制文件只返回元数据。
func (s *Server) handleFsFile(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing path"})
		return
	}
	file, err := root.Read(rel, 0)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, file)
}

// handleFsStat 只回路径是否存在、是否目录、多大。
func (s *Server) handleFsStat(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing path"})
		return
	}
	info, relPath, err := root.Stat(rel)
	if err != nil {
		code := http.StatusBadRequest
		switch {
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, os.ErrNotExist):
			code = http.StatusNotFound
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":     relPath,
		"dir":      info.IsDir(),
		"size":     info.Size(),
		"mtime":    info.ModTime().Unix(),
		"mtime_ms": info.ModTime().UnixMilli(),
	})
}

// maxFsWriteBody 是 `/api/fs/write` 的请求体上限。
const maxFsWriteBody = fsapi.MaxWriteBytes*6 + 64<<10

// handleFsWrite 把一份文本写回工作区里已有的文件（右侧栏编辑器用）。
//
// expected_mtime_ms 必填且必须与磁盘现状一致——磁盘被别人改过就 409。
func (s *Server) handleFsWrite(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	var req struct {
		Cwd             string  `json:"cwd"`
		Path            string  `json:"path"`
		Content         *string `json:"content"`
		ExpectedMtimeMs *int64  `json:"expected_mtime_ms"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxFsWriteBody)).Decode(&req); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "请求体过大"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败: " + err.Error()})
		return
	}
	if req.Content == nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing content"})
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing path"})
		return
	}
	if req.ExpectedMtimeMs == nil || *req.ExpectedMtimeMs <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing expected_mtime_ms"})
		return
	}
	cwd, err := s.authorizedCwd(req.Cwd)
	if err != nil {
		s.writeCwdError(w, err)
		return
	}
	root, err := fsapi.OpenRoot(cwd)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	file, err := root.Write(req.Path, []byte(*req.Content), *req.ExpectedMtimeMs)
	if err != nil {
		code := http.StatusBadRequest
		var we *fsapi.WriteError
		switch {
		case errors.Is(err, fsapi.ErrConflict):
			code = http.StatusConflict
		case errors.Is(err, fsapi.ErrTooBig):
			code = http.StatusRequestEntityTooLarge
		case errors.Is(err, fsapi.ErrNotText):
			code = http.StatusUnsupportedMediaType
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, fsapi.ErrMtimeRequired):
			code = http.StatusBadRequest
		case errors.Is(err, os.ErrNotExist):
			code = http.StatusNotFound
		}
		msg := err.Error()
		if errors.As(err, &we) {
			msg = we.Msg
		}
		writeJSON(w, code, map[string]any{"error": msg})
		return
	}
	writeJSON(w, http.StatusOK, file)
}

// attachmentHeader 生成 Content-Disposition：文件名走 RFC 2231，中文名也能正确落盘。
func attachmentHeader(name string) string {
	return mime.FormatMediaType("attachment", map[string]string{"filename": name})
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// handleFsDownload 下载工作区里的文件（原样流式）或目录（打包成 zip）。
func (s *Server) handleFsDownload(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing path"})
		return
	}
	info, relPath, err := root.Stat(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	if info.IsDir() {
		if r.Method == http.MethodHead {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "目录下载不支持 HEAD"})
			return
		}
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", attachmentHeader(root.ArchiveName(relPath)))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		out := &countingWriter{w: w}
		if _, err := root.Zip(r.Context(), rel, out); err != nil {
			if out.n == 0 {
				for _, key := range []string{"Content-Type", "Content-Disposition", "X-Content-Type-Options", "Cache-Control"} {
					w.Header().Del(key)
				}
				code := http.StatusBadRequest
				switch {
				case errors.Is(err, fsapi.ErrArchiveTooLarge):
					code = http.StatusRequestEntityTooLarge
				case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
					return
				}
				writeJSON(w, code, map[string]any{"error": err.Error()})
				return
			}
			s.log.Printf("打包下载失败（%s，已写 %d 字节）: %v", relPath, out.n, err)
			return
		}
		return
	}

	f, fileInfo, relPath, err := root.OpenDownload(rel)
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, fsapi.ErrOutside) {
			code = http.StatusForbidden
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	defer f.Close()
	name := path.Base(relPath)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", attachmentHeader(name))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, name, fileInfo.ModTime(), f)
}

// allowedRawTypes 是可直接 inline 预览的类型白名单。
//
// 绝不能把 HTML / SVG 当同源资源直接返回：工作区里的文件可能带脚本，
// 一旦以同源 inline 打开就能读到 localStorage 里的 token 并调用 API。
var allowedRawTypes = map[string]bool{
	"image/png":       true,
	"image/jpeg":      true,
	"image/gif":       true,
	"image/webp":      true,
	"image/bmp":       true,
	"image/x-icon":    true,
	"application/pdf": true,
}

// handleFsRaw 返回图片 / PDF 原始字节，供 <img>/<iframe> 预览。
func (s *Server) handleFsRaw(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	root, ok := s.openFsRoot(w, r)
	if !ok {
		return
	}
	rel := r.URL.Query().Get("path")
	if strings.TrimSpace(rel) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing path"})
		return
	}
	f, info, relPath, err := root.OpenRaw(rel)
	if err != nil {
		code := http.StatusBadRequest
		switch {
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, fsapi.ErrTooLarge):
			code = http.StatusRequestEntityTooLarge
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	defer f.Close()
	writeRawInline(w, r, f, info, path.Base(relPath))
}

// writeRawInline 把一份已打开的普通文件按白名单 inline 回给浏览器。
func writeRawInline(w http.ResponseWriter, r *http.Request, f *os.File, info os.FileInfo, name string) {
	ctype := rawContentType(name)
	if ctype == "" {
		buf := make([]byte, 512)
		n, _ := f.Read(buf)
		ctype = http.DetectContentType(buf[:n])
		if _, err := f.Seek(0, 0); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	mediaType := strings.TrimSpace(strings.SplitN(ctype, ";", 2)[0])
	if !allowedRawTypes[mediaType] {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]any{"error": "该文件类型不支持内嵌预览"})
		return
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
	h.Set("Content-Disposition", "inline")
	http.ServeContent(w, r, name, info.ModTime(), f)
}

// rawContentType 按扩展名给出保守的 MIME（只认白名单里的几种）。
func rawContentType(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".ico":
		return "image/x-icon"
	case ".pdf":
		return "application/pdf"
	}
	return ""
}

func boolQuery(r *http.Request, key string) bool {
	if raw := r.URL.Query().Get(key); raw != "" {
		if v, err := strconv.ParseBool(raw); err == nil {
			return v
		}
	}
	return false
}

func intQuery(r *http.Request, key string) int {
	if raw := r.URL.Query().Get(key); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil {
			return v
		}
	}
	return 0
}

// ---- Git API ----

// gitReq 是 Git 面板 POST 的统一请求体。
type gitReq struct {
	Cwd     string `json:"cwd"`
	Path    string `json:"path,omitempty"`
	Message string `json:"message,omitempty"`
	Hash    string `json:"hash,omitempty"`
	Branch  string `json:"branch,omitempty"`
	Remote  string `json:"remote,omitempty"`

	SetUpstream    bool `json:"set_upstream,omitempty"`
	ForceWithLease bool `json:"force_with_lease,omitempty"`
}

func (s *Server) decodeGitReq(w http.ResponseWriter, r *http.Request) (gitReq, string, bool) {
	var req gitReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败: " + err.Error()})
		return req, "", false
	}
	cwd, err := s.authorizedCwd(req.Cwd)
	if err != nil {
		s.writeCwdError(w, err)
		return req, "", false
	}
	if !s.gitRootAuthorized(w, r, cwd) {
		return req, "", false
	}
	return req, cwd, true
}

// gitCwd 只校验请求里的 cwd 落在授权工作区内（不校验仓库根）。
func (s *Server) gitCwd(w http.ResponseWriter, r *http.Request) (string, bool) {
	cwd, err := s.authorizedCwd(r.URL.Query().Get("cwd"))
	if err != nil {
		s.writeCwdError(w, err)
		return "", false
	}
	return cwd, true
}

// gitExecCwd 是「要真正跑 git」的查询接口用的：cwd 与仓库根都要在授权范围内。
func (s *Server) gitExecCwd(w http.ResponseWriter, r *http.Request) (string, bool) {
	cwd, ok := s.gitCwd(w, r)
	if !ok {
		return "", false
	}
	if !s.gitRootAuthorized(w, r, cwd) {
		return "", false
	}
	return cwd, true
}

// errGitScopeForbidden 标记「git 实际会碰的目录在授权工作区之外」。
var errGitScopeForbidden = errors.New("git 仓库范围未授权")

// gitRootAuthorized 校验「git 实际会执行的那个目录」也落在授权工作区内。
func (s *Server) gitRootAuthorized(w http.ResponseWriter, r *http.Request, cwd string) bool {
	if err := s.gitScopeAllowed(r.Context(), cwd); err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, errGitScopeForbidden) {
			code = http.StatusForbidden
		}
		writeJSON(w, code, map[string]any{"error": err.Error()})
		return false
	}
	return true
}

// gitScopeAllowed 校验 git 实际会用到的工作树根、git 目录与公共 git 目录都落在
// 授权工作区内（`.git/config` 的 core.worktree 或 gitdir: 能把 git 指到外部）。
func (s *Server) gitScopeAllowed(ctx context.Context, cwd string) error {
	root, gitDir, commonDir, err := gitctl.RepoScope(ctx, cwd)
	if errors.Is(err, gitctl.ErrNotRepo) {
		if enc := gitctl.EnclosingRepo(cwd); enc != "" && enc != cwd {
			if err := s.ensureCwdAuthorized(enc); err != nil {
				return fmt.Errorf("%w：该目录属于一个更大的 Git 仓库（%s），而它在授权工作区之外；"+
					"请把那个仓库根加为工作区，或直接在仓库根上使用 Git 面板", errGitScopeForbidden, enc)
			}
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("git: 无法确认仓库根目录: %w", err)
	}
	if err := s.ensureCwdAuthorized(root); err != nil {
		return fmt.Errorf("%w：该目录属于一个更大的 Git 仓库（%s），而它在授权工作区之外；"+
			"请把那个仓库根加为工作区，或直接在仓库根上使用 Git 面板", errGitScopeForbidden, root)
	}
	for _, dir := range []struct{ label, path string }{
		{"git 目录", gitDir},
		{"公共 git 目录", commonDir},
	} {
		if dir.path == "" {
			continue
		}
		if err := s.ensureCwdAuthorized(dir.path); err != nil {
			return fmt.Errorf("%w：该仓库的%s（%s）在授权工作区之外，拒绝操作", errGitScopeForbidden, dir.label, dir.path)
		}
	}
	return nil
}

func writeGitError(w http.ResponseWriter, err error) {
	if issue := gitctl.ClassifyError(err); issue != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error(), "issue": issue})
		return
	}
	writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
}

// handleGitRepos 列出工作区内的 Git 仓库，供 Git 面板的仓库切换用。
func (s *Server) handleGitRepos(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	cwd, ok := s.gitCwd(w, r)
	if !ok {
		return
	}
	scanRoot := cwd
	if s.deps.Workspaces != nil {
		if root := s.workspaceContaining(cwd); root != "" {
			scanRoot = root
		}
	}
	repos, err := gitctl.FindRepos(scanRoot, 0)
	if err != nil {
		writeGitError(w, err)
		return
	}
	enclosing := gitctl.EnclosingRepo(cwd)
	repos = s.withEnclosingRepo(enclosing, scanRoot, repos)
	writeJSON(w, http.StatusOK, map[string]any{"repos": repos, "root": scanRoot, "cwd_repo": enclosing})
}

// workspaceContaining 返回包含 abs 的工作区根（取最长前缀）。
func (s *Server) workspaceContaining(abs string) string {
	best := ""
	for _, e := range s.deps.Workspaces.List() {
		if withinAnyRoot(abs, e.Path) && len(e.Path) > len(best) {
			best = e.Path
		}
	}
	return best
}

// withEnclosingRepo 把「cwd 属于、但扫描根在它里面」的那个仓库补到列表最前面。
func (s *Server) withEnclosingRepo(enclosing, scanRoot string, repos []gitctl.Repo) []gitctl.Repo {
	if enclosing == "" || enclosing == scanRoot {
		return repos
	}
	for _, r := range repos {
		if r.Root == enclosing {
			return repos
		}
	}
	if err := s.ensureCwdAuthorized(enclosing); err != nil {
		return repos
	}
	p := ""
	if rel, err := filepath.Rel(scanRoot, enclosing); err == nil && rel != "." {
		p = filepath.ToSlash(rel)
	}
	head := gitctl.Repo{Path: p, Name: filepath.Base(enclosing), Root: enclosing}
	return append([]gitctl.Repo{head}, repos...)
}

// handleGitStatus 返回 Git 面板快照；不是仓库时返回 is_repo=false。
func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	cwd, ok := s.gitExecCwd(w, r)
	if !ok {
		return
	}
	status, err := gitctl.ReadStatus(r.Context(), cwd)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

// handleGitDiff 返回工作区或索引侧的补丁。
func (s *Server) handleGitDiff(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	cwd, ok := s.gitExecCwd(w, r)
	if !ok {
		return
	}
	staged := boolQuery(r, "staged")
	diff, err := gitctl.Diff(r.Context(), cwd, r.URL.Query().Get("path"), staged)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"diff": diff})
}

// handleGitShow 返回一次提交的详情（元数据 + 补丁）。
func (s *Server) handleGitShow(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	cwd, ok := s.gitExecCwd(w, r)
	if !ok {
		return
	}
	commit, err := gitctl.CommitDetails(r.Context(), cwd, r.URL.Query().Get("hash"))
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, commit)
}

// handleGitLog 返回一页提交历史（count/skip 翻页，branch 只看某个分支）。
func (s *Server) handleGitLog(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	cwd, ok := s.gitExecCwd(w, r)
	if !ok {
		return
	}
	page, err := gitctl.Log(r.Context(), cwd, gitctl.LogOptions{
		Count:  intQuery(r, "count"),
		Skip:   intQuery(r, "skip"),
		Branch: r.URL.Query().Get("branch"),
	})
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

// handleGitBranches 返回分支清单（本地 + 远程）。
func (s *Server) handleGitBranches(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	cwd, ok := s.gitExecCwd(w, r)
	if !ok {
		return
	}
	branches, err := gitctl.ListBranches(r.Context(), cwd)
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, branches)
}

// handleGitStage 暂存单个文件或全部（path 为空）。
func (s *Server) handleGitStage(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	req, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Stage(r.Context(), cwd, req.Path); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitUnstage 取消暂存单个文件或全部。
func (s *Server) handleGitUnstage(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	req, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Unstage(r.Context(), cwd, req.Path); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitDiscard 丢弃一个已跟踪文件的工作区改动。
func (s *Server) handleGitDiscard(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	req, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Discard(r.Context(), cwd, req.Path); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitCommit 提交已暂存内容（沿用用户 git 身份）。
func (s *Server) handleGitCommit(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	req, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Commit(r.Context(), cwd, req.Message); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitCheckout 切换本地分支。
func (s *Server) handleGitCheckout(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	req, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Checkout(r.Context(), cwd, req.Branch); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitFetch 只更新远程追踪引用，让面板能算出 behind。
func (s *Server) handleGitFetch(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	_, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Fetch(r.Context(), cwd); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitPull 只做 fast-forward pull。
func (s *Server) handleGitPull(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	_, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Pull(r.Context(), cwd); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitPush 推送当前分支（支持 set_upstream / force_with_lease）。
func (s *Server) handleGitPush(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	req, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	err := gitctl.Push(r.Context(), cwd, gitctl.PushOptions{
		Remote:         req.Remote,
		Branch:         req.Branch,
		SetUpstream:    req.SetUpstream,
		ForceWithLease: req.ForceWithLease,
	})
	if err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGitSync 先 pull --ff-only 再 push。
func (s *Server) handleGitSync(w http.ResponseWriter, r *http.Request) {
	if !s.requireAuth(w, r) {
		return
	}
	_, cwd, ok := s.decodeGitReq(w, r)
	if !ok {
		return
	}
	if err := gitctl.Sync(r.Context(), cwd); err != nil {
		writeGitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleGit 是旧版 `/api/git?op=status|diff|log` 入口（保留兼容）。
func (s *Server) handleGit(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	q := r.URL.Query()
	cwd := q.Get("cwd")
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	real, err := s.fencePath(cwd)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
		return
	}
	switch q.Get("op") {
	case "status", "":
		st, err := gitctl.ReadStatus(r.Context(), real)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"isRepo": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"isRepo": st.IsRepo, "status": st})
	case "diff":
		diff, err := gitctl.Diff(r.Context(), real, q.Get("file"), q.Get("staged") == "1")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"diff": diff})
	case "log":
		page, err := gitctl.Log(r.Context(), real, gitctl.LogOptions{Count: 30})
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, page.Entries)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未知 op"})
	}
}

// handleFS 是旧版 `/api/fs?op=list|read` 入口（保留兼容）。
func (s *Server) handleFS(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	q := r.URL.Query()
	p := q.Get("path")
	if p == "" {
		p = s.deps.Settings.Get().DefaultCwd
		if p == "" {
			p, _ = os.Getwd()
		}
	}
	real, err := s.fencePath(p)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
		return
	}
	op := q.Get("op")
	if op == "" {
		op = "list"
	}
	switch op {
	case "list":
		entries, err := fsapi.List(real)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"path": real, "entries": entries})
	case "read":
		prev, err := fsapi.ReadFile(real, 0)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, prev)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未知 op: " + op})
	}
}

var (
	errEmptyPath     = errSentinel("路径不能为空")
	errForbiddenPath = errSentinel("路径不在授权目录内")
)

type errSentinel string

func (e errSentinel) Error() string { return string(e) }

// workspaceRootFor 是 gateway 对 workspace.Store 的薄封装（避免到处 nil 判断）。
func (s *Server) workspaceRootFor(abs string) string {
	if s.deps.Workspaces == nil {
		return ""
	}
	if s.deps.Workspaces.Allows(abs) {
		return s.workspaceContaining(abs)
	}
	return ""
}
