package gateway

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// 附件上传（输入框「+ → 本地文件/图片」）。
//
// 为什么要先落盘：codex 的 turn/start 输入项里，图片是 `localImage{path}`、文件引用是
// `mention{name, path}`，都只认服务器上的**路径**，不收字节（0.180.0 实测）。浏览器里
// 选中的文件必须先存到服务器能读到的地方，再把路径作为输入项发给 turn/start。
//
// 落盘位置是 `<dataDir>/uploads/`：不在用户工作区里（不污染仓库、不会被 git status 看到），
// 但本应用与 codex 子进程同用户可读。文件名带内容 sha256 前缀（同名不同内容不会互相覆盖，
// 同内容重复上传复用同一份）。
//
// 路径围栏：上传只写这个目录，不接受调用方指定落盘目录；读回路径时前端拿到的就是这里。

// MaxUploadBytes 是单次上传上限（图片/普通文件都够用；超过就让人用工作区里的路径引用）。
const MaxUploadBytes = 64 << 20 // 64 MB

// handleAttachmentUpload 接收一份原始字节并落盘，返回可传给 turn/start 的路径。
//
//	POST /api/attachments/upload?name=xxx.png
//	Content-Type: application/octet-stream
//	body: 原始字节
//
// 回 JSON：{path, name, size}
func (s *Server) handleAttachmentUpload(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	if strings.TrimSpace(s.deps.DataDir) == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "未配置数据目录，无法保存附件"})
		return
	}
	rawName := strings.TrimSpace(r.URL.Query().Get("name"))
	name := uploadSafeName(rawName)

	dir := filepath.Join(s.deps.DataDir, "uploads")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "创建附件目录失败: " + err.Error()})
		return
	}

	body := http.MaxBytesReader(w, r.Body, MaxUploadBytes)
	// 边读边算 sha256，同时写临时文件：一次落盘、不把整份字节留在内存里。
	tmp, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "创建临时文件失败: " + err.Error()})
		return
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()

	h := sha256.New()
	size, err := io.Copy(io.MultiWriter(tmp, h), body)
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "读取上传内容失败（单文件上限 64MB）: " + err.Error()})
		return
	}
	if size == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "上传内容为空"})
		return
	}

	sum := hex.EncodeToString(h.Sum(nil))[:16]
	target := filepath.Join(dir, sum+"-"+name)
	// 同内容已存在就复用（不覆盖：已有文件是同一份字节）。
	if _, statErr := os.Stat(target); statErr == nil {
		writeJSON(w, http.StatusOK, map[string]any{"path": target, "name": rawName, "size": size})
		return
	}
	if err := os.Rename(tmpName, target); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "保存附件失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": target, "name": rawName, "size": size})
}

// uploadSafeName 把上传文件名收敛成安全的单层名字（去目录、去控制字符、限长）。
// 空名回落 `attachment`；不含扩展名时保持原样（codex 按内容判图，不靠扩展名）。
func uploadSafeName(raw string) string {
	name := strings.TrimSpace(raw)
	// 只取最后一段：浏览器传来的可能是相对路径（老 IE）或带目录的名字。
	if i := strings.LastIndexAny(name, `/\`); i >= 0 {
		name = name[i+1:]
	}
	name = strings.Map(func(r rune) rune {
		switch {
		case r < 0x20 || r == 0x7f:
			return -1
		case r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			return '_'
		}
		return r
	}, name)
	name = strings.Trim(name, ". ")
	if name == "" || name == "." || name == ".." {
		name = "attachment"
	}
	// 文件名过长会把绝对路径顶到 PATH_MAX；截断保留扩展名。
	if len(name) > 120 {
		ext := filepath.Ext(name)
		if len(ext) > 20 {
			ext = ""
		}
		base := []rune(strings.TrimSuffix(name, ext))
		if len(base) > 60 {
			base = base[:60]
		}
		name = string(base) + ext
	}
	return name
}
