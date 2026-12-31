package settings

import (
	"os"
	"path/filepath"
	"testing"
)

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }
func intPtr(i int) *int       { return &i }

func TestDefaultsAndNormalize(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	cur := st.Get()
	if cur.TCPEnabled {
		t.Fatal("端口访问默认应关闭")
	}
	if cur.TCPPort != DefaultTCPPort {
		t.Fatalf("默认端口 = %d, want %d", cur.TCPPort, DefaultTCPPort)
	}
	if cur.LoginTTLHours != DefaultLoginTTLHours {
		t.Fatalf("默认登录有效期 = %d, want %d", cur.LoginTTLHours, DefaultLoginTTLHours)
	}
}

// 坏配置（手改 settings.json）：「开启但没密码」必须回落关闭，端口/有效期非法回落默认。
func TestNormalizeBadConfig(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	raw := `{"tcpEnabled":true,"tcpPort":80,"loginTtlHours":1000}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	cur := st.Get()
	if cur.TCPEnabled {
		t.Fatal("没有密码摘要时端口访问必须回落关闭")
	}
	if cur.TCPPort != DefaultTCPPort || cur.LoginTTLHours != DefaultLoginTTLHours {
		t.Fatalf("非法值应回落默认: port=%d ttl=%d", cur.TCPPort, cur.LoginTTLHours)
	}
}

// 旧版本字段 accessPasswordHash/Salt 迁进 tcpPasswordHash/Salt（用户原密码照常可用）。
func TestLegacyPasswordMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	raw := `{"accessPasswordHash":"hash-b64","accessPasswordSalt":"salt-b64"}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	enabled, hash, salt := st.TCPAccess()
	if enabled {
		t.Fatal("迁移后端口访问仍应是关闭的")
	}
	if hash != "hash-b64" || salt != "salt-b64" {
		t.Fatalf("旧密码没迁过来: hash=%q salt=%q", hash, salt)
	}
	if st.Public().TCPPasswordSet != true {
		t.Fatal("迁移后 Public 应显示已设置密码")
	}
}

func TestApplyValidation(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}

	// 开启但没有密码：拒绝。
	if _, err := st.Apply(Patch{TCPEnabled: boolPtr(true)}); err == nil {
		t.Fatal("无密码开启应报错")
	}
	// 端口越界：拒绝。
	if _, err := st.Apply(Patch{TCPPort: intPtr(80)}); err == nil {
		t.Fatal("越界端口应报错")
	}
	// 登录有效期越界：拒绝。
	if _, err := st.Apply(Patch{LoginTTLHours: intPtr(1000)}); err == nil {
		t.Fatal("越界有效期应报错")
	}
	// 弱密码：拒绝。
	if _, err := st.Apply(Patch{TCPPassword: strPtr("short")}); err == nil {
		t.Fatal("弱密码应报错")
	}
	// 失败不落盘、不改内存。
	if cur := st.Get(); cur.TCPEnabled || cur.TCPPort != DefaultTCPPort {
		t.Fatalf("失败的 Apply 改了设置: %+v", cur)
	}

	// 正常开启 + 设密码。
	pub, err := st.Apply(Patch{TCPEnabled: boolPtr(true), TCPPort: intPtr(4141), TCPPassword: strPtr("s3cret-123")})
	if err != nil {
		t.Fatal(err)
	}
	if !pub.TCPEnabled || pub.TCPPort != 4141 || !pub.TCPPasswordSet {
		t.Fatalf("Public = %+v", pub)
	}
	// 局部更新：只改登录有效期，其它字段不动。
	pub2, err := st.Apply(Patch{LoginTTLHours: intPtr(48)})
	if err != nil {
		t.Fatal(err)
	}
	if !pub2.TCPEnabled || pub2.TCPPort != 4141 || pub2.LoginTTLHours != 48 || !pub2.TCPPasswordSet {
		t.Fatalf("局部更新抹了别的字段: %+v", pub2)
	}
	// 改密码不传 tcpPassword（或传空串）：沿用已保存的密码。
	if _, err := st.Apply(Patch{TCPPassword: strPtr("")}); err != nil {
		t.Fatal(err)
	}
	if _, hash, _ := st.TCPAccess(); hash == "" {
		t.Fatal("空密码不该把已保存的密码抹掉")
	}
}
