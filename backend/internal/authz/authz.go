// Package authz 是访问鉴权：访问密码（PBKDF2 摘要）+ 登录会话 + 登录限流。
//
// 两条到达路径的凭据要求不同（对齐 ccweb）：
//   - unix socket：本机/飞牛网关注入的通道，网关已验登录态，本服务免访问密码；
//   - TCP 端口：局域网可达，**开启端口访问后**必须用访问密码登录（单个密码，无用户名）。
//
// 密码只以 PBKDF2-SHA256 摘要落盘（见 HashPassword），登录成功换一个随机会话令牌：
// 浏览器之后每次请求带的是这个令牌，不是密码本身。会话表**落盘**
// （`SetSessionStore`，0600、原子替换，文件里只存令牌的 SHA-256）：重启进程/升级应用
// 不再把已登录的设备全部踢下线。有效期的唯一边界是「签发时刻 + 当前有效期」
// （有效期来自设置页，`SetTTLSource`）；改密码让旧令牌立刻失效——签发时记的指纹就是
// 密码摘要。
package authz

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// Channel 是请求到达本进程的通道。
type Channel int

const (
	// ChannelUnix 是 unix socket（飞牛网关反代）：本机可信，不要求访问密码。
	ChannelUnix Channel = iota
	// ChannelTCP 是直连的 TCP 端口：局域网可达，开启端口访问后要求登录。
	ChannelTCP
	// ChannelDebug 是调试/开发通道（-addr，只绑回环）：定位是「本机排障/联调时
	// 省掉一次登录」，**永不要求访问密码**。与 ChannelTCP 分开而不是复用，是因为
	// 密码规则按通道判定——复用就等于让 TCP 会话表与这条免密通道共享同一套语义。
	ChannelDebug
)

// PBKDF2 参数（标准库无 pbkdf2，这里用 HMAC-SHA256 迭代实现，够用且零依赖）。
const (
	pbkdf2Iterations = 100_000
	saltLen          = 16
	keyLen           = 32
)

// 访问密码的基础复杂度（与 ccweb 同一条规则：至少 8 位、同时含字母与数字、不含控制字符）。
const (
	MinPasswordLen = 8
	MaxPasswordLen = 128
)

// DefaultSessionTTL 是登录会话的兜底有效期（设置页没给值、或给了非法值时用）。
// 与 settings 的默认登录有效期同一个数；authz 是底层包，不 import settings，
// 取值函数由装配层接进来（`SetTTLSource`）。
const DefaultSessionTTL = 24 * time.Hour

// Guard 持有访问密码摘要来源、登录有效期来源与登录会话表。
type Guard struct {
	// password 返回当前访问密码的摘要（hash、salt，均为 base64，来自设置页，可运行期修改）。
	// hash 为空表示从未设置过密码，TCP 通道不要求登录（此时也没有监听端口）。
	password func() (hash, salt string)
	// ttl 返回当前登录有效期（来自设置页）。nil 表示用 DefaultSessionTTL。
	ttl func() time.Duration
	// storePath 是会话表的落盘路径；空表示只存内存（测试用）。
	storePath string

	mu       sync.Mutex
	sessions map[string]session

	// persistMu 串行化落盘，并保证「快照 → 写盘」的顺序与内存变更顺序一致：
	// g.mu 只护内存，I/O 在它外面做（持锁 fsync 会把所有并发鉴权串在慢盘后面）。
	persistMu sync.Mutex
}

type session struct {
	// issued 是签发时刻。过期时刻 = issued + **当前**有效期：设置页改完，
	// 已经登录的设备也按新值算，不必等下一次登录。
	issued time.Time
	// fingerprint 是签发时的密码摘要。密码一改，旧会话立刻失效。
	fingerprint string
}

// persistedSession 是会话表的磁盘格式。
//
// Token 存的是**令牌的 SHA-256**（`tokenKey`），不是令牌原文：备份、同步、截图把
// 这个文件带走时，拿到的摘要不能直接当凭据用。
type persistedSession struct {
	Token       string    `json:"token"`
	Fingerprint string    `json:"fingerprint"`
	Issued      time.Time `json:"issued"`
}

type persistedSessions struct {
	Sessions []persistedSession `json:"sessions"`
}

// New 构造 Guard（没有密码来源时视为免密）。
func New() *Guard {
	return &Guard{sessions: make(map[string]session)}
}

// SetPasswordSource 接入访问密码摘要。fn 返回 (hash, salt)（base64）；hash 为空表示不需要登录。
func (g *Guard) SetPasswordSource(fn func() (hash, salt string)) {
	g.mu.Lock()
	g.password = fn
	g.mu.Unlock()
}

// SetTTLSource 接入登录有效期的取值函数（通常是设置里的 loginTtlHours）。
// nil 表示用 DefaultSessionTTL。
func (g *Guard) SetTTLSource(fn func() time.Duration) {
	g.mu.Lock()
	g.ttl = fn
	g.mu.Unlock()
}

// SetSessionStore 指定会话表的落盘路径，并把磁盘上仍然有效的会话读回来。
//
// 文件不存在不是错误；坏文件返回错误、已登录的会话从空开始——调用方记一条日志，
// 用户重登一次即可。读回来的会话先过两道筛子：已经过期的不收，签发时用的密码摘要
// 与**现在**的摘要不一致的也不收（进程停机期间改过密码）。
func (g *Guard) SetSessionStore(path string) error {
	loaded := make(map[string]session)
	var err error
	if path != "" {
		loaded, err = readSessions(path)
	}

	// 两个取值都在锁外做：它们会去读设置，锁序不要叠起来。
	ttl := g.ttlValue()
	fingerprint := passwordOf(g.passwordSource())

	now := time.Now()
	kept := make(map[string]session, len(loaded))
	for token, s := range loaded {
		if now.After(s.issued.Add(ttl)) {
			continue
		}
		if fingerprint != "" && s.fingerprint != fingerprint {
			continue
		}
		kept[token] = s
	}

	g.mu.Lock()
	g.storePath = path
	g.sessions = kept
	g.mu.Unlock()

	if err != nil {
		return err
	}
	// 读进来就顺手把淘汰过的条目从磁盘上抹掉：否则过期令牌会一直躺在文件里。
	if len(kept) != len(loaded) {
		_ = g.persist()
	}
	return nil
}

// Fingerprint 返回当前密码摘要（空 = 从未设置过访问密码）。
func (g *Guard) Fingerprint() string {
	return passwordOf(g.passwordSource())
}

// PasswordRequired 表示 TCP 是否要求登录。
//
// 判据只有「有没有密码摘要」，**不看端口开关**：关闭端口访问时监听会马上断开，
// 但在断开之前的极短窗口里，如果这里回退成「不需要鉴权」，那几个连接就是免密的。
func (g *Guard) PasswordRequired() bool {
	return g.Fingerprint() != ""
}

// Required 表示该通道是否需要凭据。
//
// 访问密码只对 ChannelTCP 有意义：unix socket 是可信入口，调试通道只绑回环
// 且定位就是「省掉一次登录」。
func (g *Guard) Required(ch Channel) bool {
	return ch == ChannelTCP && g.PasswordRequired()
}

// Check 判断本次请求在该通道上是否被授权。
//
// 凭据只有登录会话令牌一种；密码本身不能当令牌用（它只在登录接口里校验一次）。
func (g *Guard) Check(ch Channel, authorization, queryToken string) bool {
	if !g.Required(ch) {
		return true
	}
	cand := Credential(authorization, queryToken)
	if cand == "" {
		return false
	}
	hash := g.Fingerprint()
	return hash != "" && g.sessionValid(cand, hash)
}

// Credential 取出候选凭据：query 优先（WS 只能走 query），否则 Authorization。
func Credential(authorization, queryToken string) string {
	if queryToken != "" {
		return queryToken
	}
	return bearer(authorization)
}

// VerifyPassword 校验访问密码（对着当前设置里的摘要）。
func (g *Guard) VerifyPassword(password string) bool {
	h, s := g.passwordOfPair()
	if h == "" || s == "" {
		return false
	}
	return VerifyPassword(h, s, password)
}

// VerifyPassword 用给定摘要校验明文密码。
func VerifyPassword(hashB64, saltB64, password string) bool {
	h, err := base64.StdEncoding.DecodeString(hashB64)
	if err != nil || len(h) == 0 {
		return false
	}
	s, err := base64.StdEncoding.DecodeString(saltB64)
	if err != nil || len(s) == 0 {
		return false
	}
	got := pbkdf2SHA256([]byte(password), s, pbkdf2Iterations, len(h))
	return subtle.ConstantTimeCompare(got, h) == 1
}

// ValidatePassword 校验访问密码的基础复杂度。
//
// 规则刻意保持「基础」：至少 8 位、同时包含字母与数字、不含控制字符。
// 不强制标点：这个面板跑在内网，规则太苛刻只会把人逼去记便签。
func ValidatePassword(pwd string) error {
	n := utf8.RuneCountInString(pwd)
	if n < MinPasswordLen {
		return fmt.Errorf("密码至少 %d 位", MinPasswordLen)
	}
	if n > MaxPasswordLen {
		return fmt.Errorf("密码最长 %d 位", MaxPasswordLen)
	}
	var letter, digit bool
	for _, r := range pwd {
		if unicode.IsControl(r) {
			return errors.New("密码不能包含控制字符")
		}
		if unicode.IsLetter(r) {
			letter = true
		}
		if unicode.IsDigit(r) {
			digit = true
		}
	}
	if !letter {
		return errors.New("密码需要包含字母")
	}
	if !digit {
		return errors.New("密码需要包含数字")
	}
	return nil
}

// HashPassword 生成 PBKDF2 摘要与随机盐（均为 base64），用于设置访问密码。
func HashPassword(password string) (hash, salt string, err error) {
	if err := ValidatePassword(password); err != nil {
		return "", "", err
	}
	s := make([]byte, saltLen)
	if _, err := rand.Read(s); err != nil {
		return "", "", err
	}
	h := pbkdf2SHA256([]byte(password), s, pbkdf2Iterations, keyLen)
	return base64.StdEncoding.EncodeToString(h), base64.StdEncoding.EncodeToString(s), nil
}

// RevokeSession 让指定会话令牌立刻失效（注销）。不存在的令牌是幂等的 no-op。
//
// 返回值是落盘结果：内存里的会话**一定**已经删掉了（这次请求之后就用不了），
// 落盘失败只意味着「重启进程后这个令牌还能用」——调用方该把这件事记进日志。
func (g *Guard) RevokeSession(token string) error {
	if token == "" {
		return nil
	}
	g.mu.Lock()
	key := tokenKey(token)
	_, ok := g.sessions[key]
	if ok {
		delete(g.sessions, key)
	}
	g.mu.Unlock()
	if !ok {
		return nil
	}
	return g.persist()
}

// NewSession 在密码校验通过后签发一个会话令牌。
//
// 落盘失败**不让登录失败**：会话表是「跨进程重启」的加分项，不是登录的前置条件。
// 数据目录只读 / 升级后属主变了 / 磁盘满时，会话留在内存里照常工作，
// 只把落盘错误返回给调用方记日志（重启后需要重登一次）。
func (g *Guard) NewSession(fingerprint string) (string, time.Time, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", time.Time{}, err
	}
	token := hex.EncodeToString(raw[:])
	now := time.Now()
	ttl := g.ttlValue()

	g.mu.Lock()
	if g.sessions == nil {
		g.sessions = make(map[string]session)
	}
	g.pruneLocked(now, ttl)
	g.sessions[tokenKey(token)] = session{issued: now, fingerprint: fingerprint}
	g.mu.Unlock()

	return token, now.Add(ttl), g.persist()
}

func (g *Guard) sessionValid(token, fingerprint string) bool {
	key := tokenKey(token)
	ttl := g.ttlValue()
	now := time.Now()

	g.mu.Lock()
	s, ok := g.sessions[key]
	if !ok {
		g.mu.Unlock()
		return false
	}
	stale := now.After(s.issued.Add(ttl)) || s.fingerprint != fingerprint
	if stale {
		delete(g.sessions, key)
	}
	g.mu.Unlock()

	if stale {
		// 顺手把清掉的条目落盘（否则过期令牌会留在文件里）。写失败无所谓：
		// 重启后 SetSessionStore 会用同样的两道筛子（TTL 与密码指纹）再筛一次。
		_ = g.persist()
		return false
	}
	return true
}

// pruneLocked 清掉过期会话；签发时顺手调用，避免 map 与磁盘无限增长。
func (g *Guard) pruneLocked(now time.Time, ttl time.Duration) {
	for key, s := range g.sessions {
		if now.After(s.issued.Add(ttl)) {
			delete(g.sessions, key)
		}
	}
}

// ttlValue 取当前有效期（不持锁调用取值函数：那会去读设置，锁序不要叠起来）。
func (g *Guard) ttlValue() time.Duration {
	g.mu.Lock()
	fn := g.ttl
	g.mu.Unlock()
	if fn == nil {
		return DefaultSessionTTL
	}
	if d := fn(); d > 0 {
		return d
	}
	return DefaultSessionTTL
}

func (g *Guard) passwordSource() func() (string, string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.password
}

func (g *Guard) passwordOfPair() (string, string) {
	fn := g.passwordSource()
	if fn == nil {
		return "", ""
	}
	return fn()
}

func passwordOf(fn func() (string, string)) string {
	if fn == nil {
		return ""
	}
	h, _ := fn()
	return h
}

// persist 把会话表原子写到 storePath（没有配置路径时什么都不做）。
//
// 锁的分工：g.mu 只护内存，快照在 persistMu 里取、写盘在锁外做——
// `sessionValid` 是鉴权热路径，持着 g.mu 去 fsync 会把所有并发请求（含 WS 握手）
// 串在慢盘后面。
func (g *Guard) persist() error {
	g.persistMu.Lock()
	defer g.persistMu.Unlock()

	g.mu.Lock()
	path := g.storePath
	if path == "" {
		g.mu.Unlock()
		return nil
	}
	out := persistedSessions{Sessions: make([]persistedSession, 0, len(g.sessions))}
	for token, s := range g.sessions {
		out.Sessions = append(out.Sessions, persistedSession{Token: token, Fingerprint: s.fingerprint, Issued: s.issued})
	}
	g.mu.Unlock()

	// map 顺序随机：排一下，同一份会话表每次写出来的字节稳定，便于比对与备份。
	sort.Slice(out.Sessions, func(i, j int) bool { return out.Sessions[i].Token < out.Sessions[j].Token })
	b, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return fmt.Errorf("authz: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("authz: %w", err)
	}
	// 原子替换：临时文件 → rename。会话表写坏等于所有设备被踢下线。
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return fmt.Errorf("authz: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("authz: %w", err)
	}
	return nil
}

// readSessions 读出磁盘上的会话表（key = 令牌的 SHA-256）。
func readSessions(path string) (map[string]session, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("authz: 读取登录会话表 %s: %w", path, err)
	}
	var onDisk persistedSessions
	if err := json.Unmarshal(b, &onDisk); err != nil {
		return nil, fmt.Errorf("authz: 解析登录会话表 %s: %w", path, err)
	}
	out := make(map[string]session, len(onDisk.Sessions))
	for _, ps := range onDisk.Sessions {
		if ps.Token == "" || ps.Fingerprint == "" || ps.Issued.IsZero() {
			continue
		}
		out[ps.Token] = session{issued: ps.Issued, fingerprint: ps.Fingerprint}
	}
	return out, nil
}

// tokenKey 是会话表的内存键与磁盘键：令牌的 SHA-256（十六进制）。
//
// 不直接拿令牌当键，是为了让磁盘上的文件即使泄漏也不能当凭据用。
func tokenKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func bearer(h string) string {
	if h == "" {
		return ""
	}
	const prefix = "bearer "
	if len(h) > len(prefix) && strings.EqualFold(h[:len(prefix)], prefix) {
		return strings.TrimSpace(h[len(prefix):])
	}
	return ""
}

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
