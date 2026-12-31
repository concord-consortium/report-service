# Count a tutor session's end as done when ForeverLearning says it ended

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-233
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

When a student moves on from an activity, report-service ends that tutor session with ForeverLearning, but it misreads the answer and sends the same end again every time the student uses the tutor. This story reads the answer correctly, so an end ForeverLearning answers as ended is sent no more.

## Project Owner Overview

Ending a session works on ForeverLearning's side and students see nothing wrong, but report-service never learns that it worked. It keeps every finished session on a list of ends to send and goes through that list each time the student uses the tutor, and each finished activity adds one more. The repeats show up as refused requests in ForeverLearning's figures and as errors in our logs, which hides real problems in both places.

After this change an end that ForeverLearning answers as ended comes off the list. An end whose answer breaks off first stays on it and is tried again, as today. Most ends will still be sent a few times and log a failure or two first, because ForeverLearning usually takes longer to answer than report-service waits. It ships with the rest of the ForeverLearning work in the January 6 release.

## Background

- **Where ends come from.** `addClose` (`functions/src/chat/fl/session.ts`) saves an end, with its operation id, under the learner class doc's `providerState.foreverlearning.closes`. `sendCloses` sends every saved close when a drain goes idle, and deletes it when the client answers `completed` or `refused`, or when the request is refused with a 4xx other than 408, 409 and 429. Anything else keeps it, with its operation id, for a later drain.
- **The defect.** `close` in `functions/src/chat/fl/client.ts` reads an end and a discard the same way, as JSON with a `status`. ForeverLearning answers a discard with that JSON and an end with an event stream. `readJson` returns `undefined` for a stream, so `close` throws `ForeverLearning end answered without a status` and the end is kept. Both recorded ends in the repo give exactly that error.
- **What ForeverLearning documents** (runtime OpenAPI `2026-12-01` and its guide "Send a turn and validate its result"): a 200 to `POST /v1/sessions/{id}/end` is `text/event-stream` only, and a 200 to `/discard` is JSON only. A stream needs its final `done`, and a closeout also needs `session_ended`. A failure after the stream has begun sends `error` in place of `done`. A refusal is JSON. An end is retried with the same `operation_id`.
- **What it sends.** All three recorded ends in `__fixtures__/replays/`, and our own live probe of 2026-12-04, run `metadata, content, display_complete, safety_status, quest_receipt, session_ended, done`. The live `Content-Type` is `text/event-stream; charset=utf-8`.
- **Why no test caught it.** The stub answers an end with the discard's JSON (`stub.ts`), so every emulator test saw an answer ForeverLearning never gives.
- **Timing.** ForeverLearning takes 10 to 29 seconds to answer an end on the new release, usually about 15, against `FL_REQUEST_TIMEOUT_MS` of 5 seconds. The first try will usually still time out. Repeats with the same operation id are refused while ForeverLearning is still working, then get the saved answer.

Source: Terry Boyle's [message of 2026-12-27](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1798423680880929), with a patch (`ap-session-end.patch`).

## Requirements

- An end that ForeverLearning answers as ended is counted as done: its saved close is deleted and it is not sent again.
- An end whose answer breaks off before saying the session ended keeps its saved close and is sent again later with the same operation id, as today.
- An end that ForeverLearning answers `409 REQUEST_FAILED` keeps its saved close under a new operation id, so its next try is a real one. This goes slightly past Jira's "tried again later, as today" (Doug, 2026-12-29).
- Discards, other refusals, timeouts and every other ForeverLearning request behave as they do today.
- The tests include one that fails if an end is read as JSON again, using the recorded ends already in the repo.

## Technical Notes

- **Terry's patch: adapted, not applied as is.** Its rule is right and this spec keeps it. Four things differ:
  - It reads an event stream as an end for every request but chat and the Attention upload. Here only an end is read that way, so a prepare, catalog, delivery or discard is untouched.
  - It also requires that no `error` event came. `error` comes in place of `done`, so requiring `done` already covers it, and no test in the patch fails if that check is removed (its error case has neither `session_ended` nor `done`).
  - Its tests stop at the client. This spec adds two emulator tests of what the story is about: the close being deleted, and kept with its operation id.
  - It leaves a `409 REQUEST_FAILED` end under the same operation id; here it gets a new one.
- **Ends already saved clear themselves.** They are sent again with their saved operation ids at the student's next idle drain: a saved answer deletes them, and a 403 for a session ForeverLearning no longer has already drops them. One answered `409 REQUEST_FAILED` gets a new operation id and is tried again. No migration is needed.
- **A broken stream fails the request.** A stream that stalls or drops after `session_ended`, and one with `error` in place of `done`, all throw an `FlRequestError` with no HTTP status, which `sendCloses` keeps. A stream arriving in pieces, or without its last blank line, still reads as completed.
- **REPORT-232, in progress in parallel,** changes none of this story's code or test files. Both edit different paragraphs of `functions/README.md`, which merge cleanly. Both also edit the `synthetic/` line of `functions/src/chat/fl/__fixtures__/README.md`, so whichever merges second gets a one-line conflict: keep both edits.

## Out of Scope

- Changing the 5-second limit, or holding a timed-out end back before it is sent again.
- Showing or storing the closing message ForeverLearning writes when a session ends.
- Any change to when a session is ended or discarded.
- A deploy of its own: it goes out with the January 6 release.

## Open Questions

### RESOLVED: Must an end's stream also reach its final `done`, or is `session_ended` enough?
**Context**: Jira counts an end as done once ForeverLearning answers it as ended, and retries one that breaks off before saying so. It doesn't cover a stream that breaks off between the two events, which are the last two sent. The patch requires both, as does ForeverLearning's guide ("Require final `done` ... For closeout, also require `session_ended`").
**Options considered**:
- A) Require both. It follows ForeverLearning's contract, and a wrong guess costs one repeat, which gets the saved answer.
- B) `session_ended` alone. It is closest to Jira's wording. To help with a dropped connection or a timeout, the stream would also have to be read piece by piece.

**Decision**: A. ForeverLearning's contract defines a complete closeout as both events, and sends `error` in place of `done` when a turn fails. B would gain nothing for a dropped connection or a timeout, because reading the whole answer fails in both cases whichever events had arrived.

### RESOLVED: Should the 5-second limit on an end stay?
**Context**: An end takes 10 to 29 seconds on the new release, usually about 15, so its first try usually times out and logs a failure. Every idle drain after that sends it again, and logs as well as messages start drains. Until ForeverLearning finishes, each repeat is refused with a 409 `REQUEST_IN_PROGRESS`; the next one gets the saved answer and the end is done. The drain sends ends before it gives up its lock, so a message sent meanwhile waits for the end's answer or its timeout. Measured with the planned code and a modeled 12-second end, at a tenth of real time: with a 5-second limit a message waited about 6 to 7 seconds and the end was sent 3 or 4 times (one timeout, one or two 409s, the saved answer); with 20 seconds it waited about 12 seconds and the end was sent once. If the student never uses the tutor again, the saved close stays, though the session did end. Terry left the limit alone, and Jira records that without asking for a change.
**Options considered**:
- A) Leave it at 5 seconds. A few repeats per finished activity instead of repeats forever.
- B) Give ends a longer limit, about 20 seconds. Most would finish on the first try, but a student's message could wait that long.
- C) Keep 5 seconds, and hold a timed-out end back for about 30 seconds before sending it again. It avoids most of the 409s without a longer wait, but adds a saved time to each close and goes beyond Jira.

**Decision**: A (Doug, 2026-12-29). It stops the endless repeats without making a student wait longer. Terry [answered on 2026-12-29](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1798602210038699) that a 5-second timeout is normal, to keep sending the same end until it's done, and that a few 409s per finished activity are not a problem for ForeverLearning.

### RESOLVED: What should happen to an end ForeverLearning says has failed?
**Context**: ForeverLearning's guide says a turn that failed answers its key with `409 REQUEST_FAILED` from then on, which is final: send it again with a new key. `sendCloses` keeps every 409 under the same operation id, so such an end would only be refused again, for a full day; five drains in a throwaway test sent it five times. The guide states the rule for turns and calls an end a turn, but the API description of an end says only to retry the same `operation_id`.
**Options considered**:
- A) Leave it, and record the limit.
- B) Give the end a new operation id.
- C) Drop the end.

**Decision**: B (Doug, 2026-12-29). It follows the documented rule, as tutor messages (when the student retries) and Attention uploads (for at most five new keys) already do. An end of a session that has closed meanwhile gets a 403, which drops it. Terry [answered on 2026-12-29](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1798602210038699) that the rule covers ends, and asked for a new operation id rather than dropping the end (C). It is only for `409 REQUEST_FAILED`: after a timeout, a 5xx or `409 REQUEST_IN_PROGRESS` the end keeps its id.

### RESOLVED: Judgment call: should the stream's session id be checked against the session being ended?
**Context**: ForeverLearning's guide asks for matching identities.
**Options considered**:
- A) Check it.
- B) Leave it out.

**Decision**: B. The stream is the direct answer to a request naming the session, `chat` makes no such check, and the patch doesn't either.

## Self-Review

### QA Engineer

#### RESOLVED: The fixtures README says an end is answered with JSON
`__fixtures__/README.md` calls `close-pending.json` and `close-completed.json` "a session end or discard's answer". That is the misreading behind this bug, so the plan corrects the line.

#### RESOLVED: The stub would keep hiding the defect
With the stub still answering an end with JSON, an emulator test passes whether or not the client reads streams. The plan changes the stub's default and guards it with a test.

### Senior Engineer

#### RESOLVED: An exact `Content-Type` match would miss the live answer
The live header carries `; charset=utf-8`, while the unit tests' `sse` helper sends the bare type. The new client tests use the live header.
