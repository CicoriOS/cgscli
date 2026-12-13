# cgscli

本项目为 **Cicori Open Source** 项目。

cgscli 是 Cicori Good Service的命令行客户端，也是 [CGS Desktop](https://github.com/CicoriOS/cgs-desktop) 在本机运行对话与工具的核心。它基于 [Oh-My-Pi](https://github.com/can1357/oh-my-pi)(omp)——**cgscli 就是我们发行的 omp**:一个打了补丁、预装了 CGS 扩展的构建。

## 安装与使用

需要 [Bun](https://bun.sh)。

```sh
bun add -g @cicori/cgs
cgs
```

进入后输入 `/login`,选择 CGS,用设备流程登录。登录后即可使用 Cicori AI 网关提供的各家模型。

正式包绑定 CGS API，登录和推理使用内置的官方入口及站点域名发现。运行时设置 `CGS_BASE_URL` 不会切换站点。

`/agents` 打开 Agent 管理界面。若要用云端默认模型布局覆盖本地布局并重新跟随云端更新，请使用 `/agents-layout sync`。

`/agents` opens the agent dashboard. Use `/agents-layout sync` to replace your local model layout with the cloud default and follow future cloud updates.

`cgs usage`、`cgs usage --json` 与 TUI `/usage` 可查看云端订阅的供应商额度池。窗口显示平均剩余比例、下次重置时间及部分、旧值或未知状态，钱包与本地订阅沿用各自的额度行。

站点启用 **CGS Instant** 后，新用户首次对话默认使用它。对话、标题、旁路提问和压缩共用免费额度；联网搜索和模型审核另行计费。Instant 不支持子代理，同一账号一次只能发起一个 Instant 请求。用 `cgs usage` 或 `/usage` 查看剩余比例及下次刷新时间。额度用尽后可等待刷新，或明确切换当前会话到主 Agent；不会自动切换或重发。

桌面版会自动安装并管理这份核心,通常不需要手动安装。

桌面托管的 CLI 默认随桌面更新。需要单独强制更新时，建议先退出桌面，再运行 `cgs update --force`。

Desktop-managed installs normally update through CGS Desktop. To force a CLI-only update, quit CGS Desktop and run `cgs update --force`.

CGS Connect 或账号后台同步故障会在 TUI 内提示，不会直接写到终端。远程访问可先用 `/connect status` 检查；进一步诊断查看 CGS 配置根目录下的 OMP `logs/` 轮转日志。

中继连接连续三次未能完成 WebSocket 握手时，Connect 会检查当前节点的 HTTP 健康状态。探活失败就尝试其他节点；探活通过但连续六次仍无法握手，也会尝试其他健康节点。成功打开连接后重新计数。

CGS 推理请求首发后最多再发送三次，恢复会话和备用模型共用这个上限。模型没有可用配置或被管理员停用时，当前模型立即停止重试，默认熔断五分钟；连续五次临时故障则熔断一分钟。只有显式配置的 `retry.fallbackChains` 可以触发备用模型。网关返回 `429 retry_limit_exceeded` 时，客户端按 `Retry-After` 冷却对应账号或模型，不会切换凭据。

`/report` 可提交当前会话的问题。Safeguard 命中关键词规则后，TUI 会提示该命令，桌面端可点「打开报告」。填写说明并确认诊断文件清单后才上传。如果获取上传许可时连接中断，请重新提交；客户端不会自动重发这一步。

Use `/report` to report an issue with the current session. A Safeguard keyword match shows a reminder in the TUI or an **Open report** button on desktop. Nothing is uploaded until you confirm the diagnostic file list. If the connection drops while preparing the upload, submit again; the client does not automatically replay the request for upload permission.

Safeguard 模型审核总计最多 28 秒。网络故障最多重试三次；模型审核失败或重试耗尽后转人工确认，无明确批准则不执行。

## 这个仓库里有什么

| 路径 | 内容 |
|---|---|
| `packages/wire` | 消息契约(`Duplex`、hello/welcome、各消息族)、TSP 的 APC 分帧、重放缓冲 |
| `packages/connect` | cgsconnect:配置与隔离、pty 与 TSP 宿主、会话、协议服务、`router/`(API 直连优先 + 中继隧道)、`providers/`(通道、模型清单、会话身份、本地代理)、`remote/`(端到端加密的中继连接)、`desktop/`(桌面端 sidecar) |
| `plugin/omp-extension` | 预装的 omp 扩展:CGS 登录、按 cgsconnect 的清单注册订阅通道、用量、未知工具的引导 |
| `patches/` | 对 omp 的补丁序列(MIT 许可,见 `patches/LICENSE`) |
| `scripts/` | 拉取 omp(`fetch-omp`)、重放补丁(`replay-patches`)、打包(`pack-release`)、冒烟(`smoke-release`) 等 |
| `docker/` | 构建补丁后的 omp 所用的镜像与脚本 |
| `omp.lock.json` | 固定的 omp 提交 |

## 开发

Gemini (`cgs-antigravity`) 收到 `rotate=1` 的失败响应后，仅在允许重试且共享预算未耗尽时，用新会话标识重建一次请求，保留对话和工具结果。

```sh
bun install --frozen-lockfile
bun test                      # 客户端、扩展和构建脚本
bun run typecheck
```

### 模块补丁与本机构建

`patches/` 存放相对 `omp.lock.json` 的 13 个模块补丁，按文件名前缀顺序整体重放。每个上游文件只出现一次。补丁头保留原功能编号、原因、上游状态和移除条件。

| 序号 | 上游模块 |
|---|---|
| 0001–0005 | `utils`、`catalog`、`ai`、`agent`、`stats` |
| 0006–0010 | `coding-agent` 的 daemon、会话与任务、工具与扩展、交互与 RPC、CLI 与配置 |
| 0011–0013 | Web 客户端、SDK、文档 |

使用空构建目录、Bun 1.4.4 和上游 `rust-toolchain.toml` 指定的工具链。下面在仓库根目录执行，`N` 为显式指定的本地打包后缀（与目标版本一致，格式为 `N` 或 `N.M`）。

```sh
bun scripts/gen-domains.ts --check
bun scripts/fetch-omp.ts .build/omp
bun scripts/replay-patches.ts .build/omp
bun scripts/brand-commands.ts .build/omp --check
(cd .build/omp && bun install --ignore-scripts --frozen-lockfile && bun run build:native)
(cd .build/omp/packages/coding-agent && bun run build && bun run gen:bundle)
bun scripts/pack-release.ts "${N:?set N}" --omp-dir .build/omp --out-dir .build/release
bun scripts/smoke-release.ts ".build/release/cicori-cgs-19.2.1-cgs.$N.tgz"
```

更新补丁时先把实现和测试归入对应模块，再用 `git format-patch` 生成序列。仅重组时，新旧序列从同一提交重放后的 `git rev-parse HEAD^{tree}` 必须相同。`bun scripts/patch-limits.ts` 可统计补丁数与文件数。

公开仓库的安装冒烟验证正式包的启动器、daemon 和扩展加载，不需要登录。服务器协议测试在同级 `cgsapi` 仓库，使用本仓库的源码和已安装依赖：

```sh
(cd ../cgsapi && bun test ./tests/cgscli)
bun ../cgsapi/tests/cgscli/smoke-release.ts .build/omp "${N:?set N}"
```

协议冒烟会在临时目录构建单独的测试包。只有在运行 `pack-release.ts` **构建时**显式设置 `CGS_BUILD_BASE_URL` 才会绑定替代站点；该包不回落到正式入口，不得发布。

发布:推送形如 `v<omp 版本>-cgs.<N>[.<M>]` 的 tag,由 GitHub Actions 构建打补丁后的 omp、打包并冒烟测试,再发布到 npm 的 `@cicori/cgs`。修复发布小版本 `N.M`,大版本 `N` 由所有者决定。

## 设计文档

架构、协议、提供方适配、远程访问与发布流程的设计文档是专有资产。文档设计与代码实现是分开授权的。

## 许可证

AGPL-3.0-only，见 [LICENSE](./LICENSE)；`patches/` 为 MIT。第三方声明见 [NOTICE](./NOTICE)。MIT之外的部分，分发必须保留Cicori Good Service署名及其官网URL。
