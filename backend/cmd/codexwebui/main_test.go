package main

import (
	"os"
	"testing"
)

func TestBaseURLFromEnvPrecedence(t *testing.T) {
	t.Setenv("CODEXWEBUI_BASEURL", "")
	t.Setenv("BASEURL", "")
	if got := baseURLFromEnv(); got != "" {
		t.Fatalf("都未设置时应为空，实际 %q", got)
	}

	// 通用 BASEURL（飞牛注入）：无前导斜杠自动补齐。
	t.Setenv("BASEURL", "app/CodexWebUI/")
	if got := baseURLFromEnv(); got != "/app/CodexWebUI" {
		t.Fatalf("BASEURL 解析不对: %q", got)
	}

	// 专属 CODEXWEBUI_BASEURL 优先。
	t.Setenv("CODEXWEBUI_BASEURL", "custom/prefix")
	if got := baseURLFromEnv(); got != "/custom/prefix" {
		t.Fatalf("CODEXWEBUI_BASEURL 应优先: %q", got)
	}
}

func TestNormalizeBaseURL(t *testing.T) {
	cases := map[string]string{
		"":         "",
		"/":        "",
		"//":       "",
		"/app/x/":  "/app/x",
		"app/x":    "/app/x",
		" /app/x ": "/app/x",
	}
	for in, want := range cases {
		if got := normalizeBaseURL(in); got != want {
			t.Fatalf("normalizeBaseURL(%q) = %q, 期望 %q", in, got, want)
		}
	}
}

func TestSockFromEnv(t *testing.T) {
	_ = os.Setenv("CODEXWEBUI_SOCK", "")
	_ = os.Setenv("CODEXWEBUI_ADMIN_SOCK", "")
	_ = os.Setenv("ADMIN_SOCK", "/tmp/admin.sock")
	t.Cleanup(func() {
		os.Unsetenv("CODEXWEBUI_SOCK")
		os.Unsetenv("CODEXWEBUI_ADMIN_SOCK")
		os.Unsetenv("ADMIN_SOCK")
	})
	if got := sockFromEnv(); got != "/tmp/admin.sock" {
		t.Fatalf("应读 ADMIN_SOCK: %q", got)
	}
	os.Setenv("CODEXWEBUI_SOCK", "/tmp/cw.sock")
	if got := sockFromEnv(); got != "/tmp/cw.sock" {
		t.Fatalf("CODEXWEBUI_SOCK 应优先: %q", got)
	}
}
