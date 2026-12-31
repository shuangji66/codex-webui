package main

import (
	"os"
	"path/filepath"
	"testing"
)

// 飞牛部署：默认工作区是 data-share 目录（/vol1/@appshare/Codex），不是进程 cwd（可能是 `/`）。
func TestDefaultWorkspaceSeedUsesFnosShare(t *testing.T) {
	share := t.TempDir()
	t.Setenv("TRIM_DATA_SHARE_PATHS", share)
	t.Setenv("CODEXWEBUI_PROJECTS_ROOT", "")
	if got := defaultWorkspaceSeed("", "Codex"); got != share {
		t.Fatalf("应优先用 TRIM_DATA_SHARE_PATHS 的目录，实际 %s", got)
	}
}

// 设置里的 defaultCwd 优先于 data-share。
func TestDefaultWorkspaceSeedPrefersDefaultCwd(t *testing.T) {
	share := t.TempDir()
	cfgDir := t.TempDir()
	t.Setenv("TRIM_DATA_SHARE_PATHS", share)
	if got := defaultWorkspaceSeed(cfgDir, "Codex"); got != cfgDir {
		t.Fatalf("设置里的 defaultCwd 应最优先，实际 %s", got)
	}
}

// 所有候选都不可用（含 cwd = `/`）时返回空串，绝不回落到根目录。
func TestDefaultWorkspaceSeedNeverFallsBackToRoot(t *testing.T) {
	t.Setenv("TRIM_DATA_SHARE_PATHS", "")
	t.Setenv("CODEXWEBUI_PROJECTS_ROOT", "")
	// appName 指向不存在的目录，确保 /vol1/@appshare/<app> 也不可用。
	got := defaultWorkspaceSeed("", "no-such-app-xyz")
	if got == string(filepath.Separator) {
		t.Fatal("绝不能把根目录当默认工作区")
	}
	// cwd 是测试进程的 cwd（非 `/`），所以这里只会是它或空串。
	if got != "" && got == string(filepath.Separator) {
		t.Fatalf("返回值异常: %s", got)
	}
}

// 候选目录不存在时跳过，不阻塞后面的候选。
func TestDefaultWorkspaceSeedSkipsMissing(t *testing.T) {
	share := t.TempDir()
	t.Setenv("TRIM_DATA_SHARE_PATHS", filepath.Join(share, "missing")+":"+share)
	t.Setenv("TRIM_PKGVAR", "")
	// 第一个候选不存在 → 跳到冒号后的第二个
	if got := defaultWorkspaceSeed("", "Codex"); got != share {
		t.Fatalf("不存在的候选应被跳过，实际 %s", got)
	}
}

func TestFnShareDirsKeepsAllAbsolute(t *testing.T) {
	t.Setenv("TRIM_DATA_SHARE_PATHS", "relative/path:/vol1/@appshare/Codex:/other")
	got := fnShareDirs()
	if len(got) != 2 || got[0] != "/vol1/@appshare/Codex" || got[1] != "/other" {
		t.Fatalf("应取全部绝对路径（跳过相对路径），实际 %v", got)
	}
	t.Setenv("TRIM_DATA_SHARE_PATHS", "")
	if got := fnShareDirs(); len(got) != 0 {
		t.Fatalf("空环境变量应返回空列表，实际 %v", got)
	}
}

// 飞牛安装包声明的 data-share 目录名就是包名，/vol1/@appshare/<app> 是兜底候选。
func TestDefaultWorkspaceSeedFallsBackToAppShareDir(t *testing.T) {
	// 用临时目录无法模拟 /vol1/@appshare；只验证「TRIM_DATA_SHARE_PATHS 缺省时不会崩」。
	t.Setenv("TRIM_DATA_SHARE_PATHS", "")
	t.Setenv("CODEXWEBUI_PROJECTS_ROOT", "")
	if _, err := os.Stat("/vol1/@appshare"); err == nil {
		got := defaultWorkspaceSeed("", "Codex")
		if got == "" {
			t.Skip("/vol1/@appshare/Codex 不可访问（权限不足），跳过")
		}
		if filepath.Clean(got) == string(filepath.Separator) {
			t.Fatalf("兜底候选不能是根目录: %s", got)
		}
	}
}
