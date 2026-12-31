import { useEffect, useState } from "react";
import { AUTH_MESSAGE, authStatusOutcome, readAuthResult, type AuthResult } from "../../lib/fnosAuth";
import { runtimeBase } from "../../lib/runtime";

/**
 * 飞牛路由授权回调页（独立浏览器下 openAppAuth 的最后一步）。
 *
 * 不挂应用壳层（无令牌门、无 WS、无侧栏）：只做「postMessage 给 opener → 关自己」，
 * 关不掉时给一句结论与返回应用的链接。
 */
export function AuthCallbackPage() {
  const [result] = useState<AuthResult>(() => readAuthResult(window.location.search));
  const [notified, setNotified] = useState(false);

  useEffect(() => {
    if (window.opener && !window.opener.closed) {
      // 原页面自己校验 state，这里只负责转交。
      window.opener.postMessage({ type: AUTH_MESSAGE, result }, window.location.origin);
      window.close();
      setNotified(true);
    }
  }, [result]);

  const outcome = authStatusOutcome(result);
  const title =
    outcome === "ok" ? "已完成授权" : outcome === "cancel" ? "已取消授权" : "授权没有完成";

  const backTo = runtimeBase() || "/";

  return (
    <div className="min-h-[100dvh] flex items-center justify-center bg-canvas px-6">
      <div className="w-full max-w-sm rounded-2xl border border-line bg-panel p-6 text-center space-y-4">
        <p className="text-[15px] font-semibold text-ink">{title}</p>
        {outcome === "ok" && result.paths.length > 0 && (
          <ul className="rounded-lg border border-line bg-canvas px-3 py-2 text-left space-y-1">
            {result.paths.map((p) => (
              <li key={p} className="truncate text-xs text-ink-2 mono" title={p}>
                {p}
              </li>
            ))}
          </ul>
        )}
        {outcome === "error" && (result.error || result.status) && (
          <p className="text-xs text-danger break-all">{result.error ?? result.status}</p>
        )}
        <p className="text-xs text-muted">
          {notified
            ? "已通知原页面并尝试关闭本窗口；若窗口未关闭，可直接关掉后回到原页面。"
            : "正在通知原页面…（若没有自动关闭，请手动关掉本窗口）"}
        </p>
        <a
          href={backTo}
          className="inline-block rounded-lg bg-brand px-4 py-2 text-xs font-medium text-on-brand"
        >
          回到 codex-webui
        </a>
      </div>
    </div>
  );
}
