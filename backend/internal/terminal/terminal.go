// Package terminal 提供右侧栏的内置终端：服务端托管 Linux PTY。
// 前端只做渲染（xterm.js），所有 shell 都在服务端 PTY 里跑。
//
// 终端不随 WebSocket 连接生死：连接只附着到终端；关闭标签页时显式 Close；
// 无人附着且确认空闲超时后由后台清扫回收。
package terminal

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"codexwebui/backend/internal/envpath"
)

// ErrUnsupported 表示当前平台没有实现 PTY。
var ErrUnsupported = errors.New("terminal: 当前平台不支持内置终端")

// DefaultCols / DefaultRows 是前端未上报尺寸时的初始窗口。
const (
	DefaultCols = 80
	DefaultRows = 24
	MaxCols     = 400
	MaxRows     = 200
)

// FindShell 选择内置终端使用的 shell。
//
// 优先级：显式配置 > $SHELL > bash > sh。只接受绝对路径或 PATH 中可找到的
// 可执行文件，避免把请求里的任意字符串交给 exec。
func FindShell(preferred string) (string, error) {
	candidates := make([]string, 0, 8)
	if p := strings.TrimSpace(preferred); p != "" {
		candidates = append(candidates, p)
	}
	candidates = append(candidates, os.Getenv("SHELL"), "bash", "sh", "/bin/bash", "/usr/bin/bash", "/bin/sh", "/usr/bin/sh")
	for _, c := range candidates {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if !strings.ContainsRune(c, filepath.Separator) {
			if p, err := exec.LookPath(c); err == nil {
				return p, nil
			}
			continue
		}
		if st, err := os.Stat(c); err == nil && st.Mode().IsRegular() && st.Mode()&0o111 != 0 {
			return c, nil
		}
	}
	return "", errors.New("terminal: 找不到可用的 shell（尝试 $SHELL / bash / sh）")
}

// clampSize 把前端上报的终端尺寸收进合理范围。
func clampSize(cols, rows uint16) (uint16, uint16) {
	if cols < 2 {
		cols = DefaultCols
	}
	if rows < 1 {
		rows = DefaultRows
	}
	if cols > MaxCols {
		cols = MaxCols
	}
	if rows > MaxRows {
		rows = MaxRows
	}
	return cols, rows
}

// hasAnyLocale 报告环境里是否已经有字符集相关的设置。
func hasAnyLocale(env []string) bool {
	for _, k := range []string{"LC_ALL=", "LC_CTYPE=", "LANG="} {
		for _, kv := range env {
			if strings.HasPrefix(kv, k) && strings.TrimSpace(kv[len(k):]) != "" {
				return true
			}
		}
	}
	return false
}

// shellEnv 复制当前环境，但固定 PWD/TERM/COLORTERM。
//
// 必须给一个 UTF-8 locale：本应用由系统启动器拉起，继承环境里常常一个 LANG/LC_* 都没有，
// 此时 bash 的 `\w`、ls、git 会把非 ASCII 字节转义成 `M-fM-~\M-^X` 一类形态。
func shellEnv(cwd string) []string {
	src := os.Environ()
	out := make([]string, 0, len(src)+4)
	for _, kv := range src {
		switch {
		case strings.HasPrefix(kv, "PWD="), strings.HasPrefix(kv, "OLDPWD="),
			strings.HasPrefix(kv, "TERM="), strings.HasPrefix(kv, "COLORTERM="):
			continue
		}
		out = append(out, kv)
	}
	out = append(out, "PWD="+cwd, "TERM=xterm-256color", "COLORTERM=truecolor")
	if !hasAnyLocale(src) {
		out = append(out, "LC_CTYPE=C.UTF-8")
	}
	// 飞牛启动脚本没 export PATH 时，进程里没有 PATH：bash 自己补的是 shell 变量
	// 且不导出，终端里跑的每条命令都会找不到可执行文件。
	return envpath.Ensure(out)
}
