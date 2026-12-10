# Implementation Plan: Queued runs fail once their machine is gone

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-223
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

Two steps in report-service on `REPORT-223-researcher-dashboard-a-run-whose`, one in researcher-dashboard on a branch of the same name off `main`. No dependency or lockfile changes. Work queued behind a VM the watchdog terminated itself (old image, lapsed lease) is failed like any other (Doug, 2026-12-09), so the REPORT-170 test and prose change with it.

### One builder for a watchdog failure write

**Summary**: A refactor with no change in behavior, so the next step's second failure path shares the fields `failResult` writes (requirements, Technical Notes "One failure write"). Its own commit so the behavior change reads alone.

**Files affected**:
- `functions/src/researcher-dashboard/watchdog.ts`: a `failure()` helper; `failResult` uses it.

**Estimated diff size**: ~8 lines

```ts
// What failing a result writes, merged over it so `previous` and the rest are kept
const failure = (error: string, now: unknown) => ({ status: "failed", error, finished_at: now, updated_at: now })
```

In `failResult`, `tx.set(ref, { status: "failed", error, finished_at: now, updated_at: now }, { merge: true })` becomes `tx.set(ref, failure(error, now), { merge: true })`. The existing tests (`toEqual` on the whole failed result in `watchdog.test.ts`, and `watchdog-queries.emulator.test.ts`) pin the fields unchanged.

---

### The watchdog fails queued work behind a gone VM

**Summary**: R1 to R5 and R7 in report-service, with their tests (R8's watchdog half).

**Files affected**:
- `functions/src/researcher-dashboard/watchdog.ts`: `NOT_STARTED`, `QUEUE_SETTLE_MS`, the gone-VM transaction, its log lines, two comments.
- `functions/src/researcher-dashboard/watchdog.test.ts`: a new `describe` under "a VM that is gone"; the REPORT-170 old-image test given a real `updated_at`.
- `functions/src/researcher-dashboard/index.ts`: the comment above `researcherDashboardWatchdog`.
- `functions/README.md`: the watchdog paragraph.

**Estimated diff size**: ~145 lines, most of it tests

**`watchdog.ts`**

Beside the other two texts and the other timing constants:

```ts
export const NOT_STARTED = "The machine for this run stopped before the run could start; run it again."
// run-package queues work and then claims a launch in the same request, inside the function's
// 60-second timeout; work queued more recently than this may still have a launch coming
export const QUEUE_SETTLE_MS = 2 * 60 * 1000
```

`packageKey` joins the `./firestore-paths` import, and `RunnerDoc` gains `error?: unknown`.

In the VM pass's transaction, after `readQueue` and before `prune` (every read before any write):

```ts
        const q = await readQueue(deps.db, tx, who)
        // Read only for a gone VM, the one case that uses it
        const recorded = gone
          ? (await tx.get(deps.db.doc(vmPath(vm.portal, vm.platformUserId)))).data() as VmDoc | undefined
          : undefined
        prune(tx, q)
        const ended = gone && endRunner(tx, runnerRef, runner, vm.microvmId, now)
        const notStarted = recorded?.microvm_id === vm.microvmId && !((recorded.launching_until ?? 0) > deps.now())
          ? q.entries.filter(e => e.result?.status === "queued" && toMillis(e.result.updated_at) < started - QUEUE_SETTLE_MS)
          : []
        // A runner that wrote itself failed on this VM said why it stopped
        const why = runner?.microvm_id === vm.microvmId && runner.state === "failed" && typeof runner.error === "string" && runner.error.trim()
          ? `${NOT_STARTED} ${runner.error.trim()}`
          : NOT_STARTED
        for (const { entry } of notStarted) {
          tx.set(deps.db.doc(resultPath(vm.portal, entry.class_hash, vm.platformUserId, packageKey(entry.identity))),
            failure(why, now), { merge: true })
        }
        return { q, runner, currentRunning, ended, notStarted: notStarted.map(e => e.entry) }
```

`runner` is the document as read before `endRunner`'s write, which never writes a `failed` one, so its state and `error` are the runner's own. `recorded` is undefined unless the VM is gone, so `notStarted` is empty for any other state without a separate `gone &&`. Then, in `if (gone) { ... }`, before the existing `runner_terminated` line:

```ts
        for (const entry of seen.notStarted) {
          act("watchdog.result_failed", { ...data, classHash: entry.class_hash, packageKey: packageKey(entry.identity), cause: "not_started" })
        }
```

`data` already carries `portal`, `platformUserId` and `microvmId`. The result's `status` check reads `e.result.status` rather than `e.standing`, because `standing` counts a missing result as queued and R3 excludes it.

Comments brought in line (R7):
- The VM pass's header, "and gone ones whose runner document still claims a session", becomes "and gone ones, whose runner document still claims a session and whose queued work no VM will now take".
- The old-image branch's "The watchdog cannot launch, so the queued work waits for the next run request; the runner document is marked terminated once the VM is gone" becomes "The watchdog cannot launch; once the VM is gone a later pass marks the runner document terminated and fails the queued work, which the researcher can run again".

**`index.ts`**: "... and marks a gone VM's runner document terminated." becomes "... and marks a gone VM's runner document terminated and fails the work queued behind it."

**`functions/README.md`**, the watchdog paragraph: "and marks `terminated` a runner document whose VM is gone." becomes "and marks `terminated` a runner document whose VM is gone. It then also fails, as not started, the work queued behind that VM more than two minutes before, unless a launch is under way or another VM has been recorded since, adding the runner document's reason when its runner wrote itself `failed`." And "launching nothing, so its queued work waits for the researcher's next run request." becomes "launching nothing; once it is gone, its queued work is failed the same way."

**`watchdog.test.ts`**

A new `describe("queued work behind a gone VM")` inside "a VM that is gone". The enclosing block's `beforeEach` already answers `vmsLaunchedAfter` with `vm()`; the new block writes its results directly, since `queued()` sets no `updated_at`, with a small helper for the `work/42` entries. Its `beforeEach` writes `vms/42` as `{ microvm_id: "vm-1" }`, the runner document `starting` on `vm-1`, and one queued entry in `work/42` whose result is `{ status: "queued", updated_at: NOW - 30 * MIN, platform_id: "p", previous: { summary: "earlier" } }`. Each test names the line it guards:

- `it.each` over `TERMINATED` and `null` (not known): `runWatchdog` returns `["watchdog.result_failed", "watchdog.runner_terminated"]`, the result reads exactly `{ status: "failed", error: NOT_STARTED, finished_at: TS, updated_at: TS, platform_id: "p", previous: {...} }`, and the log line has `cause: "not_started"`, the class, package and VM. Guards the whole of R1 and R2; long before `VM_LIFE_MS` by construction (thirty minutes).
- Two queued entries in two classes are both failed, and a `done` and a `running` entry beside them are left as they were (the `status` filter).
- A runner document already `failed` on `vm-1` with `error: "Saved data could not be restored: ran out of time."`: the result's `error` is `NOT_STARTED` followed by a space and that reason, and the runner document is unchanged (R2, R4; guards that R1 does not ride on `endRunner`, and the reason's append).
- `it.each` over a `failed` runner document naming `vm-0`, a `terminated` one on `vm-1` carrying a stale `error`, and a `failed` one on `vm-1` whose `error` is blank: the result's `error` is `NOT_STARTED` alone (each of the three conditions on the append).
- `it.each` over `PENDING`, `RUNNING`, `TERMINATING`, `SUSPENDING`, `SUSPENDED`: the result stays `queued` (R3). `SUSPENDED` also expects `["watchdog.vm_resumed"]`. The existing `SUSPENDED` and `RUNNING` tests cannot stand in: their queued results have no `updated_at`, so the settle check would hide R1 firing there. Reading `vms/` for every VM rather than only a gone one fails a resumed VM's work, and only these two cases catch it.
- `vms/42` names `vm-2`: left `queued` (the `microvm_id` guard).
- `launching_until: NOW + 30 * SEC`: left `queued`; the same with `NOW - SEC`: failed (the claim guard, both sides).
- `updated_at: NOW - QUEUE_SETTLE_MS + 1`: left; `NOW - QUEUE_SETTLE_MS - 1`: failed (the settle guard, both sides).
- A second pass after the failure returns `[]` and leaves the failed result as it is, and its `prune` drops the entry from `work/42` (idempotent; the result is no longer `queued`).
- An entry whose result has no document: nothing is written to its path, and the pass logs only `runner_terminated`. Both the `status` check and the settle check (a missing `updated_at` reads `NaN`, which is never earlier) exclude it, so this pins the outcome rather than either line; the `status` check's own guard is the `done` and `running` test above.

The REPORT-170 test "terminates a suspended VM with work queued, writing nothing, and leaves its runner document to the next pass" writes its queued result through the block's `queued()`, which sets no `updated_at`. The test overwrites that result with `{ status: "queued", updated_at: NOW - 30 * MIN }` (the block's `beforeEach` already records `vm-1` in `vms/42`), and its second pass then expects `["watchdog.result_failed", "watchdog.runner_terminated"]` and the result `failed` with `NOT_STARTED`. Its title gains "and fails the work queued behind it".

---

### The dashboard says plainly that a run could not start

**Summary**: R6 and R8's app half, in researcher-dashboard on a branch named `REPORT-223-researcher-dashboard-a-run-whose` off `main`, with its own PR.

**Files affected**:
- `app/src/shell/errors.ts`: two entries in `KNOWN`.
- `app/tests/errors.test.ts`: two expectations in the test of each watchdog text.

**Estimated diff size**: ~8 lines

```ts
  { match: /^The machine for this run stopped before the run could start; run it again\.$/, plain: "The run could not start.", detail: false },
  { match: /^The machine for this run stopped before the run could start/, plain: "The run could not start.", detail: true },
```

after the `MACHINE_STOPPED` entry, in that order: `KNOWN.find` takes the first match, so the bare text shows no detail and the text with a runner's reason after it shows the whole text as detail. In `errors.test.ts`'s "words each error the runner and the watchdog write" test:

```ts
    expect(plainError("The machine for this run stopped before the run could start; run it again."))
      .toEqual({ plain: "The run could not start.", detail: null });
    expect(plainError("The machine for this run stopped before the run could start; run it again. Saved data could not be restored: ran out of time."))
      .toEqual({
        plain: "The run could not start.",
        detail: "The machine for this run stopped before the run could start; run it again. Saved data could not be restored: ran out of time."
      });
```

Without the first entry the bare text would show a redundant detail; without the second the reasoned text would read "The analysis stopped with an error."; each expectation fails on one.

## Open Questions

### RESOLVED: Judgment call: a new transaction per failed result, or the VM pass's own?
**Options considered**:
- A) The VM pass's existing transaction, which already reads the queue and every entry's result.
- B) `failResult` once per queued entry, as the other two passes do: a second transaction per entry, each re-reading the runner document.

**Decision**: A. The reads are already there, and one transaction decides the whole queue against one reading of `vms/`. The fields stay shared through `failure()`.

### RESOLVED: Judgment call: the refactor as its own step
**Options considered**:
- A) Its own commit before the behavior change.
- B) Folded into the watchdog step.

**Decision**: A, so the behavior commit's diff is only the behavior, and the refactor is shown safe by unchanged tests.

## Self-Review

### Commit Reviewer

#### RESOLVED: Each step stands alone
The refactor step compiles and passes on its own (`failure()` has one caller); the watchdog step's only dependency is that helper; the app step touches another repo and depends on nothing here. Checked by building both report-service steps in the worktree: `tsc --noEmit` clean, `npm run lint` (tslint) clean, the whole functions suite green (46 suites).

### Test Writer

#### RESOLVED: The second-pass test claimed nothing is written
Built as planned, it failed: the second pass's `prune` drops the failed entry from `work/`. The bullet now asserts that prune, which is the queue clean-up the requirements rely on.

#### RESOLVED: The missing-result test was credited to the wrong guard
Removing the `status` check left it green, because the settle check also excludes a result with no `updated_at`. The bullet now says what it pins, and names the test that guards the `status` check.

#### RESOLVED: Every guard has a test that fails without it
Mutations run against the built step, each reverted after: dropping the `vms/` VM check, the claim check, the settle check, the `status` check, the merge, or the log line each failed at least one test.

### Senior Engineer

#### RESOLVED: The old-image test's edit wrote `vms/42` twice
Its `describe`'s `beforeEach` already records `vm-1` with `image_version: "6"`; the step now only gives the queued result an `updated_at`.

### QA Engineer (self-review round 1)

#### RESOLVED: A resumed VM's work was unguarded
The exclusion tests left out `SUSPENDED`, on the grounds that existing tests cover it. They do not: their results have no `updated_at`. Built and checked: with `vms/` read for every VM, a `SUSPENDED` VM was resumed and its queued work failed in the same pass, and no planned test noticed. `SUSPENDED` is now in the exclusion tests.

### Technical Writer (self-review round 1)

#### RESOLVED: The README sentence did not read
Rewritten as two plain sentences.

### Cross-story reviewer (self-review round 1)

#### RESOLVED: The runner's reason on the run
Doug chose to carry a `failed` runner document's reason after `NOT_STARTED` (requirements, Self-Review). Built against the planned step: the append fired only for a runner document `failed` on the gone VM with a non-blank `error`, `tsc` stayed clean and every existing watchdog test passed. The app step now has two entries so the bare text keeps no detail.

### Test Writer (self-review round 2)

#### RESOLVED: The new tests were said to reuse `queued()`
They cannot: `queued()` writes no `updated_at`, which is the gap round 1 found. The step now says the block writes its results directly and inherits `vm()` through the enclosing `beforeEach`, as the built tests did.
