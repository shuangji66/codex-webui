# 飞牛 fnOS 目录授权与部署约定

> 适用：把 `codex-webui` 打包成飞牛 fpk 安装包，或挂在飞牛统一网关下运行。
> 打包脚本 / 模板在 `packaging/fnos/`（本地维护、不入库）；代码侧约定见根目录 [AGENTS.md](../AGENTS.md)。

## 1. 声明 scope（`config/resource`）

查询/撤销用户授权目录调用飞牛应用开放 API，scope 必须是 `trim.file.userAccess`：

```json
{
  "api-scope": ["trim.file.userAccess"]
}
```

没声明时网关回 `200004` / `1000002`，「设置 → 目录授权」页会直接显示飞牛返回的错误码与 msg。

## 2. 网关反代到 unix socket（与 TCP 直连并存）

`codex-webui` 支持三条入口（鉴权规则对齐 ccweb，按通道判定）：

| 通道 | 监听 | 前缀（子路径） | 访问密码 | 能查/撤飞牛目录授权吗 |
|---|---|---|---|---|
| `unix` | `-sock <path>`（环境变量 `CODEXWEBUI_SOCK` / `ADMIN_SOCK`） | 环境变量 `CODEXWEBUI_BASEURL` > `BASEURL`（也可用 `-baseurl` 覆盖） | 免密（飞牛网关已验登录态） | **能**：信任网关注入的 `X-Trim-Userid` |
| `tcp`（端口访问） | 设置页开关控制，端口默认 1618，**只监听 IPv4**（`0.0.0.0`） | 根路径 `/` | 开启后必须用访问密码登录（会话令牌落盘，重启不踢人） | **不能**：拒收 `X-Trim-Userid`（防止伪造他人 uid） |
| `debug`（调试通道） | `-addr <addr>`（默认关闭；非回环地址被改写成 `127.0.0.1`） | 根路径 `/` | 免密（只绑回环 + Host 必须是回环） | **不能** |

关键行为（都有单测钉住，不要改回去）：

- **子路径只从环境变量获取**（正常部署不写死在命令行里）：优先级 `CODEXWEBUI_BASEURL` > `BASEURL`；值会做规范化（自动补前导 `/`、去掉末尾 `/`，空串或 `/` 视为根路径）。`-baseurl` 命令行参数仅在显式传入时覆盖环境变量。飞牛启动脚本注入的是 `BASEURL`（ccweb 里是 `CCWEB_BASEURL`），直接设 `CODEXWEBUI_BASEURL` 或 `BASEURL` 即可，**不要复用别的应用的 `/app/ClaudeCode` 路径**。
- 前端所有请求走 `apiUrl()` / `wsUrl()`，读取后端往 `index.html` 注入的 `<base href>`。`unix` 通道注入 `<base href="{baseURL}/">`（比如环境变量是 `/app/CodexWebUI` 就注入 `/app/CodexWebUI/`），`tcp` 通道注入 `<base href="/">`。
- **裸前缀不 301**：飞牛网关把凭据放在 query（`?token=…`）里，301 会丢 query。
- **token 现读**：后端每次调飞牛 apiscope socket 都重新 `os.Getenv("TRIM_API_TOKEN")`（重装应用后 token 会变），绝不落盘、绝不下发浏览器。
- **应用自身目录不可撤**：二进制所在目录及其安装根、数据目录（默认 `${TRIM_PKGVAR}`）、`CODEX_HOME` 设为 `protected`，撤销接口同时拒绝这些目录本身、它们的祖先与它们的子目录（含根 `/`）。
- **默认数据目录统一为 `${TRIM_PKGVAR}`**（飞牛包数据根目录，不再套 `codex-webui/` 子目录）；非飞牛环境才回落到 `$XDG_DATA_HOME/codex-webui` 或 `~/.local/share/codex-webui`。
- 飞牛部署下，`${TRIM_PKGVAR}` 目录内容布局如下（所有运行时数据都收敛在这一个目录里）：

  ```
  ${TRIM_PKGVAR}/
    settings.json           # 应用设置（含默认权限、模型等）
    conversations.json      # 本地 conversation id ↔ thread id 映射表
    workspaces.json         # 工作区白名单
    access_sessions.json    # 端口访问登录会话表（存令牌 SHA-256）
    message_queues.json     # 本地排队消息（重启后暂停，由用户恢复）
    app.pid                 # 启动脚本 pid 文件
    app.sock                # unix socket 监听文件
    codex-webui.log         # 进程标准输出/错误日志
    uploads/                # 输入框上传的附件（内容 sha256 前缀命名）
    codex-home/             # CODEX_HOME（config.toml、登录态 auth.json、SQLite state、rollout 会话）
    codex/versions/<ver>/   # 「部署」页下载的托管 codex 版本（含完整 vendor 树）
    runtime/                # 「设置 → 运行时」托管的 Node/Python/浏览器/Office/字体（bin/ 是稳定命令目录）
    clitool/                # 可选 CLI（gh / glab / lark-cli / dws / wecom-cli）
    usage/                  # 「用量」页的 token 账本
  ```

  同时子进程的 `HOME` 也被指到 `${TRIM_PKGVAR}`（避免往 `/home/<App>` 或别处写缓存/配置）。
  旧版本若曾把数据写到 `${TRIM_PKGVAR}/codex-webui/` 子目录，启动时会自动把其中的条目迁移到根目录（不覆盖已存在的同名文件）。

## 3. 授权入口（前端）

- **宿主内**（飞牛桌面微应用 iframe，或 App 内 `flutter_inappwebview` WebView）：
  `@trimjs/web-app` SDK。入口 `main.tsx` 启动时调 `primeFnosSdk()` 提前握手（宿主只在 iframe 挂载后 60 秒内应答握手）。
- **宿主外独立浏览器**（挂在飞牛网关前缀下）：
  `sdk.buildAppAuthUrl("pickUserFile" | "authorizeUserFile", {..., redirectUri: "<base>/callback", state})` 打开飞牛授权页 → 跳回 `/callback` → `AuthCallbackPage` 把 query 结果 `postMessage` 给 `window.opener` → 原页面校验 `state` 一致才认成功。
  - 先登记 `awaitRouteAuth` 再 `window.open`（防丢消息）；
  - 盯 `win.closed`（用户手动关授权页不产生回调）；
  - 弹窗被拦时提供可点击链接（`onNeedClick`）。
- **端口访问 / 调试通道**（TCP 直连、无网关前缀与宿主）：「从飞牛选择目录」按钮不显示；手动输入路径添加工作区时直接按普通目录处理（能写就加，写不进报错）。

## 4. 常见线上故障与修复（实测踩坑记录）

### 「飞牛未注入 TRIM_API_TOKEN」
原因（二选一）：
1. 包的 `config/resource` 没声明 `"api-scope": ["trim.file.userAccess"]`（只写了 `data-share`）——飞牛不会给未声明 scope 的包发 token。**改法**：在 `config/resource` 补上 `api-scope`（本机打包模板在 `packaging/fnos/config/resource`，`packaging/` 不入库），然后用有权限的账号在飞牛应用中心「停用 → 启用」该应用（重新拉起 `cmd/main` 时注入 token）。**单纯重启二进制拿不到 token，必须由飞牛启动器拉起**。
2. 应用是由 SSH / 手动 `nohup ./bin/codex-webui` 拉起的，而不是飞牛 `cmd/main` 拉起的——手动进程不会继承飞牛注入的 token。

### `WARNING: could not create PATH aliases: Permission denied` + app-server 启动 EOF
- **根因**：应用包用户在 `/etc/passwd` 里的家目录是 `/home/<App>`，但 `/home/<App>` 在 NAS 上**不存在**，`/home` 归 root 不可写。codex 默认 `CODEX_HOME = $HOME/.codex`，往那里建 SQLite 状态库失败：
  `Error: failed to initialize sqlite state runtime under /home/Codex/.codex: Permission denied`，app-server 直接退出。
- **代码层修复**：`codexenv.ResolveHome` 自动检测默认 `$HOME/.codex` 是否可写（落临时文件探测），不可写时自动回落到 `<数据目录>/codex-home`，并通过 `EnvProvider` 传给 app-server 与 `codex login` 子进程（彻底消除警告与 SQLite 崩溃）。
- **包启动脚本加固**：`cmd/main` 里也显式设 `HOME="$TRIM_PKGVAR"`、`CODEX_HOME="$TRIM_PKGVAR/codex-home"` 双保险（与 `main.go` 的 `resolveDataCodexHome` 保持一致）。

### 切换版本后「生效版本」与「运行中的版本」不一致
- **代码层修复**：`/api/codex/active` 现在**立即执行热重启**（`Manager.Restart` 先起新进程并完成 `initialize` 握手，成功后再关掉旧进程；新进程起不来则回滚 `active` 指针并保留旧进程继续服务，界面不会掉到离线）。
- 前端版本列表按 `runningVersion` 显示「运行中」徽章（之前前后端字段名 `runningVer` vs `runningVersion` 不一致导致读不到运行版本号，已修正）。
