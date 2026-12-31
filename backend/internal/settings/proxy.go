package settings

import (
	"errors"
	"fmt"
	neturl "net/url"
	"strings"
)

// npm 镜像源：注入子进程环境的 `npm_config_registry`。
//
// 与「设置 → 部署」的下载源是**两件事**：那边决定 codex 二进制从哪个 npm 镜像取，
// 这里决定 codex 跑起来之后（shell 工具里的 npm / npx、用 `npx -y …` 拉起的 MCP
// 服务器）用哪个源。后端因此只存**地址**、也只认一个默认值；下拉里的其它预置项
// 归前端（`lib/npmMirror.ts`），后端对任何合法 http(s) 地址一视同仁——用户也可以
// 填自建私有 registry。
const (
	// DefaultNpmMirror 是默认镜像：阿里云（npmmirror），国内实测最快，
	// 也是老配置里没有这个字段时的取值。
	DefaultNpmMirror = "https://registry.npmmirror.com"
)

// NormalizeProxyURL 校验并归一化代理地址；空串表示直连。
//
// **只接受 http/https**（0.180.0 实测，改这里前先看 netproxy 包注释）：
//   - 模型请求那条链路（rama 客户端）认 `socks5://` / `socks5h://`；
//   - 但**账号登录（设备码）那条链路不认**：给它纯 SOCKS5 端口，codex 会对着 SOCKS
//     服务器发 `CONNECT auth.openai.com:443 HTTP/1.1`，直接 `error sending request`。
//     而设备码登录是本应用唯一可行的 ChatGPT 登录路径。
//
// 所以 SOCKS 在这里就挡掉，让用户填代理客户端提供的 HTTP / 混合端口
// （Clash / sing-box 的 7890 这类混合端口两种协议都收）。
func NormalizeProxyURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := neturl.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("代理地址无法解析: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	case "socks5", "socks5h", "socks", "socks4", "socks4a":
		return "", fmt.Errorf("不支持 SOCKS 代理（%q）：codex 的账号登录只认 HTTP 代理，"+
			"请改用代理客户端提供的 HTTP 端口，例如 http://127.0.0.1:7890", u.Scheme)
	default:
		return "", fmt.Errorf("不支持的代理协议 %q（支持 http/https）", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("代理地址缺少主机，例如 http://127.0.0.1:7890")
	}
	return raw, nil
}

// NormalizeNpmMirror 校验并归一化 npm 镜像源地址；空串表示不注入。
//
// 只接受 http/https：`npm_config_registry` 只认 HTTP 系地址，填 `file:` / `git:`
// 之类会变成一条每次 npm 调用都报错的坏配置（而它藏在子进程环境里，界面上看不出来）。
func NormalizeNpmMirror(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := neturl.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("npm 镜像源无法解析: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	default:
		return "", fmt.Errorf("不支持的 npm 镜像协议 %q（支持 http/https）", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("npm 镜像源缺少主机，例如 " + DefaultNpmMirror)
	}
	// 去尾斜杠：`…/npm/` 与 `…/npm` 对 npm 等价，但界面上两个值应当显示成同一个。
	return strings.TrimRight(raw, "/"), nil
}

// NpmMirrorValue 返回要注入子进程的镜像源（空串 = 不注入）。
//
// nil（老配置里没有这个字段）= 默认阿里云；空串 = 用户显式选了「不注入」。
func (s Settings) NpmMirrorValue() string {
	if s.NpmMirror == nil {
		return DefaultNpmMirror
	}
	return strings.TrimSpace(*s.NpmMirror)
}
