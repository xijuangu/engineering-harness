---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
---

Implement the work described by the user in the spec or tickets.

For an Engineering Harness assignment, use the supplied scope and worktree. After verifying your changes, report the commands and outcomes and let the Host prepare the candidate and the coordinating Bot decide whether additional review is needed. The standalone tracker, review and commit steps below apply when you own those responsibilities.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the full test suite once at the end.

Once done, use "code-review" when you are responsible for arranging review.

Commit to the assigned branch when creating the candidate is your responsibility.
