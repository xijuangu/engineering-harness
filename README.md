<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[简体中文](README.zh.md)

**Start with a wish. Ship code people and AI can maintain.**

Engineering Harness brings vibe coding to local Git projects. Start with “I want a desktop timer I can pause, resume, and reset.” Work out the behavior and acceptance criteria with Chief. Chief can make a small authorized change directly. When several Bots work together, a ticket records implementation, checks and reviews. Leave lasting decisions and repeatable checks in the repository so the next person or AI can understand what changed and why.

Chief uses your confirmed decisions and ticket status to explain where the project stands, what comes next, and why. It applies the Matt Skills that fit the work, from clarifying a design to writing a small ticket or planning a batch of dependent changes. Engineering Harness builds on DS Bot and runs on DeepSeek Harness (DSH). [DS Bot](https://github.com/Fei-Craft/DS-Bot) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Matt Skills](https://github.com/mattpocock/skills)

[Web (recommended)](#web-recommended) · [Electron (not recommended)](#electron-not-recommended) · [First use](#first-use) · [Ticket example](#follow-a-ticket)

## Prerequisites

The commands below use macOS or Linux with Git, Node.js 24.9 or later, and npm. `engineering-harness-ds-bot@0.1.0` includes Matt's engineering Skills. DSH makes them available automatically. The verified Web host is **DSH 0.2.2-rc.1**. [Plugin installation and compatibility](ds-bot/README.md#install)

## Web (recommended)

### Run from source

The launcher initializes a separate DSH home. It opens `http://127.0.0.1:3080` by default.

```sh
git clone https://github.com/xijuangu/engineering-harness.git
cd engineering-harness
npm ci --prefix ds-bot
npm run harness --prefix ds-bot
./start-web.sh --home "$HOME/.engineering-harness-web-source"
```

This command stores data in `$HOME/.engineering-harness-web-source`. Use `--home /path/to/data` to choose a location or add `--repo /path/to/git-project` to register a Git project at startup.

Run `./start-web.sh --home "$HOME/.engineering-harness-web-source" --doctor` to check profile pins if startup fails after a host change.

### Run from the plugin package

Download the `.tgz` from [Engineering Harness Releases](https://github.com/xijuangu/engineering-harness/releases). Use a separate DSH home for this team. To update an existing Engineering Harness installation, stop its Web process and keep the same `DSH_HOME` so Chief, project settings, and history stay available.

```sh
npm install -g @deepseek-ai/dsh@0.2.2-rc.1
export DSH_HOME="$HOME/.engineering-harness"
export DSH_AGENTS_HOME="$DSH_HOME/agents"
dsh plugin --profile web add /absolute/path/engineering-harness-ds-bot-0.1.0.tgz
dsh --profile web --host 127.0.0.1 --port 3080
```

Open `http://127.0.0.1:3080` in your browser.

## Electron (not recommended)

Use Web for regular work. The Electron source build is for desktop testing. It has extra dependencies and separate data and window settings. Obtain the same source checkout as above, then run these commands from its root.

```sh
npm ci --prefix app
# Run this line to finish downloading Electron if npm skipped it.
test -d app/node_modules/electron/dist || (cd app && node node_modules/electron/install.js)
# On Linux, run npm run runtime --prefix app first.

export DS_BOT_HOME="$HOME/.engineering-harness-electron/data"
export DS_BOT_SHELL_DATA="$HOME/.engineering-harness-electron/shell"
npm start --prefix app
```

On Windows, run `.\start.ps1` in PowerShell from the checkout root. Data defaults to `.ds-bot-local/data`. Use `-DataRoot` to choose another location.

## First use

1. In Settings, configure your model provider and select a model for **Chief**.
2. Open **Engineering** and register a local Git repository. The specialist Bots appear in the project section of the sidebar. Set each Bot's model and instructions before starting.
3. Tell Chief the result you want. For example, “Add pause and resume to the timer and keep the last settings across restarts. Agree on the scope and checks with me first.”
4. To request a review, tell Chief, “Use a ticket this time. Check the repository standards and the behavior we agreed on separately.” Keep talking to Chief while the work runs or open a task to follow its progress. Results come back to Chief's original chat.

## Follow a ticket

For the timer's pause-and-resume ticket, agree with Chief that time stops while paused and resumes where it left off. **Implementer** writes code and runs tests in an isolated Git worktree. **Standards** checks the repository's engineering standards and **Spec** checks the agreed behavior. They review the same candidate commit in separate read-only sessions. Reviewers distinguish blocking findings from optional advice.

The Engineering panel puts open work ahead of history. Inspect the diff, checks and reviews, then verify the project, target branch and full commit ID before approving a merge. A different candidate needs its own evidence. Even if it passes all checks, an earlier approval cannot authorize it.

| Bot | When to use it |
| --- | --- |
| Verifier | Bring in a local commit from you or another agent, run the project checks, and send it through formal review. |
| Merger | Integrate dependent tickets in order and run combined checks on the final integrated commit. |
| Researcher and Prototyper | Verify facts or try a working prototype before deciding. |
| Debugger and Architect | Reproduce and diagnose a failure or identify concrete problems in the code's structure. |

### Continuing an interrupted task

Tell Chief, “Continue that ticket with the same Bot in its original conversation. Keep the changes so far.” Once confirmed, `resume` reopens the retained worktree and conversation. A new attempt on the ticket separates the earlier failure from the checks run this time. If one review stops, only that reviewer needs to continue while the commit and worktree stay unchanged. A batch member can resume individually too.

Ask for `rework` to start fresh. For older tickets that kept only the worktree, or if the original Bot was deleted, ask Chief which parts it could recover. Chief hands off its own context automatically and can look up earlier approvals and decisions in the same chat.

## Development and feedback

[Vision](docs/vision.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [Timer handoff trial](docs/evaluation/timer.md)

With the Web dependencies installed, run these from the checkout root.

```sh
npm ci --prefix link
npm run build --prefix ds-bot
node ds-bot/scripts/build-client.mjs --check
npm run lint --prefix ds-bot
npm test --prefix ds-bot
```

Web and both engineering checks use this checkout's DSH installation and bundled Matt Skills. Each check uses a scripted model, temporary Git repositories, and an isolated DSH home. The second check sets a test-only runtime budget to verify that progress survives a timeout.

```sh
evidence=$(mktemp -d)
node ds-bot/dev/engineering-smoke.mjs --continuity --launcher ./start-web.sh \
  --evidence "$evidence/web"
node ds-bot/dev/engineering-budget-smoke.mjs --evidence "$evidence/budget"
```

For a desktop package, run the following after building the plugin. App installation copies the local plugin, so reinstall after plugin changes. The first build downloads the runtime. The app goes into `app/dist-pack/` and the check opens and closes it with temporary data. See [desktop packaging](app/README.md#package).

```sh
npm ci --prefix app
npm run build --prefix app
npm run check-packed --prefix app
```

Include the plugin version, DSH version, OS, and reproduction steps in a report. Remove credentials, local paths, and chat contents before sharing. [Report an issue](https://github.com/xijuangu/engineering-harness/issues/new)

## License

Apache-2.0. [License](LICENSE) · [Notice and attribution](NOTICE) · [Bundled dependency licenses](ds-bot/THIRD_PARTY_LICENSES.txt) · [Changes from upstream](FORK_CHANGES.md)
