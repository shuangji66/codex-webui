// 单个终端视图：一条 WS 附着到一个服务端持有的终端。
//
// 多开由右侧栏的标签负责——每个终端就是顶部一个独立标签，切标签、关闭标签都只隐藏、
// 不结束进程；组件卸载只断开附着（按 terminalId 可重连）。

import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { attachTerminalIme, installCompositionKeyGuard } from "../../lib/terminalIme";
import { applyOneShotModifiers, NO_MODIFIERS, type KeyModifier, type KeyModifiers } from "../../lib/terminalKeypad";
import { attachTerminalTouchScroll } from "../../lib/terminalTouch";
import { useTouchLayout } from "../../lib/touchLayout";
import {
  deleteTerminal,
  TerminalConnection,
  updateTerminalConversation,
  type TerminalPhase,
} from "../../transport/terminal";
import { IconClear, IconPaste, IconRefresh } from "../common/Icons";
import TerminalKeybar from "./TerminalKeybar";

const FONT_SIZE = 12.5;
const INPUT_GESTURES = ["keydown", "beforeinput", "paste", "compositionend", "drop", "mousedown", "touchstart"] as const;
const FONT_FAMILY =
  'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", monospace';

function currentTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const background = read("--c-canvas", "#ffffff");
  const foreground = read("--c-ink", "#1a1a1a");
  const muted = read("--c-muted", "#6b7280");
  const brand = read("--c-brand", "#3941ff");
  const scroll = read("--c-scroll", "#d6d6da");
  return {
    background,
    foreground,
    cursor: brand,
    cursorAccent: background,
    selectionBackground: "rgba(57, 65, 255, 0.28)",
    scrollbarSliderBackground: scroll,
    scrollbarSliderHoverBackground: scroll,
    scrollbarSliderActiveBackground: scroll,
    black: foreground,
    red: "#e5484d",
    green: "#30a46c",
    yellow: "#d97706",
    blue: "#3b82f6",
    magenta: "#a855f7",
    cyan: "#0891b2",
    white: foreground,
    brightBlack: muted,
    brightRed: "#f87171",
    brightGreen: "#34d399",
    brightYellow: "#fbbf24",
    brightBlue: "#60a5fa",
    brightMagenta: "#c084fc",
    brightCyan: "#22d3ee",
    brightWhite: foreground,
  };
}

interface Props {
  cwd: string;
  active: boolean;
  terminalId?: string;
  title?: string;
  conversationId?: string;
  onTerminalId?: (id: string) => void;
}

export default function TerminalView({ cwd, active, terminalId, title, conversationId, onTerminalId }: Props) {
  return (
    <TerminalSession
      cwd={cwd}
      active={active}
      terminalId={terminalId}
      title={title}
      conversationId={conversationId}
      onTerminalId={onTerminalId}
    />
  );
}

function TerminalSession({
  cwd,
  active,
  terminalId,
  title,
  conversationId,
  onTerminalId,
}: {
  cwd: string;
  active: boolean;
  terminalId?: string;
  title?: string;
  conversationId?: string;
  onTerminalId?: (id: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const [run, setRun] = useState(0);
  const [phase, setPhase] = useState<TerminalPhase>("connecting");
  const [message, setMessage] = useState("");
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [shell, setShell] = useState("");
  const [writable, setWritable] = useState(false);
  const gestureAtRef = useRef(Number.NEGATIVE_INFINITY);
  const touch = useTouchLayout();
  const [modifiers, setModifiers] = useState<KeyModifiers>(NO_MODIFIERS);
  const modifiersRef = useRef<KeyModifiers>(NO_MODIFIERS);
  const termRef = useRef<Terminal | null>(null);
  const connectionRef = useRef<TerminalConnection | null>(null);
  const terminalIdRef = useRef<string | undefined>(terminalId);
  const onTerminalIdRef = useRef(onTerminalId);
  onTerminalIdRef.current = onTerminalId;
  const latestConversation = conversationId ?? "";
  const convRef = useRef(latestConversation);
  convRef.current = latestConversation;
  const reportedConversationRef = useRef(latestConversation);

  const toggleModifier = useCallback((modifier: KeyModifier) => {
    const next = { ...modifiersRef.current, [modifier]: !modifiersRef.current[modifier] };
    modifiersRef.current = next;
    setModifiers(next);
    termRef.current?.focus();
  }, []);

  const sendKey = useCallback((sequence: string) => {
    const term = termRef.current;
    if (!term) return;
    gestureAtRef.current = performance.now();
    term.input(sequence);
    term.focus();
  }, []);

  const clearScreen = () => {
    const term = termRef.current;
    if (!term) return;
    term.clear();
    term.focus();
  };

  const pasteClipboard = async () => {
    const term = termRef.current;
    if (!term) return;
    let text: string | null = null;
    try {
      text = (await navigator.clipboard?.readText?.()) ?? null;
    } catch {
      text = null;
    }
    if (text) {
      gestureAtRef.current = performance.now();
      term.paste(text);
    }
    term.focus();
  };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: false,
      cursorStyle: "block",
      fontSize: FONT_SIZE,
      fontFamily: FONT_FAMILY,
      lineHeight: 1.25,
      letterSpacing: 0,
      scrollback: 5000,
      convertEol: false,
      allowTransparency: false,
      theme: currentTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;

    const detachTouchScroll = attachTerminalTouchScroll(host, term);

    let disposed = false;
    let resizeTimer = 0;
    const applyFit = () => {
      if (disposed) return;
      try {
        fit.fit();
      } catch {
        // 容器隐藏时尺寸为 0，忽略即可；重新可见会再触发。
      }
    };
    const raf = requestAnimationFrame(() => {
      applyFit();
      term.focus();
    });

    const createdConversation = convRef.current;
    const connection = new TerminalConnection(
      cwd,
      term.cols || 80,
      term.rows || 24,
      {
        onOutput: (data) => {
          if (disposed) return;
          term.write(data);
        },
        onReset: () => {
          if (disposed) return;
          term.reset();
        },
        onStatus: (detail) => {
          if (disposed) return;
          setPhase(detail.phase);
          setMessage(detail.message ?? "");
          if (detail.code !== undefined) setExitCode(detail.code);
          if (typeof detail.exitCode === "number") setExitCode(detail.exitCode);
          if (detail.shell) setShell(detail.shell);
          if (detail.writable !== undefined) setWritable(detail.writable);
          if (detail.phase === "open") applyFit();
        },
      },
      {
        terminalId: terminalIdRef.current,
        title,
        conversationId: createdConversation,
        onTerminalId: (id) => {
          terminalIdRef.current = id;
          onTerminalIdRef.current?.(id);
          if (convRef.current && convRef.current !== createdConversation) {
            void updateTerminalConversation(id, convRef.current).catch(() => {});
          }
        },
      },
    );
    connectionRef.current = connection;
    connection.connect();

    const sentRing: string[] = [];
    let sentTotal = 0;
    const recordSent = (data: string) => {
      sentRing.push(data);
      sentTotal += 1;
      if (sentRing.length > 64) sentRing.shift();
    };
    const sentSince = (mark: number) => {
      const base = sentTotal - sentRing.length;
      return sentRing.slice(Math.max(0, mark - base)).join("");
    };

    const markGesture = (): void => {
      gestureAtRef.current = performance.now();
    };
    for (const type of INPUT_GESTURES) host.addEventListener(type, markGesture, { capture: true, passive: true });
    const clearGesture = (): void => {
      gestureAtRef.current = Number.NEGATIVE_INFINITY;
    };
    host.addEventListener("touchmove", clearGesture, { capture: true, passive: true });

    const inputSub = term.onData((data) => {
      const sealed = applyOneShotModifiers(data, modifiersRef.current);
      if (sealed.consumed) {
        const next = { ...modifiersRef.current, ctrl: false, alt: false };
        modifiersRef.current = next;
        setModifiers(next);
      }
      recordSent(sealed.data);
      connection.sendInput(sealed.data);
    });
    const resizeSub = term.onResize(({ cols, rows }) => connection.resize(cols, rows));

    const textarea = host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
    const detachIme = textarea
      ? attachTerminalIme(textarea, {
          send: (text) => connection.sendInput(text),
          mark: () => sentTotal,
          sentSince,
        })
      : () => {};
    const detachImeGuard = textarea ? installCompositionKeyGuard(term, textarea) : () => {};

    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(applyFit, 120);
    });
    observer.observe(host);

    const themeObserver = new MutationObserver(() => {
      term.options.theme = currentTheme();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    fitRef.current = applyFit;

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(resizeTimer);
      observer.disconnect();
      themeObserver.disconnect();
      detachTouchScroll();
      for (const type of INPUT_GESTURES) host.removeEventListener(type, markGesture, { capture: true });
      host.removeEventListener("touchmove", clearGesture, { capture: true });
      detachIme();
      detachImeGuard();
      inputSub.dispose();
      resizeSub.dispose();
      fitRef.current = null;
      termRef.current = null;
      connectionRef.current = null;
      connection.close();
      term.dispose();
    };
  }, [cwd, run]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.disableStdin = !(phase === "open" && writable);
  }, [phase, writable]);

  useEffect(() => {
    if (latestConversation === reportedConversationRef.current) return;
    reportedConversationRef.current = latestConversation;
    const id = connectionRef.current?.getTerminalId?.();
    if (id && latestConversation) {
      void updateTerminalConversation(id, latestConversation).catch(() => {});
    }
  }, [latestConversation]);

  useEffect(() => {
    if (!active || !writable) return;
    const raf = requestAnimationFrame(() => {
      fitRef.current?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [active, writable]);

  const restart = () => {
    const old = terminalIdRef.current;
    terminalIdRef.current = undefined;
    if (old) void deleteTerminal(old).catch(() => {});
    setPhase("connecting");
    setMessage("");
    setExitCode(null);
    setWritable(false);
    modifiersRef.current = NO_MODIFIERS;
    setModifiers(NO_MODIFIERS);
    setRun((n) => n + 1);
  };

  const dead =
    phase === "exited" || phase === "closed" || phase === "error" || phase === "missing" || phase === "unsupported";
  const statusText =
    phase === "open"
      ? "已连接"
      : phase === "connecting"
        ? "连接中…"
        : phase === "reconnecting"
          ? "正在重连…"
          : phase === "exited"
            ? `进程已退出${exitCode !== null ? `（${exitCode}）` : ""}`
            : phase === "missing"
              ? "终端已不存在"
              : phase === "closed"
                ? "连接已断开"
                : phase === "unsupported"
                  ? "当前平台不支持终端"
                  : "终端错误";
  const restartLabel = phase === "missing" ? "新建终端" : "重启该终端";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1 bg-canvas">
        <div ref={hostRef} className="ccweb-term absolute inset-0 overflow-hidden" />
        {dead && (
          <div className="absolute inset-0 flex items-center justify-center bg-canvas/80 px-5 backdrop-blur-[1px]">
            <div className="w-full max-w-[300px] rounded-xl border border-line bg-canvas p-3 text-center shadow-soft">
              <p className="text-[12px] font-medium text-ink">{statusText}</p>
              {message && <p className="mt-1 break-words text-[10.5px] leading-relaxed text-muted">{message}</p>}
              <button
                type="button"
                onClick={restart}
                className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-ink px-3 py-1.5 text-[11.5px] font-medium text-canvas hover:opacity-90"
              >
                <IconRefresh size={13} />
                {restartLabel}
              </button>
            </div>
          </div>
        )}
      </div>
      <div className={`shrink-0 border-t border-line px-2 pt-1 text-[9.5px] text-faint ${touch ? "pb-1" : "pb-1"}`}>
        <div className="flex items-center gap-1.5">
          <span className="shrink-0">{statusText}</span>
          {shell && (
            <span className="min-w-0 truncate font-mono" title={shell}>
              {shell.split("/").pop()}
            </span>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={clearScreen}
              className="shrink-0 rounded p-1 hover:bg-panel-strong hover:text-ink"
              aria-label="清屏"
              title="清屏（只清这一屏，不结束 shell）"
            >
              <IconClear size={11} />
            </button>
            <button
              type="button"
              onClick={() => void pasteClipboard()}
              className="shrink-0 rounded p-1 hover:bg-panel-strong hover:text-ink"
              aria-label="粘贴"
              title="粘贴到终端"
            >
              <IconPaste size={11} />
            </button>
            <button
              type="button"
              onClick={restart}
              className="shrink-0 rounded p-1 hover:bg-panel-strong hover:text-ink"
              aria-label="重启终端"
              title="重启终端"
            >
              <IconRefresh size={11} />
            </button>
          </div>
        </div>
      </div>
      {touch && <TerminalKeybar modifiers={modifiers} onKey={sendKey} onToggle={toggleModifier} />}
    </div>
  );
}
