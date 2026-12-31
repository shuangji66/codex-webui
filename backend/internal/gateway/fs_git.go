package gateway

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"codexwebui/backend/internal/fsapi"
	"codexwebui/backend/internal/gitctl"
)

// fencePath 校验并解析一个路径：
//   - 必须在 settings.AllowedRoots 里（若配置了围栏）；
//   - 先 EvalSymlinks 再比对（防软链接越界）。
func (s *Server) fencePath(raw string) (string, error) {
	if raw == "" {
		return "", errEmptyPath
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	real := abs
	if r, err := filepath.EvalSymlinks(abs); err == nil {
		real = r
	}
	roots := s.deps.Settings.Get().AllowedRoots
	if len(roots) == 0 {
		return real, nil
	}
	for _, root := range roots {
		r, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		if rr, err := filepath.EvalSymlinks(r); err == nil {
			r = rr
		}
		if real == r || strings.HasPrefix(real, r+string(os.PathSeparator)) {
			return real, nil
		}
	}
	return "", errForbiddenPath
}

// handleFS 提供文件树与文件预览：GET /api/fs?path=...&op=list|read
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
	op := q.Get("op")
	if op == "" {
		op = "list"
	}
	real, err := s.fencePath(p)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
		return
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
		prev, err := fsapi.ReadFile(real)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, prev)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未知 op: " + op})
	}
}

// handleGit 提供 Git 面板数据：GET /api/git?cwd=...&op=status|diff|log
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
		st, err := gitctl.StatusOf(real)
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"isRepo": false, "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"isRepo": true, "status": st})
	case "diff":
		diff, err := gitctl.Diff(real, q.Get("file"), q.Get("staged") == "1")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"diff": diff})
	case "log":
		entries, err := gitctl.Log(real, 30)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, entries)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未知 op"})
	}
}

var (
	errEmptyPath     = errSentinel("路径不能为空")
	errForbiddenPath = errSentinel("路径不在授权目录内")
)

type errSentinel string

func (e errSentinel) Error() string { return string(e) }
