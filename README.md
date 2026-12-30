# codex-webui

把本地 `codex` CLI 包装成可视化 Web 控制台（单用户、自托管、多设备浏览器访问）。

**状态：调研完成，初始设计稿与技术选型已出，还没有代码。**
见 [docs/design.md](docs/design.md) 与 [docs/tech-selection.md](docs/tech-selection.md)。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。

## 参考源码

`refs/` 下是两份浅克隆，只在本机对照，**不进仓库**（见 `.gitignore`）：

| 目录 | 来源 | 钉住的 commit | 用途 |
|---|---|---|---|
| `refs/deepseek-harness/` | https://github.com/deepseek-ai/deepseek-harness.git | `c66d0951` | 领域模型参考：权限两维（沙箱模式 × 审批策略）、沙箱升档、子代理、审批 seam |
| `refs/claudecode-webui/` | https://github.com/shuangji66/claudecode-webui.git | `22367e6` | 外壳参考：Web 控制台形态、多设备同步、鉴权、右侧栏、设置页 |

两者都是 `--depth 1 --single-branch` 的浅克隆，需要更新时自己 `git -C refs/<name> pull --depth 1`。

## 设计口径

- **协议层自己写**：`codex app-server`（JSON-RPC 2.0 over stdio）的客户端，schema 由 `codex app-server generate-json-schema` / `generate-ts` 按版本生成。
- **领域模型参考 DSH**：沙箱三档（`read-only` / `workspace-write` / `danger-full-access`）、审批策略、升档审批、子代理（thread + `parentThreadId`）。
- **外壳参考 ccweb**：单 Go 二进制 + 内嵌前端、WebSocket 多设备同步、路径围栏、右侧栏（文件 / Git / 终端）、设置页。
- **不搬协议耦合的部分**：ccweb 的工具卡、审批卡、子代理补丁都是 claude stream-json 专属，codex 侧按 19 种 ThreadItem 重画。
