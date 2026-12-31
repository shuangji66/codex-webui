package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDefaultDataDirUsesTrimPkgvarDirectly(t *testing.T) {
	t.Setenv("TRIM_PKGVAR", "/vol1/@appdata/Codex/")
	if got := defaultDataDir(); got != "/vol1/@appdata/Codex" {
		t.Fatalf("飞牛下数据目录应直接是 TRIM_PKGVAR（不带多余子目录），实际 %s", got)
	}

	// 非飞牛环境回落用户目录
	t.Setenv("TRIM_PKGVAR", "")
	t.Setenv("XDG_DATA_HOME", "/tmp/xdg-test")
	if got := defaultDataDir(); got != "/tmp/xdg-test/codex-webui" {
		t.Fatalf("非飞牛环境默认目录不对: %s", got)
	}
}

func TestResolveDataCodexHomeInsideDataDir(t *testing.T) {
	dir := t.TempDir()
	got := resolveDataCodexHome("", dir)
	want := filepath.Join(dir, "codex-home")
	if got != want {
		t.Fatalf("默认 CODEX_HOME 应位于数据目录下 %s，实际 %s", want, got)
	}
	// 目录真实存在
	if st, err := os.Stat(got); err != nil || !st.IsDir() {
		t.Fatalf("CODEX_HOME 未创建: %v", err)
	}
}

func TestMigrateLegacyDataDirMovesWithoutOverwrite(t *testing.T) {
	base := t.TempDir()
	legacy := filepath.Join(base, "codex-webui")
	if err := os.MkdirAll(filepath.Join(legacy, "codex", "versions"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(legacy, "settings.json"), []byte(`{"legacy":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(legacy, "conversations.json"), []byte(`[]`), 0o600)
	_ = os.WriteFile(filepath.Join(legacy, "codex", "versions", "marker"), []byte("v"), 0o644)

	// 根目录已有 settings.json：必须保留新的，不被旧的覆盖。
	_ = os.WriteFile(filepath.Join(base, "settings.json"), []byte(`{"new":true}`), 0o600)

	migrateLegacyDataDir(legacy, base)

	b, _ := os.ReadFile(filepath.Join(base, "settings.json"))
	if string(b) != `{"new":true}` {
		t.Fatalf("旧迁移覆盖了根目录新设置: %s", b)
	}
	if _, err := os.Stat(filepath.Join(base, "conversations.json")); err != nil {
		t.Fatalf("conversations.json 应迁到根目录: %v", err)
	}
	if _, err := os.Stat(filepath.Join(base, "codex", "versions", "marker")); err != nil {
		t.Fatalf("托管版本目录应迁到根目录: %v", err)
	}
}
