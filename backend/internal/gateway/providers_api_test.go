package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"codexwebui/backend/internal/settings"
)

// fakeCodexProviders 是内存版 app-server：模拟 modelProvider/* 与 config/value/write。
//
// 行为对齐 0.180.0 实测：
//   - config/write 不传 providerId → 新建（id 由 name 推导）；传了不存在的 providerId → "Unknown provider ID."；
//   - config/value/write 写 null → 删键；
//   - 同名 provider 会被追加 -2 后缀。
type fakeCodexProviders struct {
	mu    sync.Mutex
	props map[string]map[string]any // provider id → config.toml 字段
	top   map[string]any            // 顶层配置（model_catalog_json 等）
	def   string
	calls []string
}

func newFakeCodexProviders() *fakeCodexProviders {
	return &fakeCodexProviders{props: map[string]map[string]any{}, top: map[string]any{}, def: "openai"}
}

func (f *fakeCodexProviders) idFromName(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == ' ' || r == '-' || r == '_':
			b.WriteRune('-')
		}
	}
	id := strings.Trim(b.String(), "-")
	if id == "" {
		id = "custom"
	}
	for i := 2; ; i++ {
		if _, ok := f.props[id]; !ok && id != "openai" {
			return id
		}
		id = fmt.Sprintf("%s-%d", strings.Trim(b.String(), "-"), i)
		if id == "-2" {
			id = "custom-2"
		}
	}
}

func (f *fakeCodexProviders) call(method string, params any) (json.RawMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, method)
	p, _ := params.(map[string]any)
	switch method {
	case "modelProvider/list":
		data := []map[string]any{}
		for id, fields := range f.props {
			auth := map[string]any{"mode": "none"}
			if k, ok := fields["experimental_bearer_token"].(string); ok && k != "" {
				auth = map[string]any{"mode": "externallyConfigured", "envKey": nil}
			} else if k, ok := fields["env_key"].(string); ok && k != "" {
				auth = map[string]any{"mode": "environmentVariable", "envKey": k}
			}
			data = append(data, map[string]any{
				"id": id, "name": fields["name"], "canEdit": true,
				"baseUrl": fields["base_url"], "settings": map[string]any{"type": "customGateway", "auth": auth},
			})
		}
		data = append(data, map[string]any{
			"id": "openai", "name": "OpenAI", "canEdit": false, "baseUrl": nil,
			"settings": map[string]any{"type": "openai"},
		})
		return mustJSON(map[string]any{"data": data, "defaultProviderId": f.def, "canChangeDefault": true}), nil

	case "modelProvider/config/write":
		st, _ := p["settings"].(map[string]any)
		id, _ := st["providerId"].(string)
		if id == "" {
			id = f.idFromName(fmt.Sprint(st["name"]))
			// 0.180.0 实测：config/write 不接受不存在的 providerId；
			// 新建时只能靠 name 推导出 id（本应用随后用 config/value/write 覆盖显示名）。
			f.props[id] = map[string]any{"wire_api": "responses", "name": st["name"], "base_url": st["baseUrl"]}
			return mustJSON(map[string]any{"provider": map[string]any{"id": id, "name": st["name"]}}), nil
		}
		if _, ok := f.props[id]; !ok {
			return nil, fmt.Errorf("Unknown provider ID.")
		}
		fields := f.props[id]
		fields["name"] = st["name"]
		fields["base_url"] = st["baseUrl"]
		if k, ok := st["envKey"].(string); ok && k != "" {
			fields["env_key"] = k
		}
		return mustJSON(map[string]any{"provider": map[string]any{"id": id, "name": st["name"]}}), nil

	case "modelProvider/default/set":
		id, _ := p["providerId"].(string)
		if id != "openai" {
			if _, ok := f.props[id]; !ok {
				return nil, fmt.Errorf("Model provider `%s` is not configured.", id)
			}
		}
		f.def = id
		return mustJSON(map[string]any{"status": "ok"}), nil

	case "config/value/write":
		keyPath, _ := p["keyPath"].(string)
		// 顶层配置（model_catalog_json 等）：直接记下来，测试按 keyPath 断言。
		if !strings.HasPrefix(keyPath, "model_providers.") {
			if p["value"] == nil {
				delete(f.top, keyPath)
			} else {
				f.top[keyPath] = p["value"]
			}
			return mustJSON(map[string]any{"status": "ok"}), nil
		}
		// keyPath 形如 model_providers."<id>"[.<field>]（点号在引号内时不能拆）。
		rest := strings.TrimPrefix(keyPath, "model_providers.")
		var id, field string
		if strings.HasPrefix(rest, `"`) {
			close := strings.Index(rest[1:], `"`)
			if close < 0 {
				return nil, fmt.Errorf("unexpected keyPath: %s", keyPath)
			}
			id = rest[1 : 1+close]
			field = strings.TrimPrefix(rest[2+close:], ".")
		} else {
			parts := strings.SplitN(rest, ".", 2)
			id = parts[0]
			if len(parts) > 1 {
				field = parts[1]
			}
		}
		if id == "" {
			return nil, fmt.Errorf("unexpected keyPath: %s", keyPath)
		}
		if field == "" {
			if _, ok := f.props[id]; !ok {
				return nil, fmt.Errorf("unknown provider: %s", id)
			}
			if p["value"] == nil {
				delete(f.props, id)
			}
			return mustJSON(map[string]any{"status": "ok"}), nil
		}
		fields := f.props[id]
		if fields == nil {
			return nil, fmt.Errorf("unknown provider: %s", id)
		}
		if p["value"] == nil {
			delete(fields, field)
		} else {
			fields[field] = p["value"]
		}
		return mustJSON(map[string]any{"status": "ok"}), nil
	}
	return nil, fmt.Errorf("unexpected method: %s", method)
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func newProviderTestServer(t *testing.T) (*Server, *fakeCodexProviders) {
	t.Helper()
	dir := t.TempDir()
	st, err := settings.Open(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	s := newTestServer(t)
	s.deps.Settings = st
	s.deps.DataDir = dir
	fake := newFakeCodexProviders()
	s.rpcOverride = fake.call
	// syncModelCatalog 会调 `codex debug models` 取内置目录：测试里替换成固定假目录。
	s.deps.CodexBinary = func() string { return "/fake/codex" }
	s.builtinCatalogOverride = func() ([]map[string]any, error) {
		return []map[string]any{{"slug": "gpt-builtin", "display_name": "GPT Builtin"}}, nil
	}
	return s, fake
}

func doReq(t *testing.T, s *Server, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	var r *http.Request
	if body == "" {
		r = httptest.NewRequest(method, path, nil)
	} else {
		r = httptest.NewRequest(method, path, bytes.NewBufferString(body))
		r.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, r)
	return rec
}

func TestProviderCreateStoresKeyInConfigAndModelsInSettings(t *testing.T) {
	s, fake := newProviderTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"name":"DeepSeek","baseUrl":"https://api.deepseek.com/v1","apiKey":"sk-abc","models":["deepseek-chat","deepseek-chat"," qwen-max "]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("创建提供商失败: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Provider providerView `json:"provider"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Provider.ID != "deepseek" || resp.Provider.AuthMode != "externallyConfigured" {
		t.Fatalf("提供商视图不对: %+v", resp.Provider)
	}
	if got := modelIDs(resp.Provider.Models); got != "deepseek-chat,qwen-max" {
		t.Fatalf("模型 id 应去重去空白，实际 %q", got)
	}
	// 密钥写进 config.toml（bearer token），不是 env_key。
	if fake.props["deepseek"]["experimental_bearer_token"] != "sk-abc" {
		t.Fatalf("密钥没写进 experimental_bearer_token: %+v", fake.props["deepseek"])
	}
	if _, ok := fake.props["deepseek"]["env_key"]; ok {
		t.Fatalf("填了密钥就不该留 env_key: %+v", fake.props["deepseek"])
	}
	// 模型 id 存在 settings.json。
	if got := s.deps.Settings.Get().ProviderModels["deepseek"]; len(got) != 2 {
		t.Fatalf("settings 里没存模型列表: %+v", s.deps.Settings.Get().ProviderModels)
	}
}

func TestProviderCreateWithEnvKeyClearedWhenKeyProvided(t *testing.T) {
	s, fake := newProviderTestServer(t)
	// 先建一个带 env_key 的（模拟旧配置）。
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1", "env_key": "OLD_KEY"}
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"gw","name":"GW","baseUrl":"https://x/v1","apiKey":"sk-new"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("编辑失败: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.props["gw"]["env_key"]; ok {
		t.Fatal("填密钥后应清掉 env_key（否则 env_key 优先，密钥静默失效）")
	}
	if fake.props["gw"]["experimental_bearer_token"] != "sk-new" {
		t.Fatalf("密钥没写进 bearer token: %+v", fake.props["gw"])
	}
}

func TestProviderEditWithoutKeyPreservesKey(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{
		"name": "GW", "base_url": "https://x/v1", "experimental_bearer_token": "sk-old",
	}
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"gw","name":"GW2","baseUrl":"https://y/v1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("编辑失败: %d %s", rec.Code, rec.Body.String())
	}
	if fake.props["gw"]["experimental_bearer_token"] != "sk-old" {
		t.Fatal("密钥留空应保留旧值")
	}
	if fake.props["gw"]["name"] != "GW2" || fake.props["gw"]["base_url"] != "https://y/v1" {
		t.Fatalf("字段没更新: %+v", fake.props["gw"])
	}
}

func TestProviderClearKey(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{
		"name": "GW", "base_url": "https://x/v1", "experimental_bearer_token": "sk-old",
	}
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"gw","name":"GW","baseUrl":"https://x/v1","clearKey":true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("清除密钥失败: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.props["gw"]["experimental_bearer_token"]; ok {
		t.Fatal("clearKey 应删掉 bearer token")
	}
}

func TestProviderDeleteResetsDefaultToOpenAI(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1"}
	fake.def = "gw"
	// 顺便挂一份模型列表，删除时要一起清掉。
	if err := s.deps.Settings.Update(func(st *settings.Settings) {
		st.ProviderModels = map[string][]settings.ProviderModel{"gw": {{ID: "m1"}}}
	}); err != nil {
		t.Fatal(err)
	}
	rec := doReq(t, s, http.MethodDelete, "/api/providers?id=gw", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("删除失败: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.props["gw"]; ok {
		t.Fatal("provider 没从 config 里删掉")
	}
	if fake.def != "openai" {
		t.Fatalf("删默认提供商后应落回 openai，实际 %q", fake.def)
	}
	if len(s.deps.Settings.Get().ProviderModels) != 0 {
		t.Fatalf("模型列表应一起删掉: %+v", s.deps.Settings.Get().ProviderModels)
	}
}

func TestProviderDeleteBuiltinRejected(t *testing.T) {
	s, _ := newProviderTestServer(t)
	rec := doReq(t, s, http.MethodDelete, "/api/providers?id=openai", "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("内置提供商不该能删: %d %s", rec.Code, rec.Body.String())
	}
}

func TestProviderModelsSaveAndClear(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1"}
	rec := doReq(t, s, http.MethodPost, "/api/providers/models", `{"providerId":"gw","models":["m1"," m2 ","m1"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("存模型失败: %d %s", rec.Code, rec.Body.String())
	}
	if got := modelIDs(s.deps.Settings.Get().ProviderModels["gw"]); got != "m1,m2" {
		t.Fatalf("模型列表不对: %q", got)
	}
	// 清空模型 → 删键。
	rec = doReq(t, s, http.MethodPost, "/api/providers/models", `{"providerId":"gw","models":[]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("清空模型失败: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := s.deps.Settings.Get().ProviderModels["gw"]; ok {
		t.Fatal("空列表应删键")
	}
}

// 「设为默认提供商」这个动作已去掉：新对话用哪一档只有 settings.selected 一份，
// 不再有第二套「默认提供商」概念（对齐 ccweb / dsh）。
func TestProviderSetDefaultEndpointGone(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1"}
	rec := doReq(t, s, http.MethodPost, "/api/providers/default", `{"providerId":"gw"}`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("设默认提供商接口应已移除: %d %s", rec.Code, rec.Body.String())
	}
	if fake.def != "openai" {
		t.Fatalf("不该改 codex 的 model_provider: %q", fake.def)
	}
}

func TestProviderListHidesModelsForOpenAI(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1"}
	if err := s.deps.Settings.Update(func(st *settings.Settings) {
		st.ProviderModels = map[string][]settings.ProviderModel{
			"gw":     {{ID: "m1"}},
			"openai": {{ID: "should-be-ignored"}},
		}
	}); err != nil {
		t.Fatal(err)
	}
	rec := doReq(t, s, http.MethodGet, "/api/providers", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Data []providerView `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	for _, v := range resp.Data {
		if v.ID == "openai" && len(v.Models) != 0 {
			t.Fatalf("openai 的模型来自目录，不该回传手填列表: %+v", v)
		}
		if v.ID == "gw" && len(v.Models) != 1 {
			t.Fatalf("自定义提供商应带回模型列表: %+v", v)
		}
	}
}

func TestProviderWriteValidatesInput(t *testing.T) {
	s, _ := newProviderTestServer(t)
	cases := []struct {
		body string
		want int
	}{
		{`{"providerId":"","name":"","baseUrl":"https://x/v1"}`, http.StatusBadRequest},
		{`{"providerId":"","name":"X","baseUrl":""}`, http.StatusBadRequest},
		{`{"providerId":"openai","name":"OpenAI","baseUrl":"https://x/v1"}`, http.StatusBadRequest},
		{`{"providerId":"Bad Id","name":"X","baseUrl":"https://x/v1"}`, http.StatusBadRequest},
		{`{"providerId":"-bad","name":"X","baseUrl":"https://x/v1"}`, http.StatusBadRequest},
	}
	for _, c := range cases {
		rec := doReq(t, s, http.MethodPost, "/api/providers", c.body)
		if rec.Code != c.want {
			t.Fatalf("%s → %d，期望 %d（%s）", c.body, rec.Code, c.want, rec.Body.String())
		}
	}
}

func TestProviderCreateWithExplicitIDAndBlankName(t *testing.T) {
	s, fake := newProviderTestServer(t)
	// ID 与名称分开：id 由用户指定，名称留空跟随 id（codex 不接受新建时传
	// 不存在的 providerId，所以后端先按 id 建、再用 config/value/write 覆盖 name）。
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"my-gw","name":"","baseUrl":"https://x/v1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("创建失败: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Provider providerView `json:"provider"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Provider.ID != "my-gw" || resp.Provider.Name != "my-gw" {
		t.Fatalf("名称应跟随 id: %+v", resp.Provider)
	}
	if fake.props["my-gw"]["name"] != "my-gw" {
		t.Fatalf("config.toml 里的 name 没跟随 id: %+v", fake.props["my-gw"])
	}

	// 编辑已有提供商时名称留空同样跟随 id。
	rec = doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"my-gw","name":"","baseUrl":"https://y/v1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("编辑失败: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Provider.Name != "my-gw" || resp.Provider.BaseURL != "https://y/v1" {
		t.Fatalf("编辑后名称应仍跟随 id，地址应更新: %+v", resp.Provider)
	}
}

func TestProviderCreateWithBlankIDFollowsNormalizedName(t *testing.T) {
	s, fake := newProviderTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"","name":"智谱 GLM","baseUrl":"https://open.bigmodel.cn/api/v1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("创建失败: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Provider providerView `json:"provider"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Provider.ID != "glm" || resp.Provider.Name != "智谱 GLM" {
		t.Fatalf("id 应按名称归一化、显示名保持原名: %+v", resp.Provider)
	}
	if fake.props["glm"]["name"] != "智谱 GLM" {
		t.Fatalf("config.toml 里的 name 被归一化 id 覆盖了: %+v", fake.props["glm"])
	}
}

func TestProviderIDWithDotUsesQuotedKeyPath(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["my.gw"] = map[string]any{"name": "my.gw", "base_url": "https://x/v1"}
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"providerId":"my.gw","name":"My GW","baseUrl":"https://x/v1","apiKey":"sk-1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("编辑失败: %d %s", rec.Code, rec.Body.String())
	}
	if fake.props["my.gw"]["experimental_bearer_token"] != "sk-1" {
		t.Fatalf("带点 id 的密钥没写进去: %+v", fake.props)
	}
	rec = doReq(t, s, http.MethodDelete, "/api/providers?id=my.gw", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("删除失败: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.props["my.gw"]; ok {
		t.Fatal("带点 id 的提供商没删掉")
	}
}

func TestConversationProviderLockedAfterThreadStart(t *testing.T) {
	s := newTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/conversations", `{"title":"t","modelProvider":"gw"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("建草稿失败: %d %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	// 草稿可以换提供商。
	rec = doReq(t, s, http.MethodPost, "/api/conversation/"+created.Data.ID+"/settings", `{"modelProvider":"gw2"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("草稿换提供商应放行: %d %s", rec.Code, rec.Body.String())
	}
	// 已建 thread 的会话不能换（codex resume 会拒）。
	_ = s.deps.Conversations.BindThread(created.Data.ID, "thread-1")
	rec = doReq(t, s, http.MethodPost, "/api/conversation/"+created.Data.ID+"/settings", `{"modelProvider":"gw3"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("已建 thread 换提供商应被拒: %d %s", rec.Code, rec.Body.String())
	}
}

// modelIDs 把模型配置拼成 "a,b" 便于断言。
func modelIDs(list []settings.ProviderModel) string {
	ids := make([]string, 0, len(list))
	for _, m := range list {
		ids = append(ids, m.ID)
	}
	return strings.Join(ids, ",")
}

// ---- 模型目录（model_catalog_json）与拉取模型 ----

func TestModelCatalogMergesBuiltinsAndCustomModels(t *testing.T) {
	s, fake := newProviderTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/providers",
		`{"name":"DeepSeek","baseUrl":"https://api.deepseek.com/v1","models":[
			{"id":"deepseek-chat","displayName":"DeepSeek Chat","contextWindow":128000,
			 "supportsImage":true,"reasoningEfforts":["low","high"],"defaultEffort":"high"}]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("创建失败: %d %s", rec.Code, rec.Body.String())
	}
	path, _ := fake.top["model_catalog_json"].(string)
	if path == "" {
		t.Fatal("应写入 model_catalog_json")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("目录文件没写出来: %v", err)
	}
	var cat struct {
		Models []map[string]any `json:"models"`
	}
	if err := json.Unmarshal(b, &cat); err != nil {
		t.Fatal(err)
	}
	if len(cat.Models) != 2 {
		t.Fatalf("应是内置 + 自定义两条，实际 %d: %s", len(cat.Models), b)
	}
	builtin, custom := cat.Models[0], cat.Models[1]
	if builtin["slug"] != "gpt-builtin" {
		t.Fatalf("内置模型应排在前面（保持默认项不变）: %v", builtin["slug"])
	}
	if custom["slug"] != "deepseek-chat" || custom["visibility"] != "hide" {
		t.Fatalf("自定义条目不对: %+v", custom)
	}
	if custom["context_window"] != float64(128000) || custom["default_reasoning_level"] != "high" {
		t.Fatalf("上下文窗口 / 默认档位没写进去: %+v", custom)
	}
	if mods, _ := custom["input_modalities"].([]any); len(mods) != 2 || mods[1] != "image" {
		t.Fatalf("图片输入没声明: %+v", custom["input_modalities"])
	}
	if levels, _ := custom["supported_reasoning_levels"].([]any); len(levels) != 2 {
		t.Fatalf("推理档位没声明: %+v", custom["supported_reasoning_levels"])
	}
}

func TestModelCatalogClearedWhenNoCustomModels(t *testing.T) {
	s, fake := newProviderTestServer(t)
	if err := s.deps.Settings.Update(func(st *settings.Settings) {
		st.ProviderModels = map[string][]settings.ProviderModel{"gw": {{ID: "m1"}}}
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.syncModelCatalog(); err != nil {
		t.Fatal(err)
	}
	if _, ok := fake.top["model_catalog_json"]; !ok {
		t.Fatal("有自定义模型时应写 model_catalog_json")
	}
	// 清空模型列表 → 目录引用要撤掉。
	if err := s.saveModels("gw", nil); err != nil {
		t.Fatal(err)
	}
	if _, ok := fake.top["model_catalog_json"]; ok {
		t.Fatalf("没有自定义模型时应清掉 model_catalog_json: %v", fake.top)
	}
}

func TestNormalizeModelsDedupesAndSyncsDefaultEffort(t *testing.T) {
	got := normalizeModels([]settings.ProviderModel{
		{ID: " m1 ", ReasoningEfforts: []string{"low", " low "}, DefaultEffort: "high"},
		{ID: ""},
		{ID: "m1", DisplayName: "dup"},
	})
	if len(got) != 1 {
		t.Fatalf("应去重去空: %+v", got)
	}
	if got[0].ID != "m1" {
		t.Fatalf("id 应去空白: %q", got[0].ID)
	}
	if len(got[0].ReasoningEfforts) != 2 || got[0].ReasoningEfforts[1] != "high" {
		t.Fatalf("默认档位应补进档位列表: %+v", got[0].ReasoningEfforts)
	}
}

func TestParseModelListingVariants(t *testing.T) {
	openai := []byte(`{"data":[{"id":"b-model","context_length":32000},{"id":"a-model","name":"A"}]}`)
	got, err := parseModelListing(openai)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID != "a-model" || got[1].ContextWindow != 32000 {
		t.Fatalf("OpenAI 风格解析不对（应按 id 排序）: %+v", got)
	}
	bare := []byte(`[{"slug":"only"}]`)
	got, err = parseModelListing(bare)
	if err != nil || len(got) != 1 || got[0].ID != "only" {
		t.Fatalf("裸数组 / slug 字段应兼容: %+v err=%v", got, err)
	}
	if _, err := parseModelListing([]byte(`not json`)); err == nil {
		t.Fatal("非法 JSON 应报错")
	}
}

func TestFetchModelsHitsBaseThenV1(t *testing.T) {
	var hits []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits = append(hits, r.URL.Path)
		if r.URL.Path == "/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-test" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"m1"}]}`))
	}))
	defer srv.Close()
	models, endpoint, err := fetchProviderModels(context.Background(), srv.URL, "sk-test")
	if err != nil {
		t.Fatalf("拉取失败: %v", err)
	}
	if len(models) != 1 || models[0].ID != "m1" {
		t.Fatalf("模型列表不对: %+v", models)
	}
	if endpoint != srv.URL+"/v1/models" {
		t.Fatalf("应在 /models 404 后回落到 /v1/models，实际 %s", endpoint)
	}
	if len(hits) != 2 {
		t.Fatalf("应请求两次: %v", hits)
	}
}

func TestFetchModelsEndpointReportsStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"bad key"}`))
	}))
	defer srv.Close()
	_, _, err := fetchProviderModels(context.Background(), srv.URL, "sk-x")
	if err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("401 应带状态码报出: %v", err)
	}
}
