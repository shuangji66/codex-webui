package settings

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeProxyURL(t *testing.T) {
	if got, err := NormalizeProxyURL(""); err != nil || got != "" {
		t.Fatalf("空串应是直连: %q %v", got, err)
	}
	for _, ok := range []string{"http://127.0.0.1:7890", "https://proxy.example:443", "http://u:p@127.0.0.1:7890"} {
		if _, err := NormalizeProxyURL(ok); err != nil {
			t.Fatalf("%q 应通过: %v", ok, err)
		}
	}
	for _, bad := range []string{"ftp://x:1", "127.0.0.1:7890", "http://"} {
		if _, err := NormalizeProxyURL(bad); err == nil {
			t.Fatalf("%q 应被拒绝", bad)
		}
	}
	// SOCKS 一律拒绝：codex 的账号登录（设备码）只认 HTTP 代理（0.180.0 实测）。
	for _, socks := range []string{"socks5://127.0.0.1:1080", "socks5h://proxy.example:1080", "socks4://x:1"} {
		_, err := NormalizeProxyURL(socks)
		if err == nil || !strings.Contains(err.Error(), "SOCKS") {
			t.Fatalf("%q 应报不支持 SOCKS: %v", socks, err)
		}
	}
}

func TestNormalizeNpmMirror(t *testing.T) {
	if got, err := NormalizeNpmMirror("  "); err != nil || got != "" {
		t.Fatalf("空串是「不注入」: %q %v", got, err)
	}
	got, err := NormalizeNpmMirror("https://repo.huaweicloud.com/repository/npm/")
	if err != nil || got != "https://repo.huaweicloud.com/repository/npm" {
		t.Fatalf("应去尾斜杠: %q %v", got, err)
	}
	if _, err := NormalizeNpmMirror("file:/tmp/x"); err == nil {
		t.Fatal("非 http(s) 应被拒绝")
	}
}

func TestProxyPersistAndApplyValidation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := st.Apply(Patch{ProxyURL: strPtr("http://127.0.0.1:7890"), NpmMirror: strPtr("https://registry.npmmirror.com")})
	if err != nil {
		t.Fatal(err)
	}
	if pub.ProxyURL != "http://127.0.0.1:7890" || pub.NpmMirror != "https://registry.npmmirror.com" {
		t.Fatalf("Public 不对: %+v", pub)
	}
	// 落盘后重开仍在。
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get(); got.ProxyURL != "http://127.0.0.1:7890" || got.NpmMirrorValue() != "https://registry.npmmirror.com" {
		t.Fatalf("重开后设置丢了: %+v", got)
	}

	// SOCKS 拒绝、不落盘。
	if _, err := st.Apply(Patch{ProxyURL: strPtr("socks5://127.0.0.1:1080")}); err == nil {
		t.Fatal("SOCKS 应报错")
	}
	if cur := st.Get(); cur.ProxyURL != "http://127.0.0.1:7890" {
		t.Fatalf("失败的 Apply 改了设置: %+v", cur)
	}
	// 清空代理 = 直连。
	pub, err = st.Apply(Patch{ProxyURL: strPtr("")})
	if err != nil || pub.ProxyURL != "" {
		t.Fatalf("清空代理失败: %+v %v", pub, err)
	}
}

func TestNpmMirrorDefaultAndInherit(t *testing.T) {
	// 老配置里没有这个字段 → 默认阿里云。
	st, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := st.Get().NpmMirrorValue(); got != DefaultNpmMirror {
		t.Fatalf("老配置应回落默认镜像 %q，得到 %q", DefaultNpmMirror, got)
	}
	if got := st.Public().NpmMirror; got != DefaultNpmMirror {
		t.Fatalf("Public.NpmMirror = %q", got)
	}
	// 显式选「不注入」：空串，不是默认值。
	pub, err := st.Apply(Patch{NpmMirror: strPtr("")})
	if err != nil || pub.NpmMirror != "" {
		t.Fatalf("不注入档不对: %+v %v", pub, err)
	}
	if got := st.Get().NpmMirrorValue(); got != "" {
		t.Fatalf("显式空串应保持空: %q", got)
	}
}

// 手改配置留下的坏值（socks5 代理）读取时丢弃，不能把整条链路打成不可用。
func TestNormalizeDropsBadProxyFromDisk(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"proxyUrl":"socks5://127.0.0.1:1080","npmMirror":"file:/x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	cur := st.Get()
	if cur.ProxyURL != "" {
		t.Fatalf("SOCKS 代理应被丢弃: %q", cur.ProxyURL)
	}
	if cur.NpmMirrorValue() != DefaultNpmMirror {
		t.Fatalf("坏的 npm 镜像应回落默认: %q", cur.NpmMirrorValue())
	}
}
