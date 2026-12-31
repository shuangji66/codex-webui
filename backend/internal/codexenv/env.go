// Package codexenv 负责给 codex 子进程（app-server、codex login 等）准备运行环境。
//
// 为什么需要它（真机踩坑）：
// 飞牛给应用用户（如 Codex, uid 776）在 /etc/passwd 里写的家目录是 `/home/Codex`，
// 但这个目录在 NAS 上往往**不存在**，父目录 `/home` 归 root 不可写。codex 默认把
// CODEX_HOME 设为 `$HOME/.codex`，启动时在那里建 SQLite 状态库，直接报：
//
//	WARNING: proceeding, even though we could not create PATH aliases: Permission denied
//	Error: failed to initialize sqlite state runtime under /home/Codex/.codex: Permission denied
//
// 导致 app-server 一启动就退出（stdio EOF），表现为「切了版本但重启失败、跑的还是旧版本」。
//
// 解决：解析一个**真实可写**的 CODEX_HOME——优先显式指定，其次默认 $HOME/.codex，
// 都不行就回落到本应用数据目录下的 codex-home（飞牛数据目录一定可写）。
package codexenv

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// ResolveHome 返回可用的 CODEX_HOME。
// explicit：设置里显式配的 CODEX_HOME（空表示未指定）；
// dataDir：本应用数据目录（兜底放它下面）。
func ResolveHome(explicit, dataDir string) string {
	candidates := []string{}
	if strings.TrimSpace(explicit) != "" {
		candidates = append(candidates, expandHome(explicit))
	}
	// 注意：不要用可能已经被污染的 CODEX_HOME 环境变量（比如上次错误指到了不可写路径）而不检查。
	if env := strings.TrimSpace(os.Getenv("CODEX_HOME")); env != "" && env != explicit {
		candidates = append(candidates, env)
	}
	if home := strings.TrimSpace(os.Getenv("HOME")); home != "" {
		candidates = append(candidates, filepath.Join(home, ".codex"))
	}
	candidates = append(candidates, filepath.Join(dataDir, "codex-home"))

	for _, dir := range candidates {
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		if err := ensureWritableDir(dir); err == nil {
			return dir
		}
	}
	// 理论到不了（dataDir 本身必须可写才能起服务），仍给一个绝对路径。
	return filepath.Join(dataDir, "codex-home")
}

func ensureWritableDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".write-probe-*")
	if err != nil {
		return err
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

// ChildEnv 构造传给 codex 子进程的环境变量：
//   - **保留父进程的其余环境**（代理 HTTP(S)_PROXY、LANG、CODEX_API_KEY 等）；
//   - 设置 CODEX_HOME 为可写目录；
//   - 把 codexBinDir（托管 codex 所在的 bin 目录）放到 PATH 最前（让它自己调 rg / 子命令时能找到）；
//   - HOME 指向不存在的目录时改指到 codexHome 的父目录（避免 codex 内部读 ~/.config 失败）。
//
// 注意：这里曾经只输出 CODEX_HOME / PATH / HOME 三项、把父进程环境整个丢掉——
// 结果是 codex 子进程没有 HTTPS_PROXY，设备码登录（auth.openai.com）直接 403。
func ChildEnv(codexHome, codexBin string) []string {
	// 三项覆盖值单独追加，先剔除父进程里的同名项，避免重复。
	out := filterEnv(os.Environ(), "CODEX_HOME", "PATH", "HOME")
	out = append(out, "CODEX_HOME="+codexHome)
	path := os.Getenv("PATH")
	if codexBin != "" {
		path = filepath.Dir(codexBin) + string(os.PathListSeparator) + path
	}
	out = append(out, "PATH="+path)
	home := os.Getenv("HOME")
	if st, err := os.Stat(home); home != "" && err == nil && st.IsDir() {
		out = append(out, "HOME="+home)
	} else {
		out = append(out, "HOME="+filepath.Dir(codexHome))
	}
	return out
}

func filterEnv(env []string, keys ...string) []string {
	skip := make(map[string]bool, len(keys))
	for _, k := range keys {
		skip[k] = true
	}
	out := make([]string, 0, len(env))
	for _, kv := range env {
		idx := strings.IndexByte(kv, '=')
		if idx > 0 && skip[kv[:idx]] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// ValidateHome 检查一个显式配置的 CODEX_HOME 是否可写，供设置页提示用。
func ValidateHome(dir string) error {
	if dir == "" {
		return fmt.Errorf("empty CODEX_HOME")
	}
	return ensureWritableDir(dir)
}

func expandHome(p string) string {
	if strings.HasPrefix(p, "~/") {
		home := os.Getenv("HOME")
		if home != "" {
			return filepath.Join(home, p[2:])
		}
	}
	return p
}
