// codex-webui：把本地 codex CLI 包装成可视化 Web 控制台。
//
// 单 Go 二进制：后端拉起一个 `codex app-server` 子进程（stdio JSON-RPC），
// 前端产物 go:embed 打进去，支持三条入口（对齐 ccweb）：
//   - unix socket（飞牛网关反代，前缀 baseurl，免访问密码，可信 X-Trim-Userid）
//   - TCP 端口（「设置 → 访问」的端口访问：默认关闭，开启后须用访问密码登录，只监听 IPv4）
//   - 调试通道（-addr，只绑回环、免访问密码，给本机排障与前端联调用）
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/browserbin"
	"codexwebui/backend/internal/clitool"
	"codexwebui/backend/internal/codexbin"
	"codexwebui/backend/internal/codexenv"
	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/envpath"
	"codexwebui/backend/internal/gateway"
	"codexwebui/backend/internal/gitctl"
	"codexwebui/backend/internal/history"
	"codexwebui/backend/internal/hub"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/officebin"
	"codexwebui/backend/internal/officefonts"
	"codexwebui/backend/internal/runtimebin"
	"codexwebui/backend/internal/settings"
	"codexwebui/backend/internal/terminal"
	"codexwebui/backend/internal/trimapi"
	"codexwebui/backend/internal/usagestat"
	"codexwebui/backend/internal/webui"
	"codexwebui/backend/internal/workspace"
)

var version = "dev"

func main() {
	// 子命令：内置 MCP 服务（`codex-webui mcp-browser` / `mcp-office`）。
	//
	// 必须在 flag.Parse 之前分流：子命令不接受 `-addr` 这类启动参数，而且 stdin
	// 是 JSON-RPC 通道（不能有任何多余输出）。codex 用 `config.toml` 里的
	// command + args 拉起它们（见 gateway.EnsureBuiltinMCP）。
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "mcp-browser":
			os.Exit(runMCPBrowser())
		case "mcp-office":
			os.Exit(runMCPOffice())
		case "mcp-web":
			os.Exit(runMCPWeb())
		}
	}

	// 子路径（baseurl）与 unix socket 路径默认从环境变量获取：
	//   子路径：CODEXWEBUI_BASEURL > BASEURL（飞牛启动脚本注入的环境变量名）。
	//   socket：CODEXWEBUI_SOCK > CODEXWEBUI_ADMIN_SOCK > ADMIN_SOCK。
	// 只有显式传了 -baseurl / -sock 才覆盖环境变量（用 flag.Visit 区分「没传」和「传了空串」）。
	// -addr 是**调试通道**（只绑回环、免访问密码）：默认关闭，开发联调时传
	// `-addr 127.0.0.1:8787`。正式的端口访问由设置页管（默认关闭、要访问密码）。
	addr := flag.String("addr", envOr("CODEXWEBUI_DEBUG_ADDR", envOr("CODEXWEBUI_ADDR", "")),
		"调试通道监听地址（只绑回环，免访问密码；空 = 不开。开发联调用 -addr 127.0.0.1:8787）")
	dataDir := flag.String("data-dir", envOr("CODEXWEBUI_DATA_DIR", defaultDataDir()), "数据目录")
	codexBin := flag.String("codex-bin", envOr("CODEX_BINARY", ""), "codex 可执行文件路径")
	sockPath := flag.String("sock", sockFromEnv(), "unix socket 监听路径（默认读 CODEXWEBUI_SOCK / ADMIN_SOCK 环境变量）")
	baseURL := flag.String("baseurl", baseURLFromEnv(), "unix 通道子路径前缀（默认读 CODEXWEBUI_BASEURL / BASEURL 环境变量）")
	flag.Parse()

	explicitBase, explicitSock := false, false
	flag.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "baseurl":
			explicitBase = true
		case "sock":
			explicitSock = true
		}
	})
	if !explicitBase {
		*baseURL = baseURLFromEnv()
	}
	if !explicitSock {
		*sockPath = sockFromEnv()
	}

	if err := run(*addr, *dataDir, *codexBin, *sockPath, *baseURL); err != nil {
		log.Fatalf("启动失败: %v", err)
	}
}

func run(debugAddr, dataDir, codexBin, sockPath, baseURL string) error {
	// 飞牛（fnOS）的 fpk 启动脚本 cmd/main 没有 export PATH，启动器又是空环境 exec，
	// 于是本进程里根本没有 PATH 变量。Go 的 exec.LookPath 对空 PATH 直接失败
	// （不会回落到 /bin:/usr/bin），表现为 Git 面板报
	// `exec: "git": executable file not found in $PATH`、内置终端找不到 bash/sh。
	// 必须先在**本进程**环境里补一个默认 PATH——只给子进程 cmd.Env 补没用，
	// exec.Command 解析可执行文件路径读的是本进程的 PATH。
	// 这是兜底不是异常：不检测、不打日志。
	envpath.Apply()

	baseURL = normalizeBaseURL(baseURL)
	// 旧版本在飞牛下默认把数据放在 ${TRIM_PKGVAR}/codex-webui/ 子目录里；现在统一收敛到
	// ${TRIM_PKGVAR} 根目录。启动时做一次平滑迁移（只搬根目录还没有的条目，绝不覆盖）。
	if pv := strings.TrimRight(strings.TrimSpace(os.Getenv("TRIM_PKGVAR")), "/"); pv != "" && filepath.Clean(dataDir) == pv {
		migrateLegacyDataDir(filepath.Join(pv, "codex-webui"), pv)
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return err
	}
	settingsPath := filepath.Join(dataDir, "settings.json")
	st, err := settings.Open(settingsPath)
	if err != nil {
		return fmt.Errorf("打开配置失败: %w", err)
	}
	cfg := st.Get()
	// codex 二进制解析优先级：显式 -codex-bin / CODEX_BINARY > settings.CodexBinary > 托管版本 > PATH("codex")。
	// 托管版本路径做成动态函数，切换版本并重启 app-server 后立刻生效。
	cm, err := codexbin.Open(filepath.Join(dataDir, "codex", "versions"))
	if err != nil {
		return fmt.Errorf("初始化 codex 版本托管失败: %w", err)
	}
	resolveBin := func() string {
		if codexBin != "" {
			return codexBin
		}
		if b := st.Get().CodexBinary; b != "" {
			return b
		}
		if managed, err := cm.BinPath(); err == nil && managed != "" {
			return managed
		}
		return "codex"
	}
	bin := resolveBin()

	guard := authz.New()
	// 登录会话表落盘：重启进程/升级应用不再把已登录的设备全部踢下线。
	// 密码摘要与登录有效期由 gateway.New 现读设置接入（设置页可运行期改）。
	// 读不出来（坏文件 / 权限）只记一条日志，用户重登一次即可，不阻塞启动。
	if err := guard.SetSessionStore(filepath.Join(dataDir, "access_sessions.json")); err != nil {
		log.Printf("读取登录会话表失败（已登录设备需要重新登录）: %v", err)
	}

	// 「设置 → 加速」的代理：子进程环境（codex app-server、git）、面板自己的 HTTP
	// 请求（拉模型列表、下载 codex）共用同一份，逐次现读设置。
	// 注意：代理是**进程启动参数**，改完要重启 app-server 才生效（设置页保存时会重启）。
	proxyNow := func() string { return st.Get().ProxyURL }
	codexbin.SetProxySource(proxyNow)
	gitctl.SetProxySource(proxyNow)
	gateway.SetProxySource(proxyNow)
	// 托管运行时的下载同样走面板自己的出站请求（「设置 → 加速」的代理）。
	runtimebin.SetProxySource(proxyNow)
	browserbin.SetProxySource(proxyNow)
	officebin.SetProxySource(proxyNow)
	officefonts.SetProxySource(proxyNow)
	clitool.SetProxySource(proxyNow)

	// 「设置 → 运行时」的托管运行时：语言运行时（Node.js + Python + Python 库）、
	// 内置浏览器、Office 引擎与中文字体、可选 CLI（gh / glab / lark-cli / dws / wecom-cli）。
	// 全部落在数据目录下，可整目录删除重装；不进系统 PATH，靠 EnvProvider 注入。
	// **不托管命令沙箱依赖**：codex 自己的沙箱用它 vendor 树里自带的 bwrap。
	runtimeDir := filepath.Join(dataDir, "runtime")
	// PATH 里注入的稳定命令目录（软链到当前生效版本的 node / python / CLI）。
	runtimeBinDir := filepath.Join(runtimeDir, "bin")
	runtimeMgr, err := runtimebin.Open(runtimeDir)
	if err != nil {
		return fmt.Errorf("初始化托管运行时失败: %w", err)
	}
	// Python 库（docx / xlsx / pptx）的版本表由 officebin 定，runtimebin 只负责装。
	pkgs := officebin.PyPkgs()
	rp := make([]runtimebin.PyPkg, 0, len(pkgs))
	for _, p := range pkgs {
		rp = append(rp, runtimebin.PyPkg{Name: p.Name, Version: p.Version})
	}
	runtimeMgr.SetPyPackages(rp)

	browserMgr, err := browserbin.Open(filepath.Join(runtimeDir, "browser"))
	if err != nil {
		return fmt.Errorf("初始化内置浏览器运行时失败: %w", err)
	}
	officeMgr, err := officebin.Open(filepath.Join(runtimeDir, "office"))
	if err != nil {
		return fmt.Errorf("初始化 Office 引擎运行时失败: %w", err)
	}
	fontsMgr, err := officefonts.Open(filepath.Join(runtimeDir, "office"))
	if err != nil {
		return fmt.Errorf("初始化中文字体运行时失败: %w", err)
	}
	// 依赖方向：browserbin / officebin 需要 node（与 Python venv）的路径；
	// officebin 需要字体管理器。两者都用接口注入，包之间不互相 import。
	browserMgr.SetRuntimes(runtimeMgr)
	officeMgr.SetRuntimes(runtimeAdapter{runtimeMgr})
	officeMgr.SetFonts(fontsMgr)
	// 自检必须在 SetRuntimes / SetFonts 都接上之后再做（见 officebin.Warmup 的注释）。
	officeMgr.Warmup()

	// 可选 CLI：gh / glab / lark-cli / dws / wecom-cli，各自独立目录。
	ghToolMgr := clitool.New(clitool.ToolGH, filepath.Join(dataDir, "clitool", "gh"))
	glabToolMgr := clitool.New(clitool.ToolGlab, filepath.Join(dataDir, "clitool", "glab"))
	larkCLIMgr := clitool.New(clitool.ToolLark, filepath.Join(dataDir, "clitool", "lark-cli"))
	dwsCLIMgr := clitool.New(clitool.ToolDWS, filepath.Join(dataDir, "clitool", "dws"))
	wecomCLIMgr := clitool.New(clitool.ToolWeCom, filepath.Join(dataDir, "clitool", "wecom-cli"))

	h := hub.New()
	resolveEnv := func() []string {
		cur := st.Get()
		b := resolveBin()
		home := resolveDataCodexHome(cur.CodexHome, dataDir)
		env := codexenv.ChildEnv(home, b)
		// 飞牛部署下把子进程 HOME 也指到数据根目录：缓存、~/.config 等全部落在 ${TRIM_PKGVAR} 里。
		if pv := strings.TrimSpace(os.Getenv("TRIM_PKGVAR")); pv != "" {
			out := env[:0]
			for _, kv := range env {
				if !strings.HasPrefix(kv, "HOME=") {
					out = append(out, kv)
				}
			}
			env = append(out, "HOME="+dataDir)
		}
		// 托管运行时的命令插到 PATH 最前：模型在 shell 工具里敲 `node` / `python3`
		// 要解析到托管那份（系统的 python3 在 Debian 12 上是 EXTERNALLY-MANAGED）。
		//
		//   - node 与可选 CLI 走**稳定 bin 目录**（runtimeBinDir 里的软链由 gateway
		//     在装/删运行时后重刷，见 internal/runtimepath）：放稳定目录而不是带版本号
		//     的真实目录，是因为 PATH 是进程启动参数——版本目录换了就得重启 app-server
		//     （会打断正在跑的会话）。
		//   - Python 的 venv bin **原样**放进 PATH（不经软链）：CPython 靠
		//     sys.executable 向上找 pyvenv.cfg 判定自己是不是在 venv 里，经软链启动会
		//     退回基础解释器（`import docx` 报 ModuleNotFoundError，实测）。venv 路径
		//     `python/office-venv` 是固定的，升级 Python 只换里面的符号链接。
		env = codexenv.PrependPath(env, runtimeBinDir, runtimeMgr.PythonPathDir())
		// 代理与 npm 镜像源（也是进程启动参数，见 codexenv.WithProxy）。
		return codexenv.WithProxy(env, cur.ProxyURL, cur.NpmMirrorValue())
	}
	mgr := manager.New(manager.Options{
		Binary:          bin,
		Env:             resolveEnv(),
		EnvProvider:     resolveEnv,
		ClientVersion:   version,
		ExperimentalApi: true,
		Emitter:         h,
		BinaryProvider:  resolveBin,
	})
	if err := mgr.Start(); err != nil {
		log.Printf("app-server 启动失败（稍后重试）: %v", err)
	}
	defer mgr.Close()

	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			mgr.ReclaimIdle(30 * time.Minute)
		}
	}()

	convs, err := conversation.Open(filepath.Join(dataDir, "conversations.json"))
	if err != nil {
		return fmt.Errorf("打开会话记录失败: %w", err)
	}

	// 工作区白名单：seed 是「开箱即用的默认工作区」——飞牛下就是 data-share 挂出来的
	// /vol1/@appshare/Codex（codex 默认已获授权的那个共享目录），而不是进程 cwd（飞牛启动器
	// 拉起来时 cwd 是 `/`，把整个文件系统当工作区毫无意义）。
	appName := resolveTrimAppName()
	wsStore, err := workspace.Open(filepath.Join(dataDir, "workspaces.json"), defaultWorkspaceSeed(cfg.DefaultCwd, appName))
	if err != nil {
		return err
	}

	// 飞牛目录授权接口（apiscope unix socket）。非飞牛部署也能启动。
	trimSock := strings.TrimSpace(os.Getenv("CODEXWEBUI_TRIM_SOCKET"))
	dirAuth := trimapi.New(trimSock, appName, func() string { return os.Getenv("TRIM_API_TOKEN") })

	termMgr := terminal.NewManager(terminal.Options{})
	defer termMgr.CloseAll()

	// Token 用量账本（定时扫 codex rollout，按 UTC 小时 × 模型累计；见 internal/usagestat）。
	// 扫描目标 CODEX_HOME 与拉起 codex 子进程用的是同一份解析逻辑（resolveDataCodexHome）。
	usageStore, usageErr := usagestat.Open(filepath.Join(dataDir, "usage"))
	if usageErr != nil {
		log.Printf("用量统计不可用: %v", usageErr)
		usageStore = nil
	} else if err := usageStore.SetEnabled(st.Get().UsageStatsEnabled); err != nil {
		log.Printf("写入用量统计开关失败: %v", err)
	}

	assets, _ := webui.FS()
	srv := gateway.New(gateway.Deps{
		Settings:      st,
		Guard:         guard,
		Hub:           h,
		Manager:       mgr,
		History:       history.New(mgr.Caller()),
		Conversations: convs,
		Terminals:     termMgr,
		DataDir:       dataDir,
		DirAuth:       dirAuth,
		DirsProtected: gateway.ProtectedDirs(dataDir, cfg.CodexHome),
		Workspaces:    wsStore,
		BaseURL:       baseURL,
		TrimApp:       appName,
		CodexBin:      cm,
		CodexBinary:   resolveBin,
		Runtimes:      runtimeMgr,
		Browser:       browserMgr,
		Office:        officeMgr,
		GH:            ghToolMgr,
		Glab:          glabToolMgr,
		LarkCLI:       larkCLIMgr,
		DWS:           dwsCLIMgr,
		WeComCLI:      wecomCLIMgr,
		RuntimeBinDir: runtimeBinDir,
		Usage:         usageStore,
		CodexHome:     func() string { return resolveDataCodexHome(st.Get().CodexHome, dataDir) },
		Version:       version,
		Assets:        assets,
	})
	// 没有 threadId 的通知（MCP OAuth 授权完成等）转给网关处理——按 threadId 分派会丢掉它们。
	mgr.SetGlobalNotification(srv.OnGlobalNotification)
	// decode 统计的旁路观察者：把 thread 量到的 decode 样本累进 conversations.json。
	h.SetObserver(srv.ObserveThreadEvent)

	// 内置 MCP 服务（codexwebui-browser / codexwebui-office）：幂等写进 codex 的
	// config.toml（两条都无条件注册，运行时装没装都写）。失败只记日志——注册不上
	// 不影响面板自己用，最多是模型看不到那几个工具。
	if err := srv.EnsureBuiltinMCP(); err != nil {
		log.Printf("同步内置 MCP 服务失败: %v", err)
	}

	ctx, stopSig := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stopSig()

	// 后台定时扫 rollout（首次立刻扫一轮，增量续读）。
	go srv.StartUsageScanLoop(ctx)

	errCh := make(chan error, 2)

	// 端口访问（TCP 直连通道）：默认关闭，开启后才监听。绑定失败**不退出进程**：
	// 用户还要进设置页改端口，失败原因记进 TCPStatus 给 /api/info 展示。
	// 端口与开关都在设置页里改，保存时先真的 bind 一次再落盘。
	if st.Get().TCPEnabled {
		port := st.TCPPort()
		if err := srv.ListenTCP(port); err != nil {
			log.Printf("端口访问端口 %d 监听失败（可在「设置 → 访问」里改端口后重试）: %v", port, err)
		} else {
			log.Printf("codex-webui %s 端口访问监听 %s:%d", version, gateway.TCPListenHost, port)
		}
	}
	defer srv.CloseTCP()

	// 调试通道（-addr / CODEXWEBUI_ADDR）：只绑回环、免访问密码，给本机排障与
	// 前端联调用（vite 代理指向 127.0.0.1:8787）。非回环地址会被改写成 127.0.0.1。
	// CODEXWEBUI_TCP_OFF=1 时连调试通道也不开（飞牛启动脚本用它声明「不要任何 TCP 监听」）。
	debugListening := false
	if strings.TrimSpace(debugAddr) != "" && os.Getenv("CODEXWEBUI_TCP_OFF") != "1" {
		norm, err := gateway.NormalizeDebugAddr(debugAddr)
		if err != nil {
			return fmt.Errorf("调试通道地址非法: %w", err)
		}
		if err := srv.ListenDebug(norm); err != nil {
			log.Printf("调试通道 %s 监听失败: %v", norm, err)
		} else {
			actual, _ := srv.DebugStatus()
			log.Printf("codex-webui %s 调试通道监听 http://%s/（仅回环、免访问密码）", version, actual)
			debugListening = true
		}
		defer srv.CloseDebug()
	}

	if sockPath != "" {
		_ = os.Remove(sockPath)
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			return fmt.Errorf("unix socket 监听 %s 失败: %w", sockPath, err)
		}
		if err := os.Chmod(sockPath, 0o666); err != nil {
			_ = ln.Close()
			return fmt.Errorf("chmod socket: %w", err)
		}
		defer os.Remove(sockPath)
		go func() {
			httpSrv := &http.Server{Handler: srv.ChannelHandler(gateway.ChannelUnix, baseURL), ReadHeaderTimeout: 10 * time.Second}
			go func() {
				<-ctx.Done()
				_ = httpSrv.Close()
			}()
			if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
				errCh <- err
			}
		}()
		log.Printf("codex-webui %s 监听 unix socket %s（前缀 %s）", version, sockPath, baseURL)
	}

	if sockPath == "" && !debugListening && !st.Get().TCPEnabled {
		return errors.New("没有任何入口在监听（unix socket / 端口访问 / 调试通道都未开启）")
	}

	select {
	case err := <-errCh:
		stopSig()
		return err
	case <-ctx.Done():
		return nil
	}
}

// baseURLFromEnv 从环境变量读取网关子路径：
// CODEXWEBUI_BASEURL 优先，其次通用的 BASEURL（飞牛启动脚本注入的变量名）。
func baseURLFromEnv() string {
	if v := strings.TrimSpace(os.Getenv("CODEXWEBUI_BASEURL")); v != "" {
		return normalizeBaseURL(v)
	}
	return normalizeBaseURL(os.Getenv("BASEURL"))
}

// sockFromEnv 读取 unix socket 监听路径（CODEXWEBUI_SOCK > CODEXWEBUI_ADMIN_SOCK > ADMIN_SOCK）。
func sockFromEnv() string {
	for _, k := range []string{"CODEXWEBUI_SOCK", "CODEXWEBUI_ADMIN_SOCK", "ADMIN_SOCK"} {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

// normalizeBaseURL 规范化子路径：补前导斜杠、去尾斜杠；空或 "/" 表示无前缀。
func normalizeBaseURL(b string) string {
	b = strings.TrimSpace(b)
	if b == "" || b == "/" {
		return ""
	}
	if !strings.HasPrefix(b, "/") {
		b = "/" + b
	}
	return strings.TrimRight(b, "/")
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// defaultWorkspaceSeed 决定「开箱即用的默认工作区」：workspaces.json 还不存在时用它播种。
//
// 优先级：
//  1. 设置里的 defaultCwd；
//  2. CODEXWEBUI_PROJECTS_ROOT；
//  3. 飞牛的 data-share 目录（TRIM_DATA_SHARE_PATHS，如 /vol1/@appshare/Codex）——
//     安装包在 config/resource 里声明了 `data-share: Codex`，这个共享目录默认就授权给了
//     本应用，是唯一「不用申请 ACL 就能读写」的用户可见目录，理应是默认工作区；
//  4. 飞牛部署下 /vol1/@appshare/<包名>（从 SSH 手动启动时没有 TRIM_DATA_SHARE_PATHS 的兜底）；
//  5. 进程 cwd。
//
// **根目录 `/` 一律不采用**：飞牛启动器拉起的进程 cwd 就是 `/`（cmd/main 没有 cd），
// 拿它当工作区等于把整个文件系统交给 codex。全部候选都不可用时返回 ""（不播种）。
func defaultWorkspaceSeed(defaultCwd, appName string) string {
	candidates := []string{
		defaultCwd,
		os.Getenv("CODEXWEBUI_PROJECTS_ROOT"),
	}
	candidates = append(candidates, fnShareDirs()...)
	// 只在飞牛部署下补 appshare 兜底：普通 Linux 上 /vol1/@appshare/<名字> 没有意义。
	if strings.TrimSpace(os.Getenv("TRIM_PKGVAR")) != "" && appName != "" {
		candidates = append(candidates, filepath.Join("/vol1/@appshare", appName))
	}
	if wd, err := os.Getwd(); err == nil {
		candidates = append(candidates, wd)
	}
	for _, c := range candidates {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		abs, err := filepath.Abs(c)
		if err != nil {
			continue
		}
		abs = filepath.Clean(abs)
		if abs == string(filepath.Separator) {
			continue
		}
		if st, err := os.Stat(abs); err == nil && st.IsDir() {
			return abs
		}
	}
	return ""
}

// fnShareDirs 取飞牛给本应用挂的 data-share 目录（TRIM_DATA_SHARE_PATHS，冒号分隔，可能多个）。
//
// 环境变量只在由飞牛启动器拉起时存在；从 SSH 手动启动拿不到，调用方会继续往下回落。
func fnShareDirs() []string {
	raw := strings.TrimSpace(os.Getenv("TRIM_DATA_SHARE_PATHS"))
	if raw == "" {
		return nil
	}
	var out []string
	for _, p := range strings.Split(raw, ":") {
		if p = strings.TrimSpace(p); p != "" && filepath.IsAbs(p) {
			out = append(out, p)
		}
	}
	return out
}

func defaultDataDir() string {
	// 飞牛部署统一把数据根目录定为 ${TRIM_PKGVAR}：settings、会话映射、工作区白名单、
	// 托管 codex 版本与 CODEX_HOME 全部直接落在这个目录下，不再另建 codex-webui/ 子目录。
	if v := strings.TrimSpace(os.Getenv("TRIM_PKGVAR")); v != "" {
		return strings.TrimRight(v, "/")
	}
	if v := os.Getenv("XDG_DATA_HOME"); v != "" {
		return filepath.Join(v, "codex-webui")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".codex-webui"
	}
	return filepath.Join(home, ".local", "share", "codex-webui")
}

// resolveTrimAppName 解析飞牛包 appname（路由授权、apiscope 调用都要用对）。
//
// 防坑：从终端手动启动二进制时会继承 shell 里其它应用的 TRIM_APPNAME（例如 ClaudeCode）。
// 判据：飞牛包数据目录 TRIM_PKGVAR（形如 /vol1/@appdata/Codex）的末级目录名就是包名；
// 两者都在且不一致时以 TRIM_PKGVAR 为准。
func resolveTrimAppName() string {
	if v := strings.TrimSpace(os.Getenv("CODEXWEBUI_TRIM_APP")); v != "" {
		return v
	}
	trimApp := strings.TrimSpace(os.Getenv("TRIM_APPNAME"))
	pv := strings.TrimSpace(os.Getenv("TRIM_PKGVAR"))
	if pv != "" && filepath.IsAbs(pv) {
		// TRIM_PKGVAR 末级目录名就是飞牛包名（例如 /vol1/@appdata/Codex → Codex），
		// 比可能被父 shell 污染的 TRIM_APPNAME 更可靠。
		return filepath.Base(strings.TrimRight(pv, "/"))
	}
	if trimApp != "" {
		return trimApp
	}
	return "Codex"
}

// resolveDataCodexHome 决定传给 codex 子进程的 CODEX_HOME：
//   - 用户在设置里显式指定了 CodexHome → 用它的（只要可写）；
//   - 否则默认用 <数据目录>/codex-home（在飞牛下即 ${TRIM_PKGVAR}/codex-home），
//     保证 codex 的配置、登录态、SQLite 与 rollout 会话文件全部落在数据根目录里，不污染系统家目录。
func resolveDataCodexHome(explicit, dataDir string) string {
	if strings.TrimSpace(explicit) != "" {
		return codexenv.ResolveHome(explicit, dataDir)
	}
	dir := filepath.Join(dataDir, "codex-home")
	if err := os.MkdirAll(dir, 0o700); err == nil {
		return dir
	}
	return codexenv.ResolveHome("", dataDir)
}

// migrateLegacyDataDir 把旧子目录 ${TRIM_PKGVAR}/codex-webui/ 下的条目搬到数据根目录。
// 跳过目标已存在的条目（重名文件留 .migrated 提示而不是覆盖用户新配置）。
func migrateLegacyDataDir(legacyDir, targetDir string) {
	entries, err := os.ReadDir(legacyDir)
	if err != nil {
		return // 没有旧目录：最常见路径，直接返回
	}
	for _, e := range entries {
		name := e.Name()
		if name == ".gitkeep" {
			continue
		}
		src := filepath.Join(legacyDir, name)
		dst := filepath.Join(targetDir, name)
		if _, err := os.Stat(dst); err == nil {
			continue // 根目录已有同名项，保留根目录的新数据
		}
		if err := os.Rename(src, dst); err != nil {
			log.Printf("迁移旧数据目录项 %s 失败（已保留在旧目录）: %v", name, err)
		}
	}
}

// runtimeAdapter 把 runtimebin.Manager 适配成 officebin.RuntimeProvider。
//
// 存在的唯一理由是避免两个包互相 import（runtimebin 不该知道 Office，
// officebin 不该知道 node 从哪来）。转换只发生在装配层。
type runtimeAdapter struct{ m *runtimebin.Manager }

func (a runtimeAdapter) NodeBin() string     { return a.m.NodeBin() }
func (a runtimeAdapter) NpmBin() string      { return a.m.NpmBin() }
func (a runtimeAdapter) NodeInstalled() bool { return a.m.NodeInstalled() }
func (a runtimeAdapter) VenvPython() string  { return a.m.VenvPython() }
func (a runtimeAdapter) VenvInstalled() bool { return a.m.VenvInstalled() }
func (a runtimeAdapter) PathDirs() []string  { return a.m.PathDirs() }

func (a runtimeAdapter) PyPkgs() []officebin.PyPkgRef {
	raw := a.m.PyPkgList()
	out := make([]officebin.PyPkgRef, 0, len(raw))
	for _, p := range raw {
		out = append(out, officebin.PyPkgRef{Name: p.Name, Version: p.Version})
	}
	return out
}
