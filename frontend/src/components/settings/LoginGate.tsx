import { useState } from "react";
import { useAppStore } from "../../store/useAppStore";

export function LoginGate() {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const login = useAppStore((s) => s.login);

  return (
    <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
      <form
        className="w-full max-w-sm rounded-2xl border border-line bg-panel p-6 shadow-sm"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          try {
            await login(pw);
          } catch (e2) {
            setErr((e2 as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="flex items-center gap-2 mb-4">
          <span className="w-8 h-8 rounded-lg bg-brand text-white flex items-center justify-center text-sm font-bold">
            Cx
          </span>
          <h1 className="text-lg font-semibold text-ink">codex-webui</h1>
        </div>
        <p className="text-xs text-muted mb-4">请输入访问密码以继续。</p>
        <input
          type="password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          placeholder="访问密码"
          className="w-full text-sm px-3 py-2 rounded-md border border-line bg-canvas text-ink outline-none focus:border-brand"
        />
        {err && <div className="text-xs text-danger mt-2">{err}</div>}
        <button
          type="submit"
          disabled={busy}
          className="mt-4 w-full text-sm py-2 rounded-md bg-brand text-white disabled:opacity-50"
        >
          {busy ? "登录中…" : "登录"}
        </button>
      </form>
    </div>
  );
}
