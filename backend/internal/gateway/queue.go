package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
)

// 消息投递方式（对齐 dsh 的 InputSubmitMode）。
const (
	SubmitModeQueue = "queue"
	SubmitModeSteer = "steer"
)

// maxQueuedItems 是每个会话的本地队列上限。
const maxQueuedItems = 100

// QueuedMessage 是本地待发送队列里的一条消息。
//
// 为什么不用 codex 自带的 thread/queue/*：
//   - 它要求 experimentalApi，且 add 在空闲时会**立刻**起一轮（没有「暂存」语义）；
//   - 它会在自然轮末无条件下自动 drain，interrupt 后反而不 drain；
//   - 通知里只有 threadId，内容还要自己再查；
//
// 放在网关侧按会话串行管理：语义完全由本应用控制，多客户端通过 Hub 广播同步。
type QueuedMessage struct {
	ID                  string `json:"id"`
	ClientUserMessageID string `json:"clientUserMessageId"`
	Text                string `json:"text"`
	Input               []any  `json:"input,omitempty"`
	// Plan 是入队时的 Plan 开关快照（nil = 派发时按会话记录走）。
	Plan      *bool  `json:"plan,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	LastError string `json:"lastError,omitempty"`
}

// QueueView 是推给前端 / 返回给前端的队列视图。
type QueueView struct {
	ThreadID    string           `json:"threadId,omitempty"`
	Paused      bool             `json:"paused"`
	Dispatching bool             `json:"dispatching,omitempty"`
	Items       []*QueuedMessage `json:"items"`
}

type queueDiskEntry struct {
	ThreadID string           `json:"threadId,omitempty"`
	Paused   bool             `json:"paused"`
	Items    []*QueuedMessage `json:"items"`
}

// convQueueState：opMu 串行化本对话的所有 RPC 投递（steer / start）；
// mu 只保护下面的内存字段。锁顺序固定为 opMu → mu，绝不反着来。
type convQueueState struct {
	opMu sync.Mutex
	mu   sync.Mutex

	convID      string
	threadID    string
	paused      bool
	dispatching bool
	items       []*QueuedMessage
}

type queueRunner struct {
	steer        func(threadID, expectedTurnID string, input []any, clientUserMessageID string) error
	start        func(threadID string, cfg manager.TurnConfig) (string, error)
	startThread  func(cfg manager.ThreadConfig) (string, error)
	resume       func(rec conversation.Record) error
	threadLoaded func(threadID string) bool
	threadModel  func(threadID string) string
	activeTurn   func(threadID string) (turnID string, active bool)
}

// initQueue 在 New 时加载落盘的队列文件，并把通知钩子挂到 manager 上。
func (s *Server) initQueue() {
	s.queues = make(map[string]*convQueueState)
	if s.deps.DataDir != "" {
		s.queuePath = filepath.Join(s.deps.DataDir, "message_queues.json")
		if b, err := os.ReadFile(s.queuePath); err == nil {
			var disk map[string]queueDiskEntry
			if json.Unmarshal(b, &disk) == nil {
				for id, d := range disk {
					if id == "" || len(d.Items) == 0 {
						continue
					}
					// 进程重启后先暂停：上次没跑完的队列不该在启动瞬间自动接着跑。
					s.queues[id] = &convQueueState{
						convID:   id,
						threadID: d.ThreadID,
						paused:   true,
						items:    d.Items,
					}
				}
			}
		}
	}
	if s.deps.Manager != nil {
		s.deps.Manager.SetThreadNotificationHook(s.onThreadNotification)
	}
}

func (s *Server) runner() queueRunner {
	r := s.queueRunner
	if r.steer == nil {
		r.steer = func(tid, exp string, in []any, cid string) error {
			return s.deps.Manager.SteerTurnWithClientID(tid, exp, in, cid)
		}
	}
	if r.start == nil {
		r.start = func(tid string, cfg manager.TurnConfig) (string, error) {
			return s.deps.Manager.StartTurn(tid, cfg)
		}
	}
	if r.startThread == nil {
		r.startThread = func(cfg manager.ThreadConfig) (string, error) {
			meta, err := s.deps.Manager.StartThread(cfg)
			return meta.ID, err
		}
	}
	if r.resume == nil {
		r.resume = func(rec conversation.Record) error {
			_, err := s.ensureSubscribed(rec)
			return err
		}
	}
	if r.threadLoaded == nil {
		r.threadLoaded = func(threadID string) bool {
			return s.deps.Manager != nil && s.deps.Manager.Thread(threadID) != nil
		}
	}
	if r.threadModel == nil {
		r.threadModel = func(threadID string) string {
			if s.deps.Manager == nil || threadID == "" {
				return ""
			}
			if th := s.deps.Manager.Thread(threadID); th != nil {
				return th.Meta().Model
			}
			return ""
		}
	}
	if r.activeTurn == nil {
		r.activeTurn = func(tid string) (string, bool) {
			if s.deps.Manager == nil || tid == "" {
				return "", false
			}
			th := s.deps.Manager.Thread(tid)
			if th == nil {
				return "", false
			}
			snap := th.Snapshot()
			for i := len(snap.Turns) - 1; i >= 0; i-- {
				if snap.Turns[i].Status == "inProgress" {
					return snap.Turns[i].ID, true
				}
			}
			return "", false
		}
	}
	return r
}

func (s *Server) queueState(convID string) *convQueueState {
	s.queuesMu.Lock()
	defer s.queuesMu.Unlock()
	if s.queues == nil {
		s.queues = make(map[string]*convQueueState)
	}
	st := s.queues[convID]
	if st == nil {
		st = &convQueueState{convID: convID, items: make([]*QueuedMessage, 0)}
		s.queues[convID] = st
	}
	return st
}

// snapshotDisk 在持 st.mu 时调用，汇总所有会话的非空队列用于落盘。
// commitQueueLocked 在 st.mu 持锁下调用：先复制视图并释放 st.mu，再落盘与广播（避免跨会话加锁死锁）。
func (s *Server) commitQueueLocked(st *convQueueState, threadID string) {
	view := s.queueViewLocked(st, threadID)
	tid := view.ThreadID
	st.mu.Unlock()
	defer st.mu.Lock()

	if s.queuePath != "" {
		s.queueFileMu.Lock()
		b, err := json.MarshalIndent(s.collectDiskEntries(), "", "  ")
		if err == nil {
			_ = os.WriteFile(s.queuePath, b, 0o600)
		}
		s.queueFileMu.Unlock()
	}
	if tid != "" && s.deps.Hub != nil {
		s.deps.Hub.Emit(tid, "queue/changed", view)
	}
}

func (s *Server) collectDiskEntries() map[string]queueDiskEntry {
	s.queuesMu.Lock()
	states := make([]*convQueueState, 0, len(s.queues))
	for _, st := range s.queues {
		states = append(states, st)
	}
	s.queuesMu.Unlock()

	disk := make(map[string]queueDiskEntry)
	for _, st := range states {
		// TryLock：别的会话正在改自己队列时跳过它这一次（下一次提交会补齐），绝不互相等待。
		if !st.mu.TryLock() {
			continue
		}
		if len(st.items) > 0 {
			items := make([]*QueuedMessage, 0, len(st.items))
			for _, it := range st.items {
				cp := *it
				items = append(items, &cp)
			}
			disk[st.convID] = queueDiskEntry{ThreadID: st.threadID, Paused: st.paused, Items: items}
		}
		st.mu.Unlock()
	}
	return disk
}

func (s *Server) queueViewLocked(st *convQueueState, threadID string) QueueView {
	items := make([]*QueuedMessage, len(st.items))
	for i, it := range st.items {
		cp := *it
		items[i] = &cp
	}
	tid := threadID
	if tid == "" {
		tid = st.threadID
	}
	return QueueView{ThreadID: tid, Paused: st.paused, Dispatching: st.dispatching, Items: items}
}

// QueueViewForConv 返回某会话当前的队列快照。
func (s *Server) QueueViewForConv(convID string) QueueView {
	st := s.queueState(convID)
	st.mu.Lock()
	defer st.mu.Unlock()
	return s.queueViewLocked(st, "")
}

// ---- 通知驱动的自动派发 ----

// onThreadNotification 由 manager 在 Thread 状态更新之后调用（跑在 app-server 读循环 goroutine 上）。
// **绝不能在这里同步发 RPC**：只起 goroutine 去调度。
func (s *Server) onThreadNotification(threadID, method string, _ json.RawMessage) {
	if method != "turn/completed" || threadID == "" {
		return
	}
	go func() {
		// turn/completed 与随后的 thread/status/changed(idle) 只隔毫秒：稍等一拍再查活跃轮。
		time.Sleep(50 * time.Millisecond)
		s.scheduleQueueDrainByThread(threadID)
	}()
}

func (s *Server) convIDForThread(threadID string) string {
	if threadID == "" {
		return ""
	}
	if s.deps.Conversations != nil {
		if rec, ok := s.deps.Conversations.ByThreadID(threadID); ok {
			return rec.ID
		}
	}
	s.queuesMu.Lock()
	defer s.queuesMu.Unlock()
	for id, st := range s.queues {
		st.mu.Lock()
		match := st.threadID == threadID
		st.mu.Unlock()
		if match {
			return id
		}
	}
	return ""
}

func (s *Server) scheduleQueueDrain(convID string) {
	st := s.queueState(convID)
	st.mu.Lock()
	if st.dispatching {
		st.mu.Unlock()
		return
	}
	st.dispatching = true
	st.mu.Unlock()
	go func() {
		s.drainNext(st)
		st.mu.Lock()
		st.dispatching = false
		st.mu.Unlock()
	}()
}

func (s *Server) scheduleQueueDrainByThread(threadID string) {
	if convID := s.convIDForThread(threadID); convID != "" {
		s.scheduleQueueDrain(convID)
	}
}

// drainNext 从队首取一条并起新一轮。一次只派一条，下一条等下一次 turn/completed 再派。
func (s *Server) drainNext(st *convQueueState) {
	st.opMu.Lock()
	defer st.opMu.Unlock()

	st.mu.Lock()
	if st.paused || len(st.items) == 0 {
		st.mu.Unlock()
		return
	}
	st.mu.Unlock()

	rec, ok := s.conversationRecord(st.convID)
	if !ok {
		return
	}
	r := s.runner()
	threadID := rec.ThreadID
	if threadID != "" {
		if _, active := r.activeTurn(threadID); active {
			return
		}
	}

	// 真正派发段：确保 thread 存在（草稿先建 thread），再取队首并确认仍空闲。
	rec2, err := s.ensureThreadForConversation(rec)
	st.mu.Lock()
	if err != nil {
		s.failQueueHead(st, nil, rec.ThreadID, err.Error())
		return
	}
	threadID = rec2.ThreadID
	st.threadID = threadID
	if _, active := r.activeTurn(threadID); active {
		st.mu.Unlock()
		return
	}
	if st.paused || len(st.items) == 0 {
		st.mu.Unlock()
		return
	}
	item := st.items[0]
	st.items = st.items[1:]
	s.commitQueueLocked(st, threadID)
	st.mu.Unlock()

	cfg, err := s.buildTurnConfigForRecord(rec2, item.Text, item.Input, item.Plan, nil)
	var startErr error
	if err != nil {
		startErr = err
	} else {
		cfg.ClientUserMessageID = item.ClientUserMessageID
		if _, startErr = r.start(threadID, cfg); startErr != nil {
			// 万一刚好有别的客户端在同一毫秒起了新一轮：把它并回去而不是报错丢消息。
			if tid, active := r.activeTurn(threadID); active {
				startErr = s.runner().steer(threadID, tid, buildUserInputItems(item.Text, item.Input), item.ClientUserMessageID)
			}
		}
	}
	if startErr != nil {
		s.failQueueHead(st, item, threadID, startErr.Error())
		return
	}

	// 兜底复查：若这一轮极快地结束且漏了通知，3 秒后补上（仍在跑则 activeTurn 挡住）。
	time.AfterFunc(3*time.Second, func() {
		s.scheduleQueueDrain(st.convID)
	})
}

func (s *Server) failQueueHead(st *convQueueState, item *QueuedMessage, threadID, msg string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.paused = true
	if item != nil {
		item.LastError = msg
		// 放到最前（除非并发操作已经把它加回去）。
		st.items = append([]*QueuedMessage{item}, st.items...)
	}
	s.commitQueueLocked(st, threadID)
	if threadID != "" && s.deps.Hub != nil {
		s.deps.Hub.Emit(threadID, "queue/error", map[string]any{
			"message": "排队消息发送失败，队列已暂停：" + msg,
		})
	}
}

func (s *Server) conversationRecord(id string) (conversation.Record, bool) {
	if s.deps.Conversations == nil {
		return conversation.Record{}, false
	}
	return s.deps.Conversations.Get(id)
}

func (s *Server) buildTurnConfigForRecord(
	rec conversation.Record, text string, extraInput []any, plan *bool, collab any,
) (manager.TurnConfig, error) {
	threadModel := s.runner().threadModel(rec.ThreadID)
	return buildTurnConfig(rec, text, extraInput, plan, collab, threadModel)
}

// buildUserInputItems 把正文 + 结构化附件拼成 codex UserInput 列表。
func buildUserInputItems(text string, extraInput []any) []any {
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
	return input
}

// pauseQueueForThread 在手动 interrupt 成功后暂停该会话的队列自动派发（对齐 dsh keepInbox）。
func (s *Server) pauseQueueForThread(threadID string) {
	if s.queues == nil {
		return
	}
	convID := s.convIDForThread(threadID)
	if convID == "" {
		return
	}
	st := s.queueState(convID)
	st.mu.Lock()
	defer st.mu.Unlock()
	st.threadID = threadID
	if !st.paused && len(st.items) > 0 {
		st.paused = true
		s.commitQueueLocked(st, threadID)
	}
}

func (s *Server) deleteQueueForConversation(convID string) {
	st := s.queueState(convID)
	st.mu.Lock()
	defer st.mu.Unlock()
	st.items = make([]*QueuedMessage, 0)
	s.commitQueueLocked(st, st.threadID)
}

func isSteerWindowClosedErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "no active turn to steer") ||
		strings.Contains(msg, "expected active turn id") ||
		strings.Contains(msg, "expectedTurnId")
}

// ---- 消息投递（插话 / 排队 / 新轮） ----

type deliveryResult struct {
	Mode                string         `json:"mode"`
	TurnID              string         `json:"turnId,omitempty"`
	ClientUserMessageID string         `json:"clientUserMessageId,omitempty"`
	Steered             bool           `json:"steered,omitempty"`
	Started             bool           `json:"started,omitempty"`
	QueueItem           *QueuedMessage `json:"queueItem,omitempty"`
	Queue               QueueView      `json:"queue"`
	ThreadID            string         `json:"threadId"`
}

// deliverMessage 在会话锁内串行完成「判活跃轮 → steer / enqueue / start」，避免用户连点
// 或队列自动派发与手动插话撞车。
func (s *Server) deliverMessage(
	rec conversation.Record,
	text string,
	extraInput []any,
	plan *bool,
	collab any,
	mode string,
) (deliveryResult, error) {
	if mode != SubmitModeSteer && mode != SubmitModeQueue {
		mode = SubmitModeQueue
	}
	r := s.runner()
	st := s.queueState(rec.ID)
	st.opMu.Lock()
	defer st.opMu.Unlock()

	input := buildUserInputItems(text, extraInput)
	if len(input) == 0 {
		return deliveryResult{}, errors.New("消息内容为空")
	}
	cid := conversation.NewID()

	// 草稿会话（还没建 codex thread）：先建 thread，再按普通新轮发（首个消息不可能插话）。
	if rec.ThreadID == "" {
		turnID, err := s.startNewTurnLocked(st, rec, text, extraInput, plan, collab, cid)
		updated, _ := s.conversationRecord(rec.ID)
		if err != nil {
			return deliveryResult{}, err
		}
		return deliveryResult{Mode: mode, TurnID: turnID, ClientUserMessageID: cid, Started: true, Queue: s.QueueViewForConv(rec.ID), ThreadID: updated.ThreadID}, nil
	}
	threadID := rec.ThreadID
	_, active := r.activeTurn(threadID)

	if mode == SubmitModeSteer {
		if active {
			steeredID, err := s.steerActiveLocked(st, threadID, input, cid)
			if err == nil {
				s.emitSteerEcho(threadID, cid, text)
				return deliveryResult{Mode: SubmitModeSteer, TurnID: steeredID, ClientUserMessageID: cid, Steered: true, Queue: s.QueueViewForConv(rec.ID), ThreadID: threadID}, nil
			}
			if !isSteerWindowClosedErr(err) {
				return deliveryResult{}, err
			}
			// 竞态：steer 路上当前轮刚好结束 → 回落开新轮（只有新轮才带上本轮 Plan/模型）。
		}
		turnID, err := s.startNewTurnLocked(st, rec, text, extraInput, plan, collab, cid)
		if err != nil {
			return deliveryResult{}, err
		}
		return deliveryResult{Mode: SubmitModeSteer, TurnID: turnID, ClientUserMessageID: cid, Started: true, Queue: s.QueueViewForConv(rec.ID), ThreadID: threadID}, nil
	}

	// mode == queue
	st.mu.Lock()
	emptyQueue := len(st.items) == 0
	st.mu.Unlock()
	if !active && emptyQueue {
		// 空闲且队列原本为空：排队即直接起新轮。
		turnID, err := s.startNewTurnLocked(st, rec, text, extraInput, plan, collab, cid)
		if err != nil {
			return deliveryResult{}, err
		}
		return deliveryResult{Mode: SubmitModeQueue, TurnID: turnID, ClientUserMessageID: cid, Started: true, Queue: s.QueueViewForConv(rec.ID), ThreadID: threadID}, nil
	}

	st.mu.Lock()
	if len(st.items) >= maxQueuedItems {
		st.mu.Unlock()
		return deliveryResult{}, errors.New("排队消息不能超过 100 条")
	}
	item := &QueuedMessage{
		ID:                  conversation.NewID(),
		ClientUserMessageID: cid,
		Text:                text,
		Input:               extraInput,
		Plan:                plan,
		CreatedAt:           time.Now().UnixMilli(),
	}
	st.items = append(st.items, item)
	// 用户又手动排了一条消息 → 视为希望队列继续流动（从暂停状态恢复）。
	wasPaused := st.paused
	st.paused = false
	s.commitQueueLocked(st, threadID)
	st.mu.Unlock()
	if !active && wasPaused {
		go s.scheduleQueueDrain(rec.ID)
	}
	return deliveryResult{Mode: SubmitModeQueue, QueueItem: item, ClientUserMessageID: cid, Queue: s.QueueViewForConv(rec.ID), ThreadID: threadID}, nil
}

// startNewTurnLocked 在 st.opMu 持锁下调 turn/start 开新一轮。
func (s *Server) startNewTurnLocked(
	st *convQueueState, rec conversation.Record, text string, extraInput []any, plan *bool, collab any, cid string,
) (string, error) {
	rec2, err := s.ensureThreadForConversation(rec)
	if err != nil {
		return "", err
	}
	cfg, err := s.buildTurnConfigForRecord(rec2, text, extraInput, plan, collab)
	if err != nil {
		return "", err
	}
	cfg.ClientUserMessageID = cid
	turnID, err := s.runner().start(rec2.ThreadID, cfg)
	if err != nil {
		return "", err
	}
	if rec2.Title == "" && strings.TrimSpace(text) != "" {
		title := text
		if len([]rune(title)) > 40 {
			title = string([]rune(title)[:40])
		}
		_ = s.deps.Conversations.Update(rec.ID, func(r *conversation.Record) { r.Title = title })
	}
	return turnID, nil
}

// steerActiveLocked 在 st.opMu 持锁下把消息插进当前活跃轮。
// 循环最多 2 次处理「expectedTurnId 不匹配」的极短窗口偏移（例如上一轮刚完、下一轮刚起）。
func (s *Server) steerActiveLocked(st *convQueueState, threadID string, input []any, clientUserMessageID string) (string, error) {
	r := s.runner()
	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		turnID, active := r.activeTurn(threadID)
		if !active {
			return "", errors.New("no active turn to steer")
		}
		cid := clientUserMessageID
		if cid == "" {
			cid = conversation.NewID()
		}
		err := r.steer(threadID, turnID, input, cid)
		if err == nil {
			return turnID, nil
		}
		lastErr = err
		if !isSteerWindowClosedErr(err) {
			return "", err
		}
	}
	return "", lastErr
}

// ensureThreadForConversation 确保 rec 对应的 codex thread 已建 / 已 resume。
func (s *Server) ensureThreadForConversation(rec conversation.Record) (conversation.Record, error) {
	r := s.runner()
	if rec.ThreadID == "" {
		metaID, err := r.startThread(manager.ThreadConfig{
			Cwd:               rec.Cwd,
			Model:             rec.Model,
			ModelProvider:     rec.ModelProvider,
			Sandbox:           rec.Sandbox,
			ApprovalPolicy:    rec.ApprovalPolicy,
			ApprovalsReviewer: rec.ApprovalsReviewer,
		})
		if err != nil {
			return rec, errors.New("创建会话失败: " + err.Error())
		}
		_ = s.deps.Conversations.BindThread(rec.ID, metaID)
		rec.ThreadID = metaID
		rec, _ = s.conversationRecord(rec.ID)
		return rec, nil
	}
	if !r.threadLoaded(rec.ThreadID) {
		if err := r.resume(rec); err != nil {
			return rec, errors.New("恢复会话失败: " + err.Error())
		}
	}
	return rec, nil
}

// ---- 队列操作接口 ----

// handleConversationQueue 处理 GET/POST /api/conversation/{id}/queue。
func (s *Server) handleConversationQueue(w http.ResponseWriter, r *http.Request, rec conversation.Record) {
	if r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, s.QueueViewForConv(rec.ID))
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 GET/POST"})
		return
	}
	var body struct {
		Action string `json:"action"`
		ItemID string `json:"itemId,omitempty"`
		Text   string `json:"text,omitempty"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}

	st := s.queueState(rec.ID)
	st.opMu.Lock()
	defer st.opMu.Unlock()

	switch body.Action {
	case "update":
		text := strings.TrimSpace(body.Text)
		if text == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "排队消息不能为空"})
			return
		}
		st.mu.Lock()
		for _, it := range st.items {
			if it.ID == body.ItemID {
				it.Text = text
				break
			}
		}
		s.commitQueueLocked(st, rec.ThreadID)
		st.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})

	case "remove":
		st.mu.Lock()
		next := make([]*QueuedMessage, 0, len(st.items))
		for _, it := range st.items {
			if it.ID != body.ItemID {
				next = append(next, it)
			}
		}
		st.items = next
		s.commitQueueLocked(st, rec.ThreadID)
		st.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})

	case "clear":
		st.mu.Lock()
		st.items = make([]*QueuedMessage, 0)
		s.commitQueueLocked(st, rec.ThreadID)
		st.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})

	case "resume":
		st.mu.Lock()
		st.paused = false
		s.commitQueueLocked(st, rec.ThreadID)
		st.mu.Unlock()
		if rec.ThreadID != "" {
			if _, active := s.runner().activeTurn(rec.ThreadID); !active {
				go s.scheduleQueueDrain(rec.ID)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})

	case "steer":
		st.mu.Lock()
		idx := -1
		var target *QueuedMessage
		for i, it := range st.items {
			if it.ID == body.ItemID {
				idx = i
				target = it
				break
			}
		}
		st.mu.Unlock()
		if idx < 0 || target == nil {
			// 已被领取 / 已被移除：静默收敛（对齐 dsh）。
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})
			return
		}
		input := buildUserInputItems(target.Text, target.Input)
		_, err := s.steerActiveLocked(st, rec.ThreadID, input, target.ClientUserMessageID)
		if err != nil {
			if isSteerWindowClosedErr(err) {
				// 当前轮刚好结束：target 仍在队列里，直接触发一次自动派发（不丢消息）。
				go s.scheduleQueueDrain(rec.ID)
				writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})
				return
			}
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "插话发送失败: " + err.Error()})
			return
		}
		st.mu.Lock()
		st.items = removeItem(st.items, body.ItemID)
		s.commitQueueLocked(st, rec.ThreadID)
		st.mu.Unlock()
		s.emitSteerEcho(rec.ThreadID, target.ClientUserMessageID, target.Text)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "steered": true, "queue": s.QueueViewForConv(rec.ID)})

	case "steerAll":
		st.mu.Lock()
		all := append([]*QueuedMessage(nil), st.items...)
		st.mu.Unlock()
		steeredIDs := make(map[string]bool)
		for _, it := range all {
			input := buildUserInputItems(it.Text, it.Input)
			_, err := s.steerActiveLocked(st, rec.ThreadID, input, it.ClientUserMessageID)
			if err == nil {
				steeredIDs[it.ID] = true
				s.emitSteerEcho(rec.ThreadID, it.ClientUserMessageID, it.Text)
				continue
			}
			if isSteerWindowClosedErr(err) {
				// 当前轮刚好结束：剩余消息留在队列并立刻起新轮。
				go s.scheduleQueueDrain(rec.ID)
				break
			}
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "插话发送失败: " + err.Error(), "queue": s.QueueViewForConv(rec.ID)})
			return
		}
		st.mu.Lock()
		kept := make([]*QueuedMessage, 0, len(st.items))
		for _, it := range st.items {
			if !steeredIDs[it.ID] {
				kept = append(kept, it)
			}
		}
		st.items = kept
		s.commitQueueLocked(st, rec.ThreadID)
		st.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "queue": s.QueueViewForConv(rec.ID)})

	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "不支持的队列操作: " + body.Action})
	}
}

func removeItem(items []*QueuedMessage, id string) []*QueuedMessage {
	out := make([]*QueuedMessage, 0, len(items))
	for _, it := range items {
		if it.ID != id {
			out = append(out, it)
		}
	}
	return out
}

// emitSteerEcho 把刚插进当前轮的乐观回显广播给订阅了该 thread 的所有客户端
// （含其它标签页 / 设备），它们会在 codex 的 userMessage item 到达后按 clientId 退休。
func (s *Server) emitSteerEcho(threadID, clientUserMessageID, text string) {
	if threadID == "" || clientUserMessageID == "" || s.deps.Hub == nil {
		return
	}
	s.deps.Hub.Emit(threadID, "steer/echo", map[string]any{
		"clientUserMessageId": clientUserMessageID,
		"text":                text,
		"ts":                  time.Now().UnixMilli(),
	})
}
