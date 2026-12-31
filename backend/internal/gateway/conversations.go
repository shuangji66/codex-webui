package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/settings"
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
			PermissionPreset  string `json:"permissionPreset"`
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
		preset := resolvePermission(body.PermissionPreset, body.Sandbox, body.ApprovalPolicy, body.ApprovalsReviewer)
		rec := s.deps.Conversations.CreateDraft(body.Title, conversation.Record{
			Cwd:               cwd,
			Model:             body.Model,
			ModelProvider:     body.ModelProvider,
			Effort:            body.Effort,
			PermissionPreset:  preset.Key,
			Sandbox:           preset.Sandbox,
			ApprovalPolicy:    preset.ApprovalPolicy,
			ApprovalsReviewer: preset.ApprovalsReviewer,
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
			// 连 codex 侧的 thread 一起删（rollout 文件 + state DB 行）：只删本地映射表
			// 会留下一份孤儿 thread，下次 syncExternalThreads 又把它补回侧栏（删了又回来）。
			//
			// 删不掉的两种情况都容忍：
			//   - 没跑过 turn 的 thread（`no rollout found for thread id`，坑 3 同类）——
			//     它只活在内存里，unsubscribe 掉即可；
			//   - app-server 未启动 / 连接断开——本地记录照删。
			// 所以这里**先删 thread 再退订**（thread/delete 本身会把 thread 从 loaded 移除），
			// 失败一律忽略，最终以本地记录删掉为准。
			if rec.ThreadID != "" {
				_ = s.deps.Manager.DeleteThread(rec.ThreadID)
				_ = s.deps.Manager.Unsubscribe(rec.ThreadID)
			}
			// 这条对话拥有的终端与排队消息也一起清理。
			s.deleteQueueForConversation(id)
			if s.deps.Terminals != nil {
				s.deps.Terminals.CloseConversation(id)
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
	case "queue":
		s.handleConversationQueue(w, r, rec)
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
	case "pin":
		// 置顶 / 取消置顶：纯列表偏好，不动 thread 也不碰 UpdatedAt。
		var body struct {
			Pinned bool `json:"pinned"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		if err := s.deps.Conversations.SetPinned(id, body.Pinned); err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		rec, _ = s.deps.Conversations.Get(id)
		writeJSON(w, http.StatusOK, map[string]any{"data": rec})
	case "archive":
		// 归档 / 取消归档：只改本地列表状态（侧栏按它筛选），不动 codex 侧的 thread。
		var body struct {
			Archived bool `json:"archived"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		if err := s.deps.Conversations.SetArchived(id, body.Archived); err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
			return
		}
		// 归档等价于「从当前视图收起」：顺手结束这条对话拥有的终端，避免 shell 在后台
		// 继续占内存（与 ccweb 一致；取消归档不会把终端拉回来，标签还在、可重新新建）。
		if body.Archived && s.deps.Terminals != nil {
			s.deps.Terminals.CloseConversation(id)
		}
		rec, _ = s.deps.Conversations.Get(id)
		writeJSON(w, http.StatusOK, map[string]any{"data": rec})
	case "settings":
		var body struct {
			Cwd               *string `json:"cwd"`
			Model             *string `json:"model"`
			ModelProvider     *string `json:"modelProvider"`
			Effort            *string `json:"effort"`
			PermissionPreset  *string `json:"permissionPreset"`
			Sandbox           *string `json:"sandbox"`
			ApprovalPolicy    *string `json:"approvalPolicy"`
			ApprovalsReviewer *string `json:"approvalsReviewer"`
			CollaborationMode *string `json:"collaborationMode"`
		}
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		// 权限档位：优先按 key 展开；只给了三维（老前端 / 脚本）时按三维反推 key。
		var preset *settings.PermissionPreset
		if body.PermissionPreset != nil {
			p := settings.LookupPermissionPreset(*body.PermissionPreset)
			if p == nil {
				writeJSON(w, http.StatusBadRequest, map[string]any{
					"error": "未知权限档位: " + *body.PermissionPreset,
				})
				return
			}
			preset = p
		} else if body.Sandbox != nil || body.ApprovalPolicy != nil || body.ApprovalsReviewer != nil {
			sb := rec.Sandbox
			if body.Sandbox != nil {
				sb = *body.Sandbox
			}
			ap := rec.ApprovalPolicy
			if body.ApprovalPolicy != nil {
				ap = *body.ApprovalPolicy
			}
			rv := rec.ApprovalsReviewer
			if body.ApprovalsReviewer != nil {
				rv = *body.ApprovalsReviewer
			}
			key := settings.PresetOfKnobs(sb, ap, rv)
			if key == "" {
				writeJSON(w, http.StatusBadRequest, map[string]any{
					"error": "沙箱 / 审批 / 审查者这组取值不构成任何一档权限预设",
				})
				return
			}
			preset = settings.LookupPermissionPreset(key)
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
			if preset != nil {
				r.PermissionPreset = preset.Key
				r.Sandbox = preset.Sandbox
				r.ApprovalPolicy = preset.ApprovalPolicy
				r.ApprovalsReviewer = preset.ApprovalsReviewer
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

// sendConversationMessage 发一条消息（本地队列串行调度）：
//   - mode 省略（"queue"）：空闲时直接起新轮；运行中入本地待发送队列（自然轮末自动派发）；
//   - mode="steer"：运行中调 turn/steer 插进当前轮（不改本轮模型/权限/Plan）；若刚好赶上当前轮
//     结束（竞态）或当前空闲，自动回落 turn/start 起新轮。
func (s *Server) sendConversationMessage(w http.ResponseWriter, r *http.Request, rec conversation.Record) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Text string `json:"text"`
		// Input 是结构化输入项（text / localImage / skill / mention）。
		Input []any `json:"input,omitempty"`
		// Mode 是投递意图：queue（排队）或 steer（插话），默认 queue。
		Mode string `json:"mode,omitempty"`
		// Plan 是「本轮是否进 Plan 模式」（仅新轮生效；插话沿用当前轮 Plan）。
		Plan              *bool `json:"plan,omitempty"`
		CollaborationMode any   `json:"collaborationMode,omitempty"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	hasNonText := false
	for _, it := range body.Input {
		if m, ok := it.(map[string]any); ok {
			if t, _ := m["type"].(string); t != "" && t != "text" {
				hasNonText = true
				break
			}
		}
	}
	if strings.TrimSpace(body.Text) == "" && !hasNonText {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "text 不能为空"})
		return
	}

	delivery, err := s.deliverMessage(rec, body.Text, body.Input, body.Plan, body.CollaborationMode, body.Mode)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "发送失败: " + err.Error()})
		return
	}

	recID := rec.ID
	updated, _ := s.deps.Conversations.Get(recID)
	out := map[string]any{
		"data":     updated,
		"threadId": delivery.ThreadID,
		"mode":     delivery.Mode,
		"steered":  delivery.Steered,
		"started":  delivery.Started,
		"queue":    delivery.Queue,
	}
	if delivery.ClientUserMessageID != "" {
		out["clientUserMessageId"] = delivery.ClientUserMessageID
	}
	if delivery.TurnID != "" {
		out["turnId"] = delivery.TurnID
	}
	if delivery.QueueItem != nil {
		out["queueItem"] = delivery.QueueItem
	}
	if delivery.ThreadID != "" && s.deps.Manager != nil {
		if th := s.deps.Manager.Thread(delivery.ThreadID); th != nil {
			out["snapshot"] = th.Snapshot()
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// buildTurnConfig 组装 turn/start 参数（纯函数，便于单测）。
//
//   - 输入项：正文非空时补一个 text 项在最前，其余结构化项（localImage / skill / mention）
//     原样带上；两者都空才报错；
//   - Plan 逐轮：优先级 显式 collaborationMode > plan 布尔 > 会话记录里的设置。
//     **无论开还是关都要发 collaborationMode**：这个字段会延续到后续轮次，关掉时只「不发」
//     会让下一轮仍是 plan（0.180.0 实测 rollout 里 collaboration_mode 逐轮继承）。
//   - collaborationMode.settings.model 在协议里必填：rec.Model 为空时回落 thread 默认模型，
//     再没有就报错（不能让空串发出去）。
func buildTurnConfig(
	rec conversation.Record,
	text string,
	extraInput []any,
	plan *bool,
	collab any,
	threadModel string,
) (manager.TurnConfig, error) {
	input := make([]any, 0, len(extraInput)+1)
	if strings.TrimSpace(text) != "" {
		input = append(input, map[string]any{"type": "text", "text": text})
	}
	for _, it := range extraInput {
		if m, ok := it.(map[string]any); ok {
			if t, _ := m["type"].(string); t == "text" {
				continue
			}
		}
		input = append(input, it)
	}
	if len(input) == 0 {
		return manager.TurnConfig{}, errors.New("消息内容为空")
	}

	cfg := manager.TurnConfig{
		Input:             input,
		Model:             rec.Model,
		Effort:            rec.Effort,
		ApprovalPolicy:    rec.ApprovalPolicy,
		ApprovalsReviewer: rec.ApprovalsReviewer,
	}
	// sandbox 是 mode（thread 级默认），turn 级传 sandboxPolicy（联合体）。
	if rec.Sandbox != "" {
		cfg.SandboxPolicy = sandboxModeToPolicy(rec.Sandbox)
	}

	if collab != nil {
		cfg.CollaborationMode = collab
		return cfg, nil
	}
	mode := rec.CollaborationMode
	if plan != nil {
		mode = "default"
		if *plan {
			mode = "plan"
		}
	}
	if mode == "" {
		mode = "default"
	}
	m := cfg.Model
	if m == "" {
		m = threadModel
	}
	if m == "" {
		return manager.TurnConfig{}, errors.New("Plan 模式需要指定模型")
	}
	cfg.CollaborationMode = map[string]any{
		"mode":     mode,
		"settings": map[string]any{"model": m},
	}
	return cfg, nil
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

// resolvePermission 把「档位 key 或三维」收敛成一份完整的三维预设值。
//
// 优先用 key（用户选的就是档位）；没给 key 时按三维反推（旧前端 / 脚本），
// 反推不出就回落默认档。返回的字段永远齐全——空串发给 codex 会被当枚举值报错。
func resolvePermission(presetKey, sandbox, approvalPolicy, approvalsReviewer string) settings.PermissionPreset {
	if p := settings.LookupPermissionPreset(presetKey); p != nil {
		return *p
	}
	if key := settings.PresetOfKnobs(sandbox, approvalPolicy, approvalsReviewer); key != "" {
		if p := settings.LookupPermissionPreset(key); p != nil {
			return *p
		}
	}
	if p := settings.LookupPermissionPreset(settings.DefaultPermissionPreset); p != nil {
		return *p
	}
	return settings.PermissionPreset{
		Key:               settings.DefaultPermissionPreset,
		Sandbox:           "workspace-write",
		ApprovalPolicy:    "on-request",
		ApprovalsReviewer: "user",
	}
}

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
