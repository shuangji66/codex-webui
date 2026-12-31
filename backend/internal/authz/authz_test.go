package authz

import (
	"path/filepath"
	"testing"
	"time"
)

func TestPasswordHashAndVerify(t *testing.T) {
	hash, salt, err := HashPassword("s3cret123")
	if err != nil {
		t.Fatal(err)
	}
	g := New()
	g.SetPasswordSource(func() (string, string) { return hash, salt })
	if !g.PasswordRequired() {
		t.Fatal("设置了密码应要求鉴权")
	}
	if !g.VerifyPassword("s3cret123") {
		t.Fatal("正确密码应通过")
	}
	if g.VerifyPassword("wrong123") {
		t.Fatal("错误密码应拒绝")
	}
}

func TestNoPasswordMeansNoAuth(t *testing.T) {
	g := New()
	if g.PasswordRequired() {
		t.Fatal("没设密码不该要求鉴权")
	}
	if g.VerifyPassword("anything") {
		t.Fatal("没设密码时任何密码都不该通过（没有可校验的摘要）")
	}
}

func TestValidatePasswordRules(t *testing.T) {
	ok := []string{"s3cret123", "abcd1234", "密码password1"}
	for _, p := range ok {
		if err := ValidatePassword(p); err != nil {
			t.Fatalf("%q 应合规: %v", p, err)
		}
	}
	bad := []string{"short1", "allletters", "12345678", "bad\x00char1"}
	for _, p := range bad {
		if err := ValidatePassword(p); err == nil {
			t.Fatalf("%q 应被拒", p)
		}
	}
}

func TestTokenIssueVerify(t *testing.T) {
	hash, salt, _ := HashPassword("s3cret123")
	g := New()
	g.SetPasswordSource(func() (string, string) { return hash, salt })
	tok, _, err := g.NewSession(hash)
	if err != nil {
		t.Fatal(err)
	}
	if !g.Check(ChannelTCP, "Bearer "+tok, "") {
		t.Fatal("刚签发的令牌应有效")
	}
	if !g.Check(ChannelTCP, "", tok) {
		t.Fatal("query 上的令牌（WS）也应有效")
	}
	if g.Check(ChannelTCP, "Bearer "+tok+"x", "") {
		t.Fatal("篡改过的令牌应拒绝")
	}
	if g.Check(ChannelTCP, "Bearer garbage", "") {
		t.Fatal("乱码应拒绝")
	}
}

func TestSessionInvalidAfterPasswordChange(t *testing.T) {
	hash, salt, _ := HashPassword("s3cret123")
	g := New()
	g.SetPasswordSource(func() (string, string) { return hash, salt })
	tok, _, err := g.NewSession(hash)
	if err != nil {
		t.Fatal(err)
	}
	hash2, salt2, _ := HashPassword("another123")
	g.SetPasswordSource(func() (string, string) { return hash2, salt2 })
	if g.Check(ChannelTCP, "Bearer "+tok, "") {
		t.Fatal("改密码后旧会话应失效")
	}
}

func TestChannelRules(t *testing.T) {
	hash, salt, _ := HashPassword("s3cret123")
	g := New()
	g.SetPasswordSource(func() (string, string) { return hash, salt })
	if g.Required(ChannelUnix) {
		t.Fatal("unix 通道不应要求访问密码")
	}
	if g.Required(ChannelDebug) {
		t.Fatal("调试通道不应要求访问密码")
	}
	if !g.Required(ChannelTCP) {
		t.Fatal("TCP 通道设过密码后应要求登录")
	}
	if !g.Check(ChannelUnix, "", "") {
		t.Fatal("unix 通道无凭据也放行")
	}
	if g.Check(ChannelTCP, "", "") {
		t.Fatal("TCP 通道无凭据应拒绝")
	}
}

func TestSessionPersistsAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "access_sessions.json")
	hash, salt, _ := HashPassword("s3cret123")

	g1 := New()
	g1.SetPasswordSource(func() (string, string) { return hash, salt })
	if err := g1.SetSessionStore(path); err != nil {
		t.Fatal(err)
	}
	tok, _, err := g1.NewSession(hash)
	if err != nil {
		t.Fatal(err)
	}

	// 第二个进程（同一个文件）：内存会话表是空的，从磁盘读回来。
	g2 := New()
	g2.SetPasswordSource(func() (string, string) { return hash, salt })
	if err := g2.SetSessionStore(path); err != nil {
		t.Fatal(err)
	}
	if !g2.Check(ChannelTCP, "Bearer "+tok, "") {
		t.Fatal("重启后旧会话应仍有效")
	}

	// 注销后落盘，再重启也不复活。
	if err := g2.RevokeSession(tok); err != nil {
		t.Fatal(err)
	}
	g3 := New()
	g3.SetPasswordSource(func() (string, string) { return hash, salt })
	if err := g3.SetSessionStore(path); err != nil {
		t.Fatal(err)
	}
	if g3.Check(ChannelTCP, "Bearer "+tok, "") {
		t.Fatal("注销后重启应失效")
	}
}

func TestSessionTTL(t *testing.T) {
	hash, salt, _ := HashPassword("s3cret123")
	g := New()
	g.SetPasswordSource(func() (string, string) { return hash, salt })
	g.SetTTLSource(func() time.Duration { return time.Hour })
	tok, _, err := g.NewSession(hash)
	if err != nil {
		t.Fatal(err)
	}
	if !g.Check(ChannelTCP, "Bearer "+tok, "") {
		t.Fatal("有效期内应通过")
	}
	// 有效期改成极短：已登录的会话也按新值算（立即过期）。
	g.SetTTLSource(func() time.Duration { return time.Nanosecond })
	if g.Check(ChannelTCP, "Bearer "+tok, "") {
		t.Fatal("过期后应失效")
	}
}
