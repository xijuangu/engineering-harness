<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# 参与 Engineering Harness

[English](CONTRIBUTING.md) · [产品方向](docs/vision.zh.md) · [架构](docs/architecture.md) · [工程约定](AGENTS.md)

## 协作方式

以此仓库的 `main` 为开发和合入基线。从最新主分支新建 `fix/`、`feat/`、`docs/` 或 `chore/` 分支。保留已共享的历史，解决生成文件冲突时从合并后的源码重建。每次变更只处理一个目标。

先看[领域术语](CONTEXT.md)和[重要决定](docs/adr/)。工作计划可用[本地工单](docs/agents/issue-tracker.md)。已分配给他人或标有 `maintainer` 的事项先与维护者沟通。对外提 PR 时关联已有问题，说明变更理由、验证结果、未覆盖项和用户可见变化。公开截图、日志前先脱敏。

## 搭建环境与测试

从[中文安装说明](README.zh.md#web-启动推荐)开始。执行[开发与反馈](README.zh.md#开发与反馈)里的构建、全量测试和检查。服务端改动还要跑正式 Web 演练。使用隔离的测试目录和脚本模型，额外的真实模型评测需要授权。遵守 [AGENTS 规则](AGENTS.md)及[界面规范](docs/design/ui-standard.md)。核对[交接评测](docs/evaluation/README.md)与[发行说明](docs/dev/release-checklist.md)。

## 目录结构

| 路径 | 内容 |
|---|---|
| `ds-bot/index.js`、`ds-bot/src/host/` | 服务端：Bot 名册与存储、工具、回合与投递、群聊、对话分段与搜索索引、图片、Bot 浏览器桥接、`api/bot` 通道 |
| `ds-bot/src/client/` | 浏览器端：侧栏、聊天、面板与对话框、主题、角色、Bot 浏览器面板 |
| `ds-bot/client.js` | 由 `scripts/build-client.mjs` 从 `src/client/` 生成。它被提交进仓库，这样用 Git 安装时不需要构建 |
| `ds-bot/web-search.js` | `auto` 网页搜索提供方。不依赖 Bot 团队代码 |
| `ds-bot/cordis.patch.yml` | 插件带的 profile patch |
| `ds-bot/test/` | 单元测试和测试数据 |
| `ds-bot/dev/` | 单元测试用的 DSH 包（`harness/`）、模拟模型、测试台、冒烟测试、角色生成器、Linux 上的 Desktop 脚本，以及两个用真实模型的工具：上下文管家评测和日志转发 |

## 写改动

- 一个改动只做一件事。
- 不要手改 `client.js`。改 `src/client/`，运行 `npm run build`，两者一起提交。
- 在 `src/client/` 里，颜色用 `--bt-*` 变量，圆角只用 4、6、8、10、12、16、18、20、22、999px 和 50% 这几档，弹簧用 `motion.js` 里的。有单元测试检查这三项。测试之前就写成的地方列在 `test/style-debt.json` 里，这份清单只减不增。改掉一处后，运行 `node scripts/style-debt.mjs --write` 更新清单。
- 跟随改动周围代码的风格。只有当代码本身看不出原因时才写注释。
- 提交说明用英文。标题简短，用祈使句（如 "Keep group replies visible"），在正文里写原因。
- 提交的作者是做出改动的人。用 AI 工具辅助时，不要把它加为作者，也不要加 `Co-authored-by` 行；在工具里关掉这个设置。
- 不要改 [CHANGELOG.md](CHANGELOG.md)。把用户能看到的变化写在 Pull Request 的 Changelog 一栏。

## 报告问题

[给本项目反馈](https://github.com/xijuangu/engineering-harness/issues)。附复现步骤、系统与版本，不要公开私密信息。

## 许可

Engineering Harness 使用 [Apache License 2.0](LICENSE)。提交贡献即表示你同意按同一许可授权，如该许可第 5 条所述。
