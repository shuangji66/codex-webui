package codexenv

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/envpath"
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

// 回归：ChildEnv 曾把父进程环境整个丢掉（只剩 CODEX_HOME / PATH / HOME 三项），
// 导致 codex 子进程拿不到 CODEX_API_KEY / LANG 等变量。
// 注意代理变量**不继承**：它由「设置 → 加速」统一决定（见 TestChildEnvStripsInheritedProxy）。
func TestChildEnvKeepsParentEnv(t *testing.T) {
	t.Setenv("LANG", "zh_CN.UTF-8")
	t.Setenv("CODEX_API_KEY", "keep-me")
	env := ChildEnv("/writable/codex-home", "/opt/codex/0.180.0/bin/codex")
	joined := strings.Join(env, "\n")
	for _, want := range []string{"LANG=zh_CN.UTF-8", "CODEX_API_KEY=keep-me"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("父进程环境变量 %s 丢了: %s", want, joined)
		}
	}
	// 同名变量不能出现两次（否则子进程取值取决于顺序）。
	for _, key := range []string{"CODEX_HOME=", "PATH=", "HOME="} {
		n := 0
		for _, kv := range env {
			if strings.HasPrefix(kv, key) {
				n++
			}
		}
		if n > 1 {
			t.Fatalf("%s 出现了 %d 次: %s", key, n, joined)
		}
	}
}

func TestWithProxyInjectsAndStrips(t *testing.T) {
	base := []string{"PATH=/usr/bin", "HTTPS_PROXY=http://inherited:3128", "NODE_USE_ENV_PROXY=1"}
	out := WithProxy(base, "http://127.0.0.1:7890", "https://registry.npmmirror.com")
	joined := strings.Join(out, "\n")
	if strings.Contains(joined, "http://inherited:3128") {
		t.Fatalf("继承的代理应被剔除: %s", joined)
	}
	for _, want := range []string{
		"HTTPS_PROXY=http://127.0.0.1:7890",
		"https_proxy=http://127.0.0.1:7890",
		"NO_PROXY=localhost,127.0.0.1,::1",
		"NODE_USE_ENV_PROXY=1",
		"npm_config_registry=https://registry.npmmirror.com",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("缺 %s: %s", want, joined)
		}
	}
	// 空代理 = 直连：一个代理变量都不写。
	out = WithProxy(base, "", "")
	joined = strings.Join(out, "\n")
	if strings.Contains(joined, "HTTPS_PROXY=") || strings.Contains(joined, "NODE_USE_ENV_PROXY=") {
		t.Fatalf("直连时不该注入代理变量: %s", joined)
	}
	if strings.Contains(joined, "npm_config_registry=") {
		t.Fatalf("不注入镜像时不该写 npm_config_registry: %s", joined)
	}
}

func TestChildEnvStripsInheritedProxy(t *testing.T) {
	t.Setenv("HTTPS_PROXY", "http://inherited:3128")
	env := ChildEnv("/writable/codex-home", "/opt/codex/bin/codex")
	if strings.Contains(strings.Join(env, "\n"), "http://inherited:3128") {
		t.Fatalf("ChildEnv 不该继承宿主机代理: %v", env)
	}
}

// 回归：飞牛启动脚本没 export PATH，父进程 PATH 为空。曾经直接用 os.Getenv("PATH")
// 拼接，结果 PATH 变成 "/opt/codex/bin:"——/usr/bin 整个丢了，codex 的 shell 工具
// 连 git / rg 都找不到。
func TestChildEnvFallsBackToDefaultPathWhenParentPathEmpty(t *testing.T) {
	t.Setenv("PATH", "")
	env := ChildEnv("/writable/codex-home", "/opt/codex/bin/codex")
	joined := strings.Join(env, "\n")
	if !strings.Contains(joined, "PATH=/opt/codex/bin:"+envpath.Default+"\n") {
		t.Fatalf("父进程 PATH 为空时应回落到默认 PATH，得到: %s", joined)
	}
}

// PrependPath 把托管运行时目录插到 PATH 最前，且重复调用不会越拼越长。
func TestPrependPathPrependsAndDedupes(t *testing.T) {
	base := []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	got := PrependPath(base, "/data/runtime/node/24.24.0/bin", "/data/runtime/python/office-venv/bin")
	var path string
	for _, kv := range got {
		if strings.HasPrefix(kv, "PATH=") {
			path = kv
		}
	}
	want := "PATH=/data/runtime/node/24.24.0/bin:/data/runtime/python/office-venv/bin:/usr/bin:/bin"
	if path != want {
		t.Fatalf("PATH 不对:\n got=%s\nwant=%s", path, want)
	}
	// 其余变量原样保留。
	if !strings.Contains(strings.Join(got, "\n"), "LANG=C.UTF-8") {
		t.Fatalf("其余环境变量丢了: %v", got)
	}
	// 重复注入不增长。
	again := PrependPath(got, "/data/runtime/node/24.24.0/bin")
	var p2 string
	for _, kv := range again {
		if strings.HasPrefix(kv, "PATH=") {
			p2 = kv
		}
	}
	if p2 != want {
		t.Fatalf("重复注入改变了 PATH: %s", p2)
	}
}

// 没有目录时不改动环境；env 里没有 PATH 时补一条。
func TestPrependPathNoDirsAndMissingPath(t *testing.T) {
	base := []string{"LANG=C.UTF-8"}
	if got := PrependPath(base); len(got) != 1 || got[0] != "LANG=C.UTF-8" {
		t.Fatalf("无目录时不该改动: %v", got)
	}
	got := PrependPath(base, "/opt/rt/bin")
	if !strings.Contains(strings.Join(got, "\n"), "PATH=/opt/rt/bin") {
		t.Fatalf("缺 PATH 时应补一条: %v", got)
	}
}
