<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Contributing to Engineering Harness

[中文](CONTRIBUTING.zh.md) · [Vision](docs/vision.md) · [Architecture](docs/architecture.md) · [Engineering rules](AGENTS.md)

## How we work

Branch from the latest `main` using `fix/`, `feat/`, `docs/` or `chore/`. Target `main` in this fork. Preserve shared history. Resolve generated bundle conflicts by rebuilding from the merged sources. Keep a change to one goal.

Read the [glossary](CONTEXT.md) and relevant [decisions](docs/adr/). Plan with [local tickets](docs/agents/issue-tracker.md). Check with the maintainer before taking an assigned or `maintainer` issue. In a public PR, link the issue if one exists, explain why, report verification and gaps, and describe the user-visible change. Redact logs and screenshots.

## Set up and test

Start with [Web setup](README.md#web-recommended). Run the [build, tests and checks](README.md#development-and-feedback). For host changes run the standalone Web checks too. Use a disposable test home and the mock model. Real model evaluations require permission. Follow the [agent rules](AGENTS.md) and [UI standard](docs/design/ui-standard.md). See the [handoff trial](docs/evaluation/README.md) and [release checklist](docs/dev/release-checklist.md).

## Layout

| Path | What it is |
|---|---|
| `ds-bot/index.js`, `ds-bot/src/host/` | The server side: Bot roster and store, tools, turns and delivery, group chats, conversation parts and the search index, images, the Bot browser bridge, the `api/bot` channel |
| `ds-bot/src/client/` | The browser side: sidebar, chat, panels and dialogs, themes, characters, the Bot browser panel |
| `ds-bot/client.js` | Generated from `src/client/` by `scripts/build-client.mjs`. It is committed, so that Git installs need no build step |
| `ds-bot/web-search.js` | The `auto` web-search provider. It does not depend on the Bot team code |
| `ds-bot/cordis.patch.yml` | The profile patch that the plugin brings |
| `ds-bot/test/` | Unit tests and fixtures |
| `ds-bot/dev/` | The DSH packages for the unit tests (`harness/`), the mock model, the test bench, the smoke test, the character generator, the Desktop scripts for Linux, and two tools for real models: the steward evaluation and a logging pass-through |

## Write a change

- Keep a change to one subject.
- Do not edit `client.js` by hand. Change `src/client/`, run `npm run build` and commit both.
- In `src/client/`, take colors from the `--bt-*` variables, corner radii from the steps 4, 6, 8, 10, 12, 16, 18, 20, 22, 999px and 50%, and springs from `motion.js`. A unit test checks this. The places written before the test are listed in `test/style-debt.json`; that list only gets shorter. When you remove one, run `node scripts/style-debt.mjs --write` to update it.
- Follow the style of the code around your change. Write a comment only when the reason for the code is not clear from the code itself.
- Write commit messages in English. Use a short subject in the imperative mood ("Keep group replies visible") and explain the reason in the body.
- The author of a commit is the person who made the change. When an AI tool helped, do not add it as an author or with a `Co-authored-by` line; turn that setting off in the tool.
- Do not edit [CHANGELOG.md](CHANGELOG.md). Write the user-visible change in the Changelog field of the pull request instead.

## Report a problem

[Report an issue in this fork](https://github.com/xijuangu/engineering-harness/issues). Include reproduction steps, platform and versions. Keep private data out of reports.

## License

Engineering Harness is licensed under the [Apache License 2.0](LICENSE). When you submit a contribution, you agree that it is licensed under the same license, as section 5 of the license says.
