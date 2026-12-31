package netproxy

import (
	"net/http"
	"strings"
	"testing"
)

func TestFuncSkipsLoopbackAndRejectsSocks(t *testing.T) {
	f := Func("http://127.0.0.1:7890")
	req, _ := http.NewRequest("GET", "https://api.openai.com/v1/models", nil)
	u, err := f(req)
	if err != nil || u == nil || u.Host != "127.0.0.1:7890" {
		t.Fatalf("外部地址应走代理: %v %v", u, err)
	}
	local, _ := http.NewRequest("GET", "http://127.0.0.1:19990/v1/models", nil)
	if u, _ := f(local); u != nil {
		t.Fatalf("回环地址应直连: %v", u)
	}
	// SOCKS 地址按直连处理（防御性兜底，设置层已挡）。
	socks := Func("socks5h://127.0.0.1:1080")
	if u, _ := socks(req); u != nil {
		t.Fatalf("SOCKS 地址不应被当成 HTTP 代理: %v", u)
	}
	if u, _ := Func("")(req); u != nil {
		t.Fatalf("空代理应直连")
	}
}

func TestDynamicFuncReadsEachTime(t *testing.T) {
	cur := ""
	f := DynamicFunc(func() string { return cur })
	req, _ := http.NewRequest("GET", "https://api.openai.com/v1/models", nil)
	if u, _ := f(req); u != nil {
		t.Fatalf("初始应直连: %v", u)
	}
	cur = "http://127.0.0.1:7890"
	if u, _ := f(req); u == nil || u.Host != "127.0.0.1:7890" {
		t.Fatalf("改设置后应立即生效: %v", u)
	}
}

func TestEnvWritesBothCasesAndNoProxy(t *testing.T) {
	env := Env("http://127.0.0.1:7890")
	joined := strings.Join(env, "\n")
	for _, key := range []string{"HTTPS_PROXY=", "HTTP_PROXY=", "ALL_PROXY=", "https_proxy=", "http_proxy=", "all_proxy="} {
		if !strings.Contains(joined, key+"http://127.0.0.1:7890") {
			t.Fatalf("%s 未注入: %s", key, joined)
		}
	}
	if !strings.Contains(joined, "NO_PROXY=localhost,127.0.0.1,::1") || !strings.Contains(joined, "no_proxy=localhost,127.0.0.1,::1") {
		t.Fatalf("NO_PROXY 未注入: %s", joined)
	}
	if Env("") != nil || Env("socks5://127.0.0.1:1080") != nil {
		t.Fatal("空代理 / SOCKS 应返回 nil（直连）")
	}
}

func TestStripEnvRemovesInheritedProxy(t *testing.T) {
	in := []string{
		"PATH=/usr/bin", "HTTPS_PROXY=http://host:1", "https_proxy=http://host:1",
		"ALL_PROXY=socks5://host:2", "NO_PROXY=example.com", "NODE_USE_ENV_PROXY=1",
		"npm_config_registry=https://keep.me",
	}
	out := StripEnv(in)
	joined := strings.Join(out, "\n")
	if !strings.Contains(joined, "PATH=/usr/bin") || !strings.Contains(joined, "npm_config_registry=https://keep.me") {
		t.Fatalf("无关变量不该被剔: %s", joined)
	}
	for _, bad := range []string{"HTTPS_PROXY=", "https_proxy=", "ALL_PROXY=", "NO_PROXY=", "NODE_USE_ENV_PROXY="} {
		if strings.Contains(joined, bad) {
			t.Fatalf("继承的 %s 应被剔: %s", bad, joined)
		}
	}
}
