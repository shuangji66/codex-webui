package thread

import "errors"

// ErrNoPending 表示要回包的审批已经不在挂起表里（已被回包 / 被服务端解掉）。
var ErrNoPending = errors.New("thread: 没有该挂起请求")
