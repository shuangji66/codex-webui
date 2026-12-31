// Package trimapi 调用飞牛的「应用开放 API」（统一网关 apiscope unix socket）。
//
// 三个硬约束（飞牛官方要求）：
//  1. 只能由应用服务端经 Unix Socket 调用（默认 /var/run/trim_open_gateway_apiscope.socket），
//     不能走 HTTP 端口，更不能从浏览器直接调（token 不下发前端）。
//  2. token 从环境变量 TRIM_API_TOKEN 现读：飞牛重启/重装应用时会换 token，缓存一份就会 401。
//  3. scope `trim.file.userAccess` 必须声明在 fpk 的 config/resource 里，否则网关回 200004/1000002。
//
// 这里只做「查询 / 撤销」用户已授权目录。**授权本身不能在这里做**：它必须由用户在
// 前端选择器或飞牛授权页上确认（前端 lib/fnos.ts 的 pickUserFile / openAppAuth）。
package trimapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"time"
)

const (
	// DefaultSocket 是飞牛应用网关 apiscope socket 的固定路径。
	DefaultSocket = "/var/run/trim_open_gateway_apiscope.socket"

	requestPath = "/api/v1/trimapp"
	callTimeout = 8 * time.Second
)

// Client 是「已授权目录」的读写客户端。
type Client struct {
	SocketPath string
	AppName    string
	// Token 是取 token 的函数（现读环境变量，不缓存）。
	Token func() string
	HTTP  *http.Client
}

// New 构造客户端。socket 为空用默认路径。
func New(socketPath, appName string, token func() string) *Client {
	if socketPath == "" {
		socketPath = DefaultSocket
	}
	if appName == "" {
		appName = "CodexWebUI"
	}
	c := &Client{
		SocketPath: socketPath,
		AppName:    appName,
		Token:      token,
	}
	c.HTTP = &http.Client{
		Timeout: callTimeout,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", c.SocketPath)
			},
			// 本机 socket，不走 HTTP_PROXY 环境变量。
			Proxy: nil,
		},
	}
	return c
}

type envelope struct {
	ReqID   string          `json:"reqId"`
	Req     string          `json:"req"`
	AppName string          `json:"appName"`
	Data    json.RawMessage `json:"data"`

	Code int    `json:"code"`
	Msg  string `json:"msg"`
}

// Error 是飞牛网关返回的业务错误（code != 0）。
type Error struct {
	Req  string
	Code int
	Msg  string
}

func (e *Error) Error() string {
	msg := e.Msg
	if msg == "" {
		msg = "未知错误"
	}
	return fmt.Sprintf("飞牛接口 %s 失败（%d）：%s", e.Req, e.Code, msg)
}

// ErrNoToken 表示进程没有 TRIM_API_TOKEN（不是飞牛启动，或缺少 scope 声明）。
var ErrNoToken = errors.New("飞牛未注入 TRIM_API_TOKEN：需要在包的 config/resource 里声明 api-scope（trim.file.userAccess），并由飞牛应用中心启动本应用")

// List 返回 uid 授权给本应用的目录列表（null 统一成空切片）。
func (c *Client) List(uid int) ([]string, error) {
	var out struct {
		Paths []string `json:"paths"`
	}
	if err := c.call("trim.file.getUserAccessibleFolders", map[string]any{"uid": uid}, &out); err != nil {
		return nil, err
	}
	if out.Paths == nil {
		return []string{}, nil
	}
	return out.Paths, nil
}

// Remove 撤销 uid 对 path 的授权。
func (c *Client) Remove(uid int, path string) error {
	var out struct {
		Suc bool `json:"suc"`
	}
	if err := c.call("trim.file.delUserAccessibleFolder", map[string]any{"uid": uid, "path": path}, &out); err != nil {
		return err
	}
	if !out.Suc {
		return fmt.Errorf("飞牛没有撤销 %s 的授权（suc=false）", path)
	}
	return nil
}

func (c *Client) call(req string, data any, out any) error {
	token := ""
	if c.Token != nil {
		token = c.Token()
	}
	if token == "" {
		return ErrNoToken
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return err
	}
	body, err := json.Marshal(envelope{
		ReqID:   fmt.Sprintf("%d", time.Now().UnixNano()),
		Req:     req,
		AppName: c.AppName,
		Data:    raw,
	})
	if err != nil {
		return err
	}

	httpReq, err := http.NewRequest(http.MethodPost, "http://localhost"+requestPath, bytes.NewReader(body))
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)

	client := c.HTTP
	if client == nil {
		client = &http.Client{Timeout: callTimeout}
	}
	res, err := client.Do(httpReq)
	if err != nil {
		return fmt.Errorf("连不上飞牛应用网关（%s）：%w", c.SocketPath, err)
	}
	defer res.Body.Close()

	var resp envelope
	if err := json.NewDecoder(res.Body).Decode(&resp); err != nil {
		return fmt.Errorf("飞牛应用网关返回了无法解析的响应（HTTP %d）", res.StatusCode)
	}
	if resp.Code != 0 {
		return &Error{Req: req, Code: resp.Code, Msg: resp.Msg}
	}
	if out != nil && len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, out); err != nil {
			return fmt.Errorf("飞牛接口 %s 返回格式不符：%w", req, err)
		}
	}
	return nil
}
