import { useEffect, useState } from "react";
import { apiGet, apiPost } from "../../lib/api";
import { proxyUrlIssue } from "../../lib/proxy";
import { NPM_MIRROR_DEFAULT, npmMirrorChoices, npmMirrorLabel } from "../../lib/npmMirror";
import { Button } from "../common/Button";
import { IconCheck } from "../common/Icons";
import { Section, SETTINGS_INPUT, SETTINGS_INPUT_INVALID, SettingRow, SettingRows, SettingsPage } from "../common/Section";

// 「设置 → 加速」：让 codex 的出站走国内可达的通道。
//
// 两项都是 codex 子进程的**启动环境变量**（`HTTPS_PROXY` / `npm_config_registry`，
// 见 backend/internal/codexenv.WithProxy），改完必须重启 app-server 才生效：
// 保存走 `POST /api/settings/proxy`，后端落盘后立刻 `Manager.Restart()`。
// 顺带作用于右侧栏的 git 子进程与面板自己的请求（逐次现读，不必重启）。
//
// 与「设置 → 部署」的下载源不是同一个东西：那边只管 codex 二进制从哪下载。
//
// 只收 http/https：codex 的模型请求认 socks5，但**账号登录（设备码）不认**
// （0.180.0 实测，见 backend/internal/settings/proxy.go）。

export function AcceleratePage() {
  const [loaded, setLoaded] = useState(false);
  const [savedUrl, setSavedUrl] = useState("");
  const [url, setUrl] = useState("");
  const [savedMirror, setSavedMirror] = useState(NPM_MIRROR_DEFAULT);
  const [mirror, setMirror] = useState(NPM_MIRROR_DEFAULT);
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiGet<{ proxyUrl?: string; npmMirror?: string }>("/api/settings")
      .then((s) => {
        const u = s.proxyUrl ?? "";
        const m = s.npmMirror ?? NPM_MIRROR_DEFAULT;
        setSavedUrl(u);
        setUrl(u);
        setSavedMirror(m);
        setMirror(m);
        setLoaded(true);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  const issue = proxyUrlIssue(url);
  const dirty = loaded && (url.trim() !== savedUrl || mirror !== savedMirror);

  const save = async () => {
    if (proxyUrlIssue(url)) return;
    setSaving(true);
    setError(null);
    setSavedNote(null);
    try {
      const res = await apiPost<{ settings?: { proxyUrl?: string; npmMirror?: string }; restarted?: boolean }>(
        "/api/settings/proxy",
        { proxyUrl: url.trim(), npmMirror: mirror },
      );
      const u = res.settings?.proxyUrl ?? url.trim();
      const m = res.settings?.npmMirror ?? mirror;
      setSavedUrl(u);
      setUrl(u);
      setSavedMirror(m);
      setMirror(m);
      setSavedNote(res.restarted ? "已保存，codex 服务已重启" : "已保存，下次启动 codex 服务时生效");
      setTimeout(() => setSavedNote(null), 2500);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsPage
      title="加速"
      desc="为 codex 子进程、右侧栏的 git 拉取以及面板自己的请求设置 HTTP / HTTPS 代理，并指定 codex 里 npm / npx 使用的镜像源。两者都是进程启动参数，改完会重启 codex 服务。"
    >
      <Section title="网络代理">
        <SettingRows>
          <SettingRow
            stacked
            title="代理地址"
            desc="只支持 http:// 与 https://；可包含用户名密码。留空表示直连。"
          >
            <input
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setError(null);
              }}
              placeholder="http://127.0.0.1:7890"
              spellCheck={false}
              aria-label="代理地址"
              className={`w-full font-mono ${SETTINGS_INPUT} ${issue ? SETTINGS_INPUT_INVALID : ""}`}
            />
            {issue && (
              <p className="mt-1.5 rounded-lg bg-danger/[0.07] px-3 py-2 text-[11px] leading-relaxed text-danger">
                {issue === "scheme"
                  ? "不支持 SOCKS 代理：codex 的账号登录只认 HTTP 代理，填 SOCKS 地址会直接报错。请改用代理客户端提供的 HTTP 端口，例如 http://127.0.0.1:7890。"
                  : "代理地址无效：需要带协议与主机，例如 http://127.0.0.1:7890。"}
              </p>
            )}
          </SettingRow>
        </SettingRows>
      </Section>

      <Section title="npm 镜像源">
        <SettingRows>
          <SettingRow
            title="镜像源"
            desc="作为 npm_config_registry 注入 codex 的启动环境：codex 里跑的 npm / npx（比如用 npx 拉起的 MCP 服务器）都走它。"
          >
            <select
              value={mirror}
              aria-label="镜像源"
              onChange={(e) => {
                setMirror(e.target.value);
                setError(null);
              }}
              className={`${SETTINGS_INPUT} h-8`}
            >
              {npmMirrorChoices(mirror).map((v) => (
                <option key={v} value={v}>
                  {npmMirrorLabel(v)}
                </option>
              ))}
            </select>
          </SettingRow>
        </SettingRows>
      </Section>

      <div className="flex items-center gap-3 border-t border-line pt-4">
        {savedNote && <span className="text-[11px] text-ok">{savedNote}</span>}
        <Button
          variant="primary"
          size="sm"
          onClick={() => void save()}
          disabled={saving || issue !== null || !dirty}
          className="ml-auto"
        >
          <IconCheck size={14} />
          {saving ? "保存中…" : "保存加速设置"}
        </Button>
      </div>
      {error && (
        <p className="break-words rounded-lg bg-danger/[0.07] px-3 py-2 text-[11px] leading-relaxed text-danger">
          {error}
        </p>
      )}
    </SettingsPage>
  );
}
