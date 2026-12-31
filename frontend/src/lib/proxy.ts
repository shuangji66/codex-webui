// 代理地址的协议判定：与后端 settings.NormalizeProxyURL 同一条规则。
//
// 为什么只收 http/https（0.180.0 实测）：
//   - codex 的**模型请求**链路（rama 客户端）其实认 `socks5://` / `socks5h://`；
//   - 但**账号登录（设备码）**那条链路不认：给它纯 SOCKS5 端口，codex 会对着 SOCKS
//     服务器发 `CONNECT auth.openai.com:443 HTTP/1.1`，直接报 error sending request。
//     而设备码登录是本应用唯一可行的 ChatGPT 登录路径。
// 想走 SOCKS 只能让代理客户端（Clash / sing-box 之类）开一个 HTTP / 混合端口，填那个。

/** 代理地址不满足规则的原因；null 表示合规。 */
export type ProxyIssue = "scheme" | "host" | null;

export function proxyUrlIssue(raw: string): ProxyIssue {
  const url = raw.trim();
  if (url === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "host";
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "http" && scheme !== "https") return "scheme";
  if (!parsed.hostname) return "host";
  return null;
}
