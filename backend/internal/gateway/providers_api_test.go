package gateway

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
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
	def   string
	calls []string
}

func newFakeCodexProviders() *fakeCodexProviders {
	return &fakeCodexProviders{props: map[string]map[string]any{}, def: "openai"}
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
		} else if _, ok := f.props[id]; !ok {
			return nil, fmt.Errorf("Unknown provider ID.")
		}
		fields := f.props[id]
		if fields == nil {
			fields = map[string]any{"wire_api": "responses"}
			f.props[id] = fields
		}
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
		parts := strings.SplitN(keyPath, ".", 3)
		if len(parts) < 2 || parts[0] != "model_providers" {
			return nil, fmt.Errorf("unexpected keyPath: %s", keyPath)
		}
		// keyPath 只有两段（model_providers.<id>）= 删整个提供商。
		if len(parts) == 2 {
			if _, ok := f.props[parts[1]]; !ok {
				return nil, fmt.Errorf("unknown provider: %s", parts[1])
			}
			if p["value"] == nil {
				delete(f.props, parts[1])
			}
			return mustJSON(map[string]any{"status": "ok"}), nil
		}
		fields := f.props[parts[1]]
		if fields == nil {
			return nil, fmt.Errorf("unknown provider: %s", parts[1])
		}
		if p["value"] == nil {
			delete(fields, parts[2])
		} else {
			fields[parts[2]] = p["value"]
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
	fake := newFakeCodexProviders()
	s.rpcOverride = fake.call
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
	if got := strings.Join(resp.Provider.Models, ","); got != "deepseek-chat,qwen-max" {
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
		st.ProviderModels = map[string][]string{"gw": {"m1"}}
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

func TestProviderSetDefaultAndModels(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1"}
	rec := doReq(t, s, http.MethodPost, "/api/providers/default", `{"providerId":"gw"}`)
	if rec.Code != http.StatusOK || fake.def != "gw" {
		t.Fatalf("设默认失败: %d %s def=%q", rec.Code, rec.Body.String(), fake.def)
	}
	rec = doReq(t, s, http.MethodPost, "/api/providers/models", `{"providerId":"gw","models":["m1"," m2 ","m1"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("存模型失败: %d %s", rec.Code, rec.Body.String())
	}
	if got := strings.Join(s.deps.Settings.Get().ProviderModels["gw"], ","); got != "m1,m2" {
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

func TestProviderListHidesModelsForOpenAI(t *testing.T) {
	s, fake := newProviderTestServer(t)
	fake.props["gw"] = map[string]any{"name": "GW", "base_url": "https://x/v1"}
	if err := s.deps.Settings.Update(func(st *settings.Settings) {
		st.ProviderModels = map[string][]string{"gw": {"m1"}, "openai": {"should-be-ignored"}}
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
		{`{"name":"","baseUrl":"https://x/v1"}`, http.StatusBadRequest},
		{`{"name":"X","baseUrl":""}`, http.StatusBadRequest},
		{`{"providerId":"openai","name":"OpenAI","baseUrl":"https://x/v1"}`, http.StatusBadRequest},
	}
	for _, c := range cases {
		rec := doReq(t, s, http.MethodPost, "/api/providers", c.body)
		if rec.Code != c.want {
			t.Fatalf("%s → %d，期望 %d（%s）", c.body, rec.Code, c.want, rec.Body.String())
		}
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
