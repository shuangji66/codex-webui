package gateway

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"codexwebui/backend/internal/codexbin"
	"codexwebui/backend/internal/codexenv"
)

// handleCodexDeploy 是「设置 → 部署」页的总入口：/api/codex/<action>。
func (s *Server) handleCodexDeploy(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	action := strings.TrimPrefix(r.URL.Path, "/api/codex/")
	cm := s.deps.CodexBin

	switch action {
	case "status":
		writeJSON(w, http.StatusOK, s.codexStatus())
	case "check":
		if r.Method != http.MethodPost || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 POST")
			return
		}
		res, err := cm.Check(r.Context())
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, res)
	case "install":
		if r.Method != http.MethodPost || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 POST")
			return
		}
		var body struct {
			Version string `json:"version"`
			Source  string `json:"source"`
		}
		if err := readJSON(r, &body); err != nil || body.Version == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "version 不能为空"})
			return
		}
		if err := cm.StartInstall(body.Version, body.Source); err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, codexbin.ErrBusy) || errors.Is(err, codexbin.ErrInstalled) {
				status = http.StatusConflict
			}
			writeJSON(w, status, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "cancel":
		if r.Method != http.MethodPost || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 POST")
			return
		}
		_ = cm.CancelInstall()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "job/clear":
		if r.Method != http.MethodPost || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 POST")
			return
		}
		if err := cm.ClearJob(); err != nil {
			writeJSON(w, http.StatusConflict, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "version":
		if r.Method != http.MethodDelete || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 DELETE")
			return
		}
		if err := cm.Delete(r.URL.Query().Get("version")); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "active":
		if r.Method != http.MethodPost || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 POST")
			return
		}
		var body struct {
			Version string `json:"version"`
		}
		if err := readJSON(r, &body); err != nil || body.Version == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "version 不能为空"})
			return
		}
		prevVersion := cm.Active()
		if err := cm.SetActive(body.Version); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		// 立即热切换到新版本（先起新握手成功再关旧）：切换后「运行中的版本」就是所选版本。
		// 若新进程起不来，回滚 active 指针并保留旧进程。
		if err := s.deps.Manager.Restart(); err != nil {
			if prevVersion != "" {
				_ = cm.SetActive(prevVersion)
			}
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "切换版本失败（已保留旧进程继续服务）: " + err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "running": true, "status": s.codexStatus()})
	case "source":
		if r.Method != http.MethodPost || cm == nil {
			s.notReadyOrMethod(w, r, cm, "仅 POST")
			return
		}
		var body struct {
			Source string `json:"source"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		if err := cm.SetSource(body.Source); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "apply-path":
		// 应用 settings.CodexBinary（空 = 回落到托管版本）并立即重启 app-server。
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		if err := s.deps.Manager.Restart(); err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "重启 app-server 失败: " + err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "restart":
		// 重启 app-server 进程，使当前选择的 codex 版本生效（影响所有新 turn，内存上下文需 resume）。
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		if err := s.deps.Manager.Restart(); err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "重启失败: " + err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": s.codexStatus()})
	case "login-status":
		writeJSON(w, http.StatusOK, s.codexLoginStatus())
	case "login-key":
		// 用 API key 登录：codex login --with-api-key（stdin 传 key，不落配置明文）。
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		var body struct {
			APIKey string `json:"apiKey"`
		}
		if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.APIKey) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "apiKey 不能为空"})
			return
		}
		bin := s.currentCodexBin()
		cmd := exec.Command(bin, "login", "--with-api-key")
		cmd.Env = codexenv.ChildEnv(s.resolveCodexHome(), bin)
		cmd.Stdin = strings.NewReader(strings.TrimSpace(body.APIKey) + "\n")
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &out
		err := cmd.Run()
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": strings.TrimSpace(out.String()) + " (" + err.Error() + ")"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "output": strings.TrimSpace(out.String())})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作: " + action})
	}
}

func (s *Server) notReadyOrMethod(w http.ResponseWriter, r *http.Request, cm *codexbin.Manager, msg string) {
	if cm == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "codex 托管未启用"})
		return
	}
	writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": msg})
}

func (s *Server) expectedCodexBinary() string {
	if s.deps.CodexBinary != nil {
		return s.deps.CodexBinary()
	}
	return ""
}

func (s *Server) currentCodexBin() string {
	if bin := s.deps.Manager.BinaryInUse(); bin != "" {
		return bin
	}
	return s.expectedCodexBinary()
}

func (s *Server) codexStatus() codexbin.Status {
	cm := s.deps.CodexBin
	var st codexbin.Status
	if cm != nil {
		st = cm.Status()
	}
	currentBin := s.deps.Manager.BinaryInUse()
	st.CurrentBin = currentBin
	if currentBin == "" {
		currentBin = s.expectedCodexBinary()
	}
	origin := "path"
	if cm != nil {
		if installedBin, err := cm.BinPath(); err == nil && installedBin == currentBin {
			origin = "managed"
		} else if strings.Contains(currentBin, "/codex/versions/") || strings.Contains(currentBin, string(st.Dir)) {
			origin = "managed"
		} else if strings.HasPrefix(currentBin, "/") {
			origin = "custom"
		}
	}
	st.CurrentOrigin = origin
	// 若运行中的是托管版本，标出版本号。
	if origin == "managed" && cm != nil {
		for _, v := range st.Installed {
			if v.BinPath == s.deps.Manager.BinaryInUse() {
				st.RunningVer = v.Version
				break
			}
		}
	}
	// 期望生效的二进制与当前在跑的不一致 → 提示需要重启 app-server。
	expectedBin := s.expectedCodexBinary()
	st.RestartNeeded = expectedBin != "" && s.deps.Manager.BinaryInUse() != expectedBin
	return st
}

func (s *Server) codexLoginStatus() map[string]any {
	bin := s.currentCodexBin()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "login", "status")
	cmd.Env = codexenv.ChildEnv(s.resolveCodexHome(), bin)
	out, err := cmd.CombinedOutput()
	// codex 的 stderr 常先打 WARNING（如 PATH aliases），再输出真正的状态（Logged in using ChatGPT / Not logged in）。
	// 1) 去掉 WARNING 前缀行（有有效状态行时），2) 必须判断 not logged in，不能只 Contains("logged in")。
	clean := cleanCodexOutput(string(out))
	lower := strings.ToLower(clean)
	loggedIn := err == nil && !strings.Contains(lower, "not logged in") && strings.Contains(lower, "logged in")
	return map[string]any{
		"loggedIn": loggedIn,
		"output":   clean,
	}
}

func cleanCodexOutput(raw string) string {
	lines := strings.Split(raw, "\n")
	var keep []string
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t == "" || strings.HasPrefix(t, "WARNING: proceeding, even though we could not create PATH aliases") {
			continue
		}
		keep = append(keep, t)
	}
	out := strings.Join(keep, "\n")
	if strings.TrimSpace(out) == "" {
		return strings.TrimSpace(raw)
	}
	return out
}

func (s *Server) resolveCodexHome() string {
	cfg := s.deps.Settings.Get()
	if strings.TrimSpace(cfg.CodexHome) != "" {
		return codexenv.ResolveHome(cfg.CodexHome, s.deps.DataDir)
	}
	// 默认 CODEX_HOME 放在数据根目录下的 codex-home/（飞牛下即 ${TRIM_PKGVAR}/codex-home）。
	return codexenv.ResolveHome(filepath.Join(s.deps.DataDir, "codex-home"), s.deps.DataDir)
}
