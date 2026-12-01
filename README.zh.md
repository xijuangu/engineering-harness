<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[English](README.md)

Engineering Harness 是基于 [DS Bot](https://github.com/Fei-Craft/DS-Bot) 的工程协作预览版，运行在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 上。Chief 和你澄清需求，说明项目当前阶段和下一步，再把批准的工单交给该项目的专项 Bot。

- 首张工单开工前，可以分别配置项目 Bot 的模型和说明。执行时可在主区查看实际工单会话，也可以停止正在运行的会话。
- 实现在隔离的 Git worktree 中完成。Bot 会主动把结果交回 Chief，工单保留验证、Skill 加载、操作者和候选提交的记录。
- Standards 与 Spec 独立审查。交付门槛核对最终 SHA 上的验证与评审，之后由你明确确认合入。
- 工单中断后可接续，也可将其他 Agent 提供的提交接回同一条验证与评审路径。Chief 自动换段后继续在原聊天工作，仍可回查之前的消息。

## 安装预览版

首发包名为 `engineering-harness-ds-bot@0.1.0-preview.1`。Web 安装使用 **DSH 0.2.2-rc.1** 和 **Node.js 24**。为预览版准备独立 DSH 数据目录。原版 DS Bot 与预览版使用同一插件 ID，每个 profile 只装其中一个。

本次审计在固定的 DSH 宿主中发现 11 条依赖公告，其中 5 条高危、6 条中危。请在安装前查看受影响的版本及上游公告。[DSH 宿主依赖公告](ds-bot/README.md#dsh-runtime-advisories)

按[插件安装说明](ds-bot/README.md#install)加载预览版 `.tgz` 并准备 Matt Skills。首次打开后会出现 Chief。在 **Engineering** 中登记 Git 仓库，再给专项 Bot 配置各自的模型与说明，然后开始第一张工单。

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
