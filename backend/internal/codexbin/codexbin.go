// Package codexbin 负责 codex CLI 二进制的版本化下载、校验与切换（「设置 → 部署」页）。
//
// 数据布局（参考 claudebin 的思路，按 codex 的平台包结构重做）：
//   - 存放目录：<DataDir>/codex/versions/<version>/
//   - 下载的是 npm 包 `@openai/codex` 的 `<version>-<platform>` 版本（如 0.180.0-linux-x64），
//     不是单独的 `@openai/codex-linux-x64` 包（后者在 npm 上是 404）。
//   - tar 里是 `package/vendor/<target-triple>/...` 完整目录树：
//     bin/codex、bin/codex-code-mode-host、codex-path/rg、codex-resources/bwrap、codex-package.json
//     codex 按相对目录互找这些配套文件，所以必须整棵保留 vendor 目录，不能只抽一个 codex 文件。
//   - 生效版本记录在 `<root>/state.json`，BinPath() 指向 `<root>/<version>/vendor/<target>/bin/codex`。
//
// 重要架构约束（单 app-server 多 thread）：
// codex 二进制是 app-server **进程启动参数**，改它必须重启 app-server 子进程（见 Manager.Restart）。
package codexbin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/netproxy"
)

const (
	SourceNpmmirror = "npmmirror"
	SourceTencent   = "tencent"
	SourceHuawei    = "huawei"
	SourceOfficial  = "official"
)

var Sources = []string{SourceNpmmirror, SourceTencent, SourceHuawei, SourceOfficial}

var defaultRegistries = map[string]string{
	SourceNpmmirror: "https://registry.npmmirror.com",
	SourceTencent:   "https://mirrors.cloud.tencent.com/npm",
	SourceHuawei:    "https://repo.huaweicloud.com/repository/npm",
	SourceOfficial:  "https://registry.npmjs.org",
}

const (
	PhaseDownloading = "downloading"
	PhaseExtracting  = "extracting"
	PhaseVerifying   = "verifying"
	PhaseDone        = "done"
	PhaseError       = "error"
	PhaseCancelled   = "cancelled"
)

var (
	ErrNotInstalled = errors.New("codexbin: 未安装托管的 codex")
	ErrBusy         = errors.New("codexbin: 已有安装任务在进行")
	ErrInstalled    = errors.New("codexbin: 该版本已安装")
	ErrActive       = errors.New("codexbin: 正在使用的版本不能删除")
)

// Version 是一个已安装版本。
type Version struct {
	Version     string    `json:"version"`
	BinPath     string    `json:"path"`
	Size        int64     `json:"size"` // 整个 vendor 目录总字节数
	InstalledAt time.Time `json:"installed_at"`
	InUse       int       `json:"in_use,omitempty"` // 由网关填：当前 app-server 是否正用它
}

type Job struct {
	Version    string    `json:"version"`
	Source     string    `json:"source"`
	Phase      string    `json:"phase"`
	Downloaded int64     `json:"downloaded"`
	Total      int64     `json:"total"`
	Error      string    `json:"error,omitempty"`
	StartedAt  time.Time `json:"started_at"`
	FinishedAt time.Time `json:"finished_at,omitzero"`
}

type Status struct {
	Platform        string    `json:"platform"`
	TargetTriple    string    `json:"targetTriple"`
	Dir             string    `json:"dir"`
	Installed       []Version `json:"installed"`
	Active          string    `json:"active"`
	Source          string    `json:"source"`
	Latest          string    `json:"latest"`
	UpdateAvailable bool      `json:"update_available"`
	Job             *Job      `json:"job"`

	// 当前实际在跑的 codex 信息（由网关填充）。
	CurrentBin    string `json:"currentBin,omitempty"`
	CurrentOrigin string `json:"currentOrigin,omitempty"` // managed / custom / system / path
	RunningVer    string `json:"runningVersion,omitempty"`
	RestartNeeded bool   `json:"restartNeeded,omitempty"`
}

type CheckResult struct {
	Source   string   `json:"source"`
	Latest   string   `json:"latest"`
	Versions []string `json:"versions"`
}

type state struct {
	Active        string    `json:"active"`
	Source        string    `json:"source"`
	Latest        string    `json:"latest,omitempty"`
	LatestChecked time.Time `json:"latest_checked,omitzero"`
}

// Manager 管理版本目录与安装任务（并发安全）。
type Manager struct {
	root       string
	statePath  string
	platform   string // npm 平台后缀，如 linux-x64
	triple     string // vendor 下的目标三元组目录名，如 x86_64-unknown-linux-musl
	client     *http.Client
	registries map[string]string

	writeMu sync.Mutex
	mu      sync.Mutex
	st      state
	job     *Job
	cancel  context.CancelFunc
	avail   []string
	availAt time.Time
}

// proxySource 返回设置里的代理地址（空 = 直连）。
// 装配层启动时注册一次；nil 时按直连处理（单测默认）。
var proxySource func() string

// SetProxySource 注册代理来源（装配层在启动时调用一次）。
func SetProxySource(fn func() string) { proxySource = fn }

// proxyForRequest 是 http.Transport.Proxy 的回调：每次请求现读设置里的代理。
func proxyForRequest(req *http.Request) (*url.URL, error) {
	if proxySource == nil {
		return nil, nil
	}
	return netproxy.DynamicFunc(proxySource)(req)
}

// Open 打开（或初始化）托管版本目录。dir 是 versions 根目录。
func Open(dir string) (*Manager, error) {
	plat, triple := platformInfo()
	m := &Manager{
		root:      dir,
		statePath: filepath.Join(dir, "state.json"),
		platform:  plat,
		triple:    triple,
		registries: map[string]string{
			SourceNpmmirror: defaultRegistries[SourceNpmmirror],
			SourceTencent:   defaultRegistries[SourceTencent],
			SourceHuawei:    defaultRegistries[SourceHuawei],
			SourceOfficial:  defaultRegistries[SourceOfficial],
		},
		client: &http.Client{Transport: &http.Transport{
			DialContext:           (&net.Dialer{Timeout: 15 * time.Second}).DialContext,
			TLSHandshakeTimeout:   15 * time.Second,
			ResponseHeaderTimeout: 60 * time.Second,
			IdleConnTimeout:       90 * time.Second,
			// 面板自己的请求也走「设置 → 加速」的代理（逐次现读，改了立刻生效）。
			Proxy: proxyForRequest,
		}},
	}
	if err := os.MkdirAll(m.root, 0o755); err != nil {
		return nil, fmt.Errorf("codexbin: 创建版本目录失败: %w", err)
	}
	m.load()
	installed := m.Installed()
	if m.st.Active != "" && !hasVersion(installed, m.st.Active) {
		m.st.Active = ""
	}
	if m.st.Active == "" && len(installed) > 0 {
		m.st.Active = installed[0].Version
	}
	_ = m.persist()
	return m, nil
}

func (m *Manager) load() {
	st := state{Source: SourceNpmmirror}
	if b, err := os.ReadFile(m.statePath); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if !validSource(st.Source) {
		st.Source = SourceNpmmirror
	}
	m.st = st
}

func (m *Manager) persist() error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	m.mu.Lock()
	st := m.st
	m.mu.Unlock()
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := m.statePath + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, m.statePath)
}

// Platform 返回平台后缀（如 linux-x64）。
func (m *Manager) Platform() string { return m.platform }

// BinPath 返回当前生效的托管二进制路径；未安装返回 ErrNotInstalled。
func (m *Manager) BinPath() (string, error) {
	m.mu.Lock()
	active := m.st.Active
	m.mu.Unlock()
	if active == "" {
		return "", ErrNotInstalled
	}
	p := m.binaryInDir(active)
	st, err := os.Stat(p)
	if err != nil || st.IsDir() || st.Mode()&0o111 == 0 {
		return "", ErrNotInstalled
	}
	return p, nil
}

func (m *Manager) binaryInDir(version string) string {
	return filepath.Join(m.root, version, "vendor", m.triple, "bin", "codex")
}

// Active 返回生效版本号。
func (m *Manager) Active() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.st.Active
}

// Installed 按版本号倒序列出已安装版本。
func (m *Manager) Installed() []Version {
	entries, err := os.ReadDir(m.root)
	if err != nil {
		return []Version{}
	}
	out := make([]Version, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() || !validVersion(e.Name()) {
			continue
		}
		bin := m.binaryInDir(e.Name())
		if st, err := os.Stat(bin); err != nil || st.IsDir() {
			continue
		}
		v := Version{
			Version: e.Name(),
			BinPath: bin,
			Size:    dirSize(filepath.Join(m.root, e.Name())),
		}
		if info, err := e.Info(); err == nil {
			v.InstalledAt = info.ModTime()
		}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return Compare(out[i].Version, out[j].Version) > 0 })
	return out
}

func (m *Manager) Status() Status {
	installed := m.Installed()
	m.mu.Lock()
	active, source, latest := m.st.Active, m.st.Source, m.st.Latest
	job := cloneJob(m.job)
	m.mu.Unlock()
	if active != "" && !hasVersion(installed, active) {
		active = ""
	}
	return Status{
		Platform:        m.platform,
		TargetTriple:    m.triple,
		Dir:             m.root,
		Installed:       installed,
		Active:          active,
		Source:          source,
		Latest:          latest,
		UpdateAvailable: active != "" && latest != "" && Compare(latest, active) > 0,
		Job:             job,
	}
}

func (m *Manager) SetActive(version string) error {
	version = trimVersion(version)
	if !hasVersion(m.Installed(), version) {
		return fmt.Errorf("codexbin: 版本 %s 未安装", version)
	}
	m.mu.Lock()
	m.st.Active = version
	m.mu.Unlock()
	return m.persist()
}

func (m *Manager) SetSource(source string) error {
	if !validSource(source) {
		return fmt.Errorf("codexbin: 未知的下载源 %q", source)
	}
	m.mu.Lock()
	m.st.Source = source
	m.avail = nil
	m.availAt = time.Time{}
	m.mu.Unlock()
	return m.persist()
}

func (m *Manager) Delete(version string) error {
	version = trimVersion(version)
	if !validVersion(version) || !hasVersion(m.Installed(), version) {
		return fmt.Errorf("codexbin: 版本 %s 未安装", version)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.st.Active == version {
		return ErrActive
	}
	return os.RemoveAll(filepath.Join(m.root, version))
}

// StartInstall 后台启动安装任务（同刻只允许一个）。
func (m *Manager) StartInstall(version, source string) error {
	version = trimVersion(version)
	if !validVersion(version) {
		return fmt.Errorf("codexbin: 非法的版本号 %q", version)
	}
	m.mu.Lock()
	if source == "" {
		source = m.st.Source
	}
	if m.platform == "" || m.triple == "" {
		m.mu.Unlock()
		return errors.New("codexbin: 当前系统/架构暂不支持自动部署（支持 linux amd64/arm64）")
	}
	if !validSource(source) {
		m.mu.Unlock()
		return fmt.Errorf("codexbin: 未知的下载源 %q", source)
	}
	if hasVersion(m.Installed(), version) {
		m.mu.Unlock()
		return ErrInstalled
	}
	if m.job != nil && !isFinal(m.job.Phase) {
		m.mu.Unlock()
		return ErrBusy
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.job = &Job{Version: version, Source: source, Phase: PhaseDownloading, StartedAt: time.Now()}
	m.mu.Unlock()

	go m.run(ctx, version, source)
	return nil
}

func (m *Manager) run(ctx context.Context, version, source string) {
	m.mu.Lock()
	prevActive := m.st.Active
	m.mu.Unlock()

	err := m.install(ctx, version, source)

	m.mu.Lock()
	if m.job == nil {
		m.job = &Job{Version: version, Source: source}
	}
	m.job.FinishedAt = time.Now()
	m.cancel = nil
	switch {
	case err == nil:
		m.job.Phase = PhaseDone
		m.job.Downloaded = m.job.Total
		if prevActive == "" {
			m.st.Active = version
		}
	case errors.Is(err, context.Canceled):
		m.job.Phase = PhaseCancelled
		m.job.Error = "已取消"
	default:
		m.job.Phase = PhaseError
		m.job.Error = err.Error()
	}
	m.mu.Unlock()

	if err == nil {
		_ = m.persist()
	}
}

func (m *Manager) CancelInstall() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.job == nil || isFinal(m.job.Phase) || m.cancel == nil {
		return nil
	}
	m.cancel()
	return nil
}

func (m *Manager) ClearJob() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.job != nil && !isFinal(m.job.Phase) {
		return ErrBusy
	}
	m.job = nil
	return nil
}

func (m *Manager) Check(ctx context.Context) (CheckResult, error) {
	m.mu.Lock()
	source := m.st.Source
	cached := append([]string(nil), m.avail...)
	at := m.availAt
	m.mu.Unlock()

	if len(cached) > 0 && time.Since(at) < 5*time.Minute {
		return CheckResult{Source: source, Latest: cached[0], Versions: cached}, nil
	}
	reg := strings.TrimRight(m.registries[source], "/")
	var pk struct {
		DistTags map[string]string          `json:"dist-tags"`
		Versions map[string]json.RawMessage `json:"versions"`
	}
	if err := m.getJSON(ctx, reg+"/@openai%2fcodex", &pk); err != nil {
		return CheckResult{}, err
	}
	// 只要带 -<platform> 后缀的稳定版本（如 0.180.0-linux-x64），滤掉 alpha/beta 平台预发布。
	suffix := "-" + m.platform
	all := make([]string, 0, len(pk.Versions))
	for v := range pk.Versions {
		base, ok := strings.CutSuffix(v, suffix)
		if !ok || !validVersion(base) {
			continue
		}
		all = append(all, base)
	}
	if len(all) == 0 {
		return CheckResult{}, errors.New("codexbin: registry 没有返回该平台可用版本")
	}
	sort.Slice(all, func(i, j int) bool { return Compare(all[i], all[j]) > 0 })
	latest := pk.DistTags["latest"]
	if latest == "" {
		latest = all[0]
	}
	all = append([]string{latest}, removeString(all, latest)...)
	if len(all) > 40 {
		all = all[:40]
	}
	m.mu.Lock()
	m.avail = all
	m.availAt = time.Now()
	m.st.Latest = latest
	m.st.LatestChecked = time.Now()
	m.mu.Unlock()
	_ = m.persist()
	return CheckResult{Source: source, Latest: latest, Versions: all}, nil
}

func (m *Manager) setPhase(p string) {
	m.mu.Lock()
	if m.job != nil {
		m.job.Phase = p
	}
	m.mu.Unlock()
}

func (m *Manager) addProgress(n int64, total int64) {
	m.mu.Lock()
	if m.job != nil {
		m.job.Downloaded += n
		if total > 0 {
			m.job.Total = total
		}
	}
	m.mu.Unlock()
}

func (m *Manager) getJSON(ctx context.Context, url string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.npm.install-v1+json")
	resp, err := m.client.Do(req)
	if err != nil {
		return fmt.Errorf("codexbin: 请求 %s 失败: %w", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("codexbin: %s 返回 HTTP %d", url, resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 32<<20)).Decode(dst)
}

// platformInfo 返回 (npm 后缀, vendor 目标三元组目录名)。
// codex 的 linux 平台包统一打包 musl 目标（如 x86_64-unknown-linux-musl），
// 包名后缀仍是 linux-x64（不带 -musl，见 npm dist-tags）。
func platformInfo() (string, string) {
	switch runtime.GOARCH {
	case "amd64":
		return "linux-x64", "x86_64-unknown-linux-musl"
	case "arm64":
		return "linux-arm64", "aarch64-unknown-linux-musl"
	}
	return "", ""
}

// ---- helpers ----

func validSource(s string) bool {
	for _, v := range Sources {
		if v == s {
			return true
		}
	}
	return false
}

func trimVersion(v string) string {
	v = strings.TrimSpace(v)
	if len(v) > 1 && v[0] == 'v' {
		return v[1:]
	}
	return v
}

func validVersion(v string) bool {
	// 只要 x.y.z（可选 -预发布，但正式部署列表只放正式版）。
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return false
	}
	for _, p := range parts {
		if _, err := strconv.Atoi(p); err != nil {
			return false
		}
	}
	return true
}

func Compare(a, b string) int {
	pa := strings.SplitN(a, ".", 3)
	pb := strings.SplitN(b, ".", 3)
	for i := 0; i < 3 && i < len(pa) && i < len(pb); i++ {
		na, _ := strconv.Atoi(pa[i])
		nb, _ := strconv.Atoi(pb[i])
		if na != nb {
			if na > nb {
				return 1
			}
			return -1
		}
	}
	return strings.Compare(a, b)
}

func hasVersion(list []Version, v string) bool {
	for _, item := range list {
		if item.Version == v {
			return true
		}
	}
	return false
}

func isFinal(phase string) bool {
	return phase == PhaseDone || phase == PhaseError || phase == PhaseCancelled
}

func cloneJob(j *Job) *Job {
	if j == nil {
		return nil
	}
	c := *j
	return &c
}

func removeString(list []string, want string) []string {
	out := make([]string, 0, len(list))
	for _, v := range list {
		if v != want {
			out = append(out, v)
		}
	}
	return out
}

func dirSize(dir string) int64 {
	var total int64
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}
