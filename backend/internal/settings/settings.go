// Package settings 是服务端配置存储（JSON 文件），以及环境变量读取。
package settings

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
)

// Settings 是持久化到 settings.json 的配置。
type Settings struct {
	// CodexBinary 是 codex 可执行文件路径（空 = 用 CODEX_BINARY 环境变量或 PATH）。
	CodexBinary string `json:"codexBinary,omitempty"`
	// CodexHome 是 CODEX_HOME（空 = 继承环境）。
	CodexHome string `json:"codexHome,omitempty"`
	// DefaultCwd 是新对话的默认工作目录。
	DefaultCwd string `json:"defaultCwd,omitempty"`
	// DefaultModel / DefaultProvider / DefaultEffort 是新对话的默认模型设置。
	DefaultModel    string `json:"defaultModel,omitempty"`
	DefaultProvider string `json:"defaultProvider,omitempty"`
	DefaultEffort   string `json:"defaultEffort,omitempty"`
	// DefaultSandbox / DefaultApprovalPolicy 是默认权限（两维）。
	DefaultSandbox        string `json:"defaultSandbox,omitempty"`
	DefaultApprovalPolicy string `json:"defaultApprovalPolicy,omitempty"`
	// AccessPasswordHash 是访问密码的 PBKDF2 摘要（空 = 免密）。
	AccessPasswordHash string `json:"accessPasswordHash,omitempty"`
	// AccessPasswordSalt 是盐（base64）。
	AccessPasswordSalt string `json:"accessPasswordSalt,omitempty"`
	// AllowedRoots 是允许访问的目录围栏（空 = 不限制，本机自托管默认不限制）。
	AllowedRoots []string `json:"allowedRoots,omitempty"`
	// ProviderModels 是自定义模型提供商（config.toml 的 [model_providers.*]）下的模型配置。
	// codex 的 model/list 只认内置目录，第三方模型要靠本应用写 model_catalog_json 声明元数据
	// （上下文窗口 / 图片输入 / 推理档位），所以这里存完整配置而不是只有 id；键是 provider id。
	ProviderModels map[string][]ProviderModel `json:"providerModels,omitempty"`
}

// ProviderModel 是自定义提供商下一个模型的配置（「模型」页的模型行）。
type ProviderModel struct {
	ID               string   `json:"id"`
	DisplayName      string   `json:"displayName,omitempty"`
	ContextWindow    int      `json:"contextWindow,omitempty"`
	SupportsImage    bool     `json:"supportsImage,omitempty"`
	ReasoningEfforts []string `json:"reasoningEfforts,omitempty"`
	DefaultEffort    string   `json:"defaultEffort,omitempty"`
}

// UnmarshalJSON 兼容旧格式：以前 ProviderModels 存的是纯字符串 id 数组。
func (m *ProviderModel) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		*m = ProviderModel{ID: s}
		return nil
	}
	type plain ProviderModel
	var p plain
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	*m = ProviderModel(p)
	return nil
}

// Store 是 settings.json 的读写包装。
type Store struct {
	path string
	mu   sync.RWMutex
	s    Settings
}

// Open 打开（或创建）配置存储。
func Open(path string) (*Store, error) {
	st := &Store{path: path}
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(b, &st.s); err != nil {
		return nil, err
	}
	return st, nil
}

// Get 返回当前配置副本。
func (st *Store) Get() Settings {
	st.mu.RLock()
	defer st.mu.RUnlock()
	return st.s
}

// Set 覆盖配置并落盘。
func (st *Store) Set(s Settings) error {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.s = s
	return st.saveLocked()
}

// Update 用 fn 修改配置并落盘。
func (st *Store) Update(fn func(*Settings)) error {
	st.mu.Lock()
	defer st.mu.Unlock()
	fn(&st.s)
	return st.saveLocked()
}

func (st *Store) saveLocked() error {
	if st.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(st.path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st.s, "", "  ")
	if err != nil {
		return err
	}
	// 原子写：先写临时文件再 rename，避免半截文件。
	tmp := st.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, st.path)
}
