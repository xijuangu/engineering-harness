<!-- Modified from DS Bot for Engineering Harness. See FORK_CHANGES.md. -->
# Engineering Harness

[中文](vision.zh.md) · [Architecture](architecture.md) · [Evaluation](evaluation/README.md) · [Timer trial](evaluation/timer.md)

Someone should be able to describe an outcome in everyday language, change their mind next month, and hand the repository to a person or a new AI without first reconstructing the chat.

## What matters

- Chief owns the thread of decisions. It reads the project as it stands, asks about choices that affect the user, and explains what comes next and why.
- A small authorized change can be direct. Use Matt Skills and specialist Bots when they help the actual task. Separate an optional improvement from a necessary part of delivery.
- Preserve what happened, which commit was checked, what remains uncertain and what the user approved. Only the user decides whether to accept a gap or authorize a merge.
- Preserve the reason for enduring constraints in the repository. Recover execution details through the local team. Measure both same-team recovery and independent handoff.
- Web is the primary entry. Electron is optional. Keep a tested runtime pin and check compatibility before changing it.

The inherited [DS Bot designs](plans/README.md) describe the underlying team runtime. Product decisions for this fork live in [the glossary](../CONTEXT.md) and [architecture decisions](adr/).
