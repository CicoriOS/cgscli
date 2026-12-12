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

`/agents` 打开 Agent 管理界面。若要用云端默认模型布局覆盖本地布局并重新跟随云端更新，请使用 `/agents-layout sync`。

`/agents` opens the agent dashboard. Use `/agents-layout sync` to replace your local model layout with the cloud default and follow future cloud updates.

`cgs usage`、`cgs usage --json` 与 TUI `/usage` 可查看云端订阅的供应商额度池。窗口显示平均剩余比例、下次重置时间及部分、旧值或未知状态，钱包与本地订阅沿用各自的额度行。

站点启用 **CGS Instant** 后，新用户首次对话默认使用它。对话、标题、旁路提问和压缩共用免费额度；联网搜索和模型审核另行计费。Instant 不支持子代理，同一账号一次只能发起一个 Instant 请求。用 `cgs usage` 或 `/usage` 查看剩余比例及下次刷新时间。额度用尽后可等待刷新，或明确切换当前会话到主 Agent；不会自动切换或重发。

桌面版会自动安装并管理这份核心,通常不需要手动安装。

桌面托管的 CLI 默认随桌面更新。需要单独强制更新时，建议先退出桌面，再运行 `cgs update --force`。

Desktop-managed installs normally update through CGS Desktop. To force a CLI-only update, quit CGS Desktop and run `cgs update --force`.

CGS Connect 或账号后台同步故障会在 TUI 内提示，不会直接写到终端。远程访问可先用 `/connect status` 检查；进一步诊断查看 CGS 配置根目录下的 OMP `logs/` 轮转日志。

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

```sh
bun install
bun test                      # 全部包、扩展与脚本的测试
bunx tsc -p tsconfig.json --noEmit
```

发布:推送形如 `v<omp 版本>-cgs.<N>[.<M>]` 的 tag,由 GitHub Actions 构建打补丁后的 omp、打包并冒烟测试,再发布到 npm 的 `@cicori/cgs`。修复发布小版本 `N.M`,大版本 `N` 由所有者决定。

## 设计文档

架构、协议、提供方适配、远程访问与发布流程的设计文档是专有资产。文档设计与代码实现是分开授权的。

## 许可证

AGPL-3.0-only，见 [LICENSE](./LICENSE)；`patches/` 为 MIT。第三方声明见 [NOTICE](./NOTICE)。MIT之外的部分，分发必须保留Cicori Good Service署名及其官网URL。
