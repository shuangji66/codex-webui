package gateway

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// MCP 配置里的凭据掩码（纯函数，可单测）。
//
// codex 的 config.toml 把 env / http_headers / URL query 里的凭据存成**明文**
// （它自己就按明文读），而 `config/read` 会把它们原样回传。本页在局域网里，
// 任何拿到访问密码的人一拉 GET /api/mcp 就能看见全部 token——所以与 settings 的
// 「密钥只回是否设置」同一条规矩：**列表与回包都要掩码，保存时按掩码还原**。
//
// 掩码是双向约定（照搬 ccweb 的 mcp_api.go）：
//   - 列表回来时值变成 mcpSecretMask，前端原样回填；
//   - 保存时值仍等于 mcpSecretMask 的项，沿用它原来的真值；值被清空表示删掉这一项。
//
// **必须是 URL 安全的纯字母**：它也会出现在 URL 的 query 里，用圆点/星号会被
// url.QueryEscape 转义成一串 %XX，用户看到的是转义而不是「这里有个被藏起来的值」。

// mcpSecretMask 是凭据的占位。
const mcpSecretMask = "redacted"

// mcpNameRE 与 ccweb 一致：服务名会成为工具前缀 mcp__<name>__<tool> 与 config 的 key。
var mcpNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// mcpEnvKeyRE 是环境变量名的合法形状。
var mcpEnvKeyRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// mcpHeaderKeyRE 是 HTTP 头名（RFC 7230 field-name 的 token 全集）。
//
// 取**完整**字符集而不是只留字母数字加连字符：X-Tencent-Meeting-Token 这类真实
// 头名会被收窄后的规则判成非法（ccweb 踩过这个坑）。
var mcpHeaderKeyRE = regexp.MustCompile(`^[A-Za-z0-9!#$%&'*+.^_` + "`" + `|~-]+$`)

// mcpURLSecretKeys 是「放在 query 里的凭据」的参数名（归一化后：去 -/_ 转小写）。
//
// 按名字白名单，不按「看起来像密码」猜：query 里还有无害参数（?transport=sse），
// 掩掉它们会让用户认不出这是哪个服务。
var mcpURLSecretKeys = map[string]bool{
	"apikey":       true,
	"key":          true,
	"token":        true,
	"accesstoken":  true,
	"refreshtoken": true,
	"authtoken":    true,
	"secret":       true,
	"clientsecret": true,
	"password":     true,
	"xapikey":      true,
}

func normalizeURLSecretKey(k string) string {
	return strings.ToLower(strings.NewReplacer("_", "", "-", "").Replace(k))
}

// mcpValidName 判断服务名是否合法。
func mcpValidName(name string) bool { return mcpNameRE.MatchString(name) }

// errBadMCPKey 是键名不合法的错误（kind 决定报「环境变量」还是「请求头」）。
func errBadMCPKey(key, kind string) error {
	if kind == "header" {
		return fmt.Errorf("非法的请求头名: %s", key)
	}
	return fmt.Errorf("非法的环境变量名: %s", key)
}

// mcpMaskMap 把键值表里的每个非空值换成掩码（原地修改）。
func mcpMaskMap(m map[string]string) {
	for k, v := range m {
		if v != "" {
			m[k] = mcpSecretMask
		}
	}
}

// mcpMergeSecrets 把请求提交的键值表与磁盘上的旧值合并。
//
// 语义：掩码 = 沿用旧值（旧记录里没有这个键就丢掉，凭空写一串掩码比没有更糟）；
// 空值 = 删掉这一项；其余按新值写。键名规则按 kind 分（env / header）。
// 返回 nil 表示这一项不该写。
func mcpMergeSecrets(in, old map[string]string, kind string) (map[string]string, error) {
	if len(in) == 0 {
		return nil, nil
	}
	keyRE := mcpEnvKeyRE
	if kind == "header" {
		keyRE = mcpHeaderKeyRE
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k == "" {
			continue
		}
		if !keyRE.MatchString(k) {
			return nil, errBadMCPKey(k, kind)
		}
		switch {
		case v == mcpSecretMask:
			if prev, ok := old[k]; ok && prev != "" {
				out[k] = prev
			}
		case v == "":
			// 空值 = 删掉这一项（不写 key）。
		default:
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// rawQueryReplace 逐段改原始 query，**只替换命中的键的值**，其余一个字节都不动。
//
// 不用 url.Values 读改写：Encode() 会重排参数顺序、把 %20 改写成 +。而这条 URL
// 会被前端原样回填进编辑框、下一次保存再原样写回配置——用户只是看了一眼列表，
// 他自己填的那段 query 就被改写了。
func rawQueryReplace(raw string, want func(key, val string) bool, next func(key, val string) string) (string, bool) {
	parts := strings.Split(raw, "&")
	changed := false
	for i, part := range parts {
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		rawKey, rawVal := part[:eq], part[eq+1:]
		key, err := url.QueryUnescape(rawKey)
		if err != nil {
			continue
		}
		val, err := url.QueryUnescape(rawVal)
		if err != nil {
			continue
		}
		if !want(key, val) {
			continue
		}
		v := next(key, val)
		if v == val {
			continue
		}
		parts[i] = rawKey + "=" + url.QueryEscape(v)
		changed = true
	}
	return strings.Join(parts, "&"), changed
}

// mcpMaskURL 把 URL 里敏感 query 的值与 userinfo 密码换成掩码，其余逐字节原样保留。
func mcpMaskURL(raw string) string {
	if raw == "" {
		return raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	out := *u
	changed := false
	if u.User != nil {
		if _, hasPass := u.User.Password(); hasPass {
			out.User = url.UserPassword(u.User.Username(), mcpSecretMask)
			changed = true
		}
	}
	if u.RawQuery != "" {
		masked, qChanged := rawQueryReplace(u.RawQuery,
			func(k, v string) bool { return mcpURLSecretKeys[normalizeURLSecretKey(k)] && v != "" },
			func(_, _ string) string { return mcpSecretMask },
		)
		if qChanged {
			out.RawQuery = masked
			out.ForceQuery = false
			changed = true
		}
	}
	if !changed {
		return raw
	}
	return out.String()
}

// mcpMergeURL 把前端提交的 URL 与磁盘上的旧 URL 合并：query / userinfo 里的掩码换回真值。
//
// 旧记录里没有这个键时**整段删掉**（与 mcpMergeSecrets 同一语义）。
func mcpMergeURL(inURL, oldURL string) string {
	if !strings.Contains(inURL, mcpSecretMask) {
		return inURL
	}
	newU, err := url.Parse(inURL)
	if err != nil {
		return inURL
	}
	oldU, _ := url.Parse(oldURL)
	if newU.User != nil {
		if pw, ok := newU.User.Password(); ok && pw == mcpSecretMask {
			if oldU != nil && oldU.User != nil {
				if oldPw, hasOld := oldU.User.Password(); hasOld {
					newU.User = url.UserPassword(newU.User.Username(), oldPw)
				} else {
					newU.User = url.User(newU.User.Username())
				}
			}
		}
	}
	var oldQ url.Values
	if oldU != nil {
		oldQ = oldU.Query()
	}
	parts := strings.Split(newU.RawQuery, "&")
	out := parts[:0]
	for _, part := range parts {
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			out = append(out, part)
			continue
		}
		rawKey, rawVal := part[:eq], part[eq+1:]
		key, err := url.QueryUnescape(rawKey)
		if err != nil {
			out = append(out, part)
			continue
		}
		val, err := url.QueryUnescape(rawVal)
		if err != nil || val != mcpSecretMask {
			out = append(out, part)
			continue
		}
		if prev := oldQ.Get(key); prev != "" {
			out = append(out, rawKey+"="+url.QueryEscape(prev))
		}
	}
	newU.RawQuery = strings.Join(out, "&")
	newU.ForceQuery = false
	return newU.String()
}
