package thread

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// fakeSender 记录 thread 回包。
type fakeSender struct {
	replies   []json.RawMessage
	replyErrs int
}

func (f *fakeSender) Call(string, any, time.Duration) (json.RawMessage, error) { return nil, nil }
func (f *fakeSender) Notify(string, any) error                                 { return nil }
func (f *fakeSender) Reply(id json.RawMessage, result any) error {
	f.replies = append(f.replies, id)
	return nil
}
func (f *fakeSender) ReplyError(id json.RawMessage, code int, message string) error {
	f.replyErrs++
	return nil
}

// fakeEmitter 记录广播的事件。
type fakeEmitter struct {
	events []emitted
}

type emitted struct {
	threadID, kind string
	data           any
}

func (f *fakeEmitter) Emit(threadID, kind string, data any) {
	f.events = append(f.events, emitted{threadID, kind, data})
}

func (f *fakeEmitter) kinds() []string {
	out := make([]string, len(f.events))
	for i, e := range f.events {
		out[i] = e.kind
	}
	return out
}

func TestItemStartedThenCompleted(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)

	// item/started：agentMessage 开始。
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"i1","type":"agentMessage","text":""}
	}`))
	// delta：流式文本。
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"i1","delta":"hello "
	}`))
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"i1","delta":"world"
	}`))
	// item/completed：权威内容。
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":2000,
		"item":{"id":"i1","type":"agentMessage","text":"hello world"}
	}`))

	snap := th.Snapshot()
	if len(snap.Turns) != 1 {
		t.Fatalf("应有 1 个 turn，实际 %d", len(snap.Turns))
	}
	turn := snap.Turns[0]
	if turn.ID != "turn1" {
		t.Fatalf("turn id 不对: %s", turn.ID)
	}
	if len(turn.Items) != 1 {
		t.Fatalf("应有 1 个 item，实际 %d", len(turn.Items))
	}
	it := turn.Items[0]
	if it.ID != "i1" || it.Type != ItemAgentMessage {
		t.Fatalf("item 不对: %+v", it)
	}
	if it.StartedAtMs != 1000 || it.CompletedAtMs != 2000 {
		t.Fatalf("时间戳不对: %+v", it)
	}
	if got := it.AgentMessageText(); got != "hello world" {
		t.Fatalf("完成态文本不对: %q", got)
	}

	// 事件顺序：started → delta ×2 → completed
	kinds := em.kinds()
	want := []string{KindItemStarted, KindItemDelta, KindItemDelta, KindItemCompleted}
	if len(kinds) != len(want) {
		t.Fatalf("事件数不对: %v", kinds)
	}
	for i := range want {
		if kinds[i] != want[i] {
			t.Fatalf("事件[%d] = %s，期望 %s", i, kinds[i], want[i])
		}
	}
}

func TestCommandExecutionOutputStreams(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)

	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"c1","type":"commandExecution","command":"echo hi","status":"inProgress"}
	}`))
	th.HandleNotification("item/commandExecution/outputDelta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"c1","delta":"hi\n"
	}`))
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":3000,
		"item":{"id":"c1","type":"commandExecution","command":"echo hi","status":"completed","exitCode":0,"aggregatedOutput":"hi\n"}
	}`))

	snap := th.Snapshot()
	it := snap.Turns[0].Items[0]
	if it.Type != ItemCommandExecution {
		t.Fatalf("类型不对: %s", it.Type)
	}
	if !it.IsTerminal() {
		t.Fatal("completed 后应是终态")
	}
	// 校验 raw 里有 aggregatedOutput
	var raw struct {
		AggregatedOutput string `json:"aggregatedOutput"`
		ExitCode         int    `json:"exitCode"`
	}
	if err := json.Unmarshal(it.Raw, &raw); err != nil {
		t.Fatalf("raw 解析失败: %v", err)
	}
	if raw.AggregatedOutput != "hi\n" || raw.ExitCode != 0 {
		t.Fatalf("raw 内容不对: %+v", raw)
	}
}

func TestApprovalPendingAndResolve(t *testing.T) {
	fs := &fakeSender{}
	em := &fakeEmitter{}
	th := New("t1", fs, em)

	ok := th.HandleRequest(json.RawMessage(`77`), "item/commandExecution/requestApproval", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"c1","command":"rm -rf /tmp/x","cwd":"/tmp"
	}`))
	if !ok {
		t.Fatal("应处理该请求")
	}
	if th.PendingCount() != 1 {
		t.Fatalf("应有 1 个挂起审批，实际 %d", th.PendingCount())
	}
	// 挂起审批应广播 approval/request。
	if kinds := em.kinds(); len(kinds) != 1 || kinds[0] != KindApproval {
		t.Fatalf("应广播 approval/request，实际: %v", kinds)
	}

	// 前端回包 accept。
	if err := th.Resolve("77", json.RawMessage(`{"decision":"accept"}`)); err != nil {
		t.Fatalf("Resolve 失败: %v", err)
	}
	if th.PendingCount() != 0 {
		t.Fatalf("回包后挂起应清空，实际 %d", th.PendingCount())
	}
	if len(fs.replies) != 1 || string(fs.replies[0]) != "77" {
		t.Fatalf("回包 id 不对: %v", fs.replies)
	}
	// 重复回包应报 ErrNoPending。
	if err := th.Resolve("77", json.RawMessage(`{"decision":"accept"}`)); err != ErrNoPending {
		t.Fatalf("重复回包应 ErrNoPending，实际: %v", err)
	}
}

func TestApprovalForOtherThreadIgnored(t *testing.T) {
	th := New("t1", &fakeSender{}, &fakeEmitter{})
	ok := th.HandleRequest(json.RawMessage(`1`), "item/commandExecution/requestApproval", json.RawMessage(`{
		"threadId":"other","turnId":"turn1","itemId":"c1"
	}`))
	if ok {
		t.Fatal("别的 thread 的审批不该被处理")
	}
	if th.PendingCount() != 0 {
		t.Fatal("不该挂起")
	}
}

func TestServerRequestResolvedClearsPending(t *testing.T) {
	th := New("t1", &fakeSender{}, &fakeEmitter{})
	th.HandleRequest(json.RawMessage(`5`), "item/fileChange/requestApproval", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"f1"
	}`))
	if th.PendingCount() != 1 {
		t.Fatal("应挂起")
	}
	th.HandleNotification("serverRequest/resolved", json.RawMessage(`{"threadId":"t1","requestId":5}`))
	if th.PendingCount() != 0 {
		t.Fatal("serverRequest/resolved 后应清空")
	}
}

func TestTurnCompletedClearsStreamsAndStatus(t *testing.T) {
	th := New("t1", &fakeSender{}, &fakeEmitter{})
	th.HandleNotification("turn/started", json.RawMessage(`{
		"threadId":"t1","turn":{"id":"turn1","status":"inProgress","items":[]}
	}`))
	th.HandleNotification("turn/completed", json.RawMessage(`{
		"threadId":"t1","turn":{"id":"turn1","status":"completed","durationMs":1500,"items":[]}
	}`))

	snap := th.Snapshot()
	if len(snap.Turns) != 1 {
		t.Fatalf("应合并成 1 个 turn，实际 %d", len(snap.Turns))
	}
	if snap.Turns[0].Status != "completed" {
		t.Fatalf("turn 状态不对: %s", snap.Turns[0].Status)
	}
	if snap.Turns[0].DurationMs != 1500 {
		t.Fatalf("durationMs 不对: %d", snap.Turns[0].DurationMs)
	}
}

// 快照里的空 turn 必须序列化成 `"items":[]` 而不是 `null`：
// 前端 TurnView 直接对 turn.items 调 filter()，收到 null 会整页白屏（真实线上事故）。
func TestSnapshotEmptyTurnItemsIsArray(t *testing.T) {
	th := New("t1", &fakeSender{}, &fakeEmitter{})
	th.HandleNotification("turn/started", json.RawMessage(`{
		"threadId":"t1","turn":{"id":"turn1","status":"inProgress","items":[]}
	}`))
	th.HandleNotification("turn/started", json.RawMessage(`{
		"threadId":"t1","turn":{"id":"turn2","status":"inProgress"}
	}`))

	b, err := json.Marshal(th.Snapshot())
	if err != nil {
		t.Fatalf("序列化失败: %v", err)
	}
	if strings.Contains(string(b), `"items":null`) {
		t.Fatalf("快照里出现 null items: %s", b)
	}
	for _, turn := range th.Snapshot().Turns {
		if turn.Items == nil {
			t.Fatalf("turn %s 的 Items 是 nil（应序列化成空数组）", turn.ID)
		}
	}
}

func TestStatusChangedUpdatesFlags(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	th.HandleNotification("thread/status/changed", json.RawMessage(`{
		"threadId":"t1","status":{"type":"active","activeFlags":["waitingOnApproval"]}
	}`))
	status, flags := th.Status()
	if status != "active" {
		t.Fatalf("状态不对: %s", status)
	}
	if len(flags) != 1 || flags[0] != "waitingOnApproval" {
		t.Fatalf("flags 不对: %v", flags)
	}
}

func TestPatchUpdatedWritesBackIntoItem(t *testing.T) {
	th := New("t1", &fakeSender{}, &fakeEmitter{})
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1,
		"item":{"id":"f1","type":"fileChange","changes":[],"status":"inProgress"}
	}`))
	th.HandleNotification("item/fileChange/patchUpdated", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"f1",
		"changes":[{"path":"a.txt","kind":{"type":"update"},"diff":"@@ -1 +1 @@\n-old\n+new"}]
	}`))
	snap := th.Snapshot()
	var raw struct {
		Changes []struct {
			Path string `json:"path"`
			Diff string `json:"diff"`
		} `json:"changes"`
	}
	if err := json.Unmarshal(snap.Turns[0].Items[0].Raw, &raw); err != nil {
		t.Fatalf("raw 解析失败: %v", err)
	}
	if len(raw.Changes) != 1 || raw.Changes[0].Path != "a.txt" {
		t.Fatalf("changes 未写回: %+v", raw)
	}
}

func TestResumeResponseDoesNotClobberSandbox(t *testing.T) {
	th := New("t1", nil, nil)
	// 初始 thread/start 响应：workspaceWrite。
	th.ApplyStartResponse(json.RawMessage(`{
		"thread":{"id":"t1"},
		"sandbox":{"type":"workspaceWrite","writableRoots":[]},
		"approvalPolicy":"on-request"
	}`), false)
	if got := th.Meta().Sandbox; got != "workspace-write" {
		t.Fatalf("start 后 sandbox 应为 workspace-write，实际 %s", got)
	}
	// resume 响应：codex 0.180.0 实测即使 workspace-write thread 也返回 readOnly。
	th.ApplyStartResponse(json.RawMessage(`{
		"thread":{"id":"t1"},
		"sandbox":{"type":"readOnly","networkAccess":false}
	}`), true)
	if got := th.Meta().Sandbox; got != "workspace-write" {
		t.Fatalf("resume 不应覆盖已有 sandbox，实际 %s", got)
	}
}

func TestNewThreadMetaHasID(t *testing.T) {
	th := New("thread-xyz", nil, nil)
	if th.Meta().ID != "thread-xyz" {
		t.Fatalf("新建 thread 的 Meta().ID 应为 thread-xyz，实际 %q", th.Meta().ID)
	}
}

// reasoning 的 summaryTextDelta / textDelta 带 summaryIndex / contentIndex，
// 必须透传给前端（一个 reasoning item 可有多段）。
func TestReasoningDeltaCarriesIndex(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)

	th.HandleNotification("item/reasoning/summaryTextDelta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"r1","summaryIndex":1,"delta":"摘要"
	}`))
	th.HandleNotification("item/reasoning/textDelta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"r1","contentIndex":0,"delta":"正文"
	}`))

	if len(em.events) != 2 {
		t.Fatalf("应广播 2 条 delta 事件，实际 %d", len(em.events))
	}
	sum, ok := em.events[0].data.(map[string]any)
	if !ok {
		t.Fatalf("事件载荷不是 map: %#v", em.events[0].data)
	}
	if sum["kind"] != "reasoningSummary" || sum["summaryIndex"] != 1 {
		t.Fatalf("summary delta 应带 summaryIndex=1，实际 %#v", sum)
	}
	body := em.events[1].data.(map[string]any)
	if body["kind"] != "reasoning" || body["contentIndex"] != 0 {
		t.Fatalf("text delta 应带 contentIndex=0，实际 %#v", body)
	}
	// 没带 index 的通知不应凭空补字段（前端按缺省追加到末段处理）。
	th.HandleNotification("item/reasoning/textDelta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"r1","delta":"无索引"
	}`))
	last := em.events[2].data.(map[string]any)
	if _, has := last["contentIndex"]; has {
		t.Fatalf("未带 contentIndex 的通知不应补字段，实际 %#v", last)
	}
}

// 子代理的审批请求归父 thread 挂起：params.threadId 是子代理自己的 id，
// 不能拿它跟父 thread 的 id 比（比了会被当成「不是本 thread 的」丢掉）。
func TestHandleChildRequestAdoptsSubagentApproval(t *testing.T) {
	em := &fakeEmitter{}
	parent := New("parent-1", &fakeSender{}, em)

	ok := parent.HandleChildRequest(
		json.RawMessage(`7`),
		"item/commandExecution/requestApproval",
		json.RawMessage(`{"threadId":"child-1","turnId":"turn-c","itemId":"i-1","command":"rm -rf x"}`),
		"child-1",
	)
	if !ok {
		t.Fatal("子代理的审批应被父 thread 接住")
	}
	pend := parent.Pending()
	if len(pend) != 1 {
		t.Fatalf("应有 1 条挂起审批，实际 %d", len(pend))
	}
	if !pend[0].FromSubagent || pend[0].AgentThreadID != "child-1" {
		t.Fatalf("应标记来自子代理: %+v", pend[0])
	}
	if pend[0].TurnID != "turn-c" || pend[0].ItemID != "i-1" {
		t.Fatalf("定位字段应保留: %+v", pend[0])
	}
	// 事件照常广播（前端在父会话里画这张卡）。
	kinds := em.kinds()
	if len(kinds) != 1 || kinds[0] != KindApproval {
		t.Fatalf("应广播一条 approval/request: %v", kinds)
	}

	// 父 thread 自己的请求不能带 fromSubagent。
	ok = parent.HandleRequest(
		json.RawMessage(`8`),
		"item/commandExecution/requestApproval",
		json.RawMessage(`{"threadId":"parent-1","turnId":"turn-p","itemId":"i-2","command":"ls"}`),
	)
	if !ok {
		t.Fatal("父 thread 自己的审批应被接住")
	}
	for _, p := range parent.Pending() {
		if string(p.RequestID) == "8" && p.FromSubagent {
			t.Fatalf("父 thread 自己的审批不该标 fromSubagent: %+v", p)
		}
	}

	// 别的 thread 的请求仍然不认（防串会话）。
	if parent.HandleRequest(
		json.RawMessage(`9`),
		"item/commandExecution/requestApproval",
		json.RawMessage(`{"threadId":"other","turnId":"t","itemId":"i"}`),
	) {
		t.Fatal("别的 thread 的请求不该被接住")
	}
}

// item 里带的子代理 thread id 要能被 hook 看到（manager 靠它登记归属）。
func TestSubagentThreadIDsFromItems(t *testing.T) {
	em := &fakeEmitter{}
	th := New("parent-1", &fakeSender{}, em)
	seen := map[string]int{}
	th.SetSubagentHook(func(childID string) { seen[childID]++ })

	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"parent-1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"i1","type":"collabAgentToolCall","tool":"spawnAgent",
			"senderThreadId":"parent-1","receiverThreadIds":["child-1","child-2"],
			"status":"inProgress","agentsStates":{}}
	}`))
	if seen["child-1"] != 1 || seen["child-2"] != 1 {
		t.Fatalf("spawnAgent 的 receiverThreadIds 应逐个回调: %v", seen)
	}

	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"parent-1","turnId":"turn1","completedAtMs":2000,
		"item":{"id":"i2","type":"subAgentActivity","kind":"completed",
			"agentPath":"/root/child","agentThreadId":"child-3"}
	}`))
	if seen["child-3"] != 1 {
		t.Fatalf("subAgentActivity 的 agentThreadId 应回调: %v", seen)
	}

	// 其它 item 不该触发回调。
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"parent-1","turnId":"turn1","item":{"id":"i3","type":"agentMessage","text":"x"}
	}`))
	if len(seen) != 3 {
		t.Fatalf("只有两个子代理相关 item 该触发回调: %v", seen)
	}
}

// codex 0.180.0 实测服务端请求的 id 是数字（`{"id":0,...}`）：挂起表键必须与前端
// 回传的 "0" 对得上，否则回包 404「该审批已不存在」。
func TestApprovalNumericRequestID(t *testing.T) {
	fs := &fakeSender{}
	th := New("t1", fs, &fakeEmitter{})

	ok := th.HandleRequest(json.RawMessage(`0`), "item/commandExecution/requestApproval", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"c1","command":"echo hi"
	}`))
	if !ok {
		t.Fatal("数字 id 的审批应被接住")
	}
	if th.PendingCount() != 1 {
		t.Fatalf("应挂起 1 条，实际 %d", th.PendingCount())
	}
	// 前端回传的是字符串 "0"。
	if err := th.Resolve("0", json.RawMessage(`{"decision":"accept"}`)); err != nil {
		t.Fatalf("Resolve 失败: %v", err)
	}
	if len(fs.replies) != 1 || string(fs.replies[0]) != "0" {
		t.Fatalf("回包 id 应原样是数字 0，实际: %v", fs.replies)
	}
	if th.PendingCount() != 0 {
		t.Fatalf("回包后应清空，实际 %d", th.PendingCount())
	}
}

func TestApprovalKeyNormalizesStringAndNumber(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{`0`, "0"},
		{`77`, "77"},
		{`"abc"`, "abc"},
		{`abc`, "abc"},
		{`"0"`, "0"},
	}
	for _, c := range cases {
		if got := ApprovalKey(json.RawMessage(c.in)); got != c.want {
			t.Errorf("ApprovalKey(%s) = %q，期望 %q", c.in, got, c.want)
		}
	}
}

// serverRequest/resolved 的 requestId 也可能是数字，同样要能清掉挂起。
func TestServerRequestResolvedNumericID(t *testing.T) {
	th := New("t1", &fakeSender{}, &fakeEmitter{})
	th.HandleRequest(json.RawMessage(`0`), "item/fileChange/requestApproval", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"f1"
	}`))
	if th.PendingCount() != 1 {
		t.Fatal("应挂起")
	}
	th.HandleNotification("serverRequest/resolved", json.RawMessage(`{"threadId":"t1","requestId":0}`))
	if th.PendingCount() != 0 {
		t.Fatal("serverRequest/resolved（数字 id）后应清空")
	}
}

func TestSeedTurnsKeepsItemTimestamps(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	// thread/turns/list（itemsView=full）把生命周期时间放在 item 本体上（0.180.0 实测）。
	th.SeedTurns([]json.RawMessage{json.RawMessage(`{
		"id":"turn1","status":"completed","startedAt":1798721097,"completedAt":1798721097,"durationMs":182,
		"items":[
			{"id":"u1","type":"userMessage","content":[{"type":"text","text":"问"}],"startedAtMs":1798721097748,"completedAtMs":1798721097748},
			{"id":"a1","type":"agentMessage","text":"答","startedAtMs":1798721097811,"completedAtMs":1798721097811}
		]
	}`)})
	snap := th.Snapshot()
	if len(snap.Turns) != 1 {
		t.Fatalf("应有 1 个 turn，实际 %d", len(snap.Turns))
	}
	items := snap.Turns[0].Items
	if len(items) != 2 {
		t.Fatalf("应有 2 个 item，实际 %d", len(items))
	}
	if items[0].StartedAtMs != 1798721097748 || items[0].CompletedAtMs != 1798721097748 {
		t.Fatalf("userMessage 时间戳丢了: %+v", items[0])
	}
	if items[1].StartedAtMs != 1798721097811 || items[1].CompletedAtMs != 1798721097811 {
		t.Fatalf("agentMessage 时间戳丢了: %+v", items[1])
	}
}

func TestItemStartedOuterTimestampWins(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	// 通知外层带 startedAtMs 时以它为准（本体上可能有旧值）。
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"i1","type":"agentMessage","text":"","startedAtMs":5}
	}`))
	it := th.Snapshot().Turns[0].Items[0]
	if it.StartedAtMs != 1000 {
		t.Fatalf("应以通知外层 startedAtMs 为准，实际 %d", it.StartedAtMs)
	}
}

// turn/steer 打断半截流式输出时，被掐断的 agentMessage 只有 item/started（永远不 complete），
// 且不在 turn/completed 的 items 里（0.180.0 实测）。轮末应把它清掉，同时保留同轮其它 item。
func TestSteerPrunesUnfinishedAgentMessageOnTurnCompleted(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)

	th.HandleNotification("turn/started", json.RawMessage(`{"threadId":"t1","turn":{"id":"turn1","status":"inProgress","items":[]}}`))
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"u1","type":"userMessage","content":[{"type":"text","text":"原问题"}]}
	}`))
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1100,
		"item":{"id":"a_old","type":"agentMessage","text":""}
	}`))
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"a_old","delta":"半截回答"
	}`))
	// 插话 userMessage：及时完成。
	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":2000,
		"item":{"id":"u2","type":"userMessage","content":[{"type":"text","text":"插话"}]}
	}`))
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":2001,
		"item":{"id":"u2","type":"userMessage","content":[{"type":"text","text":"插话"}]}
	}`))
	// turn/completed：实测只带最终的 agentMessage（连 userMessage 都不带）。
	th.HandleNotification("turn/completed", json.RawMessage(`{
		"threadId":"t1",
		"turn":{"id":"turn1","status":"completed","completedAt":20,"durationMs":19,
			"items":[{"id":"a_new","type":"agentMessage","text":"最终回答","completedAtMs":19000,"startedAtMs":18000}]}
	}`))

	snap := th.Snapshot()
	if len(snap.Turns) != 1 {
		t.Fatalf("应有一轮，实际 %d", len(snap.Turns))
	}
	ids := map[string]bool{}
	for _, it := range snap.Turns[0].Items {
		ids[it.ID] = true
	}
	if ids["a_old"] {
		t.Fatalf("被插话打断的半截 agentMessage 应被清理: %+v", snap.Turns[0].Items)
	}
	if !ids["u1"] || !ids["u2"] || !ids["a_new"] {
		t.Fatalf("用户消息与最终回答都应保留: %+v", ids)
	}
	hasPruned := false
	for _, e := range em.events {
		if e.kind == KindItemsPruned {
			hasPruned = true
		}
	}
	if !hasPruned {
		t.Fatal("应广播 items/pruned 让前端同步清掉")
	}
}
