import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { getToken } from "../../lib/api";

// TerminalPanel：xterm.js 连服务端 PTY（/ws/terminal）。
// 所有 shell 在服务端跑，这里只负责渲染和发键。
export function TerminalPanel({ cwd }: { cwd: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const [status, setStatus] = useState<string>("未连接");

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontSize: 12,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      cursorBlink: true,
      convertEol: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    try {
      fit.fit();
    } catch {
      // ignore
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const tok = getToken();
    const q = new URLSearchParams();
    if (cwd) q.set("cwd", cwd);
    if (tok) q.set("token", tok);
    const ws = new WebSocket(`${proto}//${location.host}/ws/terminal?${q.toString()}`);

    ws.onopen = () => setStatus("已连接");
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; data?: string };
        if (msg.type === "output" && msg.data) {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          setStatus("进程已退出");
        }
      } catch {
        // ignore
      }
    };
    ws.onclose = () => setStatus("连接已断开");

    const disp = term.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data: d }));
      }
    });

    const onResize = () => {
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      disp.dispose();
      ws.close();
      term.dispose();
      termRef.current = null;
    };
  }, [cwd]);

  return (
    <div className="h-full flex flex-col bg-[#111113]">
      <div className="px-2 py-1 text-[11px] text-neutral-400 flex items-center justify-between border-b border-white/10">
        <span>PTY Shell</span>
        <span>{status}</span>
      </div>
      <div ref={hostRef} className="flex-1 p-1" />
    </div>
  );
}
