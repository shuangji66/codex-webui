package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/fetch"
	"codexwebui/backend/internal/search"
	"codexwebui/backend/internal/settings"
)

func withTempWebSettings(t *testing.T, st settings.Settings) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("CODEXWEBUI_DATA_DIR", dir)
	if st.SearchBaseURL == "" {
		st.SearchBaseURL = settings.DefaultSearchBaseURL
	}
	if st.SearchCount == 0 {
		st.SearchCount = settings.DefaultSearchCount
	}
	b, _ := json.Marshal(st)
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestCallWebSearchFallsBackToFreeEngines(t *testing.T) {
	withTempWebSettings(t, settings.Settings{SearchAPIKey: "sk-bad", SearchCount: 10})
	origWeb, origFree := webSearchFn, freeSearchFn
	t.Cleanup(func() { webSearchFn, freeSearchFn = origWeb, origFree })

	webSearchFn = func(_ context.Context, _, _, _ string, _ int) (search.SearchOutcome, error) {
		return search.SearchOutcome{}, errors.New("401 invalid key")
	}
	gotCount := 0
	freeSearchFn = func(_ context.Context, query string, opt search.FreeOptions) search.FreeOutcome {
		gotCount = opt.Count
		return search.FreeOutcome{Engine: "Bing", Results: []search.Result{{Title: "标题一", URL: "https://example.com", Snippet: "摘要"}}}
	}

	res := callWebSearch(json.RawMessage(`{"query":"测试","max_results":5}`))
	text := res.Content[0]["text"].(string)
	if res.IsError || !strings.Contains(text, "来源：Bing") || !strings.Contains(text, "DeepSeek 调用失败") || !strings.Contains(text, "https://example.com") {
		t.Fatalf("降级结果不对: %+v", res)
	}
	if gotCount != 5 {
		t.Fatalf("max_results 应生效为 5，实际 %d", gotCount)
	}
}

func TestCallWebSearchUsesDeepSeekWhenKeySet(t *testing.T) {
	withTempWebSettings(t, settings.Settings{SearchAPIKey: "sk-good", SearchCount: 10})
	origWeb := webSearchFn
	t.Cleanup(func() { webSearchFn = origWeb })
	webSearchFn = func(_ context.Context, _, key, _ string, _ int) (search.SearchOutcome, error) {
		if key != "sk-good" {
			t.Fatalf("密钥不对: %s", key)
		}
		return search.SearchOutcome{Results: []search.Result{{Title: "官方文档", URL: "https://docs.example.com", Summary: "详细摘要"}}}, nil
	}
	res := callWebSearch(json.RawMessage(`{"query":"codex"}`))
	text := res.Content[0]["text"].(string)
	if res.IsError || !strings.Contains(text, "来源：DeepSeek") || !strings.Contains(text, "详细摘要") {
		t.Fatalf("DeepSeek 结果不对: %+v", res)
	}
}

func TestCallWebFetchDirectFallbackAndValidation(t *testing.T) {
	withTempWebSettings(t, settings.Settings{})
	origFetch := directFetchFn
	t.Cleanup(func() { directFetchFn = origFetch })
	directFetchFn = func(_ context.Context, rawURL string, _ fetch.Options) (fetch.Result, error) {
		return fetch.Result{URL: rawURL, Title: "示例页", Text: "正文内容"}, nil
	}
	res := callWebFetch(json.RawMessage(`{"url":"https://example.com/doc"}`))
	if res.IsError || !strings.Contains(res.Content[0]["text"].(string), "正文内容") {
		t.Fatalf("直连抓取结果不对: %+v", res)
	}
	if bad := callWebFetch(json.RawMessage(`{}`)); !bad.IsError {
		t.Fatal("缺少 url 应返回 isError")
	}
}
