package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"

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
		// 登录状态以运行中的 app-server 为准（account/read）：它同时给出账号类型
		// （chatgpt / apiKey）与方案信息，比解析 `codex login status` 的文本可靠。
		res, err := s.codexAccount()
		if err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	case "login-key":
		// 用 API key 登录：走 app-server 的 account/login/start（type=apiKey）。
		// 不直接跑 `codex login --with-api-key`：运行中的 app-server 不会重新读 auth.json，
		// 必须重启才能生效（实测 0.180.0）。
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
		if _, err := s.callClient("account/login/start", map[string]any{
			"type": "apiKey", "apiKey": strings.TrimSpace(body.APIKey),
		}); err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "login-device":
		// 设备码登录（ChatGPT 账号）：返回 verificationUrl + userCode，由前端展示；
		// 完成后 app-server 会发 account/login/completed，前端轮询 login-status 刷新。
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		raw, err := s.callClient("account/login/start", map[string]any{"type": "chatgptDeviceCode"})
		if err != nil {
			writeClientErr(w, err)
			return
		}
		var out struct {
			Type            string `json:"type"`
			LoginID         string `json:"loginId"`
			VerificationURL string `json:"verificationUrl"`
			UserCode        string `json:"userCode"`
		}
		if err := json.Unmarshal(raw, &out); err != nil || out.Type != "chatgptDeviceCode" {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "app-server 没有返回设备码登录信息"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"loginId": out.LoginID, "verificationUrl": out.VerificationURL, "userCode": out.UserCode,
		})
	case "login-cancel":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		var body struct {
			LoginID string `json:"loginId"`
		}
		if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.LoginID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "loginId 不能为空"})
			return
		}
		if _, err := s.callClient("account/login/cancel", map[string]any{
			"loginId": strings.TrimSpace(body.LoginID),
		}); err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "logout":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		// 注意 params 不能省（0.180.0 缺 params 报 `missing field params`）。
		if _, err := s.callClient("account/logout", map[string]any{}); err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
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

// codexAccount 读运行中 app-server 的 account/read，整理成前端展示用的登录信息。
//
// 协议事实（0.180.0 实测）：
//   - 未登录：{"account":null,"requiresOpenaiAuth":true}；
//   - API Key：{"account":{"type":"apiKey"}}；
//   - ChatGPT：{"account":{"type":"chatgpt","email":...,"planType":...,"workspaceName":...}}。
//
// 不解析 `codex login status` 的文本：那要起一个子进程，且拿不到方案/邮箱。
func (s *Server) codexAccount() (map[string]any, error) {
	raw, err := s.callClient("account/read", map[string]any{})
	if err != nil {
		return nil, err
	}
	var resp struct {
		Account *struct {
			Type          string  `json:"type"`
			Email         *string `json:"email"`
			PlanType      *string `json:"planType"`
			WorkspaceName *string `json:"workspaceName"`
		} `json:"account"`
		RequiresOpenaiAuth bool `json:"requiresOpenaiAuth"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, errors.New("解析 account/read 响应失败: " + err.Error())
	}
	out := map[string]any{
		"loggedIn":           resp.Account != nil,
		"requiresOpenaiAuth": resp.RequiresOpenaiAuth,
	}
	if resp.Account == nil {
		return out, nil
	}
	out["accountType"] = resp.Account.Type
	if resp.Account.Email != nil {
		out["email"] = *resp.Account.Email
	}
	if resp.Account.PlanType != nil {
		out["planType"] = *resp.Account.PlanType
	}
	if resp.Account.WorkspaceName != nil {
		out["workspaceName"] = *resp.Account.WorkspaceName
	}
	return out, nil
}

func (s *Server) resolveCodexHome() string {
	cfg := s.deps.Settings.Get()
	if strings.TrimSpace(cfg.CodexHome) != "" {
		return codexenv.ResolveHome(cfg.CodexHome, s.deps.DataDir)
	}
	// 默认 CODEX_HOME 放在数据根目录下的 codex-home/（飞牛下即 ${TRIM_PKGVAR}/codex-home）。
	return codexenv.ResolveHome(filepath.Join(s.deps.DataDir, "codex-home"), s.deps.DataDir)
}
