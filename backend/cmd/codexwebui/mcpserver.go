// 内置 MCP 服务的公共骨架：stdio 上的 JSON-RPC 2.0（换行分隔），供
// `codex-webui mcp-browser` 与 `codex-webui mcp-office` 两个子命令共用。
//
// 为什么要内置 MCP 服务（对齐 ccweb 的 `ccweb mcp-*`）：
//   - codex 的会话里没有「真浏览器」与「看/转 Office 文档」的工具，而本应用
//     已经托管了 playwright 与 LibreOffice 引擎（`internal/browserbin` /
//     `internal/officebin`）——装上却没人用，设置页写着「已安装」，模型用不上；
//   - MCP 是本应用已经管起来的东西（「MCP 服务器」页），一条子命令 + 一条配置
//     就能让会话多出 browser_* / office_* 工具；
//   - 同一份二进制当命令（`os.Executable()` + 子命令），不引入任何第三方依赖。
//
// 协议约束（改之前先读）：
//   - **stdout 只能放协议帧**，任何日志一律走 stderr（codex 侧解析失败就断连）；
//   - `initialize` 必须带 `instructions`：那才是跨工具的约定（什么时候用哪个工具、
//     收尾要做什么），工具 description 只说单个工具；
//   - 错误一律作为工具结果（`isError: true`）返回，而不是 JSON-RPC error：模型
//     看得见原因才能自己改参数；
//   - 通知（无 id）不回包。
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// rpcRequest / rpcResponse 是 MCP over stdio 的帧（与 ccweb 同形）。
type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

// toolContent 是 tools/call 的返回体（MCP 的 CallToolResult 最小形状）。
type toolContent struct {
	Content []map[string]any `json:"content"`
	IsError bool             `json:"isError,omitempty"`
}

// mcpTool 是一个工具：名字、描述、schema、执行函数。
//
// 用「工具表」而不是在每个服务里手写 switch：tools/list 与 tools/call 必须
// 是同一张表——两处各写一份时，加了工具忘了改另一处，模型会看到一个调不通的工具
// （或调得到但看不见）。测试也靠这张表断言「列出的工具都能调」。
type mcpTool struct {
	Name        string
	Description string
	InputSchema map[string]any
	Call        func(rawArgs json.RawMessage) toolContent
}

// mcpServer 是一条内置 MCP 服务。
type mcpServer struct {
	Name         string
	Version      string
	Instructions string
	Tools        []mcpTool
}

func okResult(text string) toolContent {
	return toolContent{Content: []map[string]any{{"type": "text", "text": text}}}
}

func errResult(msg string) toolContent {
	return toolContent{
		Content: []map[string]any{{"type": "text", "text": msg}},
		IsError: true,
	}
}

// truncate 把长文本截到 limit 字节（按 rune 边界），超了加 suffix。
func truncate(s string, limit int, suffix string) string {
	if len(s) <= limit {
		return s
	}
	if limit <= 0 {
		return suffix
	}
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit]) + suffix
}

// writeRPC 写一帧（必须换行结尾并立刻 flush：调用方在等）。
func writeRPC(w io.Writer, resp rpcResponse) {
	if resp.JSONRPC == "" {
		resp.JSONRPC = "2.0"
	}
	b, err := json.Marshal(resp)
	if err != nil {
		return
	}
	_, _ = w.Write(append(b, '\n'))
	if f, ok := w.(*bufio.Writer); ok {
		_ = f.Flush()
	}
}

// handleRPC 分发一条请求；hasResp=false 表示这是通知，不需要回包。
func (s *mcpServer) handleRPC(req rpcRequest) (rpcResponse, bool) {
	id := req.ID
	isNotification := len(req.ID) == 0

	switch req.Method {
	case "initialize":
		return rpcResponse{ID: id, Result: map[string]any{
			"protocolVersion": "2025-06-18",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": s.Name, "version": s.Version},
			"instructions":    s.Instructions,
		}}, true
	case "notifications/initialized", "initialized", "notifications/cancelled":
		return rpcResponse{}, false
	case "ping":
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Result: map[string]any{}}, true
	case "tools/list":
		defs := make([]map[string]any, 0, len(s.Tools))
		for _, t := range s.Tools {
			defs = append(defs, map[string]any{
				"name":        t.Name,
				"description": t.Description,
				"inputSchema": t.InputSchema,
			})
		}
		return rpcResponse{ID: id, Result: map[string]any{"tools": defs}}, true
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(req.Params, &params)
		return rpcResponse{ID: id, Result: s.callTool(params.Name, params.Arguments)}, true
	default:
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Error: &rpcError{Code: -32601, Message: "未知方法: " + req.Method}}, true
	}
}

// callTool 按名字调一个工具；未知工具返回 isError 结果（不是 JSON-RPC error）。
func (s *mcpServer) callTool(name string, rawArgs json.RawMessage) toolContent {
	for _, t := range s.Tools {
		if t.Name == name {
			return t.Call(rawArgs)
		}
	}
	return errResult("未知工具: " + name)
}

// serveMCP 跑主循环：读 stdin 的 JSON-RPC 帧，往 stdout 写回包。
//
// 返回进程退出码（0 正常 / 1 读取失败）。调用方负责在 defer 里收尾（关浏览器等）。
func serveMCP(s *mcpServer) int {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 4<<20)
	out := bufio.NewWriter(os.Stdout)
	defer func() { _ = out.Flush() }()

	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			writeRPC(out, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "解析失败: " + err.Error()}})
			continue
		}
		if resp, hasResp := s.handleRPC(req); hasResp {
			writeRPC(out, resp)
		}
	}
	if err := in.Err(); err != nil {
		fmt.Fprintf(os.Stderr, "%s: 读取 stdin: %v\n", s.Name, err)
		return 1
	}
	return 0
}

// withinPath 判断 target 是否落在 root 里面（两边都 Clean 后按 Rel 判）。
//
// 只做词法判断（不解析软链）：调用方在拿到真实路径后还要再比一次。它是
// 「预放行的工具不能读写工作区外文件」这条围栏的基础——MCP 子进程不受 codex
// 的命令沙箱约束。
func withinPath(root, target string) bool {
	root = strings.TrimSpace(root)
	target = strings.TrimSpace(target)
	if root == "" || target == "" {
		return false
	}
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(target))
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel))
}
