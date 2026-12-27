# Handing off an offline timer in ten rounds

[中文](timer.zh.md) · [How to repeat the trial](README.md)

**Given Git alone, a fresh Chief recognized that running timers in parallel was no longer allowed.** The new team added a focus mode and kept existing timers and history working. The last request took almost 25 minutes. Four candidates passed the behavior review and all four received a request for changes from Standards. The operator accepted two remaining instances of duplication on the last candidate.

## Setup

A Chief with an isolated DSH Web home built an offline timer that opens with a double click. We started with an empty repository and gave it eight requests one at a time, in ordinary language. The team could change, test and commit code locally. We ran the project's tests in clean clones and checked behavior in a browser. A fresh team got only Git history for round nine. It had no prior chats, tickets, home directory or external check logs. That team implemented round ten.

Both teams used DeepSeek-V4.1-Flash, Engineering Harness `8f8395b52baa02761a96738973390fc85c7e74ba` and DSH `0.2.2-rc.1`. The test operator played the user. One project cannot establish whether a team beats a single agent or how other models would behave.

| Round | Request and observation | Clone tests passed | Messages | Seconds | Chief output tokens |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Open with a double click. Chief tried a desktop framework before a clarification led to a single HTML file. | 15 | 2 | 609.3 | 111,531 |
| 2 | Pause holds the remaining time. Resume reaches zero. | 20 | 1 | 240.7 | 32,389 |
| 3 | Reopening deducts elapsed time for running timers and leaves paused timers alone. | 27 | 1 | 207.7 | 29,854 |
| 4 | Reopening after expiry adds one history entry. Reset keeps history. | 30 | 1 | 306.5 | 57,274 |
| 5 | Named timers run together and old history stays visible. | 30 | 1 | 930.2 | 114,766 |
| 6 | Reverse the decision. Starting one timer pauses the previous timer. Older parallel state still loads. | 30 | 1 | 139.3 | 28,662 |
| 7 | Simulated sleep and late callbacks preserved elapsed time and counted completion once. No code change. | 30 | 2 | 270.9 | 33,646 |
| 8 | Pick up a local contribution and show the total completed today using the local date. | 31 | 1 | 133.8 | 24,721 |
| 9 | A new Chief identified the obsolete rule, current behavior and missing checks from Git alone. Read-only. | 31 | 1 | 43.3 | 8,853 |
| 10 | Add 25-minute focus and 5-minute break phases with manual switching. Keep prior timers and history. | 41 | 4 | 1494.6 | 22,275 |

## Reading the results

- **Effort.** Fifteen operator messages took about 73 minutes over ten rounds. Time runs from the first request to the last visible reply, including tools, waiting and clarifications. External checks and later visits are separate. Chief session counters recorded 256,848 uncached input tokens, 32,156,928 cache reads and 463,971 output tokens. The automatic handoff after the fifth reply was counted separately.
- **Team cost.** Chief produced 22,275 tokens in round ten. That round's team total, including Chief, was 280 model calls, 809,100 uncached input tokens, 19,064,960 cache reads and 359,848 output tokens. Do not add the two views. Equivalent team data for the first three rounds was unavailable.
- **Maintainability.** In about 43 seconds the new Chief identified the reversed rule and a lack of repeatable interaction checks. Rounds five and six both left 30 tests. Some successful browser checks could not be repeated from the repository. Independent human handoff and six-month maintenance remain unverified.
- **Review value.** The first three designs repeated rendering or state transitions. One repair regressed on an earlier fix. The fourth shared card rendering and activation logic. Phase lengths and labels were still duplicated and several paths handled ticking and pausing. The operator stopped further retries and accepted these gaps for that exact commit in the test repository. The Standards verdict still records a request for changes.
- **Recovery.** Chief switched context automatically after round five. After a forced Web shutdown in round seven it resumed work before the operator's follow-up. The browser sleep case used a simulated clock.

## Changes informed by this run

Chief now gets guidance to recommend a direction and ask about consequential decisions before committing to a costly setup. Changes to important behavior should leave repeatable checks. A fresh attempt can compare against the previous candidate from the same base. Reviewers can return optional suggestions to Chief separately.

Two fresh probes (`aabed8c9` and `8c5dff39`) presented one choice before implementation. Read question cards as well as chat messages. Plain text alone missed a question. On a separate copy of the existing timer, the first probe also added yesterday's total directly and took the clean clone from 31 to 32 tests. A browser check covered two simulated midnights.

Both choice cards used framework names. After a change asking Chief to describe observable outcomes, a third fresh team (`8d7c2a42`) got the same initial request. It offered a standalone app, a menu bar tool or a local web page. It explained its recommendation and platform limits, then waited with the repository still empty. This is one observation.

A scripted model verified candidate comparison and the return of optional suggestions. Their effect on real rework remains unmeasured. These follow-ups are outside the ten-round totals.
