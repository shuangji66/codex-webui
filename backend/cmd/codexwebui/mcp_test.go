package main

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"codexwebui/backend/internal/officebin"
	"codexwebui/backend/internal/runtimebin"
)

// ---- 公共骨架（mcpserver.go） ----

func newTestMCP() *mcpServer {
	return &mcpServer{
		Name:         "test-mcp",
		Version:      "0.1.0",
		Instructions: "instructions",
		Tools: []mcpTool{
			{
				Name:        "echo",
				Description: "echo",
				InputSchema: map[string]any{"type": "object"},
				Call: func(raw json.RawMessage) toolContent {
					var in struct {
						Text string `json:"text"`
					}
					_ = json.Unmarshal(raw, &in)
					if in.Text == "err" {
						return errResult("boom")
					}
					return okResult("echo: " + in.Text)
				},
			},
		},
	}
}

func TestMCPInitializeAndToolsList(t *testing.T) {
	s := newTestMCP()
	resp, has := s.handleRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if !has {
		t.Fatal("initialize 必须回包")
	}
	res := resp.Result.(map[string]any)
	if res["protocolVersion"] != "2025-06-18" {
		t.Fatalf("protocolVersion 不对: %v", res["protocolVersion"])
	}
	if res["instructions"] != "instructions" {
		t.Fatalf("instructions 必须带上（跨工具约定）: %v", res["instructions"])
	}
	info := res["serverInfo"].(map[string]any)
	if info["name"] != "test-mcp" {
		t.Fatalf("serverInfo 不对: %v", info)
	}

	// 通知不回包。
	if _, has := s.handleRPC(rpcRequest{Method: "notifications/initialized"}); has {
		t.Fatal("通知不该回包")
	}

	resp, _ = s.handleRPC(rpcRequest{ID: json.RawMessage(`2`), Method: "tools/list"})
	list := resp.Result.(map[string]any)["tools"].([]map[string]any)
	if len(list) != 1 || list[0]["name"] != "echo" {
		t.Fatalf("tools/list 不对: %v", list)
	}

	// 未知方法回 JSON-RPC error（不是 tool error）。
	resp, has = s.handleRPC(rpcRequest{ID: json.RawMessage(`3`), Method: "bogus"})
	if !has || resp.Error == nil || resp.Error.Code != -32601 {
		t.Fatalf("未知方法应回 -32601: %+v", resp)
	}
}

func TestMCPCallToolSuccessAndError(t *testing.T) {
	s := newTestMCP()
	params, _ := json.Marshal(map[string]any{"name": "echo", "arguments": map[string]any{"text": "hi"}})
	resp, _ := s.handleRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/call", Params: params})
	tc := resp.Result.(toolContent)
	if tc.IsError {
		t.Fatalf("不该是错误结果: %+v", tc)
	}
	if tc.Content[0]["text"] != "echo: hi" {
		t.Fatalf("结果不对: %+v", tc.Content)
	}

	// 工具内部错误 → isError=true（不是 JSON-RPC error）：模型看得见原因才能改参数。
	params, _ = json.Marshal(map[string]any{"name": "echo", "arguments": map[string]any{"text": "err"}})
	resp, _ = s.handleRPC(rpcRequest{ID: json.RawMessage(`2`), Method: "tools/call", Params: params})
	tc = resp.Result.(toolContent)
	if !tc.IsError || !strings.Contains(tc.Content[0]["text"].(string), "boom") {
		t.Fatalf("应回 isError 结果: %+v", tc)
	}

	// 未知工具也回 isError 结果。
	params, _ = json.Marshal(map[string]any{"name": "nope"})
	resp, _ = s.handleRPC(rpcRequest{ID: json.RawMessage(`3`), Method: "tools/call", Params: params})
	if tc := resp.Result.(toolContent); !tc.IsError {
		t.Fatalf("未知工具应 isError: %+v", tc)
	}
}

func TestWithinPath(t *testing.T) {
	if !withinPath("/ws", "/ws/a.txt") || !withinPath("/ws", "/ws") {
		t.Fatal("工作区内应放行")
	}
	if withinPath("/ws", "/ws2/a.txt") || withinPath("/ws", "/etc/passwd") || withinPath("", "/ws/a") {
		t.Fatal("工作区外应拒绝")
	}
}

// newTestOfficeRunner 建一个带临时运行时目录的 officeRunner（不装任何运行时）。
func newTestOfficeRunner(t *testing.T) *officeRunner {
	t.Helper()
	dir := t.TempDir()
	mgr, err := officebin.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	// 托管运行时也接上（生产路径里它是非 nil 的）：office_env 会读它判断
	// Python 库装没装。
	rt, err := runtimebin.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	return &officeRunner{mgr: mgr, runtimes: rt, ctx: context.Background()}
}

// ---- 浏览器工具契约（mcpbrowser.go） ----

// 列出来的工具都必须能被调（tools/list 与 tools/call 是同一张表）。
func TestBrowserToolDefsCoverDispatch(t *testing.T) {
	s := newTestMCP()
	// 换成浏览器工具表（mgr 为 nil：这里只验「名字能对上 dispatch」，不调 runner）。
	runner := &browserRunner{mgr: nil}
	s.Tools = browserToolDefs(runner)
	seen := map[string]bool{}
	for _, tool := range s.Tools {
		if tool.Name == "" || tool.Description == "" || tool.InputSchema == nil {
			t.Fatalf("工具缺字段: %+v", tool)
		}
		if seen[tool.Name] {
			t.Fatalf("工具重名: %s", tool.Name)
		}
		seen[tool.Name] = true
		if runnerCmd(tool.Name) == "" {
			t.Fatalf("工具 %s 没有对应的驱动命令", tool.Name)
		}
	}
	for _, want := range []string{
		toolBrowserOpen, toolBrowserSnapshot, toolBrowserText, toolBrowserClick, toolBrowserType,
		toolBrowserPress, toolBrowserScreenshot, toolBrowserEval, toolBrowserStatus, toolBrowserClose,
	} {
		if !seen[want] {
			t.Fatalf("缺少工具 %s", want)
		}
	}
}

func TestBrowserArgsMapping(t *testing.T) {
	args, err := browserArgs(toolBrowserOpen, json.RawMessage(`{"url":"https://x","wait_until":"networkidle","timeout_ms":5000,"max_refs":10}`))
	if err != nil {
		t.Fatal(err)
	}
	if args["url"] != "https://x" || args["waitUntil"] != "networkidle" || args["timeoutMs"] != 5000 || args["maxRefs"] != 10 {
		t.Fatalf("open 参数翻译不对: %+v", args)
	}
	if _, err := browserArgs(toolBrowserOpen, json.RawMessage(`{}`)); err == nil {
		t.Fatal("open 缺 url 应报错")
	}
	if _, err := browserArgs(toolBrowserClick, json.RawMessage(`{}`)); err == nil {
		t.Fatal("click 缺定位应报错")
	}
	args, _ = browserArgs(toolBrowserClick, json.RawMessage(`{"ref":"e3"}`))
	if args["ref"] != "e3" {
		t.Fatalf("click 参数不对: %+v", args)
	}
	args, _ = browserArgs(toolBrowserType, json.RawMessage(`{"selector":"#q","text":"hi","submit":true}`))
	if args["text"] != "hi" || args["submit"] != true || args["selector"] != "#q" {
		t.Fatalf("type 参数不对: %+v", args)
	}
	args, _ = browserArgs(toolBrowserScreenshot, json.RawMessage(`{"full_page":true}`))
	if args["fullPage"] != true {
		t.Fatalf("screenshot 参数不对: %+v", args)
	}
	if _, err := browserArgs(toolBrowserEval, json.RawMessage(`{"script":"  "}`)); err == nil {
		t.Fatal("eval 空 script 应报错")
	}
}

func TestScreenshotPathStaysInWorkspace(t *testing.T) {
	root := t.TempDir()
	// 空串 = 用驱动默认值（在工作区里）。
	if p, err := screenshotPath(root, ""); err != nil || p != "" {
		t.Fatalf("空路径应放行: %q %v", p, err)
	}
	// 相对路径按工作区解析。
	if p, err := screenshotPath(root, "shots/a.png"); err != nil || !strings.HasPrefix(p, root) {
		t.Fatalf("相对路径应落在工作区: %q %v", p, err)
	}
	// 绝对路径在工作区外 → 拒绝。
	if _, err := screenshotPath(root, "/etc/evil.png"); err == nil {
		t.Fatal("工作区外绝对路径应拒绝")
	}
	// 相对路径逃逸 → 拒绝。
	if _, err := screenshotPath(root, "../escape.png"); err == nil {
		t.Fatal("相对路径逃逸应拒绝")
	}
}

func TestBrowserTimeoutFollowsToolArgument(t *testing.T) {
	if got := browserTimeout("open", map[string]any{}); got != browserCallTimeout {
		t.Fatalf("默认超时不对: %v", got)
	}
	if got := browserTimeout("screenshot", map[string]any{}); got != browserShotTimeout {
		t.Fatalf("截图超时不对: %v", got)
	}
	// 模型把 timeout_ms 调大时 Go 侧预算要更大（+15 秒）。
	if got := browserTimeout("open", map[string]any{"timeoutMs": 120000}); got != 135*1e9 {
		t.Fatalf("应跟随 timeout_ms: %v", got)
	}
	// 上限封顶。
	if got := browserTimeout("open", map[string]any{"timeoutMs": 1000000}); got != browserMaxTimeout {
		t.Fatalf("应封顶: %v", got)
	}
}

func TestFormatRefsPutsRefFirst(t *testing.T) {
	out := formatRefs([]runnerRef{{Ref: "e3", Role: "button", Name: "提交"}})
	if !strings.HasPrefix(strings.TrimSpace(strings.Split(out, "\n")[1]), "e3") {
		t.Fatalf("ref 必须在行首: %q", out)
	}
	if !strings.Contains(out, "提交") {
		t.Fatalf("应带名字: %q", out)
	}
	if !strings.Contains(formatRefs(nil), "没有可交互元素") {
		t.Fatal("空清单应有提示")
	}
}

func TestBrowserHandshakeExplainsClose(t *testing.T) {
	if !strings.Contains(browserInstructions, "browser_close") {
		t.Fatal("instructions 必须说明收尾前要关浏览器")
	}
}

// ---- Office 工具契约（mcpoffice.go） ----

func TestOfficeToolDefsMatchDispatch(t *testing.T) {
	s := newTestMCP()
	s.Tools = officeToolDefs(&officeRunner{})
	seen := map[string]bool{}
	for _, tool := range s.Tools {
		if tool.Name == "" || tool.Description == "" || tool.InputSchema == nil || tool.Call == nil {
			t.Fatalf("工具缺字段: %+v", tool.Name)
		}
		seen[tool.Name] = true
	}
	for _, want := range []string{
		toolOfficeRender, toolOfficeConvert, toolOfficeRecalculate, toolOfficeEnv, toolOfficeCreate,
	} {
		if !seen[want] {
			t.Fatalf("缺少工具 %s", want)
		}
	}
}

func TestOfficeHandshakeExplainsDivision(t *testing.T) {
	// instructions 要说清「生成用 office_create、看效果用 office_render」这条分工，
	// 以及「不要 pip install」。
	for _, want := range []string{"office_create", "office_render", "office_env", "不要去 pip install"} {
		if !strings.Contains(officeInstructions, want) {
			t.Fatalf("instructions 缺少关键约定 %q", want)
		}
	}
}

func TestOfficeCreateRejectsMismatchedExt(t *testing.T) {
	r := newTestOfficeRunner(t)
	// kind 与扩展名不一致：Word/Excel 会拒绝打开。
	out := r.create(json.RawMessage(`{"kind":"docx","path":"a.xlsx"}`))
	if !out.IsError || !strings.Contains(out.Content[0]["text"].(string), "扩展名") {
		t.Fatalf("扩展名不一致应报错: %+v", out)
	}
	// 非法 kind。
	out = r.create(json.RawMessage(`{"kind":"pdf","path":"a.pdf"}`))
	if !out.IsError || !strings.Contains(out.Content[0]["text"].(string), "kind") {
		t.Fatalf("非法 kind 应报错: %+v", out)
	}
	// 缺 path。
	out = r.create(json.RawMessage(`{"kind":"docx"}`))
	if !out.IsError || !strings.Contains(out.Content[0]["text"].(string), "path") {
		t.Fatalf("缺 path 应报错: %+v", out)
	}
}

func TestOfficeRenderRejectsRangeWithoutSheet(t *testing.T) {
	r := newTestOfficeRunner(t)
	out := r.render(json.RawMessage(`{"path":"a.xlsx","range":"A1:B2"}`))
	if !out.IsError || !strings.Contains(out.Content[0]["text"].(string), "sheet") {
		t.Fatalf("range 必须配 sheet: %+v", out)
	}
	out = r.render(json.RawMessage(`{"path":"a.xlsx","pages":[0]}`))
	if !out.IsError || !strings.Contains(out.Content[0]["text"].(string), "从 1 开始") {
		t.Fatalf("pages 从 1 开始: %+v", out)
	}
}

func TestOfficeConvertRejectsCrossFamily(t *testing.T) {
	// 引擎没装时会被 guard 挡下（这是生产路径的第一步）；这里验的是「路径必须在
	// 工作区内」与「族」这两条前置校验不会崩。真正的族判断要装了引擎才走得到。
	dir := t.TempDir()
	t.Chdir(dir)
	if err := os.WriteFile("a.docx", []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := newTestOfficeRunner(t)
	out := r.convert(json.RawMessage(`{"path":"a.docx","format":"xlsx"}`))
	if !out.IsError {
		t.Fatalf("应报错: %+v", out)
	}
	// 工作区外的路径必须先被拒（预放行工具不能读工作区外文件）。引擎没装时
	// guard 会先挡（所以这里只断言「报错且不是成功」）；真正的路径围栏在
	// resolveInput（TestOfficePathFence 直接测它）。
	out = r.convert(json.RawMessage(`{"path":"/etc/passwd","format":"pdf"}`))
	if !out.IsError {
		t.Fatalf("工作区外路径应被拒: %+v", out)
	}
}

func TestOfficePathFence(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	if err := os.WriteFile("in.docx", []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// 工作区内的文件：放行（相对路径按 cwd 解析）。
	if p, err := resolveInput("in.docx"); err != nil || !strings.HasSuffix(p, "in.docx") {
		t.Fatalf("工作区内应放行: %q %v", p, err)
	}
	// 工作区外绝对路径：拒绝。
	if _, err := resolveInput("/etc/passwd"); err == nil {
		t.Fatal("工作区外路径应拒绝")
	}
	// 相对路径逃逸：拒绝。
	if _, err := resolveInput("../escape.docx"); err == nil {
		t.Fatal("相对路径逃逸应拒绝")
	}
	// 不存在的文件：报「找不到」。
	if _, err := resolveInput("nope.docx"); err == nil {
		t.Fatal("不存在的文件应报错")
	}
}

func TestOfficeEnvExplainsInstallPath(t *testing.T) {
	r := newTestOfficeRunner(t)
	out := r.env(nil)
	text := out.Content[0]["text"].(string)
	if !strings.Contains(text, "设置 → 运行时") {
		t.Fatalf("office_env 必须告诉模型去哪装: %s", text)
	}
	// 没装 Python 库时提示里要有「不要自己 pip install」（挡住模型现场装库）。
	if !strings.Contains(text, "设置 → 运行时") {
		t.Fatalf("office_env 必须告诉模型去哪装: %s", text)
	}
	if !strings.Contains(text, "pip install") {
		t.Fatalf("office_env 必须挡住 pip install: %s", text)
	}
}

func TestOfficeImageBlockIsMCPContent(t *testing.T) {
	// MCP 的 ImageContent 是扁平结构（data + mimeType），不是 Anthropic 的 source 嵌套。
	b := imageBlock([]byte{1, 2, 3})
	if b["type"] != "image" || b["mimeType"] != "image/png" {
		t.Fatalf("image block 形状不对: %+v", b)
	}
	if _, ok := b["source"]; ok {
		t.Fatal("不能写成 Anthropic 的 source 嵌套（MCP 客户端会拒掉整条结果）")
	}
	if b["data"] != "AQID" {
		t.Fatalf("data 应是 base64: %v", b["data"])
	}
}

func TestOfficeGenScriptEmbedded(t *testing.T) {
	if len(officeGenScript) < 1000 {
		t.Fatalf("officegen.py 没被嵌入（%d 字节）", len(officeGenScript))
	}
	src := string(officeGenScript)
	for _, want := range []string{"def gen_docx", "def gen_xlsx", "def gen_pptx", "CJK_FONT"} {
		if !strings.Contains(src, want) {
			t.Fatalf("officegen.py 缺少 %q", want)
		}
	}
}
