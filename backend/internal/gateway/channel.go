package gateway

import (
	"context"
	"net/http"
	"path"
	"strings"
)

// Channel 是请求到达的通道：unix socket（飞牛网关反代）、直连 TCP 端口（端口访问）
// 或本机调试通道（-addr，只绑回环）。
type Channel string

const (
	ChannelUnix  Channel = "unix"
	ChannelTCP   Channel = "tcp"
	ChannelDebug Channel = "debug"
)

type ctxKey int

const (
	ctxKeyChannel ctxKey = iota
	ctxKeyBase
)

// WithChannel 把通道标记写进 context。
func WithChannel(ctx context.Context, ch Channel) context.Context {
	return context.WithValue(ctx, ctxKeyChannel, ch)
}

// channelOf 返回请求所在通道（默认 TCP，未标注视为直连）。
func channelOf(r *http.Request) Channel {
	if v, ok := r.Context().Value(ctxKeyChannel).(Channel); ok {
		return v
	}
	return ChannelTCP
}

func (s *Server) baseOf(r *http.Request) string {
	if b, ok := r.Context().Value(ctxKeyBase).(string); ok {
		return strings.TrimRight(b, "/")
	}
	return ""
}

// ChannelHandler 包装整棵路由树：给请求打上通道标记、处理 baseURL 前缀剥离。
//
// 与飞牛网关的约定：
//   - 裸前缀（如 `/app/CodexWebUI`）直接当 `/` 处理，**不做 301 到 `base+"/"`**：
//     飞牛网关把会话凭据放在 query（`?token=…`）上，301 会丢 query，WebView 还会缓存重定向；
//   - 带前缀的子路径剥离前缀后交回 mux，并处理 `.`/`..`/`//` 规范化（重定向时把 base 拼回）。
//
// 跨源围栏只对 TCP 与调试通道生效：它们没有前置网关，必须靠 Origin + Host 挡
// CSRF / DNS rebinding。unix 通道由前置网关完成认证、Host 会被网关改写，不做这套比对。
func (s *Server) ChannelHandler(ch Channel, base string) http.Handler {
	base = normalizeBase(base)
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := context.WithValue(r.Context(), ctxKeyBase, base)
		s.Handler().ServeHTTP(w, r.WithContext(ctx))
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := WithChannel(r.Context(), ch)
		if ch == ChannelTCP && !originAllowed(r) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "跨源请求被拒绝"})
			return
		}
		if ch == ChannelDebug && (!originAllowed(r) || !debugHostAllowed(r)) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "跨源请求被拒绝"})
			return
		}
		if base == "" || ch != ChannelUnix {
			inner.ServeHTTP(w, r.WithContext(ctx))
			return
		}
		p := r.URL.Path
		if p == base {
			r2 := r.Clone(WithChannel(context.WithValue(r.Context(), ctxKeyBase, base), ch))
			r2.URL.Path = "/"
			s.Handler().ServeHTTP(w, r2)
			return
		}
		if !strings.HasPrefix(p, base+"/") {
			http.NotFound(w, r)
			return
		}
		trimmed := strings.TrimPrefix(p, base)
		if clean := path.Clean(trimmed); clean != trimmed {
			target := base + clean
			if strings.HasSuffix(trimmed, "/") && clean != "/" {
				target += "/"
			}
			if r.URL.RawQuery != "" {
				target += "?" + r.URL.RawQuery
			}
			http.Redirect(w, r, target, http.StatusTemporaryRedirect)
			return
		}
		r2 := r.Clone(ctx)
		r2.URL.Path = trimmed
		inner.ServeHTTP(w, r2)
	})
}

func normalizeBase(b string) string {
	b = strings.TrimSpace(b)
	if b == "" || b == "/" {
		return ""
	}
	if !strings.HasPrefix(b, "/") {
		b = "/" + b
	}
	return strings.TrimRight(b, "/")
}
