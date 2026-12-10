# Queued runs fail once their machine is gone

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-223
**Repo**: https://github.com/concord-consortium/report-service (watchdog), https://github.com/concord-consortium/researcher-dashboard (app)
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

When the machine started for a researcher's runs stops before it takes them, the watchdog leaves those runs `queued` until its eight-hour backstop fails them. This story makes the watchdog fail them within a few minutes of finding the machine gone, with a reason that says the run could not start and can be run again, and teaches the dashboard to read that reason plainly.

## Project Owner Overview

On 2026-12-08 a researcher pressed Run four times over an afternoon. Each press started a machine that stopped during startup (REPORT-222 fixes why), and each time the run sat queued with no error until the next morning, when it finally failed with "This run did not start in time." Nothing said the machine had stopped, so the real problem stayed hidden for hours.

After this change, a run whose machine has stopped before starting it fails within a few minutes with "The run could not start." The researcher can press Run again, which starts a fresh attempt as it does today. The eight-hour failure stays as a backstop for any case this one does not catch.

## Background

**The incident, as the story records it.** Researcher 2919's result for `projects__133__wildfire-simulation-use` was `queued` from 20:04 UTC. VM `microvm-c5798d30-...` launched at 23:37:24 and died in its `/run` hook (REPORT-222). At 23:39:01 the watchdog logged `watchdog.runner_terminated` and wrote `runners/2919` `state: terminated`, leaving the result `queued` and the entry in `work/2919` and in the runner document's `queue`. The result failed with `NOT_CLAIMED` at 07:48:01 on 2026-12-09.

**Why, in the code** (`functions/src/researcher-dashboard/watchdog.ts`). `runWatchdog` makes three passes:

1. `runningUpdatedBefore`: `running` results whose heartbeat stopped; fails them `MACHINE_STOPPED` once their VM is gone.
2. `queuedUpdatedBefore(started - VM_LIFE_MS)`: `queued` results older than a VM's whole life (eight hours plus a ten-minute margin), failed `NOT_CLAIMED` through `failResult(..., launchedBefore)`, which also refuses while `vms/{user}.launched_at` is within that window or a launch claim (`launching_until`) is live.
3. `vmsLaunchedAfter(started - VM_LIFE_MS)`: each VM that can still exist. For a gone VM (`GONE = [null, "TERMINATED"]`) it reads the runner document and the queue in one transaction, prunes finished entries, and calls `endRunner`, which writes the runner document `terminated` when it still names that VM and is not already `terminated` or `failed`. It never looks at the queued results.

So nothing fails queued work when the VM that was to take it is gone; only pass 2 does, and pass 2's clock restarts at every launch. A throwaway test replaying the incident's documents through the real `runWatchdog` (fake Firestore, `GetMicrovm` answering `TERMINATED`) returned only `watchdog.runner_terminated` and left the result `queued` with the runner document's `queue` intact. Pass 2's guard measured from the last launch, 23:37:24, gives 07:47:24, matching the 07:48:01 failure; measured from the 20:04 queue time it would have been 04:14. Each Run press relaunched (`ensureVm` launches when the recorded VM is `TERMINATED`) and so pushed the eight hours back.

**What the dashboard shows today** (researcher-dashboard `main`, which is also tag `app-0.1.0`, the only app tag). `app/src/shell/runs.ts`:

- `sessionLines` shows "Starting up for your runs…" only for runner state `starting`. For `terminated` it shows "Stopped until you run an analysis." and, while any result is queued, "Queued and waiting to start: run it to start it." For `failed` it shows "Stopped with an error: <runner.error>".
- `rowState` marks a queued result `waiting` when `sessionTakes(runner)` is false (any state but `starting`, `ready`, `running`, `suspending`, `suspended`), and `runOffer` enables Run for a waiting row; its pill reads "Waiting to start".
- `app/src/shell/errors.ts` maps the watchdog's two failure texts to plain sentences (`MACHINE_STOPPED` to "The run stopped before it finished.", `NOT_CLAIMED` to "This run did not start in time."). An unknown text reads "The analysis stopped with an error." with the text as detail.

So the page already leaves "Starting up" once the watchdog writes the runner document `terminated` (about a minute and a half after launch in the incident), and already offers Run again. The story's description that the page kept showing "Starting up" for about eight hours does not match this code; what the code does show for those hours is "Waiting to start" with no error, which invited the repeated presses. Existing tests pin this: `app/tests/runs.test.ts` (the `terminated` lines, `sessionTakes`, `waiting`), `app/tests/package-list.test.tsx` (a queued row under a `terminated` runner).

**The kept queue was a decision, which this story reverses for queued results.** REPORT-143's R19a (Doug, 2026-10-13) added the runner-terminated write and kept the runner document's `queue` on purpose: the page renders `terminated` as "run it to start one", and the researcher's next run launches a VM that takes the kept queue. REPORT-170 did the same for a suspended VM on an old image (`functions/README.md`: "its queued work waits for the researcher's next run request"). The incident shows the cost: the next run launched the same failing VM, and nothing said the first one had failed. REPORT-223's Jira asks for the queued runs to fail instead, so this spec follows it, REPORT-170's case included (resolved below).

**Run again after a failure already starts a new attempt.** `queuePackages` treats a `failed` result as finished, so it appends the package again and writes it `queued` (`run-package.test.ts`, "carries a failed result's previous forward unchanged"), and `ensureVm` launches when the recorded VM is `TERMINATED` (`ensure-vm.test.ts`, "launches when the recorded VM is %s").

## Requirements

- **R1. Fail queued work once its VM is gone.** In the watchdog's VM pass, for a VM whose state is gone (`GetMicrovm` answers `TERMINATED` or does not know it), the watchdog writes `failed` every result in that researcher's queue (`work/{user}`) that is `queued`, provided, in the same transaction that writes:
  - `vms/{user}.microvm_id` still names that VM;
  - no launch claim is live (`vms/{user}.launching_until` is unset or past);
  - the result's `updated_at` is at least two minutes before the pass started (see the settle-period question).
- **R2. The failure's fields.** Each such result gets `status: failed`, `error` set to a new constant `NOT_STARTED` ("The machine for this run stopped before the run could start; run it again."), and server-time `finished_at` and `updated_at`, merged so that every other field (`previous`, `package`, `queued_at`, `platform_id`) is kept, as `failResult` does today. When the runner document, as read in the same transaction, names the gone VM, is `failed`, and has a non-empty `error`, the result's `error` is `NOT_STARTED` followed by a space and that reason (trimmed), so the run carries why the machine stopped. Each is logged `watchdog.result_failed` with `cause: "not_started"` and the result's portal, researcher, class, package and VM.
- **R3. Left alone.** No result is failed by R1 when the VM's state is `PENDING`, `RUNNING`, `SUSPENDING`, `SUSPENDED` or `TERMINATING`, when `GetMicrovm` failed or answered without a state, when `vms/{user}` names another VM, when a launch claim is live, or when the result is `running`, `done`, `failed`, missing, or queued within the settle period.
- **R4. The runner document is unchanged by this story.** `endRunner` keeps its rule (write `terminated` only when the document names the gone VM and is not already `terminated` or `failed`). Whether R1 fires does not depend on the runner document's state, so queued work behind a runner that wrote itself `failed` (the runner's hooks do so today, and REPORT-222 adds a restore failure) is failed too, carrying its reason (R2). The runner document's `queue` mirror is not rewritten (see Resolved).
- **R5. The eight-hour pass stays** as the backstop, unchanged, with `NOT_CLAIMED`.
- **R6. The dashboard reads the new reason.** researcher-dashboard `app/src/shell/errors.ts` maps `NOT_STARTED` to the plain sentence "The run could not start.": with no detail when the error is `NOT_STARTED` alone, and with the error as its detail when a runner's reason follows it. Every place that shows a failure's reason already goes through `plainError` (the failed row's text and panel, the re-run line, the announcement), so each then says "The run could not start." where it now would say "The analysis stopped with an error." with the raw text as detail.
- **R7. Prose that describes the watchdog says it.** The comment above `researcherDashboardWatchdog` in `functions/src/researcher-dashboard/index.ts` and the watchdog paragraph of `functions/README.md` both list what the watchdog does; each gains R1, and the README's "so its queued work waits for the researcher's next run request" is brought in line with the old-image decision below. Any comment in `watchdog.ts` that says queued work behind a gone VM waits for the next run request is likewise corrected. Specs of earlier stories are records and are not edited.
- **R8. Tests** (from the story's AI instructions and its expected behavior):
  - Watchdog: a queued result whose VM is `TERMINATED`, and one whose VM the API does not know, is failed `NOT_STARTED` on that pass, long before `VM_LIFE_MS`; a queued result whose VM is `PENDING` or `RUNNING` is left `queued`. Each R3 exclusion has a test that fails if its guard is removed. `previous` survives the failure.
  - Watchdog: a runner document `failed` on the gone VM with a reason puts `NOT_STARTED` and that reason on the result; one naming another VM, one in another state, and one whose `error` is blank leave `NOT_STARTED` alone.
  - App: `plainError` given `NOT_STARTED`'s text gives "The run could not start." with no detail, and given it followed by a reason gives the same sentence with the whole text as detail, in `app/tests/errors.test.ts`'s test of each watchdog text. A row-level test would add nothing: the row renders whatever `plainError` returns, which `package-list.test.tsx` already pins for a watchdog failure, and a failed row's Run is already enabled by `runOffer`.
  - "The page stops showing Starting up once the machine has stopped" and "Run again starts a new attempt" are already pinned by the existing tests named in Background, so no new test is added for them.

## Technical Notes

- **Where it goes.** The VM pass already runs, for a gone VM, a transaction that reads the runner document, the current package's result, and the queue with each entry's result (`readQueue`), then writes (`prune`, `endRunner`). R1 adds a read of `vms/{user}` before any write (Firestore refuses a read after a write in a transaction) and the result writes after. `StoodEntry.result` already holds each entry's `status` and `updated_at`.
- **Verified by building it.** R1 as planned was run against the incident's documents and each R3 exclusion, with every existing watchdog test still passing; the second pass prunes the failed entry from `work/`.
- **An existing test passes for the wrong reason.** The REPORT-170 test "terminates a suspended VM with work queued ... and leaves its runner document to the next pass" writes its queued result with no `updated_at`, so R1's settle check (`NaN` is never earlier than anything) leaves it alone and the test would stay green without asserting the old-image decision. Its result needs a real `updated_at`. The same holds for every existing `SUSPENDED` and `RUNNING` test in that block, which is why R8's exclusion tests write their own queued result with a real `updated_at`.
- **Budget.** The VM pass stops starting new VMs once `BUDGET_MS` is spent; a gone VM skipped by the budget is reached on the next minute's pass, so "within a few minutes" holds.
- **Concurrency.** Every write is conditioned on values read in the same transaction, so a VM claiming the result (`running`) or a new launch (`vms/` names another VM, or a claim is live) landing first makes the watchdog's transaction retry and then skip that result. `queuePackages` re-queuing a result the watchdog just failed is the intended "run again".
- **Timing.** VM gone, then the next minute's `GetMicrovm` reads it gone, then R1 fails the work: one to two minutes after the VM ends, or two minutes after the result was queued if that is later.
- **The settle period.** `run-package` queues the work and then, in the same request, reads `vms/`, asks `GetMicrovm`, and claims a launch, all inside the function's 60-second timeout. A result queued less than that long ago may belong to a request that has not claimed its launch yet; failing it would fail a Run seconds after it was pressed, and the VM then launched would find nothing.
- **One failure write.** `failResult` already builds the failure's fields (`status`, `error`, `finished_at`, `updated_at`, merged); R1's write uses the same builder rather than a second literal, so the two failure paths cannot drift.
- **First pass after deploy.** Any researcher whose recorded VM is gone, was launched within the last eight hours ten minutes, and has work queued more than two minutes is failed `NOT_STARTED` on the first pass. That is the backlog this story exists to clear, not a side effect; it shows as a burst of `watchdog.result_failed` with `cause: "not_started"`.
- **No automatic relaunch loop.** The page re-runs a result on new student activity only when it is `done` (`isBehind` in `app/src/shell/activity.ts`), so a result failed by R1 is not re-run on its own; only the researcher's Run launches again.
- **Two repos, two branches.** The watchdog change and its tests are in report-service on `REPORT-223-researcher-dashboard-a-run-whose`; the app change is in researcher-dashboard on a branch of the same name, with its own PR. Neither depends on the other landing first: before the app change, `NOT_STARTED` reads "The analysis stopped with an error." with the text as detail, which is accurate if less plain.
- **The text is shared by convention.** The app matches the watchdog's texts by a regular expression on their opening words, as it does for `MACHINE_STOPPED` and `NOT_CLAIMED`; `app/src/shell/errors.ts`'s header says the watchdog writes them. A change to `NOT_STARTED`'s opening words needs the matching app change.
- **Seams with neighbors.**
  - **REPORT-222** fixes the restore that killed the VM. Its spec moves the restore out of `/run`; when a restore fails, its runner writes the runner document `failed` with a reason, fails the queued runs itself, and asks `/idle`, after which the VM is destroyed. R1 then finds nothing `queued` and writes nothing. R1 is the backstop for a VM that dies before that path runs: one whose runner document is still `starting` gets `NOT_STARTED` alone, and one whose runner wrote `failed` first gets `NOT_STARTED` followed by that reason (R2). REPORT-222's requirements also describe this story as adding an app error state for a stopped runner; it adds none (resolved below), which is REPORT-222's text to correct.
  - **REPORT-188** fails, at `/idle`, queued entries a live runner could not write. Its VM is alive, so R1 never fires for it; each writes only a result its own transaction reads as still `queued`, so whichever lands second finds it `failed` and skips it.
  - **REPORT-217** (the sync only uploads, and a swept cursor answers 404) touches neither the watchdog nor queued results.

## Out of Scope

- Refusing or delaying a relaunch for a researcher whose recent VMs died in `/run` (the AI instructions' "consider"). The story's expected behavior requires Run after such a failure to start a new attempt, and REPORT-222 removes the cause.
- Any change to `running` results, the runner (`runner/`), `run-package`, `ensureVm`, `/work`, `/idle`, rules, or indexes. R1 reads only documents the transaction already reads plus `vms/{user}`, so no new query or index.
- Changing what the app shows for a `terminated` or `failed` runner with queued results; see the resolved question on the app part.

## Open Questions

### RESOLVED: Judgment call: key the failure on `vms/` naming the gone VM, or on the runner document?
**Context**: The AI instructions say "when `vms/{user}` still names that VM". The runner document also names a VM.
**Options considered**:
- A) `vms/{user}.microvm_id` plus no live launch claim: `vms/` is what `ensureVm` and `/work` treat as the VM that takes the work.
- B) The runner document's `microvm_id`: the runner can write it, and a runner document already `failed` would complicate the rule.

**Decision**: A. It is the record every other path uses to decide who takes the queue, and it makes R1 independent of the runner's state (R4).

### RESOLVED: Judgment call: use the runner's own reason as the result's error?
**Context**: The AI instructions suggest using "a reason the runner wrote to the runner document, if it wrote one".
**Options considered**:
- A) Always `NOT_STARTED`: one fixed text the app maps to a plain sentence; the header already shows a `failed` runner's reason.
- B) The runner's `error` when the document is `failed` and names the gone VM: more specific per row, but an unknown text to the app, shown as "The analysis stopped with an error." with a technical detail, and it couples the result to whatever the runner writes (REPORT-222 has not settled its text).

**Decision**: Superseded in self-review round 1: the reason follows `NOT_STARTED` (R2), for a runner that wrote `failed` before its VM died (see Self-Review).

### RESOLVED: Judgment call: clear the runner document's `queue`?
**Context**: The AI instructions say to clear the queue. `work/{user}` is the queue; `runners/{user}.queue` mirrors its queued entries for the page.
**Options considered**:
- A) Leave both: `work/` drops failed entries at the next transaction that reads it (`prune`), and the mirror is read only for a queued result's position and the suspended line, neither of which applies once the results are failed and the runner is `terminated`; `queuePackages` rewrites it on the next Run.
- B) Rewrite the mirror in R1's transaction: a write to a runner document the watchdog today leaves exactly as it was when already `terminated` or `failed`, which a test pins.

**Decision**: A.

### RESOLVED: Is the wording right?
**Context**: The story asks for a message saying the run could not start and can be run again.
**Decision**: `NOT_STARTED` as in R2, shown as "The run could not start." (R6). Its opening words match none of `errors.ts`'s existing patterns (checked in node), so the app's one entry tells it apart from `MACHINE_STOPPED` and `NOT_CLAIMED`.

### RESOLVED: How is the app part carried?
**Context**: The story touches two repos.
**Decision**: A same-named branch in researcher-dashboard with its own PR, as Technical Notes says; no ordering between the two.

### RESOLVED: Low confidence: should R1 also fail work queued behind a VM the watchdog itself terminated for an old image?
**Context**: REPORT-170: a `SUSPENDED` VM on an older image with work queued is terminated by the watchdog, and the comment says "the queued work waits for the next run request". Once that VM is gone, R1 as written fails that work `NOT_STARTED` on the next pass. The same holds for a VM the watchdog terminated on a lapsed lease, or one that reached its eight-hour life with work queued. The watchdog cannot tell these apart from a VM that died in `/run` (all read `TERMINATED`).
**Options considered**:
- A) Fail them too: the work would otherwise sit until the backstop or the next Run, with the page reading "Waiting to start", and "could not start; run it again" is true of all of them. The REPORT-170 comment is updated to match.
- B) Exempt them: needs a marker the watchdog writes when it terminates a VM (a new field on `vms/`), which is more than this story's two points.

**Decision**: A (Doug, 2026-12-09). That work is queued only when Run is pressed while the VM is `SUSPENDING`, where `ensureVm` launches nothing; without R1 it sits as "Waiting to start" until another Run or the backstop, the same silent wait as the incident. The README's watchdog paragraph and the old-image comment in `watchdog.ts` change with it (R7).

### RESOLVED: Low confidence: is two minutes the right settle period?
**Context**: Technical Notes, "The settle period". `researcherDashboard` runs with `timeoutSeconds: 60` (`functions/src/researcher-dashboard/index.ts`), and `LAUNCH_CLAIM_MS` is 60 seconds; `ensureVm`'s `RESUME_SETTLE_MS` uses two minutes on the same reasoning (longer than the function's timeout).
**Options considered**:
- A) Two minutes.
- B) `LAUNCH_CLAIM_MS` (one minute), reusing the constant.

**Decision**: A. Once the request that queued a result is past its 60-second timeout, it has either taken a launch claim (live claim, R3) or recorded a VM (`vms/` names another VM, R3), or it died without launching, in which case failing the work is right. One minute would sit exactly on the timeout, with the watchdog's clock and Firestore's server time compared across machines; two minutes leaves margin and costs at most one extra pass. `LAUNCH_CLAIM_MS` means something else (how long a claim holds), so it is not reused.

### RESOLVED: The app already leaves "Starting up" once the runner is `terminated`; is the app part only the new error text?
**Context**: The story's description says the page kept showing "Starting up for your runs…" for about eight hours, and its AI instructions ask for an error state when the runner reads `terminated` or `failed` with results queued. On `main` (the deployed `app-0.1.0`) the page shows "Starting up" only while the runner is `starting`; for `terminated` it shows "Stopped until you run an analysis." and "Waiting to start" with Run enabled, and for `failed` "Stopped with an error: …". After R1, a `terminated` runner with queued work lasts at most the settle period plus a pass, then the rows read "Failed: The run could not start."
**Options considered**:
- A) App part is R6 only: the new error text. The brief "Waiting to start" window stays as it is.
- B) Also show the queued rows as an error while the runner is `terminated` or `failed`, before the watchdog fails them: a new row state, and wrong for work a Run press has just queued behind a launch that has not been recorded yet.

**Decision**: A (Doug, 2026-12-09). A throwaway test on researcher-dashboard `main` ran the incident's documents through `sessionLines`, `rowState`, `statusPill` and `runOffer`: runner `starting` gives "Starting up for your runs…" and "Queued, #1" with Run off; `terminated` gives "Stopped until you run an analysis." and "Waiting to start" with Run on; `failed` gives "Stopped with an error: <reason>." and "Waiting to start". So the researcher saw "Starting up" for a minute or two after each press, then an invitation to run again. With R1 and no app change, the row reads "Failed: The analysis stopped with an error." with the text as detail, which R6 replaces. The AI instructions' app test for an error state is not written, since no such state is added.

## Self-Review

### Senior Engineer

#### RESOLVED: The kept queue was a recorded decision, not an oversight
REPORT-143 R19a (Doug, 2026-10-13) kept the runner document's queue so the next run would take it. Background now says this story reverses that for queued results on the Jira's authority, and the old-image case was decided with Doug.

#### RESOLVED: Two literals for one failure write
R1 would have built the failure fields beside `failResult`'s own. Technical Notes now requires one builder.

#### RESOLVED: The concurrency note overstated what `/work` pruning does
A prune makes the transaction retry, not skip. Reworded.

### Technical Writer

#### RESOLVED: `functions/README.md` describes the watchdog and the kept queue
R7 named only the `index.ts` comment. It now names the README's watchdog paragraph, including the sentence that queued work waits for the next run request.

### Operator

#### RESOLVED: The first pass after deploy fails a backlog at once
Recorded in Technical Notes, with the log line to look for.

### Education Researcher

#### RESOLVED: Could the page relaunch a failed run on its own?
No: automatic re-runs are only of `done` results (`isBehind`). Recorded in Technical Notes.

### Cross-story reviewer (self-review round 1)

#### RESOLVED: REPORT-222's spec expects this story to carry the runner's reason onto the queued runs
REPORT-222's draft spec (researcher-dashboard worktree REPORT-222, uncommitted) writes the runner document `failed` with the restore's reason and leaves "an error on the run", which its Jira expects, to this story: "REPORT-223's watchdog carries [the runner document's `error`] onto the queued runs", and it also describes this story as adding an app error state for a `terminated` or `failed` runner with queued runs. This spec resolved the first as "always `NOT_STARTED`" without asking, and Doug decided against the second. The first is a contract another story consumes, and the AI instructions do name it ("or a reason the runner wrote to the runner document, if it wrote one"), so it is reopened here.
**Options considered**:
- A) Always `NOT_STARTED`. The runner's reason stays on the header ("Stopped with an error: …"), and REPORT-222's spec changes its seam text to say so.
- B) When the runner document names the gone VM and is `failed` with a non-empty `error`, write `NOT_STARTED` followed by that reason (for example "…; run it again. Saved data could not be restored: ran out of time."). The app's entry keeps matching the opening words and shows the full text as its detail, so the row reads "Failed: The run could not start." with the reason beneath. About five lines in the watchdog, one more test, and the app entry's `detail` set to true.
- C) Write the runner's `error` alone in place of `NOT_STARTED`. The app reads it as "The analysis stopped with an error." with the reason as detail, unless REPORT-222's text gets its own app entry.

**Decision**: B (Doug, 2026-12-09), now R2, R4, R6 and R8. Built and run: the reason was appended only for a runner document `failed` on the gone VM with a non-blank `error`, and every existing watchdog test still passed. REPORT-222's final spec then made its runner fail the queued runs itself when it can, so this covers a VM that dies first (Technical Notes, seams).

Either way, REPORT-222's spec describes this story's app part wrongly (it adds no error state for a stopped runner); that is REPORT-222's text to correct.

### Product Manager (self-review round 1)

#### RESOLVED: Text still pointed at questions already decided
Background and the Senior Engineer entry said the old-image case "is an open question", and a Technical Note said a test passed "whichever way the old-image question is decided". Updated to the decision.

#### RESOLVED: The researcher was given a pronoun
The Project Owner Overview now refers to the researcher without one.

#### RESOLVED: Process narrative in Technical Notes
"Checked by running it" restated the build's step-by-step results; compressed to one line.

### Senior Engineer (self-review round 2)

#### RESOLVED: The REPORT-188 seam claimed R1 compares `updated_at`
R1 does not compare a result's `updated_at` with an earlier read; it reads the result's status inside the transaction that writes. The seam note now says that.
