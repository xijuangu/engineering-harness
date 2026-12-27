# Changes from DS Bot

Engineering Harness is a modified distribution of [DS Bot](https://github.com/Fei-Craft/DS-Bot) at `5e9b7da8882da3b68d8a0624342708c2150a9156`. The original copyright, [Apache-2.0 license](LICENSE) and [attributions](NOTICE) accompany this distribution.

- Engineering project registration, project-specific Bots and Chief's ticket and batch orchestration.
- Isolated implementation worktrees, verification and Skill evidence, independent Standards and Spec review sessions, and approval for the final SHA.
- Interrupted work recovery, adoption of external candidates, and review of the integrated batch.
- Main-pane engineering task sessions and stopping a running task from its session.
- A separate package name, exact DSH compatibility pins, launcher and release packaging.

Modified upstream source files carry a fork notice. Package manifests and lockfiles identify the distribution package or version. This list also identifies changes to the following inherited configuration and project files.

- `app/package-lock.json` and `ds-bot/package-lock.json` match the package manifests.
- `.gitignore` keeps local project plans and acceptance evidence out of the tracked tree.
- `NOTICE` retains the original attributions and adds the Engineering Harness distribution notice.
- The agent and contributor guides, contributor templates, triage skill, branch sync script, vision and release checks describe this fork. The original team design history is retained.
- The release workflow builds source and package archives for Engineering Harness. The package also carries [third-party licenses for bundled JavaScript](ds-bot/THIRD_PARTY_LICENSES.txt).

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) is obtained separately. The plugin bundles the engineering and productivity Skills from [Matt Pocock's Skills](https://github.com/mattpocock/skills) at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`, with the [upstream MIT license](ds-bot/src/host/skills/matt/LICENSE).

Engineering Harness adapts selected Matt Skill instructions for native model invocation, the project roster, and local approval and tracker boundaries. The bundled `grilling` Skill distinguishes a single product choice during ordinary work from a full interview requested by the user. The `verify-candidate` Skill covers verification of an adopted or integrated candidate.
