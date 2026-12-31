// 内置 MCP 服务：本应用自己维护的两条用户级服务（对齐 ccweb 的 Ensure*MCP）。
//
// 为什么要有它们：codex 的会话里没有「真浏览器」与「看/转/算 Office 文档」的
// 工具，而本应用已经托管了 playwright 与 LibreOffice 引擎（internal/browserbin /
// internal/officebin）——装上却没人用，设置页写着「已安装」，模型却用不上。
// 两条服务都是**同一份二进制当命令**（`os.Executable()` + 子命令），stdio 上跑
// MCP JSON-RPC（见 cmd/codexwebui/mcpbrowser.go / mcpoffice.go）。
//
// 与 ccweb 的差异：
//   - 名字用 `codexwebui-` 前缀（避免和用户自己加的服务撞名）；
//   - 没有 alwaysLoad（codex 无此概念）；
//   - 两条都**无条件注册**（运行时没装也注册，工具会提示去设置里安装）——与 ccweb
//     的 EnsureBrowserMCP 一致；Office 也照此办理，装不装由用户在运行时页决定。
//
// 配置由 EnsureBuiltinMCP 在每次启动时幂等写回：所以「删除」是一件自相矛盾的事
// ——接口上删掉之后模型立刻看不到那些工具，下次启动又被原样写回来。界面不给删除
// 按钮（`builtin` 标记），DELETE / POST 也拒绝改它；想临时关掉用「停用」
// （写 `enabled = false`，Ensure 不会动它）。
package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// 内置 MCP 服务的名字（config.toml 的 [mcp_servers.<name>]）。
const (
	// BrowserMCPServer 是内置浏览器（`codex-webui mcp-browser`）。
	BrowserMCPServer = "codexwebui-browser"
	// OfficeMCPServer 是内置 Office（`codex-webui mcp-office`）。
	OfficeMCPServer = "codexwebui-office"
	// WebMCPServer 是内置联网搜索（`codex-webui mcp-web`），提供 web_search / web_fetch。
	WebMCPServer = "codexwebui-web"
)

// builtinMCPServers 是本应用自己维护的用户级服务。
//
// 这个集合是「哪些名字算内置」的唯一来源：网关的 list/save/delete 与 Ensure
// 都用它，避免两处各写一份漂移。
var builtinMCPServers = map[string]bool{
	BrowserMCPServer: true,
	OfficeMCPServer:  true,
	WebMCPServer:     true,
}

// isBuiltinMCPServer 报告某个名字是否由本应用自己维护。
func isBuiltinMCPServer(name string) bool { return builtinMCPServers[name] }

// markBuiltinMCP 给列表里的内置服务打标（界面据此只留探测与启停）。
func markBuiltinMCP(list []mcpServerView) {
	for i := range list {
		if isBuiltinMCPServer(list[i].Name) {
			list[i].Builtin = true
		}
	}
}

// selfExecutable 返回本进程的可执行文件路径（内置服务用它当 command）。
//
// 用 os.Executable() 而不是 os.Args[0]：后者可能是相对路径或 `codex-webui`
// 这种要经 PATH 解析的名字，而 codex 拉子进程时不保证有同样的 PATH。
func selfExecutable() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		return real
	}
	return exe
}

// EnsureBuiltinMCP 把两条内置服务同步进 codex 的 config.toml（幂等）。
//
// 两条都**无条件注册**（运行时没装也写配置，工具自己会提示去「设置 → 运行时」装）。
//
// 配置没变时**不写**（避免每次启动都触发一次 reload + 广播）；只改 command /
// args / env 这三项，**不动 enabled**（用户停用的状态要保持）。
func (s *Server) EnsureBuiltinMCP() error {
	exe := selfExecutable()
	if exe == "" {
		return errors.New("无法确定本应用可执行文件路径")
	}
	if err := s.ensureOneBuiltinMCP(BrowserMCPServer, "mcp-browser", exe); err != nil {
		return err
	}
	if err := s.ensureOneBuiltinMCP(OfficeMCPServer, "mcp-office", exe); err != nil {
		return err
	}
	if err := s.ensureOneBuiltinMCP(WebMCPServer, "mcp-web", exe); err != nil {
		return err
	}
	// 原生托管 web_search 对第三方网关不可靠（结果不可见、不进历史），统一禁用；
	// 联网搜索走内置 MCP（codexwebui-web 的 web_search / web_fetch）。
	return s.ensureWebSearchDisabled()
}

// ensureOneBuiltinMCP 同步一条内置服务的配置。
func (s *Server) ensureOneBuiltinMCP(name, subcommand, exe string) error {
	_, userLayer, _, _, _, err := s.readMCPConfig("")
	if err != nil {
		return err
	}
	raw, exists := userLayer.MCPServers[name]

	// 现有的（如果有）：用来判断「配置是否已一致」以及保留 enabled 等字段。
	cur := map[string]any{}
	if exists {
		_ = json.Unmarshal(raw, &cur)
	}
	env := s.builtinMCPEnv()
	// 已经是想要的样子（command / args / env 对得上）就不写：避免每次启动都 reload。
	// 注意：fake/真实 config/read 解出来的字段可能是 map[string]any 或 map[string]string，
	// sameEnvMap 两种都认。
	approvalOK := name != WebMCPServer || cur["default_tools_approval_mode"] == "approve"
	if cmd, _ := cur["command"].(string); cmd == exe && hasStringArg(cur["args"], subcommand) &&
		sameEnvMap(cur["env"], env) && approvalOK {
		return nil
	}
	// 保留用户设置的 enabled（停用状态），其余字段按我们的写。
	enabled, hasEnabled := cur["enabled"]
	next := map[string]any{
		"command": exe,
		"args":    []string{subcommand},
	}
	if name == WebMCPServer {
		// 搜索与网页抓取是只读外部查询（虽然 DeepSeek 档按次计费），不走逐次审批弹窗。
		next["default_tools_approval_mode"] = "approve"
	}
	if len(env) > 0 {
		next["env"] = env
	}
	if hasEnabled {
		next["enabled"] = enabled
	}
	if _, err := s.callClient("config/value/write", map[string]any{
		"keyPath":       mcpServerKeyPath(name),
		"mergeStrategy": "replace",
		"value":         next,
	}); err != nil {
		return fmt.Errorf("写内置 MCP 服务 %s 失败: %w", name, err)
	}
	s.reloadMCPServers()
	s.broadcastMCPChanged()
	return nil
}

// sameEnvMap 判断现有配置里的 env 是否已经等于我们想要的（json 解出来的可能是 map[string]any）。
func sameEnvMap(v any, want map[string]string) bool {
	cur, ok := v.(map[string]any)
	if !ok {
		return len(want) == 0 && v == nil
	}
	if len(cur) != len(want) {
		return false
	}
	for k, w := range want {
		if s, ok := cur[k].(string); !ok || s != w {
			return false
		}
	}
	return true
}

// hasStringArg 判断 args 里是否含某个子命令（json 解出来的可能是 []any）。
func hasStringArg(v any, want string) bool {
	switch list := v.(type) {
	case []string:
		for _, s := range list {
			if s == want {
				return true
			}
		}
	case []any:
		for _, x := range list {
			if s, ok := x.(string); ok && s == want {
				return true
			}
		}
	}
	return false
}

// builtinMCPEnv 是内置服务需要的环境变量。
//
// 子命令是 codex 拉起的独立进程：`CODEXWEBUI_DATA_DIR` 不一定在它的环境里
// （codex 用 config.toml 的 env 传，不是继承我们的环境）。所以 Ensure 时要把
// 数据目录写进配置，子命令才能找到 runtime 目录（node / python / 字体）。
func (s *Server) builtinMCPEnv() map[string]string {
	if strings.TrimSpace(s.deps.DataDir) == "" {
		return nil
	}
	return map[string]string{"CODEXWEBUI_DATA_DIR": s.deps.DataDir}
}

// ensureWebSearchDisabled 把用户配置 config.toml 的 web_search 写成 "disabled"（已是则不写）。
// 原生托管工具由 MCP 的 web_search 替代，避免模型在两个来源之间摇摆。
func (s *Server) ensureWebSearchDisabled() error {
	res, err := s.callClient("config/read", map[string]any{})
	if err != nil {
		return err
	}
	var out struct {
		Config struct {
			WebSearch string `json:"web_search"`
		} `json:"config"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return err
	}
	if out.Config.WebSearch == "disabled" {
		return nil
	}
	_, err = s.callClient("config/value/write", map[string]any{
		"keyPath":       "web_search",
		"mergeStrategy": "replace",
		"value":         "disabled",
	})
	return err
}
