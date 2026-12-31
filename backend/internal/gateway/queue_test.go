package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
)

// fakeQueueBackend 模拟 codex 的「同一时刻至多一个活跃轮；turn/start 在活跃轮里会并进当前轮」行为。
type fakeQueueBackend struct {
	mu          sync.Mutex
	nextSeq     int
	threadSeq   int
	activeID    string // 当前活跃 turn id，空 = 空闲
	calls       []string
	steerInputs []string
	startInputs []string
	steerFails  int // 前 N 次 steer 报 no active turn to steer（模拟窗口竞态）
}

func (f *fakeQueueBackend) runner() queueRunner {
	return queueRunner{
		steer: func(threadID, expectedTurnID string, input []any, cid string) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.calls = append(f.calls, "steer:"+expectedTurnID+":cid="+cid)
			if f.steerFails > 0 {
				f.steerFails--
				return errors.New("no active turn to steer")
			}
			if f.activeID == "" {
				return errors.New("no active turn to steer")
			}
			if expectedTurnID != f.activeID {
				return errors.New("expected active turn id `" + expectedTurnID + "` but found `" + f.activeID + "`")
			}
			for _, in := range input {
				if m, ok := in.(map[string]any); ok {
					if t, _ := m["text"].(string); t != "" {
						f.steerInputs = append(f.steerInputs, t)
					}
				}
			}
			return nil
		},
		start: func(threadID string, cfg manager.TurnConfig) (string, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			id := f.activeID
			if id == "" {
				f.nextSeq++
				id = "turn-" + string(rune('0'+f.nextSeq))
				f.activeID = id
			}
			f.calls = append(f.calls, "start:"+id+":cid="+cfg.ClientUserMessageID)
			for _, in := range cfg.Input {
				if m, ok := in.(map[string]any); ok {
					if t, _ := m["text"].(string); t != "" {
						f.startInputs = append(f.startInputs, t)
					}
				}
			}
			return id, nil
		},
		startThread: func(cfg manager.ThreadConfig) (string, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.threadSeq++
			id := "th-" + string(rune('0'+f.threadSeq))
			f.calls = append(f.calls, "thread/start:"+id)
			return id, nil
		},
		resume: func(rec conversation.Record) error { return nil },
		threadLoaded: func(threadID string) bool {
			return true
		},
		threadModel: func(threadID string) string { return "gpt-test" },
		activeTurn: func(threadID string) (string, bool) {
			f.mu.Lock()
			defer f.mu.Unlock()
			return f.activeID, f.activeID != ""
		},
	}
}

func (f *fakeQueueBackend) finishTurn() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.activeID = ""
}

func (f *fakeQueueBackend) snapshotCalls() ([]string, []string, []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...), append([]string(nil), f.steerInputs...), append([]string(nil), f.startInputs...)
}

func setupQueueTestServer(t *testing.T) (*Server, *fakeQueueBackend, conversation.Record) {
	t.Helper()
	s := newTestServer(t)
	s.deps.DataDir = t.TempDir()
	s.queuePath = s.deps.DataDir + "/message_queues.json"
	bk := &fakeQueueBackend{}
	s.queueRunner = bk.runner()

	rec := s.deps.Conversations.CreateDraft("测试会话", conversation.Record{
		Cwd: t.TempDir(), Model: "gpt-test", Sandbox: "workspace-write",
		ApprovalPolicy: "never", ApprovalsReviewer: "user",
	})
	return s, bk, rec
}

func postSend(t *testing.T, s *Server, convID, body string) map[string]any {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/conversation/"+convID+"/send", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("send HTTP %d: %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func postQueue(t *testing.T, s *Server, convID, body string) map[string]any {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/conversation/"+convID+"/queue", bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("queue HTTP %d: %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestSteerDuringActiveTurnUsesTurnSteerNotStart(t *testing.T) {
	s, bk, rec := setupQueueTestServer(t)
	// 第一条（草稿）：建 thread 并起 turn-1。
	r1 := postSend(t, s, rec.ID, `{"text":"第一条","mode":"queue"}`)
	if r1["started"] != true || r1["steered"] != true && r1["steered"] != false {
		t.Fatalf("首条应是新轮: %+v", r1)
	}
	// 运行中插话：必须走 steer，且不改模型/Plan（mode=steer，turnId 仍是 turn-1）。
	r2 := postSend(t, s, rec.ID, `{"text":"插一句话","mode":"steer","plan":true}`)
	if r2["steered"] != true || r2["turnId"] != r1["turnId"] {
		t.Fatalf("运行中插话应进同一轮: %+v vs %+v", r2, r1)
	}
	_, steers, starts := bk.snapshotCalls()
	if len(steers) != 1 || steers[0] != "插一句话" {
		t.Fatalf("steerInputs 不对: %v", steers)
	}
	if len(starts) != 1 || starts[0] != "第一条" {
		t.Fatalf("不应多调 turn/start: %v", starts)
	}
}

func TestSteerIdleAndWindowRaceFallbackToStart(t *testing.T) {
	s, bk, rec := setupQueueTestServer(t)
	postSend(t, s, rec.ID, `{"text":"第一条"}`)
	bk.finishTurn()

	// 空闲时发 mode=steer：直接起新轮。
	r2 := postSend(t, s, rec.ID, `{"text":"空闲插话","mode":"steer"}`)
	if r2["started"] != true {
		t.Fatalf("空闲插话应回落新轮: %+v", r2)
	}

	// 竞态：调用时认为活跃，RPC 发出时窗口刚关（报 no active turn）→ 自动回落新轮。
	bk.mu.Lock()
	bk.steerFails = 5
	bk.mu.Unlock()
	r3 := postSend(t, s, rec.ID, `{"text":"竞态插话","mode":"steer"}`)
	if r3["started"] != true {
		t.Fatalf("窗口已关闭时应自动起新轮而不是报错: %+v", r3)
	}
	_, _, starts := bk.snapshotCalls()
	if len(starts) != 3 || starts[2] != "竞态插话" {
		t.Fatalf("starts 不符合预期: %v", starts)
	}
}

func TestQueueModeEnqueuesWhenBusyAndDrainsOnTurnCompleted(t *testing.T) {
	s, bk, rec := setupQueueTestServer(t)
	r1 := postSend(t, s, rec.ID, `{"text":"跑第一轮"}`)
	r2 := postSend(t, s, rec.ID, `{"text":"排队 A","mode":"queue"}`)
	r3 := postSend(t, s, rec.ID, `{"text":"排队 B","mode":"queue"}`)
	if r2["queueItem"] == nil || r3["queueItem"] == nil {
		t.Fatalf("运行中排队应返回 queueItem: %+v", r2)
	}
	q := s.QueueViewForConv(rec.ID)
	if len(q.Items) != 2 || q.Items[0].Text != "排队 A" {
		t.Fatalf("队列内容不对: %+v", q)
	}
	// 运行中排队不应立刻 turn/start。
	_, _, starts := bk.snapshotCalls()
	if len(starts) != 1 {
		t.Fatalf("排队时不应直接起新轮: %v", starts)
	}

	// 模拟自然轮末通知：turn-1 已结束 → 只自动派发队首 A。
	bk.finishTurn()
	s.onThreadNotification(r1["threadId"].(string), "turn/completed", nil)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		_, _, st := bk.snapshotCalls()
		if len(st) == 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, _, starts = bk.snapshotCalls()
	if len(starts) != 2 || starts[1] != "排队 A" {
		t.Fatalf("turn/completed 后应只派发队首 A: %v", starts)
	}
	q = s.QueueViewForConv(rec.ID)
	if len(q.Items) != 1 || q.Items[0].Text != "排队 B" {
		t.Fatalf("B 应继续留在队列里: %+v", q)
	}

	// B 这一轮也跑完 → 再派 B。
	bk.finishTurn()
	s.onThreadNotification(r1["threadId"].(string), "turn/completed", nil)
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		q = s.QueueViewForConv(rec.ID)
		_, _, st := bk.snapshotCalls()
		if len(q.Items) == 0 && len(st) == 3 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	_, _, starts = bk.snapshotCalls()
	if len(starts) != 3 || starts[2] != "排队 B" || len(s.QueueViewForConv(rec.ID).Items) != 0 {
		t.Fatalf("B 应随后被派发且队列清空: starts=%v queue=%+v", starts, q)
	}
}

func TestPauseOnInterruptAndResumeAndQueueActions(t *testing.T) {
	s, bk, rec := setupQueueTestServer(t)
	r1 := postSend(t, s, rec.ID, `{"text":"第一轮"}`)
	postSend(t, s, rec.ID, `{"text":"排队的","mode":"queue"}`)

	// 手动 interrupt：暂停队列（队列保留）。
	pauseQueueForThreadTest(s, r1["threadId"].(string))
	q := s.QueueViewForConv(rec.ID)
	if !q.Paused || len(q.Items) != 1 {
		t.Fatalf("interrupt 后队列应暂停但保留: %+v", q)
	}

	// turn/completed 触发 drain 时不应派发。
	bk.finishTurn()
	s.drainNext(s.queueState(rec.ID))
	_, _, starts := bk.snapshotCalls()
	if len(starts) != 1 {
		t.Fatalf("暂停时不应自动派发: %v", starts)
	}

	// 队列 update + steer：把队列项升级为插话。
	itemID := q.Items[0].ID
	postQueue(t, s, rec.ID, `{"action":"update","itemId":"`+itemID+`","text":"编辑后的插话"}`)
	// 升级插话前必须先有活跃轮：先恢复队列并派一轮。
	postQueue(t, s, rec.ID, `{"action":"resume"}`)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if len(s.QueueViewForConv(rec.ID).Items) == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	postSend(t, s, rec.ID, `{"text":"排队 2","mode":"queue"}`)
	q = s.QueueViewForConv(rec.ID)
	if len(q.Items) != 1 {
		t.Fatalf("应还有一条队列: %+v", q)
	}
	postQueue(t, s, rec.ID, `{"action":"steer","itemId":"`+q.Items[0].ID+`"}`)
	if len(s.QueueViewForConv(rec.ID).Items) != 0 {
		t.Fatal("升级插话后队列应清空该条")
	}
	_, steers, _ := bk.snapshotCalls()
	if len(steers) == 0 {
		t.Fatal("队列项升级插话应调用 turn/steer")
	}
}

func pauseQueueForThreadTest(s *Server, threadID string) {
	s.pauseQueueForThread(threadID)
}

func TestSettingsBusyEnterBehaviorPatch(t *testing.T) {
	s := newTestServer(t)
	req := httptest.NewRequest(http.MethodPost, "/api/settings", bytes.NewBufferString(`{"busyEnterBehavior":"steer"}`))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存失败: %d %s", rec.Code, rec.Body.String())
	}
	var st map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if st["busyEnterBehavior"] != "steer" {
		t.Fatalf("未保存: %v", st)
	}
	// 非法值拒绝。
	reqBad := httptest.NewRequest(http.MethodPost, "/api/settings", bytes.NewBufferString(`{"busyEnterBehavior":"invalid"}`))
	recBad := httptest.NewRecorder()
	s.Handler().ServeHTTP(recBad, reqBad)
	if recBad.Code == http.StatusOK {
		t.Fatal("非法 busyEnterBehavior 应报错")
	}
}
