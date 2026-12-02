<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[English](README.md)

**从一句话许愿开始，交付人和 AI 都能继续维护的代码。**

Engineering Harness 把 Vibe Coding（许愿式编程）带到本地 Git 项目。你可以先说「我想要一个能暂停、继续和重置的桌面计时器」，再和 Chief 一起定清楚行为、验收条件和优先级。实现者、验证者和评审员各做自己的工作。交付留下规格、工单、测试结果、评审意见和对应的 Git 提交，后来接手的人或 AI 都能弄清楚当时为什么这样改、如何验证它，以及还剩什么要做。

Chief 根据你确认过的决策和实际工单状态，说明项目走到哪一步、接下来做什么、为什么。它按需选用 Matt Skills，从澄清设计、小工单到有依赖关系的批次。Engineering Harness 基于 DS Bot，运行在 DeepSeek Harness（DSH）上。 [DS Bot](https://github.com/Fei-Craft/DS-Bot) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Matt Skills](https://github.com/mattpocock/skills)

[Web 启动（推荐）](#web-启动推荐) · [Electron 启动（不推荐）](#electron-启动不推荐) · [第一次使用](#第一次使用) · [工单示例](#一张工单怎么走完)

## 启动前准备

下面的终端示例使用 macOS 或 Linux，需安装 Git、Node.js 24（至少 24.9）和 npm。Web 预览固定使用 DSH **0.2.2-rc.1**。对这个版本的宿主审计发现 11 条依赖公告，其中 5 条高危、6 条中危。 [受影响版本及上游公告](ds-bot/README.md#dsh-runtime-advisories)

在一个工作目录里下载固定版本的 Matt Skills。后面的命令沿用同一终端中设置的 `MATT_SKILLS_DIR`。

```sh
git clone https://github.com/mattpocock/skills.git mattpocock-skills
git -C mattpocock-skills checkout --detach d65391149dbb5fe76478e76fa8d5122b2aa5a70e
export MATT_SKILLS_DIR="$(pwd)/mattpocock-skills"
```

## Web 启动（推荐）

### 从源码启动

源码启动器会准备独立的 DSH 数据目录和 Skill 链接，并默认打开 `http://127.0.0.1:3080`。

```sh
git clone --branch v0.1.0-preview.1 https://github.com/xijuangu/engineering-harness.git
cd engineering-harness
npm ci --prefix ds-bot
npm run harness --prefix ds-bot
./start-web.sh --skills "$MATT_SKILLS_DIR" --home "$HOME/.engineering-harness-web-source"
```

这条命令把数据放在 `$HOME/.engineering-harness-web-source`。可用 `--home /path/to/data` 换一个数据目录，或加 `--repo /path/to/git-project` 预先登记 Git 项目。

### 用发布包启动

已有 DSH 的用户也可以下载插件包。为预览版使用单独的 DSH 数据目录，每个 profile 选择一个 Bot 插件。 [预览版下载](https://github.com/xijuangu/engineering-harness/releases/tag/v0.1.0-preview.1)

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.1
curl -fLO https://github.com/xijuangu/engineering-harness/releases/download/v0.1.0-preview.1/engineering-harness-ds-bot-0.1.0-preview.1.tgz

export DSH_HOME="$HOME/.engineering-harness-preview"
mkdir -p "$DSH_HOME/skills"
for skill in "$MATT_SKILLS_DIR"/skills/engineering/* "$MATT_SKILLS_DIR"/skills/productivity/*; do
  target="$DSH_HOME/skills/$(basename "$skill")"
  if [ -f "$skill/SKILL.md" ] && [ ! -e "$target" ] && [ ! -L "$target" ]; then
    ln -s "$skill" "$target"
  fi
done

dsh plugin --profile web add "$PWD/engineering-harness-ds-bot-0.1.0-preview.1.tgz"
dsh --profile web --host 127.0.0.1 --port 3080
```

服务启动后，浏览器打开 `http://127.0.0.1:3080`。

## Electron 启动（不推荐）

日常使用请选择 Web。Electron 主要供桌面联调，需要从源码安装额外的 Electron 依赖，并使用独立的数据和窗口配置。先按上面的源码步骤取得同一版本的仓库，然后在仓库根目录运行。

```sh
npm ci --prefix app
# 如果 npm 没有下载 Electron，补跑这一行
test -d app/node_modules/electron/dist || (cd app && node node_modules/electron/install.js)
# Linux 需要先运行 npm run runtime --prefix app

export DS_BOT_HOME="$HOME/.engineering-harness-electron/data"
export DS_BOT_SHELL_DATA="$HOME/.engineering-harness-electron/shell"
mkdir -p "$DS_BOT_HOME/skills"
for skill in "$MATT_SKILLS_DIR"/skills/engineering/* "$MATT_SKILLS_DIR"/skills/productivity/*; do
  target="$DS_BOT_HOME/skills/$(basename "$skill")"
  if [ -f "$skill/SKILL.md" ] && [ ! -e "$target" ] && [ ! -L "$target" ]; then
    ln -s "$skill" "$target"
  fi
done
npm start --prefix app
```

Windows 可在源码根目录用 PowerShell 执行 `.\start.ps1`。启动器默认把数据保存在 `.ds-bot-local/data`，用 `-DataRoot` 可以另选目录。开工前将固定版本 Matt Skills 中带 `SKILL.md` 的目录放进该数据目录的 `skills/`。

## 第一次使用

1. 在设置中配置你实际要用的模型服务，再给左侧的 **Chief** 选模型。
2. 打开 **Engineering**，登记一个本地 Git 仓库。项目的专项 Bot 会出现在侧栏，可以逐个配置模型和职责说明。
3. 告诉 Chief 想实现的结果。比如「给这个计时器增加暂停和继续，关闭重开后应该保留上次的设置。先和我确认边界和验收条件。」
4. 确认工单后开始执行。派工期间可以继续和 Chief 聊，也可以打开任务会话查看进展。结果会主动回到 Chief 的原聊天。

## 一张工单怎么走完

以计时器的「暂停后可以继续」为例。你和 Chief 先约定暂停期间时间不流逝、继续时接着原来的计时。**Implementer** 在独立 Git worktree 中改代码、跑测试。**Standards** 核对仓库的工程标准，**Spec** 核对暂停和继续的行为，两位评审各用只读会话查看同一个候选提交。你看过 Diff、实际检查和评审结果后再批准合入。评审过的候选如果有新提交，验证和评审也需要对应新的 SHA。

| Bot | 什么时候用 |
| --- | --- |
| Verifier | 将你或其他 Agent 做好的本地提交接回工单，重跑项目检查，再进入正式评审。 |
| Merger | 按依赖顺序集成一批工单，对最终集成提交跑组合检查。 |
| Researcher、Prototyper | 查证事实，或先做出一个能试用的方案。 |
| Debugger、Architect | 复现和定位故障，或从代码结构中找出具体的维护难点。 |

工单中断后，可从保留的 worktree 接续。Chief 的长会话会自动换段，你仍能在原聊天回查已批准的需求与决策。

## 开发与反馈

在源码根目录运行，先完成上面的 Web 依赖安装。

```sh
npm ci --prefix link
npm run build --prefix ds-bot
node ds-bot/scripts/build-client.mjs --check
npm run lint --prefix ds-bot
npm test --prefix ds-bot
```

脚本模型的工程验收使用临时 Git 仓库和独立数据目录。

```sh
node ds-bot/dev/engineering-smoke.mjs "$MATT_SKILLS_DIR" /tmp/engineering-preview-evidence \
  --continuity --launcher ./start-web.sh
```

发布反馈请带上版本、DSH 版本、操作系统和复现步骤。分享前去除凭证、本机路径和聊天内容。 [提交反馈](https://github.com/xijuangu/engineering-harness/issues/new)

## 许可

Apache-2.0。 [许可证](LICENSE) · [署名与许可声明](NOTICE) · [打包依赖许可](ds-bot/THIRD_PARTY_LICENSES.txt) · [相对上游的变更](FORK_CHANGES.md)
