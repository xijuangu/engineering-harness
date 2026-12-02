<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[简体中文](README.zh.md)

Engineering Harness helps you run a team of Bots on a local Git project. Discuss the work with **Chief**, agree on acceptance criteria, and decide when to start and merge. Specialist Bots implement, verify, and review the change. At delivery you can see the candidate commit, the checks that ran, and each reviewer's findings.

Chief uses your confirmed decisions and ticket progress to explain the project's current stage, what to do next, and why. It chooses the Matt Skills that fit the work, whether that means clarifying an open design decision, writing a small ticket, or planning dependent tickets for work spanning several sessions. Engineering Harness is built on DS Bot and runs on DeepSeek Harness (DSH). [DS Bot](https://github.com/Fei-Craft/DS-Bot) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Matt Skills](https://github.com/mattpocock/skills)

## Follow a ticket from request to merge

Suppose you want to add JSON export to a command-line tool.

1. **Agree on the change.** Decide with Chief which fields to export and what counts as a passing result, such as returning `[]` when there is no data. Chief captures the decisions in a spec and ticket for you to approve.
2. **Implement and verify.** In a dedicated task session, Implementer changes the code and runs the project's checks in an isolated Git worktree. You can keep talking to Chief in the original chat. Open the task from the Bot's details or the Engineering panel to inspect its progress or stop a running task in the main pane.
3. **Review the same commit independently.** Standards checks the repository's documented practices. Spec checks the approved behavior, such as whether the empty result actually returns `[]`. Each reviews in a fresh, read-only session. If the candidate changes after review, the new commit needs its own verification and reviews.
4. **Read the receipt and approve the merge.** When the ticket settles, the result comes back to Chief's original chat with the candidate SHA, check results, Skill loads, and review verdicts. You can inspect the diff in the Engineering panel and authorize merging the final commit.

## Meet the project Bots

Register a project to see its specialist Bots in the sidebar. Set each Bot's model and instructions before work starts. Open an individual Bot to see its chat and task history. Alongside Implementer, Standards, and Spec in the single-ticket flow above, the team includes these roles.

| Bot | When to use it |
| --- | --- |
| Verifier | Bring in a local commit you or another agent prepared. Verifier runs the project's checks in an isolated worktree before the candidate enters both reviews. |
| Merger | Deliver dependent tickets as a batch. Merger integrates the candidates in dependency order and runs combined checks. Review addresses the final integrated commit. |
| Researcher | Check technical facts or evaluate options and return findings with sources. |
| Prototyper | Try a prototype when you need to see how a proposed design behaves. |
| Debugger | Reproduce a bug or a performance regression and diagnose it. |
| Architect | Read the relevant code and propose changes when module boundaries or structure make work difficult. |

Resume an interrupted ticket from its retained worktree. Chief handles long chats through automatic handoffs, so you can keep talking in the same chat and look up earlier approvals and decisions.

## Install the preview

The preview package is `engineering-harness-ds-bot@0.1.0-preview.1`. Use DSH **0.2.2-rc.1** and Node.js **24** for the Web instructions below. Start with a separate DSH home for the preview. The original DS Bot and the preview share a plugin ID, so use one of them per profile.

Our audit of the pinned DSH host found 11 dependency advisories, five high and six moderate. Read the affected versions and upstream records before installing. [DSH runtime advisories](ds-bot/README.md#dsh-runtime-advisories)

Download the `.tgz` from the preview release and follow the package and Skill setup instructions for Web or DSH Desktop. The first launch creates Chief. Register a Git repository in **Engineering**, then configure the specialist Bots' models and instructions before approving the first ticket. [Preview downloads](https://github.com/xijuangu/engineering-harness/releases/tag/v0.1.0-preview.1) · [Package installation and Skill setup](ds-bot/README.md#install)

## Run from source

On macOS or Linux, from the extracted source or a checkout:

```sh
npm ci --prefix ds-bot
npm run harness --prefix ds-bot
git clone https://github.com/mattpocock/skills.git ../mattpocock-skills
git -C ../mattpocock-skills checkout --detach d65391149dbb5fe76478e76fa8d5122b2aa5a70e
./start-web.sh --skills ../mattpocock-skills --repo /path/to/git-project
```

The launcher uses the included client bundle, a separate DSH home under the source directory and a loopback address. Use `--home /path/to/preview-data` to choose its data location. For the first run, try a disposable local Git repository.

## Development

```sh
npm ci --prefix link
npm run build --prefix ds-bot
node ds-bot/scripts/build-client.mjs --check
npm run lint --prefix ds-bot
npm test --prefix ds-bot
```

Run the same local engineering flow from a checkout with Git history. It creates temporary repositories and uses a scripted model.

```sh
node ds-bot/dev/engineering-smoke.mjs ../mattpocock-skills /tmp/engineering-preview-evidence \
  --continuity --launcher ./start-web.sh
```

Use `node scripts/pack-preview.mjs /path/to/artifacts` to produce a source archive, plugin tarball and SHA-256 checksums from the checked-out commit. The preview build workflow also produces these files.

## Compatibility and feedback

The preview includes source and a DSH plugin tarball. DSH and Matt Pocock's Skills are separate dependencies. When updating either dependency, check its version against the preview's pinned versions and use a separate DSH home to verify the update.

Report preview issues in this fork's issue tracker. Include the preview version or commit, DSH version, OS and reproduction steps. Remove credentials, local paths and chat contents before sharing evidence.

## License

Apache-2.0. See [LICENSE](LICENSE), [NOTICE](NOTICE), [bundled dependencies](ds-bot/THIRD_PARTY_LICENSES.txt) and [changes from upstream](FORK_CHANGES.md).
