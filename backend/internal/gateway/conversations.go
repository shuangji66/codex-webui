package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
)

// handleConversations 处理会话列表与新建：
//   - GET  /api/conversations → 本地会话列表（含草稿）
//   - POST /api/conversations → 新建草稿会话 {title?, cwd?, model?, ...}
func (s *Server) handleConversations(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Conversations == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "会话存储未启用"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		// 顺带把 codex 里已存在、但本地还没有记录的 thread 补进列表（例如外部 CLI 建的）。
		s.syncExternalThreads()
		writeJSON(w, http.StatusOK, map[string]any{"data": s.deps.Conversations.List()})
	case http.MethodPost:
		var body struct {
			Title             string `json:"title"`
			Cwd               string `json:"cwd"`
			Model             string `json:"model"`
			ModelProvider     string `json:"modelProvider"`
			Effort            string `json:"effort"`
			Sandbox           string `json:"sandbox"`
			ApprovalPolicy    string `json:"approvalPolicy"`
			ApprovalsReviewer string `json:"approvalsReviewer"`
			CollaborationMode string `json:"collaborationMode"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		cwd := body.Cwd
		if cwd == "" && s.deps.Workspaces != nil {
			cwd = s.deps.Workspaces.Current()
		}
		if cwd != "" {
			real, err := s.fencePath(cwd)
			if err != nil {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
				return
			}
			cwd = real
		}
		rec := s.deps.Conversations.CreateDraft(body.Title, conversation.Record{
			Cwd:               cwd,
			Model:             body.Model,
			ModelProvider:     body.ModelProvider,
			Effort:            body.Effort,
			Sandbox:           body.Sandbox,
			ApprovalPolicy:    body.ApprovalPolicy,
			ApprovalsReviewer: body.ApprovalsReviewer,
			CollaborationMode: body.CollaborationMode,
		})
		writeJSON(w, http.StatusOK, map[string]any{"data": rec})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

// handleConversation 处理 /api/conversation/{id}[/action]。
func (s *Server) handleConversation(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Conversations == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "会话存储未启用"})
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/conversation/")
	parts := strings.SplitN(rest, "/", 2)
	id := parts[0]
	action := ""
	if len(parts) == 2 {
		action = parts[1]
	}
	rec, ok := s.deps.Conversations.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "会话不存在"})
		return
	}

	switch action {
	case "":
		switch r.Method {
		case http.MethodGet:
			// 返回会话记录 + 若已加载的快照。
			out := map[string]any{"data": rec}
			if rec.ThreadID != "" {
				if th := s.deps.Manager.Thread(rec.ThreadID); th != nil {
					out["snapshot"] = th.Snapshot()
				}
			}
			writeJSON(w, http.StatusOK, out)
		case http.MethodDelete:
			if rec.ThreadID != "" {
				_ = s.deps.Manager.Unsubscribe(rec.ThreadID)
			}
			_ = s.deps.Conversations.Delete(id)
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		default:
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
		}
	case "open":
		// 打开会话：确保订阅，并把历史 turns 拉进来。
		meta, err := s.ensureSubscribed(rec)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
			return
		}
		tid := meta.ID
		if tid == "" {
			tid = rec.ThreadID
		}
		rec.ThreadID = tid
		out := map[string]any{"data": rec}
		if th := s.deps.Manager.Thread(tid); th != nil {
			snap := th.Snapshot()
			if len(snap.Turns) == 0 && !rec.IsDraft() {
				_ = s.deps.Manager.LoadHistory(meta.ID)
				snap = th.Snapshot()
			}
			out["snapshot"] = snap
		}
		writeJSON(w, http.StatusOK, out)
	case "send":
		s.sendConversationMessage(w, r, rec)
	case "rename":
		var body struct {
			Title string `json:"title"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		if rec.ThreadID != "" && body.Title != "" {
			_ = s.deps.Manager.SetThreadName(rec.ThreadID, body.Title)
		}
		_ = s.deps.Conversations.Update(id, func(r *conversation.Record) { r.Title = body.Title })
		rec, _ = s.deps.Conversations.Get(id)
		writeJSON(w, http.StatusOK, map[string]any{"data": rec})
	case "settings":
		var body struct {
			Cwd               *string `json:"cwd"`
			Model             *string `json:"model"`
			ModelProvider     *string `json:"modelProvider"`
			Effort            *string `json:"effort"`
			Sandbox           *string `json:"sandbox"`
			ApprovalPolicy    *string `json:"approvalPolicy"`
			ApprovalsReviewer *string `json:"approvalsReviewer"`
			CollaborationMode *string `json:"collaborationMode"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		// provider 是 thread 级且 codex 不允许 resume 时改：
		// "Cannot change this thread's model provider from `x` to `y` on resume."
		// 所以只有草稿（还没 thread/start）能换，已建 thread 的会话直接拒。
		if body.ModelProvider != nil && *body.ModelProvider != rec.ModelProvider {
			if rec.ThreadID != "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{
					"error": "已开始的会话不能更换提供商（codex 限制）；请新建会话",
				})
				return
			}
			_ = s.deps.Conversations.Update(id, func(r *conversation.Record) { r.ModelProvider = *body.ModelProvider })
		}
		if body.Cwd != nil {
			if *body.Cwd != "" {
				real, err := s.fencePath(*body.Cwd)
				if err != nil {
					writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
					return
				}
				_ = s.deps.Conversations.Update(id, func(r *conversation.Record) { r.Cwd = real })
			}
		}
		_ = s.deps.Conversations.Update(id, func(r *conversation.Record) {
			if body.Model != nil {
				r.Model = *body.Model
			}
			if body.Effort != nil {
				r.Effort = *body.Effort
			}
			if body.Sandbox != nil {
				r.Sandbox = *body.Sandbox
			}
			if body.ApprovalPolicy != nil {
				r.ApprovalPolicy = *body.ApprovalPolicy
			}
			if body.ApprovalsReviewer != nil {
				r.ApprovalsReviewer = *body.ApprovalsReviewer
			}
			if body.CollaborationMode != nil {
				r.CollaborationMode = *body.CollaborationMode
			}
		})
		rec, _ = s.deps.Conversations.Get(id)
		writeJSON(w, http.StatusOK, map[string]any{"data": rec})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作: " + action})
	}
}

// ensureSubscribed 确保会话对应的 thread 已订阅（草稿则直接返回，由发送时再创建）。
func (s *Server) ensureSubscribed(rec conversation.Record) (threadMeta, error) {
	if rec.ThreadID == "" {
		return threadMeta{}, nil
	}
	if th := s.deps.Manager.Thread(rec.ThreadID); th != nil {
		return threadMeta{ID: rec.ThreadID}, nil
	}
	cfg := manager.ThreadConfig{
		Cwd:               rec.Cwd,
		Model:             rec.Model,
		ModelProvider:     rec.ModelProvider,
		Sandbox:           rec.Sandbox,
		ApprovalPolicy:    rec.ApprovalPolicy,
		ApprovalsReviewer: rec.ApprovalsReviewer,
	}
	meta, err := s.deps.Manager.ResumeThread(rec.ThreadID, cfg, true)
	if err != nil {
		return threadMeta{}, err
	}
	return threadMeta{ID: meta.ID}, nil
}

// sendConversationMessage 发一条消息：
//   - 草稿会话先调 thread/start 创建 codex thread，回填映射表；
//   - 然后调 turn/start（带会话级 model/effort/sandbox/approvalPolicy/collaborationMode 覆盖）。
func (s *Server) sendConversationMessage(w http.ResponseWriter, r *http.Request, rec conversation.Record) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Text              string `json:"text"`
		Plan              bool   `json:"plan,omitempty"` // true 表示本轮进 Plan 模式
		CollaborationMode any    `json:"collaborationMode,omitempty"`
	}
	if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.Text) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "text 不能为空"})
		return
	}

	// 1. 确保有 codex thread。
	if rec.ThreadID == "" {
		meta, err := s.deps.Manager.StartThread(manager.ThreadConfig{
			Cwd:               rec.Cwd,
			Model:             rec.Model,
			ModelProvider:     rec.ModelProvider,
			Sandbox:           rec.Sandbox,
			ApprovalPolicy:    rec.ApprovalPolicy,
			ApprovalsReviewer: rec.ApprovalsReviewer,
		})
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "创建会话失败: " + err.Error()})
			return
		}
		_ = s.deps.Conversations.BindThread(rec.ID, meta.ID)
		rec.ThreadID = meta.ID
		// 首次发送时把首条消息作为默认标题（未显式设标题的话）。
		if rec.Title == "" {
			title := body.Text
			if len([]rune(title)) > 40 {
				title = string([]rune(title)[:40])
			}
			_ = s.deps.Conversations.Update(rec.ID, func(r *conversation.Record) { r.Title = title })
			rec, _ = s.deps.Conversations.Get(rec.ID)
		}
	} else {
		// 已存在的 thread：确保订阅在内存里（否则通知不会累积）。
		// 不传 modelProvider：resume 时传与 thread 不一致的提供商会报
		// "Cannot change this thread's model provider from `x` to `y` on resume."，
		// 而 thread 自己记住的提供商在 resume 后仍然生效（0.180.0 实测）。
		if s.deps.Manager.Thread(rec.ThreadID) == nil {
			_, err := s.deps.Manager.ResumeThread(rec.ThreadID, manager.ThreadConfig{
				Cwd: rec.Cwd, Model: rec.Model, ApprovalPolicy: rec.ApprovalPolicy, Sandbox: rec.Sandbox,
			}, true)
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{"error": "恢复会话失败: " + err.Error()})
				return
			}
		}
	}

	// 2. 组 turn/start 参数。
	cfg := manager.TurnConfig{
		Input:             []any{map[string]any{"type": "text", "text": body.Text}},
		Model:             rec.Model,
		Effort:            rec.Effort,
		ApprovalPolicy:    rec.ApprovalPolicy,
		ApprovalsReviewer: rec.ApprovalsReviewer,
	}
	// sandbox 是 mode（thread 级默认），turn 级传 sandboxPolicy（联合体）。
	if rec.Sandbox != "" {
		cfg.SandboxPolicy = sandboxModeToPolicy(rec.Sandbox)
	}
	// Plan 模式：collaborationMode 优先用显式传的，其次按会话设置，最后 body.Plan。
	if body.CollaborationMode != nil {
		cfg.CollaborationMode = body.CollaborationMode
	} else {
		mode := rec.CollaborationMode
		if body.Plan {
			mode = "plan"
		}
		if mode != "" && mode != "default" {
			// CollaborationMode.settings.model 在协议里是必填字段：
			// rec.Model 未设置时回落到 thread 当前的默认模型，不能传空串。
			m := cfg.Model
			if m == "" {
				if th := s.deps.Manager.Thread(rec.ThreadID); th != nil {
					m = th.Meta().Model
				}
			}
			if m == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Plan 模式需要指定模型"})
				return
			}
			cfg.CollaborationMode = map[string]any{
				"mode":     mode,
				"settings": map[string]any{"model": m},
			}
		}
	}

	turnID, err := s.deps.Manager.StartTurn(rec.ThreadID, cfg)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "发送失败: " + err.Error()})
		return
	}

	updated, _ := s.deps.Conversations.Get(rec.ID)
	out := map[string]any{"data": updated, "threadId": rec.ThreadID, "turnId": turnID}
	if th := s.deps.Manager.Thread(rec.ThreadID); th != nil {
		out["snapshot"] = th.Snapshot()
	}
	writeJSON(w, http.StatusOK, out)
}

// syncExternalThreads 把 codex thread/list 里尚未登记的 thread 补进本地记录（非阻塞、尽力而为）。
func (s *Server) syncExternalThreads() {
	c := s.deps.Manager.Client()
	if c == nil {
		return
	}
	res, err := c.Call("thread/list", map[string]any{"limit": 50}, 5*time.Second)
	if err != nil {
		return
	}
	var out struct {
		Data []struct {
			ID      string  `json:"id"`
			Name    *string `json:"name"`
			Preview string  `json:"preview"`
			Cwd     string  `json:"cwd"`
			// 子代理 thread 不补进侧栏。
			ParentThreadID *string `json:"parentThreadId"`
		} `json:"data"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return
	}
	for _, t := range out.Data {
		if t.ID == "" || (t.ParentThreadID != nil && *t.ParentThreadID != "") {
			continue
		}
		if _, ok := s.deps.Conversations.ByThreadID(t.ID); ok {
			continue
		}
		title := t.Preview
		if t.Name != nil && *t.Name != "" {
			title = *t.Name
		}
		rec := s.deps.Conversations.EnsureForThread(t.ID, title)
		_ = s.deps.Conversations.Update(rec.ID, func(r *conversation.Record) {
			r.Cwd = t.Cwd
		})
	}
}

type threadMeta struct{ ID string }

// sandboxModeToPolicy 把 SandboxMode 字符串转成 turn 级 SandboxPolicy 联合体。
func sandboxModeToPolicy(mode string) map[string]any {
	switch mode {
	case "read-only":
		return map[string]any{"type": "readOnly"}
	case "danger-full-access":
		return map[string]any{"type": "dangerFullAccess"}
	default:
		return map[string]any{"type": "workspaceWrite"}
	}
}
