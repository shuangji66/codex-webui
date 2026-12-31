// 内置搜索卡片（MCP 页「内置 MCP」页签下的折叠卡，对齐 ccweb SearchSettings）。
//
// 后端数据走 `/api/search*`（配置）与 `/api/mcp`（codexwebui-web 的 enabled 状态）；
// 启停开关放在折叠按钮外的 actions 里（Switch 自带 stopPropagation 不冒泡？—— 见
// Switch.tsx：onClick 直接触发，这里外层包一层 onClick stopPropagation 防折叠）。
import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../../lib/api";
import { Button } from "../common/Button";
import { Collapsible } from "../common/Collapsible";
import { Switch } from "../common/Switch";
import { SETTINGS_INPUT } from "../common/Section";

interface SearchStatus {
  base_url: string;
  count: number;
  search_api_key_set: boolean;
  search_bing_market: string;
  server_name: string;
  disabled?: boolean;
}

interface SearchTestResult {
  ok: boolean;
  engine?: string;
  latency_ms: number;
  count?: number;
  error?: string;
}

const SEARCH_MARKETS = [
  { value: "", label: "自动（推荐）" },
  { value: "zh-CN", label: "中国大陆（zh-CN）" },
  { value: "en-US", label: "美国 / 英语（en-US）" },
  { value: "ja-JP", label: "日本（ja-JP）" },
  { value: "ko-KR", label: "韩国（ko-KR）" },
  { value: "ru-RU", label: "俄语（ru-RU）" },
  { value: "de-DE", label: "德语（de-DE）" },
  { value: "fr-FR", label: "法语（fr-FR）" },
  { value: "es-ES", label: "西班牙语（es-ES）" },
  { value: "pt-BR", label: "葡语（pt-BR）" },
];

export function SearchSettingsCard({
  enabled,
  busy,
  onToggleEnabled,
}: {
  enabled: boolean;
  busy: boolean;
  onToggleEnabled: (next: boolean) => void;
}) {
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [base, setBase] = useState("");
  const [key, setKey] = useState("");
  const [count, setCount] = useState("10");
  const [market, setMarket] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<SearchTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState<string | null>(null);

  const applyStatus = (st: SearchStatus) => {
    setStatus(st);
    setBase(st.base_url);
    setCount(String(st.count));
    setMarket(st.search_bing_market ?? "");
  };

  useEffect(() => {
    apiGet<SearchStatus>("/api/search").then(applyStatus).catch((e) => setError((e as Error).message));
  }, []);

  const save = async (extra?: { clear_key: boolean }) => {
    setSaving(true);
    setError(null);
    setSavedNote(null);
    try {
      const payload: Record<string, unknown> = extra ?? {
        base_url: base.trim(),
        count: Number.parseInt(count, 10),
        api_key: key.trim() ? key.trim() : undefined,
        search_bing_market: market,
      };
      const st = await apiPost<SearchStatus>("/api/search/config", payload);
      applyStatus(st);
      setKey("");
      setSavedNote(st.disabled ? "已保存（服务当前处于停用状态）" : "已保存，立即生效");
      setTimeout(() => setSavedNote(null), 3000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      setTest(await apiPost<SearchTestResult>("/api/search/test", {}));
    } catch (e) {
      setTest({ ok: false, latency_ms: 0, error: (e as Error).message });
    } finally {
      setTesting(false);
    }
  };

  const summary = !enabled
    ? "已停用"
    : status?.search_api_key_set
      ? "DeepSeek 搜索"
      : "免费引擎兜底";

  return (
    <Collapsible
      title={`内置搜索（${status?.server_name ?? "codexwebui-web"}）`}
      summary={summary}
      tone="muted"
      actions={
        <span onClick={(e) => e.stopPropagation()}>
          <Switch checked={enabled} disabled={busy} label="启用内置搜索" onChange={onToggleEnabled} />
        </span>
      }
    >
      <div className="space-y-3 text-[12px]">
        <p className="text-[11px] leading-relaxed text-muted">
          提供 web_search（搜索）与 web_fetch（网页抓取）工具，工具卡与结果直接显示在对话里。优先走 DeepSeek 搜索/抓取 API（有模型向摘要）；没填密钥或调用失败时自动降级到免费引擎（DuckDuckGo / Bing）与直连抓取。
        </p>
        {error && (
          <p className="break-words rounded-lg bg-danger/[0.07] px-3 py-2 text-[11px] text-danger">{error}</p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block sm:col-span-2">
            <span className="mb-1 block text-[11px] text-muted">API 基地址</span>
            <input
              value={base}
              disabled={saving}
              onChange={(e) => setBase(e.target.value)}
              placeholder="https://api.deepseek.com/v1/tools"
              spellCheck={false}
              autoComplete="off"
              className={`w-full font-mono ${SETTINGS_INPUT}`}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">搜索密钥（留空沿用已保存值）</span>
            <input
              value={key}
              disabled={saving}
              onChange={(e) => setKey(e.target.value)}
              placeholder={status?.search_api_key_set ? "已保存，留空则不修改" : "sk-…（可不填，用免费引擎）"}
              spellCheck={false}
              autoComplete="off"
              className={`w-full font-mono ${SETTINGS_INPUT}`}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">结果条数（1–50）</span>
            <input
              value={count}
              disabled={saving}
              onChange={(e) => setCount(e.target.value)}
              inputMode="numeric"
              className={`w-full font-mono ${SETTINGS_INPUT}`}
            />
          </label>
          <label className="block sm:col-span-2">
            <span className="mb-1 block text-[11px] text-muted">搜索地区（仅免费引擎生效，选错可能让 Bing 返回 0 条）</span>
            <select
              value={market}
              disabled={saving}
              onChange={(e) => setMarket(e.target.value)}
              className={`w-full ${SETTINGS_INPUT}`}
            >
              {SEARCH_MARKETS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button variant="primary" size="sm" disabled={saving || !status} onClick={() => void save()}>
            {saving ? "保存中…" : "保存"}
          </Button>
          <Button variant="secondary" size="sm" disabled={testing || !status} onClick={() => void runTest()}>
            {testing ? "测试中…" : "测试连接"}
          </Button>
          {status?.search_api_key_set && (
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => void save({ clear_key: true })}>
              清除密钥
            </Button>
          )}
          {savedNote && <span className="text-[11px] text-ok">{savedNote}</span>}
          {test && (
            <span className={`text-[11px] ${test.ok ? "text-muted" : "text-danger"}`}>
              {test.ok
                ? `连接正常（${test.engine}） · ${test.count ?? 0} 条结果 · ${test.latency_ms}ms`
                : test.error}
            </span>
          )}
        </div>
      </div>
    </Collapsible>
  );
}
