<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[简体中文](README.zh.md)

Engineering Harness is a preview of ticket-based engineering on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), built as a fork of [DS Bot](https://github.com/Fei-Craft/DS-Bot). Chief keeps the project context, helps turn requirements into approved tickets, and coordinates the project's specialist Bots.

- Set each specialist Bot's model and instructions before work starts. Open an active engineering session in the main pane to see its work or stop it.
- Implement tickets in isolated Git worktrees. Bots send results back to the original Chief chat. Each ticket records its checks, Skill loads and candidate SHA.
- Run independent Standards and Spec reviews. The delivery check ties the evidence to the final SHA and requires your confirmation to merge.
- Recover interrupted work or bring in a commit from another agent. Chief's automatic handoffs preserve the original chat and access to earlier messages.

## Install the preview

The preview package is `engineering-harness-ds-bot@0.1.0-preview.1`. Use DSH **0.2.2-rc.1** and Node.js **24** for the Web instructions below. Start with a separate DSH home for the preview. The original DS Bot and the preview share a plugin ID, so use one of them per profile.

Our audit of the pinned DSH host found 11 dependency advisories, five high and six moderate. Read the affected versions and upstream records before installing. [DSH runtime advisories](ds-bot/README.md#dsh-runtime-advisories)

See [package installation and Skill setup](ds-bot/README.md#install) for Web and DSH Desktop. The first launch creates Chief. Register a Git repository in **Engineering**, then configure the specialist Bots' models and instructions before approving the first ticket.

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
