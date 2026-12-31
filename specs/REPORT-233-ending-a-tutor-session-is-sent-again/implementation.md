# Implementation Plan: Count a tutor session's end as done when ForeverLearning says it ended

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-233
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

### Read an end's answer as its event stream

**Summary**: One commit. The client reads an end's stream, the stub answers an end as ForeverLearning does, and the tests cover both down to the saved close.

**Files affected** (all in `functions/src/chat/fl/`):
- `client.ts`: `readEnd`, used only for an end
- `stub.ts`: the default answer to an end is a recorded one
- `client.test.ts`, `stub.test.ts`, `activity-switch.emulator.test.ts`: 7 new tests
- `__fixtures__/README.md`: what the two close files are

**Estimated diff size**: about 90 lines

`client.ts`. `send` and `request` take an optional reader for the answer, `readJson` by default. A stream that breaks off makes `res.text()` reject inside `send`'s `try`, which throws the `FlRequestError` with no status that keeps the close.

```diff
@@ -125,4 +125,15 @@
 };
 
+// An end's answer: the stream of the session's last turn, complete once it says the session ended and is
+// done, or a refusal's JSON.
+const readEnd = async (res: Response): Promise<any> => {
+  if (!(res.headers.get("Content-Type") ?? "").includes("text/event-stream")) {
+    return readJson(res);
+  }
+  const parser = new SseParser();
+  const types = [...parser.push(await res.text()), ...parser.end()].map(e => e.type);
+  return types.includes("session_ended") && types.includes("done") ? { status: "completed" } : undefined;
+};
+
 // A failed request other than chat. status is the HTTP status of an answer that was not ok, and
 // undefined when no usable answer came: a network error or a timeout, an answer the call cannot use
@@ -167,5 +178,6 @@
   // have gone stale while idle.
   const send = async (method: string, path: string, userId: string, timeoutMs: number,
-                      opts: { body?: object; key?: string }, dispatcher?: Dispatcher) => {
+                      opts: { body?: object; key?: string; read?: (res: Response) => Promise<any> },
+                      dispatcher?: Dispatcher) => {
     const controller = new AbortController();
     const timer = setTimeout(() => controller.abort(), timeoutMs);
@@ -188,5 +200,5 @@
           ...dispatcher ? { dispatcher } : {},
         } as RequestInit);
-        json = await readJson(res);
+        json = await (opts.read ?? readJson)(res);
       } catch (e: any) {
         throw new FlRequestError(`ForeverLearning ${path} failed: ${e?.name ?? e}`);
@@ -204,5 +216,6 @@
   // PROVIDER_ERROR.
   const request = async (method: string, path: string, userId: string,
-                         opts: { body?: object; key?: string; timeoutMs?: number } & RetryOpts = {}) => {
+                         opts: { body?: object; key?: string; timeoutMs?: number;
+                                 read?: (res: Response) => Promise<any> } & RetryOpts = {}) => {
     const timeoutMs = opts.timeoutMs ?? requestTimeoutMs;
     let answer: { res: Response; json: any };
@@ -236,5 +249,5 @@
     try {
       json = await request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/${op}`, userId,
-        { body: { operation_id: operationId } });
+        { body: { operation_id: operationId }, read: op === "end" ? readEnd : readJson });
     } catch (e) {
       if (e instanceof FlRequestError && e.status === 403) {
```

`stub.ts`:

```diff
@@ -48,5 +48,5 @@
   status: { json: "probes/status-active.json" },
   delivery: { json: "probes/delivery-reserved.json" },
-  end: { json: "synthetic/close-completed.json" },
+  end: { sse: "replays/hosted-end-http-0.sse" },
   discard: { json: "synthetic/close-completed.json" },
   recover: { recover: "committed" },
```

`__fixtures__/README.md`, in the `synthetic/` line: "are a session end or discard's answer, its operation pending and completed" becomes "are a discard's answer, its operation pending and completed".

`client.test.ts`:

```diff
@@ -248,4 +248,21 @@
   });
 
+  const endStream = (text: string) =>
+    new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
+
+  it.each(["replays/hosted-end-http-0.sse", "replays/hosted-replay-end-http-0.sse"])(
+    "reads the recorded end %s as completed", async file => {
+      const { client } = setup(() => endStream(read(file)));
+      expect(await client.end("ap-learner", "s1", "op-1")).toBe("completed");
+    });
+
+  it.each(["session_ended", "done"])("throws for an end's stream without its %s, so it is sent again", async type => {
+    const ended = read("replays/hosted-end-http-0.sse").split("\n\n").filter(b => b.trim() !== "");
+    const cut = ended.filter(b => !isType(b, type));
+    expect(cut).toHaveLength(ended.length - 1);
+    const { client } = setup(() => endStream(cut.join("\n\n") + "\n\n"));
+    expect(await caught(client.end("ap-learner", "s1", "op-1"))).toBeInstanceOf(FlRequestError);
+  });
+
   it.each([
     ["a 5xx", () => json(read("synthetic/refusal-503-unavailable.json"), 503)],
```

`stub.test.ts`:

```diff
@@ -51,4 +51,19 @@
 });
 
+describe("the stub's closes", () => {
+  it("answers an end with a recorded end's stream and a discard with JSON", async () => {
+    const stub = await startFlStub();
+    try {
+      const close = (op: string) => fetch(`${stub.url}/v1/sessions/s1/${op}`, { method: "POST", body: "{}" });
+      const ended = await close("end");
+      expect(ended.headers.get("Content-Type")).toBe("text/event-stream");
+      expect(await ended.text()).toContain("\"type\":\"session_ended\"");
+      expect((await (await close("discard")).json()).status).toBe("completed");
+    } finally {
+      await stub.close();
+    }
+  });
+});
+
 describe("the stub's chats", () => {
   let stub: FlStub;
```

`activity-switch.emulator.test.ts`:

```diff
@@ -286,4 +286,37 @@
   });
 
+  it("sends an end answered as ended once, dropping its close and its record", async () => {
+    const { classRef, offering } = student();
+    const o = offering("330");
+    const { deps } = depsFor();
+    await user(o, deps, "u1", A);
+
+    await log(o, deps, "l1", B);
+    expect(routes().filter(r => r === "end")).toHaveLength(1);
+    expect(await closesOf(classRef)).toEqual({});
+    expect(await recordOf(classRef, o, A)).toBeUndefined();
+
+    await log(o, deps, "l2", B);
+    expect(routes().filter(r => r === "end")).toHaveLength(1);
+  });
+
+  it("sends an end whose answer broke off again with its operation id, until it is answered as ended", async () => {
+    const { classRef, offering } = student();
+    const o = offering("331");
+    const { deps } = depsFor();
+    await user(o, deps, "u1", A);
+    stub.script("end", { cutAfter: "metadata", sse: "replays/hosted-end-http-0.sse" },
+      { sse: "replays/hosted-replay-end-http-0.sse" });
+
+    await log(o, deps, "l1", B);
+    const kept = Object.values(await closesOf(classRef));
+    expect(kept).toHaveLength(1);
+
+    await log(o, deps, "l2", B);
+    const sent = stub.requests.filter(r => r.route === "end").map(r => JSON.parse(r.body).operation_id);
+    expect(sent).toEqual([kept[0].operationId, kept[0].operationId]);
+    expect(await closesOf(classRef)).toEqual({});
+  });
+
   it("drops a close refused with a 400, with a warning naming the status", async () => {
     const { classRef, offering } = student();
```

**What each test catches.** Each mutation was run against the plan's code, and each failed the tests named:

| Mutation | Tests that fail |
|---|---|
| An end is read as JSON again | both `reads the recorded end ... as completed`, both new emulator tests, and the existing `ends a session whose request's outcome is unknown, and discards one whose only request was refused` |
| `session_ended` is not required | `throws for an end's stream without its session_ended, so it is sent again` |
| `done` is not required | `throws for an end's stream without its done, so it is sent again` |
| Any stream counts as an end | both `throws for an end's stream without its ...` |
| `Content-Type` is matched exactly, missing `; charset=utf-8` | both `reads the recorded end ... as completed` |
| The stub answers an end with JSON again | `answers an end with a recorded end's stream and a discard with JSON` |
| A kept end is sent again under a new operation id | `sends an end whose answer broke off again with its operation id, until it is answered as ended` |

---

### Send a failed end again under a new operation id

**Summary**: One commit after the first. `409 REQUEST_FAILED` is ForeverLearning's final answer for an operation id, so a kept end that gets it takes a new one, and the next idle drain makes a real new try.

**Files affected**:
- `functions/src/chat/fl/session.ts`: `renewClose`, called from `sendCloses`, which now sends the operation id the close has when it is sent rather than when it was listed
- `functions/src/chat/fl/session.emulator.test.ts`, `activity-switch.emulator.test.ts`: 4 new tests
- `functions/README.md`: the "Sessions per activity" paragraph

**Estimated diff size**: about 95 lines

`session.ts`:

```diff
@@ -54,5 +54,5 @@
   // the close the session's marks called for when it was recorded, used once its record is replaced
   kind: "end" | "discard";
-  // saved before the call, and sent again unchanged
+  // saved before the call, and sent again unchanged unless an end is answered REQUEST_FAILED
   operationId: string;
   recordedAt: number;
@@ -174,4 +174,13 @@
 }
 
+// Gives a close a new operation id while it still has `operationId`.
+async function renewClose(classRef: DocumentReference, sessionId: string, operationId: string): Promise<void> {
+  await classRef.firestore.runTransaction(async tx => {
+    if (classFlStateOf(await tx.get(classRef)).closes?.[sessionId]?.operationId === operationId) {
+      tx.update(classRef, flPath("closes", sessionId, "operationId"), randomUUID());
+    }
+  });
+}
+
 // The longest a first upload, or a re-read of saved answers, takes: an activity fetch and a catalog call.
 export const FIRST_UPLOAD_MS = FETCH_TIMEOUT_MS + FL_REQUEST_TIMEOUT_MS;
@@ -377,6 +386,7 @@
 // starting none after `lastStart` or once `stop` says so. An end or discard is decided by the session's
 // marks when it is sent. A completed close, or one refused (a 4xx other than 408, 409 and 429), is
-// deleted, with its record only when the record still names that session; any other outcome keeps it,
-// with its operation id, for a later drain.
+// deleted, with its record only when the record still names that session; any other outcome keeps it for a
+// later drain, with its operation id unless ForeverLearning answers an end REQUEST_FAILED, which is final
+// for that id.
 export async function sendCloses(classRef: DocumentReference, client: FlClient,
                                  budget: LeaseBudget = newLeaseBudget(), limits: CloseLimits = {}): Promise<void> {
@@ -391,10 +401,11 @@
   try {
     await withClassLease(classRef, "lease", closes.length * FL_REQUEST_TIMEOUT_MS, budget, async () => {
-      for (const [sessionId, close] of closes) {
+      for (const [sessionId] of closes) {
         if (Date.now() > lastStart || await stop()) {
           return;
         }
         const now = classFlStateOf(await classRef.get());
-        if (!now.closes?.[sessionId] || await waits(sessionId)) {
+        const close = now.closes?.[sessionId];
+        if (!close || await waits(sessionId)) {
           continue;
         }
@@ -410,4 +421,7 @@
           } else {
             console.warn(`[fl] ${kind} of ${sessionId} failed: ${e?.message ?? e}`);
+            if (kind === "end" && e instanceof FlRequestError && e.flCode === "REQUEST_FAILED") {
+              await renewClose(classRef, sessionId, close.operationId);
+            }
           }
           continue;
```

`functions/README.md`, "Sessions per activity": "keeps it, with its `operationId`, for the next drain." becomes "keeps it, with its `operationId`, for the next drain, except that an end answered `409` `REQUEST_FAILED`, which is final for that id, is kept with a new one."

`session.emulator.test.ts`, in `describe("sendCloses")`:

```diff
@@ -303,4 +303,55 @@
     });
 
+    it("gives only an end answered REQUEST_FAILED a new operation id", async () => {
+      const ref = await classDoc({
+        activities: { "201:1": { sessionId: "a" } },
+        closes: { a: close("201:1", "discard", 1), b: close("201:2", "end", 2), c: close("201:3", "end", 3) },
+      });
+      const fake = fakeClient();
+      const refuse = async (_: string, sessionId: string) => {
+        throw new FlRequestError("failed", 409, sessionId === "c" ? "DEVELOPER_REQUEST_IN_PROGRESS" : "REQUEST_FAILED");
+      };
+      Object.assign(fake.client, { end: refuse, discard: refuse });
+
+      await sendCloses(ref, fake.client);
+
+      const closes = (await stateOf(ref)).closes;
+      expect(closes?.a).toEqual(close("201:1", "discard", 1));
+      expect(closes?.b).toEqual({ ...close("201:2", "end", 2), operationId: expect.any(String) });
+      expect(closes?.b?.operationId).not.toBe("op-2");
+      expect(closes?.c).toEqual(close("201:3", "end", 3));
+    });
+
+    it("leaves deleted a close another drain settled while its end failed", async () => {
+      const ref = await classDoc({ closes: { a: close("201:1", "end", 1) } });
+      const fake = fakeClient();
+      (fake.client as any).end = async () => {
+        await ref.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "closes", "a"),
+          admin.firestore.FieldValue.delete());
+        throw new FlRequestError("failed", 409, "REQUEST_FAILED");
+      };
+
+      await sendCloses(ref, fake.client);
+
+      expect((await stateOf(ref)).closes).toEqual({});
+    });
+
+    it("sends the operation id a close has now, not the one it had when listed", async () => {
+      const ref = await classDoc({ closes: { a: close("201:1", "end", 1), b: close("201:2", "end", 2) } });
+      const fake = fakeClient();
+      const end = (fake.client as any).end;
+      (fake.client as any).end = async (userId: string, sessionId: string, operationId: string) => {
+        if (sessionId === "a") {
+          await ref.update(new admin.firestore.FieldPath("providerState", "foreverlearning", "closes", "b", "operationId"),
+            "op-new");
+        }
+        return end(userId, sessionId, operationId);
+      };
+
+      await sendCloses(ref, fake.client);
+
+      expect(fake.closed.map(c => c.operationId)).toEqual(["op-1", "op-new"]);
+    });
+
     it("skips a close another drain settled after this one listed it", async () => {
       const ref = await classDoc({
```

`activity-switch.emulator.test.ts`, after the first step's two tests:

```ts
  it("sends an end ForeverLearning says failed again under a new operation id", async () => {
    const { classRef, offering } = student();
    const o = offering("332");
    const { deps } = depsFor();
    await user(o, deps, "u1", A);
    stub.script("end", { json: "synthetic/refusal-409-request-failed.json", status: 409 });

    await log(o, deps, "l1", B);
    await log(o, deps, "l2", B);

    const sent = stub.requests.filter(r => r.route === "end").map(r => JSON.parse(r.body).operation_id);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
    expect(await closesOf(classRef)).toEqual({});
  });
```

**What each test catches.** Each mutation was run against the plan's code, and each failed the tests named:

| Mutation | Tests that fail |
|---|---|
| A failed end keeps its operation id | `gives only an end answered REQUEST_FAILED a new operation id`, and `sends an end ForeverLearning says failed again under a new operation id` |
| A failed discard gets a new id too | `gives only an end answered REQUEST_FAILED a new operation id` |
| Any failed end gets a new id | the same test, and `sends an end whose answer broke off again with its operation id, until it is answered as ended` |
| The new id is written without checking the close is still there | `leaves deleted a close another drain settled while its end failed` |
| The operation id sent is the one listed before the lease | `sends the operation id a close has now, not the one it had when listed` |

## Open Questions

### RESOLVED: Judgment call: where should the stream be read?
**Context**: `send` reads every answer but chat's and the Attention upload's in one place.
**Options considered**:
- A) Choose by `Content-Type` for every request, as the patch does.
- B) Pass a reader, given only by an end.

**Decision**: B. Only an end is answered with this stream, so no other request should be able to come back as `completed`.

### RESOLVED: Judgment call: should an end's 200 JSON answer still be accepted?
**Context**: ForeverLearning documents only a stream for an end, but `readEnd` needs the JSON path for refusals.
**Options considered**:
- A) Keep reading a JSON `status`, as today.
- B) Refuse it.

**Decision**: A. It is today's behavior and costs no extra code. Three existing tests script an end that way to check the request's shape, timing or routing, and they stay as they are.

## Self-Review

### Test Writer

#### RESOLVED: A filter that removes nothing would make the cut-stream tests pass for the wrong reason
The tests for a missing `session_ended` or `done` first assert that exactly one event was removed from the recorded end.

### Operator

#### RESOLVED: The log line does not disappear at once
After the deploy, a first try that times out still logs `[fl] end of <session id> failed: ... AbortError`, and each repeat sent while ForeverLearning is still working logs `refused: 409 REQUEST_IN_PROGRESS`. The line this story removes is `answered without a status` for an end ForeverLearning completed. It can still appear for a stream that closes cleanly without its last events, which is a real failure.

#### RESOLVED: The mutation table missed a test
Reading an end as JSON again also fails an existing `activity-switch.emulator.test.ts` test, now listed.

### Senior Engineer

#### RESOLVED: Two descriptions of the current code were too broad
Attention uploads don't go through `send`, so neither the patch nor a reader passed to `send` touches them. The requirements also said tutor messages and Attention uploads already take new keys as ends now would, without saying that the first needs the student's retry and the second stops after five.

#### RESOLVED: Should a failed end stop getting new operation ids at some point?
**Context**: The plan sets no limit. Against a stub that always answers `409 REQUEST_FAILED`, ten idle drains sent ten ends under ten operation ids, and the close was still saved. Each is a real new try, which can hold a waiting message for up to 5 seconds.
**Options considered**:
- A) No limit, as planned.
- B) Drop the end after a few new ids. It needs a saved count on each close, which the Jira story doesn't ask for.

**Decision**: A (Doug, 2026-12-30). ForeverLearning sets the limit: a session gets three tries at ending, then a 403 ([Terry Boyle, 2026-12-29](https://concord-consortium.slack.com/archives/C0BBR9FES5A/p1798602210038699)), and `sendCloses` already drops an end on a 403. So a failed end gets at most three new ids, with no counter here. Terry also asked that a failed end be sent again with a new `operation_id` rather than dropped, since it leaves the session open and the tutor's notes unsaved.

### Product Manager

#### RESOLVED: The Project Owner Overview implied an end is now sent once
With the 5-second limit staying, most ends are still sent a few times before the saved answer arrives. The overview now says so.
