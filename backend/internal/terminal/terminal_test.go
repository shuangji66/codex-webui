package terminal

import (
	"strings"
	"testing"

	"codexwebui/backend/internal/envpath"
)

// 回归：飞牛启动脚本没 export PATH，进程环境里没有 PATH。
// shellEnv 必须把 PATH 补上，否则内置终端里跑的每条命令都找不到可执行文件。
func TestShellEnvEnsuresPathWhenMissing(t *testing.T) {
	t.Setenv("PATH", "")
	env := shellEnv("/tmp")
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "PATH="+envpath.Default) {
		t.Fatalf("缺 PATH 时应补默认值: %s", joined)
	}
}

// 已有非空 PATH 时不该被覆盖。
func TestShellEnvKeepsExistingPath(t *testing.T) {
	t.Setenv("PATH", "/custom/bin")
	env := shellEnv("/tmp")
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "PATH=/custom/bin") {
		t.Fatalf("已有的 PATH 被改掉了: %s", joined)
	}
	if strings.Contains(joined, envpath.Default) {
		t.Fatalf("不该追加默认 PATH: %s", joined)
	}
}
