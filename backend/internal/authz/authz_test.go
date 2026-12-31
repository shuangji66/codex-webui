package authz

import "testing"

func TestPasswordHashAndVerify(t *testing.T) {
	hash, salt, err := HashPassword("s3cret")
	if err != nil {
		t.Fatal(err)
	}
	g, err := NewGuard(hash, salt)
	if err != nil {
		t.Fatal(err)
	}
	if !g.AuthRequired() {
		t.Fatal("设置了密码应要求鉴权")
	}
	if !g.VerifyPassword("s3cret") {
		t.Fatal("正确密码应通过")
	}
	if g.VerifyPassword("wrong") {
		t.Fatal("错误密码应拒绝")
	}
}

func TestNoPasswordMeansNoAuth(t *testing.T) {
	g, err := NewGuard("", "")
	if err != nil {
		t.Fatal(err)
	}
	if g.AuthRequired() {
		t.Fatal("没设密码不该要求鉴权")
	}
	if !g.VerifyPassword("anything") {
		t.Fatal("免密时任何密码都通过")
	}
}

func TestTokenIssueVerify(t *testing.T) {
	g, _ := NewGuard("", "")
	tok, err := g.IssueToken()
	if err != nil {
		t.Fatal(err)
	}
	if !g.VerifyToken(tok) {
		t.Fatal("刚签发的令牌应有效")
	}
	if g.VerifyToken(tok + "x") {
		t.Fatal("篡改过的令牌应拒绝")
	}
	if g.VerifyToken("garbage") {
		t.Fatal("乱码应拒绝")
	}
}

func TestTokenSignedByDifferentSecretRejected(t *testing.T) {
	g1, _ := NewGuard("", "")
	g2, _ := NewGuard("", "")
	tok, _ := g1.IssueToken()
	if g2.VerifyToken(tok) {
		t.Fatal("不同 secret 签的令牌不该互认")
	}
}
