// 运行时 base 解析：由后端往 index.html 注入的 <base href="..."> 决定。
//
// 为什么运行时读：同一份二进制可能挂在 `/app/CodexWebUI`（飞牛网关反代）或 `/`（直连端口），
// 构建期写死路径会导致其中一种部署资源 404。

export function runtimeBase(): string {
  const b = document.querySelector("base") as HTMLBaseElement | null;
  if (!b || !b.href) return "";
  try {
    const u = new URL(b.href);
    const p = u.pathname.replace(/\/+$/, "");
    return p === "" ? "" : p;
  } catch {
    return "";
  }
}

export function apiUrl(path: string): string {
  const base = runtimeBase();
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${base}${p}`;
}

export function wsUrl(path: string, params?: Record<string, string>): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const base = runtimeBase();
  const p = path.startsWith("/") ? path : `/${path}`;
  const u = new URL(`${proto}//${location.host}${base}${p}`);
  for (const [k, v] of Object.entries(params || {})) {
    u.searchParams.set(k, v);
  }
  return u.toString();
}
