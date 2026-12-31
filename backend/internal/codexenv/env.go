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

	"codexwebui/backend/internal/envpath"
	"codexwebui/backend/internal/netproxy"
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
//   - **保留父进程的其余环境**（LANG、CODEX_API_KEY 等；代理除外，见最后一条）；
//   - 设置 CODEX_HOME 为可写目录；
//   - 把 codexBinDir（托管 codex 所在的 bin 目录）放到 PATH 最前（让它自己调 rg / 子命令时能找到）；
//   - HOME 指向不存在的目录时改指到 codexHome 的父目录（避免 codex 内部读 ~/.config 失败）；
//   - **剔除继承来的代理变量**（`HTTPS_PROXY` 之类）：代理一律由「设置 → 加速」决定，
//     空 = 直连，不能悄悄继承宿主机代理；需要代理时调用方用 WithProxy 追加。
//
// 注意：这里曾经只输出 CODEX_HOME / PATH / HOME 三项、把父进程环境整个丢掉——
// 结果是 codex 子进程没有 LANG / CODEX_API_KEY 等变量（设备码登录也踩过 403）。
// 现在保留父进程环境，只覆盖那三项并剔掉代理（见上）。
func ChildEnv(codexHome, codexBin string) []string {
	// 三项覆盖值单独追加，先剔除父进程里的同名项，避免重复。
	out := filterEnv(os.Environ(), "CODEX_HOME", "PATH", "HOME")
	out = append(out, "CODEX_HOME="+codexHome)
	// PATH 用 envpath.Effective() 而不是裸 os.Getenv：飞牛启动脚本没 export PATH，
	// 父进程 PATH 为空时直接拼出来会是 "/opt/codex/bin:"，/usr/bin 整个丢掉，
	// 子进程里 codex 的 shell 工具连 git / rg 都找不到。
	path := envpath.Effective()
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
	return netproxy.StripEnv(out)
}

// WithProxy 把代理（与 npm 镜像源）环境变量追加到子进程环境。
//
// 代理与 npm 镜像都是**进程启动参数**：改设置后要重启子进程才生效
// （codex app-server 重启、git 每次现起不受影响）。
// proxy 为空表示直连（一个变量都不写）；mirror 为空表示不注入（跟随 npm 自己的配置）。
//
// 大小写两套都写：codex 实测大小写都读，而它 shell 工具里跑的 git / curl / npm
// 读的变量名不完全一致。
func WithProxy(env []string, proxy, mirror string) []string {
	out := netproxy.StripEnv(env)
	out = append(out, netproxy.Env(proxy)...)
	if strings.TrimSpace(proxy) != "" {
		// Node 内置 fetch 默认不读 *_PROXY，要显式打开（codex 的 shell 工具里跑
		// node 脚本时同样受益）。
		out = append(out, "NODE_USE_ENV_PROXY=1")
	}
	// npm 镜像源：注入 `npm_config_registry`（npm 认的环境变量名，大小写不敏感，
	// pnpm 与老版 yarn 也读它）。空串一个变量都不写：那是用户显式选了「跟随 npm
	// 自己的配置」，这时不该把继承来的同名变量也剔掉——宿主机上配的私有 registry
	// 正是他要的那一个。
	if m := strings.TrimSpace(mirror); m != "" {
		out = append(out, "npm_config_registry="+m, "NPM_CONFIG_REGISTRY="+m)
	}
	return out
}

// PrependPath 把 dirs 按顺序插到 env 里 PATH 的最前面（已存在的同名目录不重复加）。
//
// 用于把「设置 → 运行时」里托管的运行时（Node.js、Python venv、可选 CLI）放进
// codex 子进程的 PATH：模型在 shell 工具里敲 `node` / `python3` 时要解析到托管
// 那份，而不是系统 PATH 里版本不可控的那份（Debian 12 的 python3 还是
// EXTERNALLY-MANAGED，pip 装不了东西）。
//
// **顺序有意义**：托管目录必须排在系统目录前面。目录列表为空时原样返回。
// 每次拉起 app-server 现算（装配层把它接进 EnvProvider）：设置页装完运行时后
// 重启 app-server 即可生效。
func PrependPath(env []string, dirs ...string) []string {
	var want []string
	seen := map[string]bool{}
	for _, d := range dirs {
		d = strings.TrimSpace(d)
		if d == "" || seen[d] {
			continue
		}
		seen[d] = true
		want = append(want, d)
	}
	if len(want) == 0 {
		return env
	}
	out := make([]string, 0, len(env))
	found := false
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") && !found {
			found = true
			cur := kv[len("PATH="):]
			parts := make([]string, 0, len(want)+1)
			parts = append(parts, want...)
			// 原有条目里已经在前面出现过的不再重复。
			for _, p := range strings.Split(cur, string(os.PathListSeparator)) {
				if p == "" || seen[p] {
					continue
				}
				seen[p] = true
				parts = append(parts, p)
			}
			out = append(out, "PATH="+strings.Join(parts, string(os.PathListSeparator)))
			continue
		}
		out = append(out, kv)
	}
	if !found {
		out = append(out, "PATH="+strings.Join(want, string(os.PathListSeparator)))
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
