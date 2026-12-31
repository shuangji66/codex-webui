// Package authz 是访问鉴权：访问密码（PBKDF2 摘要）+ 会话令牌。
//
// 与 ccweb 的差别：本应用默认单用户自托管，TCP 端口默认绑回环；
// 访问密码可选（设置了才校验）。令牌是 HMAC 签名的不透明串，服务端不存会话表。
package authz

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// PBKDF2 参数（标准库无 pbkdf2，这里用 HMAC-SHA256 迭代实现，够用且零依赖）。
const (
	pbkdf2Iterations = 100_000
	saltLen          = 16
	keyLen           = 32
)

// tokenTTL 是会话令牌有效期（24 小时）。
const tokenTTL = 24 * time.Hour

// Guard 负责密码校验与令牌签发/校验。
type Guard struct {
	// secret 是签发令牌的 HMAC 密钥（进程启动时随机生成；重启后旧令牌失效）。
	secret []byte
	// hash / salt 是访问密码的 PBKDF2 摘要（空 = 免密）。
	hash []byte
	salt []byte
}

// NewGuard 创建鉴权守卫。passwordHash/passwordSalt 为空表示免密。
func NewGuard(passwordHash, passwordSalt string) (*Guard, error) {
	g := &Guard{secret: make([]byte, 32)}
	if _, err := rand.Read(g.secret); err != nil {
		return nil, err
	}
	if passwordHash != "" && passwordSalt != "" {
		h, err := base64.StdEncoding.DecodeString(passwordHash)
		if err != nil {
			return nil, fmt.Errorf("authz: 密码摘要非法: %w", err)
		}
		s, err := base64.StdEncoding.DecodeString(passwordSalt)
		if err != nil {
			return nil, fmt.Errorf("authz: 密码盐非法: %w", err)
		}
		g.hash = h
		g.salt = s
	}
	return g, nil
}

// AuthRequired 报告是否需要访问密码。
func (g *Guard) AuthRequired() bool { return len(g.hash) > 0 }

// VerifyPassword 校验访问密码。
func (g *Guard) VerifyPassword(password string) bool {
	if len(g.hash) == 0 {
		return true
	}
	h := pbkdf2SHA256([]byte(password), g.salt, pbkdf2Iterations, keyLen)
	return subtle.ConstantTimeCompare(h, g.hash) == 1
}

// HashPassword 生成 PBKDF2 摘要与盐（base64），用于设置密码。
func HashPassword(password string) (hash, salt string, err error) {
	s := make([]byte, saltLen)
	if _, err := rand.Read(s); err != nil {
		return "", "", err
	}
	h := pbkdf2SHA256([]byte(password), s, pbkdf2Iterations, keyLen)
	return base64.StdEncoding.EncodeToString(h), base64.StdEncoding.EncodeToString(s), nil
}

// IssueToken 签发一个会话令牌（HMAC 签名的 "过期时间.随机串"）。
func (g *Guard) IssueToken() (string, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	exp := time.Now().Add(tokenTTL).Unix()
	payload := strconv.FormatInt(exp, 10) + "." + hex.EncodeToString(nonce)
	sig := g.sign(payload)
	return payload + "." + sig, nil
}

// VerifyToken 校验令牌（签名 + 未过期）。
func (g *Guard) VerifyToken(tok string) bool {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return false
	}
	payload := parts[0] + "." + parts[1]
	if !hmac.Equal([]byte(g.sign(payload)), []byte(parts[2])) {
		return false
	}
	exp, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		return false
	}
	return time.Now().Unix() < exp
}

func (g *Guard) sign(payload string) string {
	mac := hmac.New(sha256.New, g.secret)
	mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

// ErrNoAuth 表示请求未携带有效凭据。
var ErrNoAuth = errors.New("authz: 未授权")

// pbkdf2SHA256 是标准 PBKDF2-HMAC-SHA256（RFC 2898）。
func pbkdf2SHA256(password, salt []byte, iter, keyLen int) []byte {
	prf := hmac.New(sha256.New, password)
	hashLen := prf.Size()
	numBlocks := (keyLen + hashLen - 1) / hashLen
	var out []byte
	for block := 1; block <= numBlocks; block++ {
		prf.Reset()
		prf.Write(salt)
		prf.Write([]byte{byte(block >> 24), byte(block >> 16), byte(block >> 8), byte(block)})
		u := prf.Sum(nil)
		t := make([]byte, len(u))
		copy(t, u)
		for i := 1; i < iter; i++ {
			prf.Reset()
			prf.Write(u)
			u = prf.Sum(nil)
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:keyLen]
}
