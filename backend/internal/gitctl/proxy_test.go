package gitctl

import (
	"strings"
	"testing"
)

func TestGitEnvFollowsProxySource(t *testing.T) {
	in := []string{"PATH=/usr/bin", "http_proxy=http://inherited:3128"}
	SetProxySource(nil)
	out := gitEnv(in)
	joined := strings.Join(out, "\n")
	if strings.Contains(joined, "inherited") {
		t.Fatalf("继承的代理应被剔除: %s", joined)
	}
	if strings.Contains(joined, "HTTPS_PROXY=") {
		t.Fatalf("没配代理时不该注入: %s", joined)
	}
	if !strings.Contains(joined, "GIT_TERMINAL_PROMPT=0") {
		t.Fatalf("git 环境变量丢了: %s", joined)
	}

	SetProxySource(func() string { return "http://127.0.0.1:7890" })
	defer SetProxySource(nil)
	out = gitEnv(in)
	joined = strings.Join(out, "\n")
	for _, want := range []string{
		"HTTPS_PROXY=http://127.0.0.1:7890",
		"https_proxy=http://127.0.0.1:7890",
		"NO_PROXY=localhost,127.0.0.1,::1",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("缺 %s: %s", want, joined)
		}
	}
}
