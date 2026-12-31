// Package envpath 保证「查可执行文件」不依赖启动器有没有给 PATH。
//
// 踩过的坑：飞牛（fnOS）的 fpk 启动脚本 `cmd/main` 没有 `export PATH`，而启动器
// 又是用空环境 exec 的——bash 会自己补一个默认 PATH（shell 变量），但**不导出**，
// 于是 `codex-webui` 进程里根本没有 PATH 变量。
// Go 的 exec.LookPath 对空 PATH 直接失败（不会回落到 /bin:/usr/bin），
// 表现为 Git 面板报 `exec: "git": executable file not found in $PATH`、
// 内置终端找不到 bash/sh——而 codex 会话不受影响（它用托管版本的绝对路径启动）。
//
// 注意：只给子进程的 `cmd.Env` 补 PATH 是**没用**的——exec.Command 在解析
// 可执行文件路径时读的是**本进程**的 PATH（见 gitctl 曾经无效的 ensurePath）。
// 所以装配层必须先在进程环境里补一个默认 PATH（Apply）。
package envpath

import (
	"os"
	"strings"
)

// Default 是 Linux 上最常见的可执行文件目录。
const Default = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// Effective 返回当前进程应该使用的 PATH：环境里非空就用它，否则回落到 Default。
func Effective() string {
	if p := strings.TrimSpace(os.Getenv("PATH")); p != "" {
		return p
	}
	return Default
}

// Apply 在进程 PATH 为空时补上 Default，返回是否打过补丁。
//
// 补的是**本进程**的环境：之后所有 exec.LookPath 与子进程继承都会正常。
// 它是一次无条件的兜底，不是异常——调用方不必检测结果，也不该打日志。
func Apply() bool {
	if strings.TrimSpace(os.Getenv("PATH")) != "" {
		return false
	}
	_ = os.Setenv("PATH", Default)
	return true
}

// Ensure 保证给定的环境切片里有非空 PATH（给子进程用）。
func Ensure(env []string) []string {
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") && strings.TrimSpace(kv[len("PATH="):]) != "" {
			return env
		}
	}
	return append(env, "PATH="+Effective())
}
