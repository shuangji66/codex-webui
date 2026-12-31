// Package netproxy 把「设置 → 加速」里的代理落到真正出站的请求上。
//
// 为什么需要它：Go 的 http.ProxyFromEnvironment 只读**进程启动时**的环境变量，
// 而代理是设置页里可随时改的。于是面板自己的请求（拉模型列表、下载 codex）以及
// spawn 出来的 git 子进程都不会走代理——用户配了代理却看不到任何流量。
// 这个包把「当前代理地址」翻译成 HTTP 客户端与子进程环境两套形式。
//
// **只认 http/https**（0.180.0 实测）：
//   - 模型请求那条链路（rama 客户端）其实认 `socks5://` / `socks5h://`；
//   - 但**账号登录（设备码）那条链路不认**：给它一个纯 SOCKS5 端口，codex 会对着
//     SOCKS 服务器发 `CONNECT auth.openai.com:443 HTTP/1.1`，直接
//     `error sending request`——而登录是本应用唯一可行的 ChatGPT 登录路径。
//     所以设置层在入口就把 SOCKS 挡掉，让用户填代理客户端提供的 HTTP / 混合端口
//     （Clash 的 7890 这类混合端口两种协议都收）。
package netproxy

import (
	"net/http"
	"net/url"
	"strings"
)

// 本地回环永远直连：本机中转、健康检查都在本机，绕到外部代理只会失败。
// 实测 codex 遵守 NO_PROXY（本地 provider 直连成功）。
const noProxyValue = "localhost,127.0.0.1,::1"

// noProxyHosts 是上面那串的机器可读形式，Func 与 Env 共用一份，避免两边走偏。
var noProxyHosts = []string{"localhost", "127.0.0.1", "::1", "[::1]"}

// isLoopback 报告 host（不含端口）是否属于「永远直连」的那一组。
func isLoopback(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	for _, h := range noProxyHosts {
		if host == h {
			return true
		}
	}
	// 127.0.0.0/8 全段都是回环。
	if strings.HasPrefix(host, "127.") {
		return true
	}
	return false
}

// parseHTTPProxy 解析代理地址，只认 http/https；其余（含 socks5）返回 nil。
//
// 设置层已经在入口挡掉了 SOCKS（见 settings.NormalizeProxyURL），这里再挡一次是
// 防御——手改配置文件或旧值残留都不该把请求打成不可用。
func parseHTTPProxy(proxy string) *url.URL {
	proxy = strings.TrimSpace(proxy)
	if proxy == "" {
		return nil
	}
	u, err := url.Parse(proxy)
	if err != nil || u.Host == "" {
		return nil
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return u
	}
	return nil
}

// proxyFor 是 Func / DynamicFunc 共用的判定：回环直连，其余走代理。
func proxyFor(proxy string, req *http.Request) (*url.URL, error) {
	u := parseHTTPProxy(proxy)
	if u == nil {
		return nil, nil
	}
	// 回环地址直连，与 Env 注入的 NO_PROXY 保持一致：否则「配了代理」之后
	// 子进程（走 Env）能连本机端点，而面板自己的请求（走 Func）却把 127.0.0.1
	// 塞给代理，表现为「codex 能用但设置页全失败」。
	if req != nil && req.URL != nil && isLoopback(req.URL.Hostname()) {
		return nil, nil
	}
	return u, nil
}

// Func 返回 http.Transport.Proxy 需要的回调；代理为空表示直连。
//
// 地址非法时按直连处理：设置层已经校验过协议，这里只是防御性兜底，
// 不能因为一个坏地址让所有请求都抛错。
func Func(proxy string) func(*http.Request) (*url.URL, error) {
	return func(req *http.Request) (*url.URL, error) { return proxyFor(proxy, req) }
}

// DynamicFunc 与 Func 一样，但**每次请求现读** source()：
// 设置页改了代理立刻生效，不必重启进程（面板自己的请求走这条）。
func DynamicFunc(source func() string) func(*http.Request) (*url.URL, error) {
	return func(req *http.Request) (*url.URL, error) {
		if source == nil {
			return nil, nil
		}
		return proxyFor(source(), req)
	}
}

// Env 返回给子进程用的代理环境变量；代理为空或不是 HTTP 代理时返回 nil（直连）。
//
// 大小写两套都写：codex 实测大小写都读，但它的 shell 工具里跑的工具（git / curl /
// npm）读的变量名不完全一致。只写 HTTP 代理相关的那几个——设置层已经把 SOCKS 挡在
// 门外，留一份 SOCKS_PROXY 只会让人以为这里支持 SOCKS。
func Env(proxy string) []string {
	u := parseHTTPProxy(proxy)
	if u == nil {
		return nil
	}
	p := u.String()
	out := make([]string, 0, 10)
	for _, key := range []string{
		"HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY",
		"https_proxy", "http_proxy", "all_proxy",
	} {
		out = append(out, key+"="+p)
	}
	out = append(out, "NO_PROXY="+noProxyValue, "no_proxy="+noProxyValue)
	return out
}

// proxyKeys 是需要在子进程环境里先剔除的变量名（继承值会和设置页打架）。
// NODE_USE_ENV_PROXY 一起剔：它是给 Node 内置 fetch 的开关，只在真的配了代理时
// 才该注入，不能从宿主机悄悄继承过来。
var proxyKeys = []string{
	"HTTPS_PROXY=", "HTTP_PROXY=", "ALL_PROXY=", "SOCKS_PROXY=", "NO_PROXY=",
	"NODE_USE_ENV_PROXY=",
	"https_proxy=", "http_proxy=", "all_proxy=", "socks_proxy=", "no_proxy=",
	"node_use_env_proxy=",
}

// StripEnv 剔除继承环境里的代理变量：代理一律由设置页决定
// （空 = 直连，不能悄悄继承宿主机代理）。
func StripEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		skip := false
		for _, key := range proxyKeys {
			if strings.HasPrefix(kv, key) {
				skip = true
				break
			}
		}
		if !skip {
			out = append(out, kv)
		}
	}
	return out
}
