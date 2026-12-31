package gateway

// proxySource 返回设置里的代理地址（空 = 直连）。
//
// 装配层启动时注册一次（cmd/codexwebui）；nil 时按直连处理（单测默认）。
// 与 codexbin / gitctl / codexenv 用的是同一份「设置 → 加速」代理。
var proxySource func() string

// SetProxySource 注册代理来源（装配层在启动时调用一次）。
func SetProxySource(fn func() string) { proxySource = fn }
