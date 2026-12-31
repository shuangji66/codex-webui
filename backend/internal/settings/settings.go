// Package settings 是服务端配置存储（JSON 文件）。
package settings

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/authz"
)

// 端口访问（TCP 直连通道）的默认值与边界。与 ccweb 保持一致。
const (
	// DefaultTCPPort 是端口访问的默认端口。设置页可改，保存后立即换监听。
	DefaultTCPPort = 1618
	// MinTCPPort / MaxTCPPort 是端口范围。下限取 1025：1024 及以下是特权端口，
	// 普通应用用户绑不上，前端先挡住，不用等后端返回 permission denied。
	MinTCPPort = 1025
	MaxTCPPort = 65535

	// 登录会话有效期（小时）：12–72，步进 12，默认 24。
	DefaultLoginTTLHours = 24
	MinLoginTTLHours     = 12
	MaxLoginTTLHours     = 72
	StepLoginTTLHours    = 12
)
const (
	// DefaultSearchBaseURL 是 DeepSeek 官方 Search / Fetch API 的基地址。
	DefaultSearchBaseURL = "https://api.deepseek.com/v1/tools"
	// DefaultSearchCount / SearchMinCount / SearchMaxCount 是搜索结果条数的默认值与边界。
	DefaultSearchCount = 10
	SearchMinCount     = 1
	SearchMaxCount     = 50
)

// SupportedSearchMarkets 是免费引擎（Bing）的地区取值，空串 = 自动。
var SupportedSearchMarkets = []string{"", "zh-CN", "en-US", "ja-JP", "ko-KR", "ru-RU", "de-DE", "fr-FR", "es-ES", "pt-BR"}

func validSearchMarket(m string) bool {
	for _, x := range SupportedSearchMarkets {
		if x == m {
			return true
		}
	}
	return false
}

// ValidTCPPort 判断端口是否在可监听范围内。
func ValidTCPPort(port int) bool { return port >= MinTCPPort && port <= MaxTCPPort }

// ValidLoginTTLHours 判断登录有效期是否在可设范围内。
func ValidLoginTTLHours(h int) bool { return h >= MinLoginTTLHours && h <= MaxLoginTTLHours }

// Settings 是持久化到 settings.json 的配置。
type Settings struct {
	// CodexBinary 是 codex 可执行文件路径（空 = 用 CODEX_BINARY 环境变量或 PATH）。
	CodexBinary string `json:"codexBinary,omitempty"`
	// CodexHome 是 CODEX_HOME（空 = 继承环境）。
	CodexHome string `json:"codexHome,omitempty"`
	// DefaultCwd 是新对话的默认工作目录。
	DefaultCwd string `json:"defaultCwd,omitempty"`
	// Selected 是「新对话用哪一档模型」：全局只有一份，对齐 ccweb / dsh 的 selected。
	//
	// 在输入框里选模型 / 推理等级就写回它（已有对话也会写——「在 A 里选的那一档
	// 就是下一张新对话页的默认」）；已有对话本身读各自记录（conversation.Record），
	// 不受它影响。**没有独立的「默认模型 id」配置**：那只是同一件事的第二份来源。
	Selected Selection `json:"selected"`
	// DefaultPermissionPreset 是默认权限档位（4 档预设之一，见 permissions.go）。
	// 这是权威字段：DefaultSandbox / DefaultApprovalPolicy 只是它的三维镜像（读旧配置迁移用）。
	DefaultPermissionPreset string `json:"defaultPermissionPreset,omitempty"`
	// BusyEnterBehavior 是「对话运行中按 Enter / 点主发送按钮」的投递方式：
	// queue（排队，下一轮发）或 steer（插话，注入当前轮）。Cmd/Ctrl+Enter 始终用另一档。
	// 默认 queue（与 dsh 一致）。
	BusyEnterBehavior string `json:"busyEnterBehavior,omitempty"`
	// DefaultSandbox / DefaultApprovalPolicy 是旧版的两维默认权限（只读兼容）：
	// 写入时以 DefaultPermissionPreset 为准，读取时由它推导出来。
	DefaultSandbox        string `json:"defaultSandbox,omitempty"`
	DefaultApprovalPolicy string `json:"defaultApprovalPolicy,omitempty"`
	// AllowedRoots 是允许访问的目录围栏（空 = 不限制，本机自托管默认不限制）。
	AllowedRoots []string `json:"allowedRoots,omitempty"`
	// ProviderModels 是自定义模型提供商（config.toml 的 [model_providers.*]）下的模型配置。
	// codex 的 model/list 只认内置目录，第三方模型要靠本应用写 model_catalog_json 声明元数据
	// （上下文窗口 / 图片输入 / 推理档位），所以这里存完整配置而不是只有 id；键是 provider id。
	ProviderModels map[string][]ProviderModel `json:"providerModels,omitempty"`

	// ProxyURL 是派给 codex 子进程、git 子进程与面板自己请求的 HTTP/HTTPS 代理；
	// 空表示直连。**不收 SOCKS**（见 NormalizeProxyURL）。
	ProxyURL string `json:"proxyUrl,omitempty"`
	// SearchBaseURL / SearchAPIKey / SearchCount / SearchBingMarket 是内置搜索 MCP
	// （codexwebui-web）的配置：有密钥走 DeepSeek Search/Fetch，无密钥或失败走免费引擎。
	SearchBaseURL    string `json:"searchBaseUrl,omitempty"`
	SearchAPIKey     string `json:"searchApiKey,omitempty"`
	SearchCount      int    `json:"searchCount,omitempty"`
	SearchBingMarket string `json:"searchBingMarket,omitempty"`
	// NpmMirror 是注入子进程环境的 npm 镜像源（`npm_config_registry`）。
	//
	// 用指针区分「老配置里没有这个字段」（→ 默认阿里云镜像）与「用户显式选了
	// 不注入」（空串，跟随 npm 自己的 .npmrc / 官方源）：普通 string 的零值把两者
	// 混成一个，升级之后所有人都会发现自己的 .npmrc 被镜像盖掉了。
	NpmMirror *string `json:"npmMirror,omitempty"`

	// TCPEnabled 是「端口访问」开关：默认关闭，开启后才监听 TCP 端口。
	// 开启必须已设置访问密码（空密码的端口访问等于把 shell 敞开）。
	TCPEnabled bool `json:"tcpEnabled"`
	// TCPPort 是端口访问监听的端口（1025–65535，默认 1618）。
	TCPPort int `json:"tcpPort"`
	// TCPPasswordHash / TCPPasswordSalt 是访问密码的 PBKDF2 摘要与盐（base64）。
	// 空 = 从未设置过访问密码。**明文永不落盘，摘要也永不回传前端**。
	TCPPasswordHash string `json:"tcpPasswordHash,omitempty"`
	TCPPasswordSalt string `json:"tcpPasswordSalt,omitempty"`
	// LoginTTLHours 是 TCP 登录会话的有效期（小时，12–72，默认 24）。
	LoginTTLHours int `json:"loginTtlHours"`
	// UsageStatsEnabled 是 token 用量统计的开关（默认关闭）。
	//
	// 打开后由后台定时扫描 codex 的 rollout（`$CODEX_HOME/sessions/**`）累计到
	// `internal/usagestat` 的账本，供「用量」页按区间查询（对齐 ccweb）。
	UsageStatsEnabled bool `json:"usageStatsEnabled,omitempty"`
}

// Selection 是「新对话用哪一档模型」：provider + model + 推理等级。
//
// effort 的空串是**有效值**（默认档：不向 API 声明推理等级，由端点自己决定），
// 与 ccweb 的 `selected.effort` / dsh 的 `reasoningEffort: undefined` 同一口径。
type Selection struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	Effort   string `json:"effort"`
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

// Public 是对外（GET /api/settings）返回的脱敏视图：密码只回「是否已设置」。
type Public struct {
	CodexBinary string `json:"codexBinary,omitempty"`
	CodexHome   string `json:"codexHome,omitempty"`
	DefaultCwd  string `json:"defaultCwd,omitempty"`
	// Selected 永远给出确定取值（不是指针）：零值 = 还没选过，新对话按 codex 默认模型起。
	Selected                Selection `json:"selected"`
	DefaultPermissionPreset string    `json:"defaultPermissionPreset,omitempty"`
	DefaultSandbox          string    `json:"defaultSandbox,omitempty"`
	DefaultApprovalPolicy   string    `json:"defaultApprovalPolicy,omitempty"`
	AllowedRoots            []string  `json:"allowedRoots,omitempty"`
	BusyEnterBehavior       string    `json:"busyEnterBehavior"`
	// ProviderModels 不在脱敏视图里：它由「模型」页的专门接口维护，设置页不读也不写。
	ProxyURL         string `json:"proxyUrl"`
	SearchBaseURL    string `json:"searchBaseUrl"`
	SearchAPIKeySet  bool   `json:"searchApiKeySet"`
	SearchCount      int    `json:"searchCount"`
	SearchBingMarket string `json:"searchBingMarket"`
	// NpmMirror 永远给出确定的取值（永远不是指针）：默认阿里云镜像，
	// 显式选了「不注入」时是空串。
	NpmMirror      string `json:"npmMirror"`
	TCPEnabled     bool   `json:"tcpEnabled"`
	TCPPort        int    `json:"tcpPort"`
	TCPPasswordSet bool   `json:"tcpPasswordSet"`
	LoginTTLHours  int    `json:"loginTtlHours"`
	// UsageStatsEnabled 是用量统计开关（默认关闭）。
	UsageStatsEnabled bool `json:"usageStatsEnabled"`
}

// Patch 是设置写入的局部更新入参：nil = 不改该字段。
//
// TCPPassword 只在设置了非空值时生效（明文，不落盘，只存摘要）；
// 留空表示沿用已保存的密码。
type Patch struct {
	CodexBinary *string `json:"codexBinary"`
	CodexHome   *string `json:"codexHome"`
	DefaultCwd  *string `json:"defaultCwd"`
	// Selected 整份替换（nil = 不改）：provider + model + effort 一起给，
	// 与 ccweb 的 `settings.selected` 同一条语义（只决定新建对话用哪一档）。
	Selected                *Selection `json:"selected"`
	DefaultPermissionPreset *string    `json:"defaultPermissionPreset"`
	DefaultSandbox          *string    `json:"defaultSandbox"`
	DefaultApprovalPolicy   *string    `json:"defaultApprovalPolicy"`
	AllowedRoots            *[]string  `json:"allowedRoots"`
	BusyEnterBehavior       *string    `json:"busyEnterBehavior"`

	ProxyURL         *string `json:"proxyUrl"`
	SearchBaseURL    *string `json:"searchBaseUrl"`
	SearchAPIKey     *string `json:"searchApiKey"`
	SearchClearKey   *bool   `json:"searchClearKey"`
	SearchCount      *int    `json:"searchCount"`
	SearchBingMarket *string `json:"searchBingMarket"`
	NpmMirror        *string `json:"npmMirror"`

	TCPEnabled    *bool   `json:"tcpEnabled"`
	TCPPort       *int    `json:"tcpPort"`
	TCPPassword   *string `json:"tcpPassword"`
	LoginTTLHours *int    `json:"loginTtlHours"`

	// UsageStatsEnabled 是用量统计开关；nil = 不改。
	UsageStatsEnabled *bool `json:"usageStatsEnabled"`
}

// Normalize 把读取到的配置收敛到合法取值（手改配置 / 旧版本留下的坏值）。
func (s *Settings) Normalize() {
	// 代理地址不合规一律丢弃：手改配置留下的 `socks5://…` 会让 codex 的登录链路
	// 直接失败（见 NormalizeProxyURL），直连至少还有可能通。
	if s.ProxyURL != "" {
		if proxy, err := NormalizeProxyURL(s.ProxyURL); err != nil {
			s.ProxyURL = ""
		} else {
			s.ProxyURL = proxy
		}
	}
	if s.NpmMirror != nil {
		if mirror, err := NormalizeNpmMirror(*s.NpmMirror); err != nil {
			s.NpmMirror = nil
		} else {
			s.NpmMirror = &mirror
		}
	}
	if strings.TrimSpace(s.SearchBaseURL) == "" {
		s.SearchBaseURL = DefaultSearchBaseURL
	} else {
		s.SearchBaseURL = strings.TrimRight(strings.TrimSpace(s.SearchBaseURL), "/")
	}
	if s.SearchCount < SearchMinCount || s.SearchCount > SearchMaxCount {
		s.SearchCount = DefaultSearchCount
	}
	if !validSearchMarket(s.SearchBingMarket) {
		s.SearchBingMarket = ""
	}
	s.normalizePermission()
	if s.BusyEnterBehavior != "steer" {
		s.BusyEnterBehavior = "queue"
	}
	s.Selected.Provider = strings.TrimSpace(s.Selected.Provider)
	s.Selected.Model = strings.TrimSpace(s.Selected.Model)
	s.Selected.Effort = strings.TrimSpace(s.Selected.Effort)
	// 「有模型没提供商」是半截选择（provider 是 thread 级必填项）：整份当没选过，
	// 新对话按 codex 默认起——别留一个会发出空 provider 的悬空状态。
	if s.Selected.Provider == "" || s.Selected.Model == "" {
		s.Selected = Selection{}
	}
	if !ValidTCPPort(s.TCPPort) {
		s.TCPPort = DefaultTCPPort
	}
	if s.LoginTTLHours == 0 {
		s.LoginTTLHours = DefaultLoginTTLHours
	}
	if !ValidLoginTTLHours(s.LoginTTLHours) {
		s.LoginTTLHours = DefaultLoginTTLHours
	}
	// 「开启但没有密码摘要」是坏配置：回落到关闭，别留一个免密的端口入口。
	if s.TCPPasswordHash == "" || s.TCPPasswordSalt == "" {
		s.TCPEnabled = false
	}
}

// normalizePermission 把权限默认档收敛成「key + 三维镜像」的一致状态。
//
// 迁移规则（读旧配置时走这里）：
//   - 有合法 key → 按 key 重算三维（key 是权威）；
//   - 没有 key 但有旧的两维（defaultSandbox / defaultApprovalPolicy）→ 按两维反推 key，
//     反推不出（例如 untrusted 这种已退役的审批策略）回落默认档；
//   - 都没有 → 默认档。
//
// 三维字段（defaultSandbox / defaultApprovalPolicy）只是 key 的镜像：前端设置页读它们
// 没意义，但旧配置里可能还有，留着会让「key 与三维不一致」的状态流出去。
func (s *Settings) normalizePermission() {
	preset := LookupPermissionPreset(s.DefaultPermissionPreset)
	if preset == nil {
		if key := PresetOfKnobs(s.DefaultSandbox, s.DefaultApprovalPolicy, ""); key != "" {
			preset = LookupPermissionPreset(key)
		}
	}
	if preset == nil {
		preset = LookupPermissionPreset(DefaultPermissionPreset)
	}
	s.DefaultPermissionPreset = preset.Key
	s.DefaultSandbox = preset.Sandbox
	s.DefaultApprovalPolicy = preset.ApprovalPolicy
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
			st.s.Normalize()
			return st, nil
		}
		return nil, err
	}
	if err := json.Unmarshal(b, &st.s); err != nil {
		return nil, err
	}
	st.migrateLegacy(b)
	st.s.Normalize()
	return st, nil
}

// migrateLegacy 把旧版本留下的字段搬进当前形状：
//   - accessPasswordHash/Salt → tcpPasswordHash/Salt（端口访问开关仍是关闭的，
//     旧版本是「设了密码就要求登录」，语义不同，不自动开）；
//   - defaultModel/defaultProvider/defaultEffort → selected（旧的「默认模型」三项
//     就是「新对话用哪一档」，与现在这一份是同一件事）。**provider 为空的不搬**：
//     老界面只让人填模型 id，provider 一直是空的（靠 codex 的 model_provider 兜底），
//     硬塞一个 provider 会把别人的自定义 provider 顶掉——那三项直接丢掉，用户在
//     输入框里选一次就好（那一下会把完整的三项写进 selected）。
func (st *Store) migrateLegacy(raw []byte) {
	var legacy struct {
		Hash            string `json:"accessPasswordHash"`
		Salt            string `json:"accessPasswordSalt"`
		DefaultModel    string `json:"defaultModel"`
		DefaultProvider string `json:"defaultProvider"`
		DefaultEffort   string `json:"defaultEffort"`
	}
	if err := json.Unmarshal(raw, &legacy); err != nil {
		return
	}
	if st.s.TCPPasswordHash == "" && st.s.TCPPasswordSalt == "" {
		if legacy.Hash != "" && legacy.Salt != "" {
			st.s.TCPPasswordHash = legacy.Hash
			st.s.TCPPasswordSalt = legacy.Salt
		}
	}
	model := strings.TrimSpace(legacy.DefaultModel)
	provider := strings.TrimSpace(legacy.DefaultProvider)
	if st.s.Selected == (Selection{}) && model != "" && provider != "" {
		st.s.Selected = Selection{Provider: provider, Model: model, Effort: strings.TrimSpace(legacy.DefaultEffort)}
	}
}

// Get 返回当前配置副本。
func (st *Store) Get() Settings {
	st.mu.RLock()
	defer st.mu.RUnlock()
	return st.s
}

// Public 返回脱敏后的配置视图（不含密码摘要）。
func (st *Store) Public() Public {
	st.mu.RLock()
	defer st.mu.RUnlock()
	return st.s.public()
}

func (s Settings) public() Public {
	return Public{
		CodexBinary:             s.CodexBinary,
		CodexHome:               s.CodexHome,
		DefaultCwd:              s.DefaultCwd,
		Selected:                s.Selected,
		DefaultPermissionPreset: s.DefaultPermissionPreset,
		DefaultSandbox:          s.DefaultSandbox,
		DefaultApprovalPolicy:   s.DefaultApprovalPolicy,
		AllowedRoots:            s.AllowedRoots,
		BusyEnterBehavior:       s.BusyEnterBehavior,
		ProxyURL:                s.ProxyURL,
		SearchBaseURL:           s.SearchBaseURL,
		SearchAPIKeySet:         s.SearchAPIKey != "",
		SearchCount:             s.SearchCount,
		SearchBingMarket:        s.SearchBingMarket,
		NpmMirror:               s.NpmMirrorValue(),
		TCPEnabled:              s.TCPEnabled,
		TCPPort:                 s.TCPPort,
		TCPPasswordSet:          s.TCPPasswordHash != "",
		LoginTTLHours:           s.LoginTTLHours,
		UsageStatsEnabled:       s.UsageStatsEnabled,
	}
}

// Set 覆盖配置并落盘（先收敛非法取值）。
func (st *Store) Set(s Settings) error {
	s.Normalize()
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
	st.s.Normalize()
	return st.saveLocked()
}

// Apply 按 Patch 局部更新配置并落盘，返回脱敏后的新视图。
//
// 校验在这里做（不合法就**不落盘**）：端口越界、登录有效期越界、密码不合规、
// 「开启端口访问但没有密码」一律返回错误。
func (st *Store) Apply(p Patch) (Public, error) {
	st.mu.Lock()
	defer st.mu.Unlock()

	next := st.s
	if p.CodexBinary != nil {
		next.CodexBinary = *p.CodexBinary
	}
	if p.CodexHome != nil {
		next.CodexHome = *p.CodexHome
	}
	if p.DefaultCwd != nil {
		next.DefaultCwd = *p.DefaultCwd
	}
	if p.Selected != nil {
		next.Selected = Selection{
			Provider: strings.TrimSpace(p.Selected.Provider),
			Model:    strings.TrimSpace(p.Selected.Model),
			Effort:   strings.TrimSpace(p.Selected.Effort),
		}
	}
	if p.DefaultPermissionPreset != nil {
		if LookupPermissionPreset(*p.DefaultPermissionPreset) == nil {
			return Public{}, fmt.Errorf("未知权限档位: %q", *p.DefaultPermissionPreset)
		}
		next.DefaultPermissionPreset = *p.DefaultPermissionPreset
	}
	// 旧版两维字段仍然接受（老前端 / 脚本可能还在发）：按两维反推档位，
	// 反推不出就明确报错——不静默把用户的请求改成另一档。
	if p.DefaultSandbox != nil || p.DefaultApprovalPolicy != nil {
		sandbox := next.DefaultSandbox
		if p.DefaultSandbox != nil {
			sandbox = *p.DefaultSandbox
		}
		approval := next.DefaultApprovalPolicy
		if p.DefaultApprovalPolicy != nil {
			approval = *p.DefaultApprovalPolicy
		}
		key := PresetOfKnobs(sandbox, approval, "")
		if key == "" {
			return Public{}, fmt.Errorf("沙箱 %q + 审批 %q 不构成任何一档权限预设", sandbox, approval)
		}
		next.DefaultPermissionPreset = key
	}
	if p.AllowedRoots != nil {
		next.AllowedRoots = *p.AllowedRoots
	}
	if p.BusyEnterBehavior != nil {
		if *p.BusyEnterBehavior != "queue" && *p.BusyEnterBehavior != "steer" {
			return Public{}, fmt.Errorf("busyEnterBehavior 只能是 queue 或 steer")
		}
		next.BusyEnterBehavior = *p.BusyEnterBehavior
	}
	if p.ProxyURL != nil {
		proxy, err := NormalizeProxyURL(*p.ProxyURL)
		if err != nil {
			return Public{}, err
		}
		next.ProxyURL = proxy
	}
	if p.SearchBaseURL != nil {
		base := strings.TrimSpace(*p.SearchBaseURL)
		if base == "" {
			base = DefaultSearchBaseURL
		}
		if err := validateSearchBaseURL(base); err != nil {
			return Public{}, err
		}
		next.SearchBaseURL = strings.TrimRight(base, "/")
	}
	if p.SearchAPIKey != nil {
		if key := strings.TrimSpace(*p.SearchAPIKey); key != "" {
			next.SearchAPIKey = key
		}
	}
	if p.SearchClearKey != nil && *p.SearchClearKey {
		next.SearchAPIKey = ""
	}
	if p.SearchCount != nil {
		if *p.SearchCount < SearchMinCount || *p.SearchCount > SearchMaxCount {
			return Public{}, fmt.Errorf("搜索结果数必须在 %d–%d 之间", SearchMinCount, SearchMaxCount)
		}
		next.SearchCount = *p.SearchCount
	}
	if p.SearchBingMarket != nil {
		m := strings.TrimSpace(*p.SearchBingMarket)
		if !validSearchMarket(m) {
			return Public{}, fmt.Errorf("不支持的搜索地区 %q", m)
		}
		next.SearchBingMarket = m
	}
	if p.NpmMirror != nil {
		mirror, err := NormalizeNpmMirror(*p.NpmMirror)
		if err != nil {
			return Public{}, err
		}
		// 单独存一份指针：空串是**合法取值**（不注入），不能被 nil 的语义吃掉。
		next.NpmMirror = &mirror
	}
	if p.TCPEnabled != nil {
		next.TCPEnabled = *p.TCPEnabled
	}
	if p.TCPPort != nil {
		if !ValidTCPPort(*p.TCPPort) {
			return Public{}, fmt.Errorf("TCP 端口必须在 %d–%d 之间", MinTCPPort, MaxTCPPort)
		}
		next.TCPPort = *p.TCPPort
	}
	if p.TCPPassword != nil && *p.TCPPassword != "" {
		hash, salt, err := authz.HashPassword(*p.TCPPassword)
		if err != nil {
			return Public{}, fmt.Errorf("访问密码不符合要求：%w", err)
		}
		next.TCPPasswordHash = hash
		next.TCPPasswordSalt = salt
	}
	if p.LoginTTLHours != nil {
		if !ValidLoginTTLHours(*p.LoginTTLHours) {
			return Public{}, fmt.Errorf("登录有效期必须在 %d–%d 小时之间", MinLoginTTLHours, MaxLoginTTLHours)
		}
		next.LoginTTLHours = *p.LoginTTLHours
	}
	if p.UsageStatsEnabled != nil {
		next.UsageStatsEnabled = *p.UsageStatsEnabled
	}
	if next.TCPEnabled && next.TCPPasswordHash == "" {
		return Public{}, errors.New("开启端口访问前请先设置访问密码")
	}
	next.Normalize()

	prev := st.s
	st.s = next
	if err := st.saveLocked(); err != nil {
		st.s = prev
		return Public{}, err
	}
	return next.public(), nil
}

// TCPAccess 返回「端口访问是否开启」与访问密码摘要（hash、salt）。
func (st *Store) TCPAccess() (enabled bool, hash, salt string) {
	st.mu.RLock()
	defer st.mu.RUnlock()
	return st.s.TCPEnabled, st.s.TCPPasswordHash, st.s.TCPPasswordSalt
}

// TCPPort 返回设置里要求的端口（非法值回落默认）。
func (st *Store) TCPPort() int {
	st.mu.RLock()
	defer st.mu.RUnlock()
	if !ValidTCPPort(st.s.TCPPort) {
		return DefaultTCPPort
	}
	return st.s.TCPPort
}

// LoginTTL 返回当前登录会话的有效期。
func (st *Store) LoginTTL() time.Duration {
	st.mu.RLock()
	hours := st.s.LoginTTLHours
	st.mu.RUnlock()
	if !ValidLoginTTLHours(hours) {
		hours = DefaultLoginTTLHours
	}
	return time.Duration(hours) * time.Hour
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

func validateSearchBaseURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("搜索基地址必须是 http(s)")
	}
	return nil
}
