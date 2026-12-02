---
name: verify-candidate
description: Verify an adopted commit or the integrated result of several Tickets. Record project checks against the exact candidate.
---

# Verify a candidate

Identify the supplied candidate SHA and the behavior the project agreed to deliver. Read its verification instructions and select the checks relevant to that behavior. For an integrated candidate, cover the interactions between the changes as well as the individual capabilities.

Run the checks in the supplied worktree. Keep tracked files, commits, and branches intact. Inspect the final result of each background check before reporting its status. Shut down any helper service you started when you finish using it.

Report the SHA, the commands and actual results, the scenarios covered, and any failures or gaps. State what you observed when a check could not run. Leave the delivery decision to the requesting Bot or user.
