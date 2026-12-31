package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/codexenv"
	"codexwebui/backend/internal/netproxy"
	"codexwebui/backend/internal/settings"
)

// 自定义模型的元数据：codex 的模型目录（model_catalog_json）。
//
// 为什么需要它：codex 只认识内置模型目录。第三方模型（deepseek-chat 之类）没有目录条目时
// 会走 fallback metadata——每轮都发一份 20KB 的兜底 system prompt、推理档位不透传、
// 上下文窗口按内置默认值算，并且发一条 "Model metadata for `x` not found" 警告。
// 官方接入方式（DeepSeek / 智谱文档）都是写一个 models.json 再在 config.toml 里设
// `model_catalog_json`。
//
// 关键约束（0.180.0 实测）：
//   - model_catalog_json 是**全局**的：设了它，内置 GPT 目录就整个被替换掉——所以本应用
//     写的是「内置目录 + 自定义模型」的合并文件（内置目录用 `codex debug models` 现取）；
//   - 自定义模型条目用 `visibility: "hide"`：元数据（上下文窗口 / 图片 / 推理档位）对
//     turn 生效（实测），但不出现在 model/list 的可见列表里，避免混进 OpenAI 的目录；
//   - 目录文件按请求读取：写文件后新 turn 立即生效，不必重启 app-server；但 model/list
//     有内存缓存，重启前不会刷新（本应用的模型列表来自 settings.ProviderModels，不依赖它）；
//   - 条目必填字段：supported_reasoning_levels / shell_type / visibility / supported_in_api /
//     priority / support_verbosity / truncation_policy / experimental_supported_tools；
//     base_instructions 留空串时不再发兜底 system prompt（只保留 skills/permissions 注入）。

// catalogFileName 是合并目录文件在 CODEX_HOME 下的文件名。
const catalogFileName = "model-catalog.codexwebui.json"

// catalogLock 串行化目录写盘（多个写接口可能并发触发）。
var catalogLock sync.Mutex

// builtinCatalogCache 缓存 `codex debug models` 的输出（按二进制路径 + mtime）。
var builtinCatalogCache struct {
	sync.Mutex
	key  string
	data []map[string]any
}

// customCatalogEntry 把一个自定义模型配置转成 codex 模型目录条目。
func customCatalogEntry(m settings.ProviderModel, priority int) map[string]any {
	efforts := make([]map[string]any, 0, len(m.ReasoningEfforts))
	for _, e := range m.ReasoningEfforts {
		efforts = append(efforts, map[string]any{"effort": e, "description": ""})
	}
	entry := map[string]any{
		"slug":                         m.ID,
		"display_name":                 firstNonEmpty(m.DisplayName, m.ID),
		"description":                  "",
		"supported_reasoning_levels":   efforts,
		"shell_type":                   "shell_command",
		"visibility":                   "hide",
		"supported_in_api":             true,
		"priority":                     priority,
		"support_verbosity":            false,
		"truncation_policy":            map[string]any{"mode": "bytes", "limit": 10000},
		"experimental_supported_tools": []any{},
		"base_instructions":            "",
	}
	if m.DefaultEffort != "" {
		entry["default_reasoning_level"] = m.DefaultEffort
	}
	// auto_review_model_override 指定「自动」档审核时用哪个模型。
	//
	// 不写的话 codex 用内置的 codex-auto-review 模型——但本应用设了 model_catalog_json
	// 之后，内置目录条目还在（合并文件里保留了），可 codex-auto-review 是 visibility=hide
	// 且第三方 provider 不一定认这个名字（实测第三方端点会 404）。写成本模型自己，
	// 审核请求就走同一个 provider / 同一个模型，第三方中转也能用。
	entry["auto_review_model_override"] = m.ID
	if m.ContextWindow > 0 {
		entry["context_window"] = m.ContextWindow
	}
	modalities := []string{"text"}
	if m.SupportsImage {
		modalities = append(modalities, "image")
	}
	entry["input_modalities"] = modalities
	return entry
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

// catalogEntries 收集 settings 里所有自定义模型（按提供商 id、模型顺序排序，保证稳定）。
func (s *Server) catalogEntries() []map[string]any {
	st := s.deps.Settings.Get()
	ids := make([]string, 0, len(st.ProviderModels))
	for id := range st.ProviderModels {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	entries := []map[string]any{}
	priority := 1000
	for _, id := range ids {
		if id == openAIProviderID {
			continue
		}
		for _, m := range st.ProviderModels[id] {
			if strings.TrimSpace(m.ID) == "" {
				continue
			}
			entries = append(entries, customCatalogEntry(m, priority))
			priority++
		}
	}
	return entries
}

// dumpBuiltinCatalog 跑 `codex debug models`（用空 CODEX_HOME，避免读到现有 model_catalog_json
// 而递归返回自定义目录）拿到内置模型目录。
func (s *Server) dumpBuiltinCatalog() ([]map[string]any, error) {
	if s.builtinCatalogOverride != nil {
		return s.builtinCatalogOverride()
	}
	bin := s.currentCodexBin()
	if bin == "" {
		return nil, errors.New("没有可用的 codex 二进制")
	}
	key := bin
	if fi, err := os.Stat(bin); err == nil {
		key = fmt.Sprintf("%s:%d:%d", bin, fi.Size(), fi.ModTime().UnixNano())
	}
	builtinCatalogCache.Lock()
	if builtinCatalogCache.key == key && builtinCatalogCache.data != nil {
		data := builtinCatalogCache.data
		builtinCatalogCache.Unlock()
		return data, nil
	}
	builtinCatalogCache.Unlock()

	tmp, err := os.MkdirTemp("", "codex-catalog-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmp)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "debug", "models")
	cmd.Env = codexenv.ChildEnv(tmp, bin)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("codex debug models 失败: %w（%s）", err, strings.TrimSpace(errBuf.String()))
	}
	var parsed struct {
		Models []map[string]any `json:"models"`
	}
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		return nil, fmt.Errorf("解析 codex debug models 输出失败: %w", err)
	}
	if len(parsed.Models) == 0 {
		return nil, errors.New("codex debug models 没有返回任何模型")
	}
	builtinCatalogCache.Lock()
	builtinCatalogCache.key = key
	builtinCatalogCache.data = parsed.Models
	builtinCatalogCache.Unlock()
	return parsed.Models, nil
}

// syncModelCatalog 把「内置目录 + 自定义模型」写到 CODEX_HOME 并让 config.toml 指过去。
//
// 没有自定义模型时把 model_catalog_json 清掉（回到内置目录）。
func (s *Server) syncModelCatalog() error {
	catalogLock.Lock()
	defer catalogLock.Unlock()

	customs := s.catalogEntries()
	if len(customs) == 0 {
		// 清掉目录引用；文件留着无害，顺手删掉避免陈旧。
		_, _ = s.callClient("config/value/write", map[string]any{
			"keyPath": "model_catalog_json", "mergeStrategy": "replace", "value": nil,
		})
		_ = os.Remove(filepath.Join(s.resolveCodexHome(), catalogFileName))
		return nil
	}
	builtins, err := s.dumpBuiltinCatalog()
	if err != nil {
		return err
	}
	// 内置在前、自定义在后：model/list 的默认项（第一条可见模型）保持 GPT 不变。
	merged := make([]map[string]any, 0, len(builtins)+len(customs))
	merged = append(merged, builtins...)
	merged = append(merged, customs...)
	b, err := json.Marshal(map[string]any{"models": merged})
	if err != nil {
		return err
	}
	path := filepath.Join(s.resolveCodexHome(), catalogFileName)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	_, err = s.callClient("config/value/write", map[string]any{
		"keyPath": "model_catalog_json", "mergeStrategy": "replace", "value": path,
	})
	return err
}

// ---- 拉取可用模型（GET {base}/models） ----

// fetchModelsBody 是 POST /api/providers/fetch-models 的请求体。
type fetchModelsBody struct {
	ProviderID string `json:"providerId"`
	BaseURL    string `json:"baseUrl"`
	// APIKey 为空时用 config.toml 里已存的密钥（按 providerId 读）。
	APIKey string `json:"apiKey"`
}

// fetchedModel 是拉取结果里的一个模型。
type fetchedModel struct {
	ID            string `json:"id"`
	Name          string `json:"name,omitempty"`
	ContextWindow int    `json:"contextWindow,omitempty"`
}

func (s *Server) handleFetchModels(w http.ResponseWriter, r *http.Request) {
	var body fetchModelsBody
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	baseURL := strings.TrimSpace(body.BaseURL)
	providerID := strings.TrimSpace(body.ProviderID)
	// 编辑已存提供商时可能只传 id：从 config 里取 base_url 与已存密钥。
	if providerID != "" && (baseURL == "" || strings.TrimSpace(body.APIKey) == "") {
		stored, err := s.storedProviderConfig(providerID)
		if err == nil {
			if baseURL == "" {
				baseURL = stored.baseURL
			}
			if strings.TrimSpace(body.APIKey) == "" {
				body.APIKey = stored.apiKey
			}
		}
	}
	if baseURL == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "先填 Base URL"})
		return
	}
	models, endpoint, err := fetchProviderModels(r.Context(), baseURL, strings.TrimSpace(body.APIKey))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "endpoint": endpoint})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models, "endpoint": endpoint})
}

type storedProviderConfig struct {
	baseURL string
	apiKey  string
}

// storedProviderConfig 从 config/read 里读某个提供商的 base_url 与已存密钥。
func (s *Server) storedProviderConfig(id string) (storedProviderConfig, error) {
	res, err := s.callClient("config/read", map[string]any{})
	if err != nil {
		return storedProviderConfig{}, err
	}
	var out struct {
		Config struct {
			ModelProviders map[string]map[string]any `json:"model_providers"`
		} `json:"config"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return storedProviderConfig{}, err
	}
	fields := out.Config.ModelProviders[id]
	if fields == nil {
		return storedProviderConfig{}, errors.New("提供商不存在")
	}
	cfg := storedProviderConfig{}
	if v, ok := fields["base_url"].(string); ok {
		cfg.baseURL = v
	}
	if v, ok := fields["experimental_bearer_token"].(string); ok {
		cfg.apiKey = v
	}
	return cfg, nil
}

// fetchProviderModels 调 `GET {base}/models` 列出模型。
//
// 兼容两种 base 写法：带 /v1（多数 OpenAI 兼容端点）与不带（DeepSeek 官方文档写
// https://api.deepseek.com）。先试 {base}/models，404 再试 {base}/v1/models。
func fetchProviderModels(ctx context.Context, baseURL, apiKey string) ([]fetchedModel, string, error) {
	base := strings.TrimRight(baseURL, "/")
	candidates := []string{base + "/models"}
	if !strings.HasSuffix(base, "/v1") {
		candidates = append(candidates, base+"/v1/models")
	}
	// 面板自己的请求也走「设置 → 加速」的代理（逐次现读，改了立刻生效）。
	client := &http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{
		Proxy: netproxy.DynamicFunc(proxySource),
	}}
	var lastErr error
	for _, endpoint := range candidates {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			lastErr = err
			continue
		}
		if apiKey != "" {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
		req.Header.Set("Accept", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound {
			lastErr = fmt.Errorf("%s 返回 404", endpoint)
			continue
		}
		if resp.StatusCode >= 400 {
			return nil, endpoint, fmt.Errorf("%s 返回 %d: %s", endpoint, resp.StatusCode, clipText(string(body), 200))
		}
		models, err := parseModelListing(body)
		if err != nil {
			return nil, endpoint, err
		}
		return models, endpoint, nil
	}
	if lastErr == nil {
		lastErr = errors.New("没有可用的模型列表端点")
	}
	return nil, candidates[len(candidates)-1], lastErr
}

// parseModelListing 解析模型列表响应：OpenAI 风格 `{data:[{id,...}]}`，也接受裸数组与 `{models:[...]}`。
func parseModelListing(body []byte) ([]fetchedModel, error) {
	var arr []map[string]any
	if err := json.Unmarshal(body, &arr); err == nil {
		return modelsFromMaps(arr), nil
	}
	var obj struct {
		Data   []map[string]any `json:"data"`
		Models []map[string]any `json:"models"`
	}
	if err := json.Unmarshal(body, &obj); err != nil {
		return nil, fmt.Errorf("模型列表不是合法 JSON: %w", err)
	}
	list := obj.Data
	if len(list) == 0 {
		list = obj.Models
	}
	return modelsFromMaps(list), nil
}

func modelsFromMaps(list []map[string]any) []fetchedModel {
	out := make([]fetchedModel, 0, len(list))
	seen := map[string]bool{}
	for _, m := range list {
		id, _ := m["id"].(string)
		if id == "" {
			id, _ = m["slug"].(string)
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		item := fetchedModel{ID: id}
		if v, ok := m["name"].(string); ok {
			item.Name = v
		}
		for _, k := range []string{"context_length", "context_window", "contextWindow", "max_context_length"} {
			if v, ok := m[k].(float64); ok && v > 0 {
				item.ContextWindow = int(v)
				break
			}
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func clipText(s string, max int) string {
	s = strings.TrimSpace(s)
	if len(s) > max {
		return s[:max] + "…"
	}
	return s
}
