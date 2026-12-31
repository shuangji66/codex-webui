package codexenv

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveHomeFallsBackWhenDefaultHomeUnwritable(t *testing.T) {
	dataDir := t.TempDir()
	// 构造一个不可写的 HOME（不存在且父目录只读，或模拟不可写）。
	// 当前测试用户不是 root 时 chmod 0555 会拦截 mkdir；稳妥起见用一个存在于只读目录下的路径。
	roParent := t.TempDir()
	_ = os.Chmod(roParent, 0o555)
	defer os.Chmod(roParent, 0o755)
	t.Setenv("HOME", filepath.Join(roParent, "no-home"))
	t.Setenv("CODEX_HOME", "")

	got := ResolveHome("", dataDir)
	if got != filepath.Join(dataDir, "codex-home") {
		t.Fatalf("默认 HOME 不可写时应回落到数据目录下，实际: %s", got)
	}
	if err := ValidateHome(got); err != nil {
		t.Fatalf("解析出的 CODEX_HOME 必须可写: %v", err)
	}
}

func TestResolveHomePrefersExplicitWritable(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CODEX_HOME", "")
	got := ResolveHome(dir, t.TempDir())
	if got != dir {
		t.Fatalf("显式指定的可写目录应优先: got=%s want=%s", got, dir)
	}
}

func TestChildEnvSetsCodexHomeAndPrependsPath(t *testing.T) {
	t.Setenv("CODEX_HOME", "/old/home")
	t.Setenv("PATH", "/usr/bin:/bin")
	env := ChildEnv("/writable/codex-home", "/opt/codex/0.180.0/bin/codex")
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "CODEX_HOME=/writable/codex-home\n") {
		t.Fatalf("CODEX_HOME 未写入: %s", joined)
	}
	if strings.Contains(joined, "CODEX_HOME=/old/home") {
		t.Fatalf("旧的 CODEX_HOME 未剔除: %s", joined)
	}
	if !strings.Contains(joined, "PATH=/opt/codex/0.180.0/bin:/usr/bin:/bin") {
		t.Fatalf("codex bin 目录未放到 PATH 最前: %s", joined)
	}
}
