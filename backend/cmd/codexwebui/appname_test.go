package main

import "testing"

func TestResolveTrimAppName(t *testing.T) {
	t.Setenv("CODEXWEBUI_TRIM_APP", "")
	t.Setenv("TRIM_PKGVAR", "/vol1/@appdata/Codex")
	t.Setenv("TRIM_APPNAME", "ClaudeCode") // 从父进程继承来的别的应用名
	if got := resolveTrimAppName(); got != "Codex" {
		t.Fatalf("TRIM_PKGVAR 为 Codex 时不应采用继承的 TRIM_APPNAME，实际 %s", got)
	}

	t.Setenv("CODEXWEBUI_TRIM_APP", "MyCodex")
	if got := resolveTrimAppName(); got != "MyCodex" {
		t.Fatalf("显式 CODEXWEBUI_TRIM_APP 应最优先，实际 %s", got)
	}

	// 非飞牛普通环境无 TRIM_PKGVAR 时回落 TRIM_APPNAME
	t.Setenv("CODEXWEBUI_TRIM_APP", "")
	t.Setenv("TRIM_PKGVAR", "")
	t.Setenv("TRIM_APPNAME", "CustomApp")
	if got := resolveTrimAppName(); got != "CustomApp" {
		t.Fatalf("非飞牛环境应使用 TRIM_APPNAME，实际 %s", got)
	}
}
