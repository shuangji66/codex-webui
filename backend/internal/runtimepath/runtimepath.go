// Package runtimepath 把「设置 → 运行时」里托管的可执行文件暴露成一个**稳定目录**。
//
// ## 为什么需要它
//
// 托管运行时的目录带版本号（`runtime/node/24.24.0/bin`、`python/office-venv/bin`、
// `clitool/gh/versions/2.108.0/bin`），而 PATH 是 codex app-server 子进程的**启动
// 环境**：进程起来之后不会热更新。直接把带版本号的目录拼进 PATH 的话，用户在运行时
// 页装完 node，模型在 shell 里敲 `node` 仍然找不到，必须重启 app-server（会打断正在
// 跑的会话）才生效。
//
// 所以 PATH 里只放一个**不变的**目录（`<dataDir>/runtime/bin`），里面的每个命令名
// 都是一条指向当前生效版本的符号链接。装完 / 删掉 / 升级运行时之后重刷一遍软链即可
// 立即生效——exec 在解析命令时才读软链，不需要重启任何进程。
//
// ## 边界
//
//   - 只软链「真实存在的可执行文件」，绝不把整个目录塞进 PATH（那会把同目录的
//     随机文件也暴露成命令）；
//   - **先到先得**：按调用方给的目录顺序扫描，同名命令以先出现的为准（托管 node /
//     Python venv 排在可选 CLI 前面，第三方命令绝不顶掉托管底座）；
//   - 已被别的运行时占用的名字不会被覆盖；已失效的软链（目标被删）会被清掉。
//
// ## Python 的 venv 命令**不能**走软链
//
// CPython 是靠 `sys.executable`（= argv[0] 解析后的路径）向上找 `pyvenv.cfg` 来判定
// 自己是不是在 venv 里的。经一条指向 venv 解释器的软链启动时，`sys.executable`
// 是那条软链的路径（在 `<runtime>/bin/python3`），向上找不到 `pyvenv.cfg`，于是
// 退回**基础解释器**：`import docx` 报 ModuleNotFoundError（实测）。
//
// 所以 Python 不放进稳定 bin 目录，而是**把 venv 的 bin 目录本身**放进 PATH：
// 它虽然带版本，但 venv 路径 `python/office-venv` 是固定的，升级 Python 只是
// 换掉 venv 里的符号链接（runtimebin.retargetVenv），PATH 里的目录不必变。
package runtimepath

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Sync 重建 binDir，使它对 dirs 里每个可执行文件都有一条以命令名为名的软链。
//
// dirs 按优先级排列（先出现的优先）；返回本次写入的命令名（排序后）。
// binDir 不存在时会被创建。
func Sync(binDir string, dirs []string) ([]string, error) {
	if strings.TrimSpace(binDir) == "" {
		return nil, fmt.Errorf("runtimepath: bin 目录为空")
	}
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return nil, fmt.Errorf("runtimepath: 创建 bin 目录: %w", err)
	}

	want := map[string]string{} // 命令名 → 目标绝对路径
	for _, dir := range dirs {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			continue
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue // 没装 / 目录不在：不是错误
		}
		for _, e := range entries {
			name := e.Name()
			if name == "" || strings.HasPrefix(name, ".") || strings.ContainsAny(name, `/\`) {
				continue
			}
			if _, taken := want[name]; taken {
				continue // 先到先得
			}
			abs := filepath.Join(dir, name)
			if !isExecutable(abs) {
				continue
			}
			want[name] = abs
		}
	}

	// 清掉 binDir 里不再需要 / 已失效的条目。
	existing, err := os.ReadDir(binDir)
	if err != nil {
		return nil, fmt.Errorf("runtimepath: 读取 bin 目录: %w", err)
	}
	for _, e := range existing {
		name := e.Name()
		if target, ok := want[name]; ok && sameLink(filepath.Join(binDir, name), target) {
			continue
		}
		_ = os.Remove(filepath.Join(binDir, name))
	}

	names := make([]string, 0, len(want))
	for name, target := range want {
		if err := relink(filepath.Join(binDir, name), target); err != nil {
			return names, err
		}
		names = append(names, name)
	}
	sort.Strings(names)
	return names, nil
}

// isExecutable 报告 p 是否存在、不是目录、且带可执行位。
// os.Stat 跟随软链（托管 node 的 bin/npm 本身就是指向 npm-cli.js 的软链）。
func isExecutable(p string) bool {
	st, err := os.Stat(p)
	if err != nil || st.IsDir() {
		return false
	}
	return st.Mode()&0o111 != 0
}

// sameLink 报告 link 是否已经是一条指向 target 的软链。
func sameLink(link, target string) bool {
	cur, err := os.Readlink(link)
	return err == nil && cur == target
}

// relink 让 link 指向 target（覆盖旧的软链 / 普通文件）。
func relink(link, target string) error {
	_ = os.Remove(link)
	if err := os.Symlink(target, link); err != nil {
		return fmt.Errorf("runtimepath: 建立软链 %s → %s: %w", link, target, err)
	}
	return nil
}
