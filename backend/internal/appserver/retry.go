package appserver

import (
	"context"
	"errors"
	"math/rand"
	"time"
)

// RetryPolicy 控制对「可重试错误」的退避重试。
//
// 背景（实测 @openai/codex@0.180.0）：app-server 的请求入口是有界队列，
// 批量发 500 个 thread/start 时有 28 个被拒：`-32001 Server overloaded; retry later.`。
// 这不是致命错误，客户端要带指数退避重试。
type RetryPolicy struct {
	// MaxAttempts 是总尝试次数（含首次）。<=0 用默认值 4。
	MaxAttempts int
	// BaseDelay 是第一次退避的基准（默认 200ms）。
	BaseDelay time.Duration
	// MaxDelay 是退避上限（默认 5s）。
	MaxDelay time.Duration
}

// DefaultRetry 是默认重试策略：最多 4 次，200ms 起、5s 封顶、带抖动。
var DefaultRetry = RetryPolicy{MaxAttempts: 4, BaseDelay: 200 * time.Millisecond, MaxDelay: 5 * time.Second}

// Retryable 判断 err 是否值得重试。
func (p RetryPolicy) Retryable(err error) bool {
	if err == nil {
		return false
	}
	if IsOverloaded(err) {
		return true
	}
	// 连接已断是确定性的，不重试（重连由上层决定）。
	return !errors.Is(err, ErrClosed)
}

// Call 是带退避重试的 Call。
func (c *Client) CallRetry(ctx context.Context, method string, params any, timeout time.Duration, policy RetryPolicy) ([]byte, error) {
	if policy.MaxAttempts <= 0 {
		policy.MaxAttempts = DefaultRetry.MaxAttempts
	}
	if policy.BaseDelay <= 0 {
		policy.BaseDelay = DefaultRetry.BaseDelay
	}
	if policy.MaxDelay <= 0 {
		policy.MaxDelay = DefaultRetry.MaxDelay
	}

	var lastErr error
	delay := policy.BaseDelay
	for attempt := 1; attempt <= policy.MaxAttempts; attempt++ {
		res, err := c.Call(method, params, timeout)
		if err == nil {
			return res, nil
		}
		lastErr = err
		if !policy.Retryable(err) || attempt == policy.MaxAttempts {
			return nil, err
		}
		// 抖动：避免多个并发请求在同一毫秒一起重试。
		jitter := time.Duration(rand.Int63n(int64(delay/2) + 1))
		wait := delay/2 + jitter
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-c.closeCh:
			return nil, c.Err()
		case <-time.After(wait):
		}
		delay *= 2
		if delay > policy.MaxDelay {
			delay = policy.MaxDelay
		}
	}
	return nil, lastErr
}
