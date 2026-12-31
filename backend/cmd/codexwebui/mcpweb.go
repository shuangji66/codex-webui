// 内置联网搜索 MCP 服务：`codex-webui mcp-web`（移植自 ccweb 的 `mcp-web`）。
//
// 为什么用 MCP 而不是 codex 原生 web_search：
//   - 原生 web_search 是 Responses 托管工具，第三方网关（如 wb2api）执行后不把结果
//     回传给客户端，也不进会话历史，界面看不到工具卡、模型下一轮也看不到检索结果；
//   - 走 MCP 后 `web_search` / `web_fetch` 就是普通函数工具：参数与结果完整显示在
//     对话里、留在上下文历史里，不依赖模型 API 或网关的服务端搜索实现。
//
// 数据源与 ccweb 一致：优先 DeepSeek Search / Fetch API（有密钥时，返回模型向摘要与
// 正文 Markdown），无密钥或失败自动降级到免费引擎（Bing / DuckDuckGo）与直连抓取。
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"codexwebui/backend/internal/fetch"
	"codexwebui/backend/internal/search"
	"codexwebui/backend/internal/settings"
)

const (
	toolWebSearch = "web_search"
	toolWebFetch  = "web_fetch"

	maxSearchText = 6000
	maxFetchText  = 40000
	maxSnippet    = 400
)

// 可替换的桩点：单测不真的联网（httptest 在 127.0.0.1，直连抓取层会拦内网地址）。
var (
	freeSearchFn  = search.FreeSearch
	webSearchFn   = search.SearchDetailed
	webFetchFn    = search.FetchDetailed
	directFetchFn = fetch.Get
)

const webMCPInstructions = "内置联网搜索（web_search / web_fetch）：用它们获取外部事实，不要依赖宿主网关的 web_search。" +
	"web_search 在配置了搜索密钥时优先走 DeepSeek Search API，没配密钥或它失败时自动降级到免费引擎（DuckDuckGo / Bing），返回里会标明本次来源。" +
	"免费档只有标题、链接和摘要，不够就用 web_fetch 打开具体链接读正文。" +
	"web_fetch 的免费直连兜底不执行 JavaScript、不解析 PDF、只认 UTF-8：遇到动态单页或 PDF 时改用内置浏览器 codexwebui-browser（browser_open + browser_text，用完 browser_close）。" +
	"两条路都失败时如实说明没查到，不要凭记忆补全结果或编造 URL。"

func runMCPWeb() int {
	proxyOf := func() string {
		cur, err := loadWebSettings()
		if err != nil {
			return ""
		}
		return cur.ProxyURL
	}
	search.SetProxySource(proxyOf)
	return serveMCP(&mcpServer{
		Name:         "codexwebui-web",
		Version:      version,
		Instructions: webMCPInstructions,
		Tools:        webToolDefs(),
	})
}

func loadWebSettings() (settings.Settings, error) {
	dataDir := envOr("CODEXWEBUI_DATA_DIR", defaultDataDir())
	store, err := settings.Open(filepath.Join(dataDir, "settings.json"))
	if err != nil {
		return settings.Settings{}, err
	}
	return store.Get(), nil
}

func webToolDefs() []mcpTool {
	return []mcpTool{
		{
			Name: toolWebSearch,
			Description: "搜索互联网并返回结构化结果（标题 / 链接 / 日期 / 摘要），一次调用直接返回，不消耗模型回合。" +
				"**需要外部事实时先调它，不要凭记忆作答**：新闻与近期事件、版本号与发布日期、价格与规格、法规政策现状、不熟悉的概念或报错、第三方库用法与版本兼容性。" +
				"摘要不足以回答时再用 web_fetch 打开具体链接；结果为空或来源冲突时如实说明未验证。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query":       map[string]any{"type": "string", "description": "搜索词（2–6 个关键词效果最好）"},
					"max_results": map[string]any{"type": "integer", "minimum": 1, "maximum": 50, "description": "需要的条数；不会超过设置页的结果条数上限"},
				},
				"required":             []string{"query"},
				"additionalProperties": false,
			},
			Call: callWebSearch,
		},
		{
			Name: toolWebFetch,
			Description: "抓取一个网页并返回正文文本（Markdown / 纯文本），超长会被截断。" +
				"用在 web_search 的摘要不足以回答、用户直接给了链接、要读文档或原文细节时。" +
				"注意：免费直连抓取不执行 JavaScript、不解析 PDF、只认 UTF-8，遇到这类页面改用内置浏览器 codexwebui-browser。" +
				"内网与本机地址（127.0.0.1、10.x、192.168.x 等）一律拒绝。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"url": map[string]any{"type": "string", "description": "http(s) 地址"},
				},
				"required":             []string{"url"},
				"additionalProperties": false,
			},
			Call: callWebFetch,
		},
	}
}

func callWebSearch(raw json.RawMessage) toolContent {
	var args struct {
		Query      string `json:"query"`
		MaxResults int    `json:"max_results"`
	}
	if err := json.Unmarshal(raw, &args); err != nil || strings.TrimSpace(args.Query) == "" {
		return errResult("参数非法：需要非空 query")
	}
	cur, err := loadWebSettings()
	if err != nil {
		return errResult("读取设置失败: " + err.Error())
	}
	count := cur.SearchCount
	if count <= 0 {
		count = settings.DefaultSearchCount
	}
	if args.MaxResults > 0 && args.MaxResults < count {
		count = args.MaxResults
	}
	return runWebSearch(cur, strings.TrimSpace(args.Query), count)
}

func runWebSearch(cur settings.Settings, query string, count int) toolContent {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	key := strings.TrimSpace(cur.SearchAPIKey)
	if key != "" {
		out, err := webSearchFn(ctx, cur.SearchBaseURL, key, query, count)
		if err == nil {
			return okResult(formatSearchResults(query, out.Results, "DeepSeek", ""))
		}
		freeOut := runFreeWebSearch(ctx, cur, query, count, "DeepSeek 调用失败（"+err.Error()+"）")
		return fallbackShortQuery(ctx, cur, query, count, freeOut)
	}
	out := runFreeWebSearch(ctx, cur, query, count, "未配置搜索密钥，使用免费搜索引擎")
	return fallbackShortQuery(ctx, cur, query, count, out)
}

// fallbackShortQuery 长中文查询在免费引擎被相关性过滤判无关时，自动用前几个关键词精简重试一次。
func fallbackShortQuery(ctx context.Context, cur settings.Settings, query string, count int, first toolContent) toolContent {
	if !first.IsError || len([]rune(query)) <= 12 {
		return first
	}
	// 去掉常见的尾缀词再取前 12 个字，减少长句导致的 Bing 无关缓存页。
	short := []rune(query)
	if len(short) > 12 {
		short = short[:12]
	}
	retry := runFreeWebSearch(ctx, cur, string(short), count, fmt.Sprintf("原查询「%s」过长未命中，已自动改用「%s」重试", query, string(short)))
	if !retry.IsError {
		return retry
	}
	return first
}

func runFreeWebSearch(ctx context.Context, cur settings.Settings, query string, count int, note string) toolContent {
	out := freeSearchFn(ctx, query, search.FreeOptions{
		Market:  cur.SearchBingMarket,
		Count:   count,
		DataDir: envOr("CODEXWEBUI_DATA_DIR", defaultDataDir()),
		Proxy:   cur.ProxyURL,
	})
	if len(out.Results) > 0 {
		return okResult(formatSearchResults(query, out.Results, out.Engine, note))
	}
	var b strings.Builder
	b.WriteString(note + "\n免费引擎也没有拿到结果：")
	for _, a := range out.Attempts {
		b.WriteString("\n- " + a)
	}
	b.WriteString("\n可以换一组更短的关键词（2–6 个词）重试，或用内置浏览器 codexwebui-browser 打开搜索引擎页面读取。")
	if out.AllNetworkErrors {
		b.WriteString("\n注：失败都是连不上网络；访问境外引擎可能需要代理（设置 → 加速），或改配搜索 API 密钥。")
	}
	return errResult(b.String())
}

func callWebFetch(raw json.RawMessage) toolContent {
	var args struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(raw, &args); err != nil || strings.TrimSpace(args.URL) == "" {
		return errResult("参数非法：需要 url")
	}
	cur, err := loadWebSettings()
	if err != nil {
		return errResult("读取设置失败: " + err.Error())
	}
	return runWebFetch(cur, strings.TrimSpace(args.URL))
}

func runWebFetch(cur settings.Settings, target string) toolContent {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	key := strings.TrimSpace(cur.SearchAPIKey)
	if key != "" {
		md, _, err := webFetchFn(ctx, cur.SearchBaseURL, key, target)
		if err == nil {
			return okResult(truncate(md, maxFetchText, "\n\n…（已截断）"))
		}
		direct, derr := directFetchFn(ctx, target, fetch.Options{
			Timeout: 20 * time.Second, MaxChars: maxFetchText, Proxy: cur.ProxyURL,
			UserAgent: "codex-webui/" + version + " (web_fetch)",
		})
		if derr != nil {
			return errResult("抓取失败。DeepSeek："+err.Error()+"\n直连抓取："+derr.Error())
		}
		return okResult(formatFetched(direct, "DeepSeek 抓取失败（"+err.Error()+"），已改用直连抓取"))
	}
	direct, err := directFetchFn(ctx, target, fetch.Options{
		Timeout: 20 * time.Second, MaxChars: maxFetchText, Proxy: cur.ProxyURL,
		UserAgent: "codex-webui/" + version + " (web_fetch)",
	})
	if err != nil {
		return errResult(err.Error())
	}
	return okResult(formatFetched(direct, ""))
}

func formatFetched(res fetch.Result, note string) string {
	var b strings.Builder
	b.WriteString("来源：直连抓取（静态 HTML，未执行 JavaScript；动态页 / PDF 请用内置浏览器 codexwebui-browser）\n")
	if note != "" {
		b.WriteString("说明：" + note + "\n")
	}
	if res.Title != "" {
		b.WriteString("标题：" + res.Title + "\n")
	}
	b.WriteString("地址：" + res.URL + "\n\n" + res.Text)
	return truncate(b.String(), maxFetchText+200, "\n…（已截断）")
}

func formatSearchResults(query string, results []search.Result, engine, note string) string {
	if len(results) == 0 {
		return fmt.Sprintf("没有找到结果（查询：%s）。可以换个关键词，或用 web_fetch 直接打开已知链接。", query)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "查询：%s，共 %d 条结果（来源：%s）\n", query, len(results), engine)
	if note != "" {
		fmt.Fprintf(&b, "说明：%s\n", note)
	}
	for i, r := range results {
		fmt.Fprintf(&b, "\n%d. %s\n   %s\n", i+1, strings.TrimSpace(r.Title), r.URL)
		if s := strings.TrimSpace(r.Site); s != "" {
			fmt.Fprintf(&b, "   站点：%s\n", s)
		}
		if d := strings.TrimSpace(r.Date); d != "" {
			fmt.Fprintf(&b, "   日期：%s\n", d)
		}
		snippet := strings.TrimSpace(r.Summary)
		if snippet == "" {
			snippet = strings.TrimSpace(r.Snippet)
		}
		if snippet != "" {
			fmt.Fprintf(&b, "   摘要：%s\n", truncate(snippet, maxSnippet, "…"))
		}
	}
	return truncate(b.String(), maxSearchText, "\n…（结果过多，已截断）")
}
