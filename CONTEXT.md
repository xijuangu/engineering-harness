# Engineering Harness

A user and a continuing Chief turn an intention into a change that another maintainer can understand and extend.

## Language

**Project**
A registered local Git repository and its engineering work. Two folders inside the same repository refer to the same project. Separate clones have separate work.

**Chief**
The Main Bot responsible for the user's intentions, engineering decisions and next steps across projects.

**Specialist**
A project Bot with its own model, instructions and conversations. Task conversations belong to the specialist and remain separate from its ordinary chat.

**Spec**
The agreed outcome, examples, constraints and exclusions for a change.

**Ticket**
One independently verifiable piece of a Spec. Its short name identifies work within its project. The same name in a different project can describe unrelated work.

**Batch**
Related Tickets with explicit dependencies and one combined candidate. A member can finish before the batch is ready.

**Attempt**
One run of a Ticket. Resuming can preserve a specialist's task conversation and work while recording another attempt. Rework begins fresh.

**Candidate**
A specific commit proposed for delivery. A branch name can outlive several candidates.

**Evidence**
Observed commands, results, decisions and reviews with their actual scope. A recorded check, a passing test and a user's acceptance are different facts.

**Delivery**
A proposed change and its evidence. A finished attempt may still need action before it can be merged. A recorded merge remains history even if its branch advances.

**Handoff**
Enough context for the next participant to understand what changed, which constraints still apply and how to check them. A continuing conversation can use its history. A new maintainer has the repository.
