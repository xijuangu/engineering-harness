# How Engineering Harness works

[Product goals](vision.md) · [Terms](../CONTEXT.md) · [Developer guide](../CONTRIBUTING.md)

## Who decides

The user owns the desired behavior and authorizes side effects. Chief reads the repository, relevant conversations and current work. It chooses the smallest useful method, asks about unresolved product choices and explains the next decision. A method is a Skill. A specialist is a Bot. Loading a Skill is observable, following its advice requires judging the result.

DSH provides the model, tools, sandbox and Sessions. DS Bot owns identity, chat continuity, notifications and waiting. The engineering plugin owns project registration, task isolation, evidence and recovery. It uses documented host interfaces. [Compatibility](dev/dsh-compatibility.md) and [fork differences](../FORK_CHANGES.md) explain the runtime boundary.

## Trace a change

1. Web loads the plugin through the source launcher or installed package. The client sends engineering requests through the Bot channel. Chief uses the engineering tools.
2. Registration resolves a Git root. Chief keeps its conversation. The selected project supplies nine configurable specialists. Their ordinary chats and task Sessions are distinct.
3. A small authorized edit can stay in the conversation. Formal work uses a Spec, Tickets and isolated worktrees. Implementer can return a local candidate. Verifier can check an existing commit. Merger checks an integrated batch. Optional Standards and Spec reviews have independent read-only task Sessions.
4. Task completion returns a receipt to Chief. The attempt records what actually ran. A stopped attempt may resume in its retained checkout and Session. Rework starts fresh. A different commit needs its own evidence.
5. Inspect the current candidate before approval. User authorization is specific to the version and target. A merge records its parents. The branch can advance later without rewriting history.

## Reviews and handoff

A reviewer explains each blocker and its impact in `findings`. A reviewer can flag a possible code smell in `suggestions` even when the change passes. The receipt preserves these notes for Chief. Only blockers go back to the Implementer as required fixes. When the base matches, a fresh attempt can inspect the previous candidate by commit and keep the parts that worked.

When the plugin creates a commit, Implementer can supply a public subject and reason through `engineering_commit_message`. Without a usable note, the commit uses the Ticket name. Private reports remain separate from the public log.

## Where to look

| Question | Starting point |
| --- | --- |
| Which project owns work? | [Registry](../ds-bot/src/host/engineering-projects.js) · [ownership decision](adr/0001-project-work.md) |
| Why is work waiting? | [Ticket tools](../ds-bot/src/host/engineering.js) · [batch tools](../ds-bot/src/host/engineering-spec.js) |
| What did a specialist run? | [Task Sessions](../ds-bot/src/host/engineering-sessions.js) · [Git](../ds-bot/src/host/engineering-worktree.js) |
| What did the user approve? | [Panel](../ds-bot/src/client/engineering-panel.js) · [approval decision](adr/0002-approved-candidate.md) |
| How can someone take over? | [Portable decisions](adr/0003-portable-decisions.md) · [independent trial](evaluation/README.md) |

The original [team design notes](plans/README.md) explain inherited behavior. For a bug, start at the public action and preserve the failure in a regression test before changing the implementation.
