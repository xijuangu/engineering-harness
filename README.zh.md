<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[English](README.md)

Engineering Harness 是面向本地 Git 项目的多 Bot 工程协作工具。你在 **Chief** 的聊天里讨论需求、确认验收条件、决定何时开工和合入。专项 Bot 负责实现、验证和评审。交付时，你可以看到候选提交、实际跑过的检查，以及评审员分别给出的结论。

Chief 会结合你确认过的决策和工单进展，告诉你项目走到哪一步、接下来做什么、为什么。它按需要选用 Matt Skills，例如先澄清尚未定下的设计，把范围明确的改动写成一张小工单，或把跨会话的工作拆成有依赖关系的多张工单。项目基于 DS Bot，运行在 DeepSeek Harness（DSH）上。 [DS Bot](https://github.com/Fei-Craft/DS-Bot) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Matt Skills](https://github.com/mattpocock/skills)

## 一张工单怎么走完

比如，要给项目里的命令行工具加 JSON 导出。

1. **确认要做什么。** 和 Chief 定下导出的字段，以及没有数据时返回 `[]` 等验收条件。Chief 把这些决定写进规格与工单，由你确认开工。
2. **实现并验证。** 系统为 Implementer 开一个任务会话，由它在隔离的 Git worktree（独立工作目录）里改代码、跑项目检查。你可以继续在原聊天里和 Chief 讨论，也可以从 Bot 详情或工程面板打开任务会话，在主区查看进展或停止正在运行的任务。
3. **独立评审同一个提交。** Standards 核对仓库的工程规范，Spec 核对批准的需求，例如空结果是否真输出 `[]`。两者各自在新的只读会话中评审。如果候选提交在评审后变了，新的提交需要自己的验证和评审。
4. **收到结果，再决定合入。** 工单结束后，回执会主动回到 Chief 的原聊天，记录候选 SHA、检查结果、实际加载的 Skill 和评审结论。你可以在工程面板查看 Diff，确认最终提交后再授权合入。

## 项目里有哪些 Bot

登记项目后，专项 Bot 会出现在该项目的侧栏分区里。开工前可以逐个设置模型和职责说明，也可以直接打开它们的聊天和任务记录。除上面单票流程中的 Implementer、Standards 和 Spec 外，还有这些角色。

| Bot | 什么时候用 |
| --- | --- |
| Verifier | 你或其他 Agent 已经写好一个本地提交时，把它接回工单，由 Verifier 在隔离目录里重跑项目检查，再进入双轴评审。 |
| Merger | 几张有依赖的工单需要一起交付时，按依赖顺序集成候选并运行组合验证，评审针对最终集成提交。 |
| Researcher | 需要查证技术事实或比较方案时，查资料并带来源交回结论。 |
| Prototyper | 需要先看到交互或行为再定方案时，做一个可试用的原型。 |
| Debugger | 遇到故障或性能回退时，建立可重复的复现并定位问题。 |
| Architect | 模块难改或边界不清时，读相关代码并提出有依据的改进。 |

工单中断后，可以从保留的 worktree 接着做。Chief 的长会话会自动换段，你仍在原聊天继续，并可以回查之前批准过的需求和决策。

## 安装预览版

首发包名为 `engineering-harness-ds-bot@0.1.0-preview.1`。Web 安装使用 **DSH 0.2.2-rc.1** 和 **Node.js 24**。为预览版准备独立 DSH 数据目录。原版 DS Bot 与预览版使用同一插件 ID，每个 profile 只装其中一个。

本次审计在固定的 DSH 宿主中发现 11 条依赖公告，其中 5 条高危、6 条中危。请在安装前查看受影响的版本及上游公告。[DSH 宿主依赖公告](ds-bot/README.md#dsh-runtime-advisories)

从预览版发布页下载 `.tgz`，按插件安装说明加载并准备 Matt Skills。首次打开后会出现 Chief。在 **Engineering** 中登记 Git 仓库，再给专项 Bot 配置各自的模型与说明，然后开始第一张工单。 [预览版下载](https://github.com/xijuangu/engineering-harness/releases/tag/v0.1.0-preview.1) · [插件安装说明](ds-bot/README.md#install)

## 从源码启动

在 macOS 或 Linux 的源码目录中执行：

```sh
npm ci --prefix ds-bot
npm run harness --prefix ds-bot
git clone https://github.com/mattpocock/skills.git ../mattpocock-skills
git -C ../mattpocock-skills checkout --detach d65391149dbb5fe76478e76fa8d5122b2aa5a70e
./start-web.sh --skills ../mattpocock-skills --repo /path/to/git-project
```

启动器使用源码内的浏览器 bundle，默认启用独立数据目录并监听本机。可以用 `--home /path/to/preview-data` 选择存放位置。第一次试用可登记一个临时的本地 Git 仓库。

## 开发与兼容性

[开发和打包命令](README.md#development)包含单测、lint、bundle 检查及脚本模型的工程流程回归。首发提供源码归档和 DSH 插件包。DSH 与 Matt Skills 分开安装。升级依赖时，先在独立数据目录复跑工程流程。

预览版问题可提交到本 Fork 的 Issues。请附版本或提交号、DSH 版本、操作系统和复现步骤。分享前请删除凭证、本机路径和聊天内容。

## 许可

Apache-2.0。见 [LICENSE](LICENSE)、[NOTICE](NOTICE)、[打包依赖许可](ds-bot/THIRD_PARTY_LICENSES.txt)和[相对上游的变更](FORK_CHANGES.md)。
