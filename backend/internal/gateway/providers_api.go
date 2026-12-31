package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"codexwebui/backend/internal/settings"
)

// 模型提供商与自定义模型的读写（「模型」页）。
//
// 职责划分：
//   - 提供商本身住在 codex 的 config.toml（[model_providers.*]），读写都走 app-server 的
//     modelProvider/* 协议方法，本包不解析 TOML；
//   - 自定义提供商的模型配置（id / 显示名 / 上下文窗口 / 图片 / 推理档位）存在本应用
//     settings.json 的 ProviderModels 里，并同步写进 codex 的 model_catalog_json
//     （见 provider_catalog.go）：codex 的 model/list 只认内置目录，不写目录第三方模型会走
//     兜底元数据（丢推理档位 + 发 20KB 兜底 system prompt）；
//   - API 密钥写进 config.toml 的 experimental_bearer_token（codex 自己落盘，权限 0600）。
//     不走 env_key：env_key 需要 webui 把密钥注入 app-server 子进程环境，改一次得重启进程；
//     而且同一 provider 同时有 env_key 与 bearer token 时 env_key 优先（实测 0.180.0），
//     界面里填的密钥会静默失效——所以填密钥时顺手把 env_key 清掉。

// openAIProviderID 是内置提供商 id：不能改、不能删，模型来自 model/list 目录而不是手填。
const openAIProviderID = "openai"

// errAppServerDown 表示 app-server 未启动（映射成 503，与其它接口口径一致）。
var errAppServerDown = errors.New("app-server 未启动")

// providerView 是「模型」页拿到的提供商视图。
type providerView struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	CanEdit bool   `json:"canEdit"`
	BaseURL string `json:"baseUrl,omitempty"`
	// AuthMode 是 modelProvider/list 里的 settings.auth.mode：
	// none（无鉴权）/ environmentVariable（env_key）/ externallyConfigured（config 里写了密钥或外部认证）。
	AuthMode string `json:"authMode,omitempty"`
	EnvKey   string `json:"envKey,omitempty"`
	// Models 是自定义提供商的模型配置（openai 为空：模型来自 model/list 目录）。
	Models []settings.ProviderModel `json:"models,omitempty"`
}

// codexProviderList 是 modelProvider/list 响应里本包用得到的部分。
type codexProviderList struct {
	Data []struct {
		ID       string  `json:"id"`
		Name     string  `json:"name"`
		CanEdit  bool    `json:"canEdit"`
		BaseURL  *string `json:"baseUrl"`
		Settings struct {
			Auth *struct {
				Mode   string  `json:"mode"`
				EnvKey *string `json:"envKey"`
			} `json:"auth"`
		} `json:"settings"`
	} `json:"data"`
	DefaultProviderID string `json:"defaultProviderId"`
	CanChangeDefault  bool   `json:"canChangeDefault"`
}

// handleProviders 是 /api/providers：GET 列表、POST 新建/编辑、DELETE 删除。
func (s *Server) handleProviders(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		views, defID, canChange, err := s.providerViews()
		if err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"data": views, "defaultProviderId": defID, "canChangeDefault": canChange,
		})
	case http.MethodPost:
		s.writeProvider(w, r)
	case http.MethodDelete:
		s.deleteProvider(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

// handleProvidersAction 是 /api/providers/<action>：default（设默认）、models（存模型配置）、
// fetch-models（向端点拉模型列表）。
func (s *Server) handleProvidersAction(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	switch strings.TrimPrefix(r.URL.Path, "/api/providers/") {
	case "default":
		s.setDefaultProvider(w, r)
	case "models":
		s.saveProviderModels(w, r)
	case "fetch-models":
		s.handleFetchModels(w, r)
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作"})
	}
}

// callClient 调一次 app-server（客户端未启动时返回 errAppServerDown）。
//
// 测试可以替换 Server.rpcOverride 注入内存响应（不需要真 codex 进程）。
func (s *Server) callClient(method string, params any) (json.RawMessage, error) {
	return s.callClientTimeout(method, params, 30*time.Second)
}

// callClientTimeout 与 callClient 一样，但可以指定超时。
//
// 给慢方法用（mcpServerStatus/list 会真的去连 MCP server：失败/挂起的 server 一次
// 调用要试两次，默认 startup_timeout_sec=30 → 最长 60 秒，30 秒的默认超时会提前 502）。
func (s *Server) callClientTimeout(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	if s.rpcOverride != nil {
		return s.rpcOverride(method, params)
	}
	c := s.deps.Manager.Client()
	if c == nil {
		return nil, errAppServerDown
	}
	return c.Call(method, params, timeout)
}

// writeClientErr 把 app-server 调用错误写成响应（未启动 503，其余 502）。
func writeClientErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errAppServerDown) {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
}

func (s *Server) callProviderList() (codexProviderList, error) {
	var out codexProviderList
	res, err := s.callClient("modelProvider/list", map[string]any{})
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return out, errors.New("解析 modelProvider/list 响应失败: " + err.Error())
	}
	return out, nil
}

// providerViews 把 codex 的提供商列表与本应用存的模型 id 列表合并成视图。
func (s *Server) providerViews() ([]providerView, string, bool, error) {
	list, err := s.callProviderList()
	if err != nil {
		return nil, "", false, err
	}
	st := s.deps.Settings.Get()
	views := make([]providerView, 0, len(list.Data))
	for _, p := range list.Data {
		v := providerView{ID: p.ID, Name: p.Name, CanEdit: p.CanEdit}
		if p.BaseURL != nil {
			v.BaseURL = *p.BaseURL
		}
		if p.Settings.Auth != nil {
			v.AuthMode = p.Settings.Auth.Mode
			if p.Settings.Auth.EnvKey != nil {
				v.EnvKey = *p.Settings.Auth.EnvKey
			}
		}
		if p.ID != openAIProviderID {
			v.Models = st.ProviderModels[p.ID]
		}
		views = append(views, v)
	}
	return views, list.DefaultProviderID, list.CanChangeDefault, nil
}

func (s *Server) providerByID(id string) (providerView, error) {
	views, _, _, err := s.providerViews()
	if err != nil {
		return providerView{}, err
	}
	for _, v := range views {
		if v.ID == id {
			return v, nil
		}
	}
	return providerView{}, errors.New("提供商不存在: " + id)
}

// providerWriteBody 是 POST /api/providers 的请求体。
type providerWriteBody struct {
	// ProviderID 为空表示新建（id 由 codex 按名称分配，客户端不能指定）。
	ProviderID string `json:"providerId"`
	Name       string `json:"name"`
	BaseURL    string `json:"baseUrl"`
	// APIKey 为空表示不改已保存的密钥；ClearKey=true 表示删掉已保存的密钥。
	APIKey   string `json:"apiKey"`
	ClearKey bool   `json:"clearKey"`
	// Models 为 nil 表示不改模型配置。
	Models []settings.ProviderModel `json:"models"`
}

func (s *Server) writeProvider(w http.ResponseWriter, r *http.Request) {
	var body providerWriteBody
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	name := strings.TrimSpace(body.Name)
	baseURL := strings.TrimSpace(body.BaseURL)
	if name == "" || baseURL == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "名称和 Base URL 都不能为空"})
		return
	}
	// 传了不存在的 providerId 时 codex 会报 "Unknown provider ID."，这里先拦成 400。
	id := strings.TrimSpace(body.ProviderID)
	if id != "" && id == openAIProviderID {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "内置提供商 OpenAI 不能编辑"})
		return
	}
	params := map[string]any{"type": "customGateway", "name": name, "baseUrl": baseURL}
	if id != "" {
		params["providerId"] = id
	}
	res, err := s.callClient("modelProvider/config/write", map[string]any{"settings": params})
	if err != nil {
		writeClientErr(w, err)
		return
	}
	var out struct {
		Provider struct {
			ID string `json:"id"`
		} `json:"provider"`
	}
	if err := json.Unmarshal(res, &out); err != nil || out.Provider.ID == "" {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "app-server 没有返回提供商 id"})
		return
	}
	newID := out.Provider.ID

	if key := strings.TrimSpace(body.APIKey); key != "" {
		if err := s.writeProviderValue(newID, "experimental_bearer_token", key); err != nil {
			writeClientErr(w, err)
			return
		}
		// env_key 与 bearer token 并存时 env_key 优先：清掉它，界面里填的密钥才生效。
		if err := s.writeProviderValue(newID, "env_key", nil); err != nil {
			writeClientErr(w, err)
			return
		}
	} else if body.ClearKey {
		if err := s.writeProviderValue(newID, "experimental_bearer_token", nil); err != nil {
			writeClientErr(w, err)
			return
		}
	}
	if body.Models != nil {
		if err := s.saveModels(newID, body.Models); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	view, err := s.providerByID(newID)
	if err != nil {
		writeClientErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"provider": view})
}

// writeProviderValue 写/清 config.toml 里某个提供商的单个字段（value=nil 表示删键）。
func (s *Server) writeProviderValue(id, field string, value any) error {
	_, err := s.callClient("config/value/write", map[string]any{
		"keyPath":       "model_providers." + id + "." + field,
		"mergeStrategy": "replace",
		"value":         value,
	})
	return err
}

func (s *Server) deleteProvider(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 id"})
		return
	}
	views, defaultID, _, err := s.providerViews()
	if err != nil {
		writeClientErr(w, err)
		return
	}
	found := false
	for _, v := range views {
		if v.ID == id {
			found = true
			if !v.CanEdit {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "内置提供商不能删除"})
				return
			}
		}
	}
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "提供商不存在: " + id})
		return
	}
	if _, err := s.callClient("config/value/write", map[string]any{
		"keyPath": "model_providers." + id, "mergeStrategy": "replace", "value": nil,
	}); err != nil {
		writeClientErr(w, err)
		return
	}
	// 删的是默认提供商时，config.toml 里的 model_provider 还指着它（codex 不清理），
	// 之后所有 thread/start 都会报 "Model provider `x` not found"——必须落回 openai。
	if defaultID == id {
		if _, err := s.callClient("modelProvider/default/set", map[string]any{"providerId": openAIProviderID}); err != nil {
			writeClientErr(w, err)
			return
		}
	}
	if err := s.deps.Settings.Update(func(st *settings.Settings) { delete(st.ProviderModels, id) }); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	// 删掉的提供商的模型要从 codex 模型目录里一起移除（目录里残留条目会让
	// "Model metadata not found" 警告消失得莫名其妙——它们已经没有任何 provider 会用到）。
	if err := s.syncModelCatalog(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) setDefaultProvider(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ProviderID string `json:"providerId"`
	}
	if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.ProviderID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "providerId 不能为空"})
		return
	}
	if _, err := s.callClient("modelProvider/default/set", map[string]any{"providerId": strings.TrimSpace(body.ProviderID)}); err != nil {
		writeClientErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) saveProviderModels(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ProviderID string                   `json:"providerId"`
		Models     []settings.ProviderModel `json:"models"`
	}
	if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.ProviderID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "providerId 不能为空"})
		return
	}
	id := strings.TrimSpace(body.ProviderID)
	if id == openAIProviderID {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "OpenAI 的模型来自模型目录，不需要单独维护"})
		return
	}
	if err := s.saveModels(id, body.Models); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) saveModels(providerID string, models []settings.ProviderModel) error {
	if err := s.deps.Settings.Update(func(st *settings.Settings) {
		setProviderModels(st, providerID, models)
	}); err != nil {
		return err
	}
	// 模型配置变了就同步 codex 的模型目录（失败不回滚 settings：目录只是元数据，
	// 下次写任意模型 / 重启时还会重建）。
	return s.syncModelCatalog()
}

// normalizeModels 去空白、去重（保持输入顺序），并丢弃没有 id 的条目。
func normalizeModels(in []settings.ProviderModel) []settings.ProviderModel {
	out := make([]settings.ProviderModel, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, m := range in {
		m.ID = strings.TrimSpace(m.ID)
		if m.ID == "" || seen[m.ID] {
			continue
		}
		seen[m.ID] = true
		m.DisplayName = strings.TrimSpace(m.DisplayName)
		m.DefaultEffort = strings.TrimSpace(m.DefaultEffort)
		m.ReasoningEfforts = normalizeEfforts(m.ReasoningEfforts)
		if m.ContextWindow < 0 {
			m.ContextWindow = 0
		}
		if m.DefaultEffort != "" && !containsString(m.ReasoningEfforts, m.DefaultEffort) {
			// 默认档位必须在声明档位里，否则目录里自相矛盾（codex 会按它发 reasoning.effort）。
			m.ReasoningEfforts = append(m.ReasoningEfforts, m.DefaultEffort)
		}
		out = append(out, m)
	}
	return out
}

func normalizeEfforts(in []string) []string {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, e := range in {
		e = strings.TrimSpace(e)
		if e == "" || seen[e] {
			continue
		}
		seen[e] = true
		out = append(out, e)
	}
	return out
}

func containsString(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// setProviderModels 把模型配置写进 Settings.ProviderModels；空列表删键。
func setProviderModels(st *settings.Settings, providerID string, models []settings.ProviderModel) {
	models = normalizeModels(models)
	if len(models) == 0 {
		delete(st.ProviderModels, providerID)
		return
	}
	if st.ProviderModels == nil {
		st.ProviderModels = map[string][]settings.ProviderModel{}
	}
	st.ProviderModels[providerID] = models
}
