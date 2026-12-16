# Report Service Firebase functions

This sub-project allows us to deploy the Firebase functions needed to auto-update the learner data to S3 everytime
it is changed in the report-service Firestore DB, as well as some api functions for managing data for the reports.

## Develpment

Install the Firebase CLI and login

```
npm install -g firebase-tools
firebase login
```

Then install the dependencies

`npm install`

### Configuration

The functions use Firebase's parameterized configuration (`firebase-functions/params`):

| Parameter | Type | Env Var Name | Purpose |
|---|---|---|---|
| S3 bucket | `defineString` | `AWS_S3_BUCKET` | Target bucket for parquet file storage |
| AWS access key | `defineSecret` | `AWS_KEY` | S3 authentication |
| AWS secret key | `defineSecret` | `AWS_SECRET_KEY` | S3 authentication |
| Bearer token | `defineSecret` | `AUTH_BEARER_TOKEN` | API endpoint authentication |

**Non-secret config** is stored in per-project `.env.<alias>` files committed to the repo:
- `.env.report-service-dev` — staging
- `.env.report-service-pro` — production

**Secrets** are stored in Google Cloud Secret Manager, set per project:

```
firebase use report-service-dev
firebase functions:secrets:set AWS_KEY
firebase functions:secrets:set AWS_SECRET_KEY
firebase functions:secrets:set AUTH_BEARER_TOKEN
```

Repeat for `report-service-pro`.

### Local Development (Emulator)

For the emulator, secrets are read from `functions/.secret.local` and non-secret config from `functions/.env`.

**Migrating from `.runtimeconfig.json`**: If you have an existing `.runtimeconfig.json`, run the migration script:

```
cd functions
bash scripts/migrate-config.sh
```

This creates `.env` and `.secret.local` from your existing config. These files are gitignored.

**Manual setup** (without migration script):

1. Create `functions/.env`:
   ```
   AWS_S3_BUCKET=concord-staging-report-data
   ```

2. Create `functions/.secret.local`:
   ```
   AWS_KEY=<your-aws-access-key>
   AWS_SECRET_KEY=<your-aws-secret-key>
   AUTH_BEARER_TOKEN=<your-bearer-token>
   ```

Then run: `firebase emulators:start --only functions` (or with `--import=./emulator-data --export-on-exit` to persist data)

### Portal OIDC Authentication (Emulator)

When running in the Firebase emulator, the shared `portalOidcFetch` utility (used by pipeline steps
like lock-activity and send-email) requires a pre-generated OIDC token since `GoogleAuth` cannot
mint tokens in the emulator environment.

1. Ensure you have the `iam.serviceAccountTokenCreator` role on the target service account:
   ```bash
   gcloud iam service-accounts add-iam-policy-binding \
     button-function@report-service-dev.iam.gserviceaccount.com \
     --member="user:<your-email>" \
     --role="roles/iam.serviceAccountTokenCreator"
   ```

2. Generate a token (expires in 1 hour):
   ```bash
   gcloud auth print-identity-token \
     --impersonate-service-account=button-function@report-service-dev.iam.gserviceaccount.com \
     --audiences=https://learn.portal.staging.concord.org
   ```

3. Set the environment variable before starting the emulator:
   ```bash
   export PORTAL_OIDC_TOKEN="<token-from-step-2>"
   firebase emulators:start --only functions
   ```

The token expires after 1 hour. Regenerate it if you see 401 errors from the Portal.

## Deploying

### First-time setup (after migration)

Before the first deploy with parameterized config, set secrets for each project:

```
firebase use report-service-dev
firebase functions:secrets:set AWS_KEY
firebase functions:secrets:set AWS_SECRET_KEY
firebase functions:secrets:set AUTH_BEARER_TOKEN

firebase use report-service-pro
firebase functions:secrets:set AWS_KEY
firebase functions:secrets:set AWS_SECRET_KEY
firebase functions:secrets:set AUTH_BEARER_TOKEN
```

The deploy will fail with clear instructions if any required secrets are missing.

### To deploy to the development server:

* set the current project to dev: `firebase use report-service-dev`
* deploy the functions: `npm run deploy` (this generates the build info)
* if `../firestore.rules` changed, also deploy the rules (see [Deploying rules](#deploying-rules))

### To deploy to the production server:

* update the version number in functions/package.json
* set the current project to production: `firebase use report-service-pro`
* deploy the functions: `npm run deploy` (this generates the build info)
* if `../firestore.rules` changed, also deploy the rules (see [Deploying rules](#deploying-rules))
* if the release adds a composite index, deploy it too: `firebase deploy --only firestore:indexes` (see [Indexes](#indexes))
* Return to the safety of development: `firebase use report-service-dev`

Deploying will also run the firebase linter, and may also ask you to update or add new indexes to the database,
depending on the queries it finds.

**`npm run deploy` does not deploy the firestore rules.** It resolves to `firebase deploy --only functions`,
so a release that changes `../firestore.rules` needs the separate rules deploy called out above. Missing it
is easy to misdiagnose, because the symptom is a `permission-denied` in the *client* rather than any error
from the functions deploy.

### Indexes

Composite indexes are tracked in `../firestore.indexes.json` and deployed with
`firebase deploy --only firestore:indexes`. Firestore auto-creates single-field indexes, but a query
combining an equality filter with an `orderBy` on a different field needs a composite index, and those
have to be declared.

A query with only `==` filters never fails for want of a composite index: Firestore merges the
single-field indexes instead. On a large collection that merge can scan far more entries than it
returns, and slow enough to hit the query deadline. Such a query never uses a composite index with
a field it does not pin with `==`, and only one whose fields are exactly its equality fields serves
it alone. To see which indexes a slow query uses and how many entries it scans, run it
with `explain({ analyze: true })` from `@google-cloud/firestore` 7.5.0 or later.

That file is the source of truth for a deploy: it CREATES indexes it lists that the project is missing,
and it proposes DELETING indexes the project has that the file does not list. Read the plan before
confirming, especially against production.

A release that adds a query shape needing a composite index has to add it to the file.
If one is missing the query fails
at runtime with `failed-precondition`, and the error carries a console link that creates the index, but
only in the project you were running against, which is how the two projects drift apart. Clicking the link
is a fine way to unblock yourself; adding the same index to the file is what stops it recurring in the
other project. A newly created index takes a few minutes to build, and the query keeps failing until it
finishes.

## API functions

Some routes:

- `api/` -- json based documentation of routes
- `api/import_run` -- used to ingest learner runs, requires bearer token
- `api/import_structure` -- used to ingest activity structure, requires bearer token
- `api/resource` -- used to get a resource under source with given url

### Bearer Tokens

All api endpoints except for the root (`api/`) require a bearer token.
The code looks for the bearer token in the `bearer` query parameter first,
then the post body and finally falls back to the `Bearer` HTTP header.

The bearer token value is managed as a secret in Google Cloud Secret Manager:

`firebase functions:secrets:set AUTH_BEARER_TOKEN`

## Researcher Dashboard function

`researcherDashboard` is a separate HTTPS function, not a route on `api`, and the shared `AUTH_BEARER_TOKEN` does not open it. rigse calls it with a short-lived RS256 assertion it signs (`aud: report-service-functions`) in the `Authorization: Bearer` header, and the function takes the researcher and portal from that assertion, never from the body.

- `researcherDashboard/run-package` queues a researcher's packages under `researcher_dashboard/{portal}/work/{platform_user_id}`, then launches, resumes or leaves that researcher's MicroVM, and answers 202 without waiting for it. A suspended VM on an older image version than the image's active one is replaced instead of resumed, by a launch and then a terminate, unless a `running` result names it, since it was paused partway through a run that a resume finishes. Only on a launch does it relay rigse's `aud: report-server` assertion to report-server's `POST /api/v1/dashboard-tokens` for the VM's token.

- `researcherDashboard/derive-profile` takes a class's assignment URLs from rigse, answers 202, and queues the derivation as a Cloud Task for `deriveProfileWorker`. The worker follows each Activity Player URL's `activity=` or `sequence=` to its public JSON, on an allowlisted authoring host only, and writes the class's authored URL profile to `researcher_dashboard/{portal}/classes/{class_hash}` with the Admin SDK. A write never replaces the profile of a later request.
- The `api` function's `POST derive_urls` runs the same derivation for report-server's package applies route and answers the interactive URLs, what it could not read, and whether it was truncated. It sits behind the shared bearer, as `bulk_read` does, writes nothing and takes no class. Its assignment URLs come from a researcher through report-server rather than from rigse, so the `RD_AUTHORING_HOSTS` allowlist is its only defense on what it fetches.

Three more routes are the VM's own, and take the VM's Firebase ID token for this project in `Authorization: Bearer`, verified with the Admin SDK, rather than rigse's assertion. Each also requires the `researcher_dashboard_runner` claim, since the browser holds a token for the same researcher in the same project, and takes the researcher from the token only: They also refuse a session that signed in longer ago than a VM can live, or before the researcher's recorded VM was launched, judged by the VM's first sign-in: the `runner_signed_in_at` claim `work` copies into every token it mints, or else the token's `auth_time`, which a refresh keeps.

- `researcherDashboard/work`, with `{microvm_id}`, answers the recorded VM with the researcher's queued packages, their classes' scopes and class tokens, and a session token. While the recorded VM is within its maximum life, the session token and this project's class tokens are minted fresh; otherwise rigse's pass through, and CLUE's class tokens are always rigse's. Handing work out removes none of it: a package stays queued until its runner claims it, and `work`, like every reader of the queue, drops entries whose result says `done` or `failed`.
- `researcherDashboard/idle`, with `{microvm_id}`, suspends the recorded VM with `SuspendMicrovm` unless work was queued meanwhile or a `running` result is still its own.
- `researcherDashboard/storage-credentials` is the storage broker. It assumes `RD_BROKER_ROLE_ARN` for one hour with the function's own Google ID token, under a session policy narrowing the session to `researchers/<platform_user_id>/` read-write and `packages/` read-only, and answers the credentials.

`researcherDashboardWatchdog` runs every minute as the same service account. While a runner holds a package it rewrites the result's `updated_at` every `heartbeat_seconds`. When a result has gone five beats without one, the watchdog fails it at once if its runner has written its document since without holding this package, and otherwise terminates its VM and fails the run once the VM is gone; a VM suspended mid-run keeps the run's declared duration plus 10 minutes first. It also fails work still queued after every VM that could have taken it is gone, suspends an awake VM with nothing to do for 30 minutes, resumes a suspended VM with work queued behind its suspend, and marks `terminated` a runner document whose VM is gone. It then also fails, as not started, the work queued behind that VM more than two minutes before, unless the queue was submitted to within those two minutes, a launch is under way, or another VM has been recorded since, adding the runner document's reason when its runner wrote itself `failed`. A suspended VM on an older image version that no `running` result names is terminated instead of resumed, launching nothing; once it is gone, its queued work is failed the same way. Every action it takes is one structured log line, `watchdog.<action>`.

`researcherDashboardActivity` runs on every write to `sources/{source}/answers/{answerId}`, with retries on failure, and keeps one document per learner at `researcher_dashboard/{portal}/activity/{class_hash}/users/{platform_user_id}`, for the dashboard to listen to for new student work. The document has three fields: `lastActivityAt`, when the learner's most recent counted save was recorded; `writeCount`, incremented once per recorded save, a change signal only, since a repeated or retried delivery can count one save twice, so compare it for inequality and never do arithmetic on it; and `changed`, a map from each assignment's portal offering id (the answer's `resource_link_id`) to when it last changed, whose entries are never removed and which takes no new key once it holds 500, since no rule stops a learner adding offering ids by hand. `changed` is exempt from indexing in `firestore.indexes.json`, since nothing queries it. `lastActivityAt` and every `changed` entry are the server's time, never a client's. It skips a delete, an answer missing any of `platform_id`, `context_id`, `platform_user_id` or `resource_link_id` (an anonymous one included), a `move_student_work` move to another class, and a re-save that changes nothing but `created` and `interactive_state_history_id`. It also skips, and logs as `activity.skipped`, a write it would otherwise count where one of those four is malformed. A collaborator's copy of a shared answer and an `import_run` write both count. Only a researcher token for the class can get or list the documents, and no client can write them. The function runs as the App Engine default service account, `<project>@appspot.gserviceaccount.com`, not `researcher-dashboard@<project>`, and its cost is one invocation per answer write, read as its execution count in the Cloud console beside `createSyncDocAfterAnswerWritten`'s.

`researcherDashboard`'s URL, `https://us-central1-<project>.cloudfunctions.net/researcherDashboard`, is also the `function_url` the runner calls back, derived at runtime from the project. `RD_FUNCTION_URL` overrides it only if the function moves region or behind a custom domain.

| Parameter | Type | Env Var Name | Purpose |
|---|---|---|---|
| Portal public keys | `defineString` | `PORTAL_PUBLIC_KEYS` | JSON array of `{"kid", "iss", "pem"}`, one entry per rigse signing key |
| MicroVM image | `defineString` | `RD_MICROVM_IMAGE_ARN` | The runner stack's image |
| Execution role | `defineString` | `RD_EXECUTION_ROLE_ARN` | The runner stack's VM execution role |
| Data bucket | `defineString` | `RD_DATA_BUCKET` | The runner stack's bucket, passed to the VM |
| report-server URL | `defineString` | `RD_REPORT_SERVER_URL` | Where the launch mints the VM's report-server token |
| Function URL | `defineString` | `RD_FUNCTION_URL` | Optional override of `function_url` |
| Queue cap | `defineInt` | `RD_QUEUE_CAP` | Packages outstanding per researcher before a 409 (default 20) |
| Authoring hosts | `defineString` | `RD_AUTHORING_HOSTS` | Comma-separated hostnames `derive-profile` and the `api` function's `derive_urls` may fetch activity JSON from; empty makes both answer 503 |
| Launcher role | `defineString` | `RD_LAUNCHER_ROLE_ARN` | The runner stack's launcher role, which the function assumes for MicroVM calls |
| Broker role | `defineString` | `RD_BROKER_ROLE_ARN` | The runner stack's broker role, which `storage-credentials` assumes for each researcher's session |
| AWS audience | `defineString` | `RD_AWS_AUDIENCE` | The audience the runner stack's roles require of the function's Google ID token: the stack's name |

Each `PORTAL_PUBLIC_KEYS` entry is what `rake portal_signing_key:public` prints on that portal, with the portal's site URL as `iss`, character for character as that portal signs it: staging's is `https://learn.portal.staging.concord.org`, with no trailing slash. Copy the task's output rather than writing the URL by hand, since `iss` is compared as an exact string. A key is trusted only for its own `iss`, so staging and production portals must have their own entries, and a malformed value is answered 500 rather than trusted. Until the image, execution role, bucket, report-server URL, launcher role, broker role and audience are all set, `run-package` answers 503 and writes nothing, and `storage-credentials` answers 503 while the broker role, bucket or audience is empty. Every one of these params must still appear in each `.env.<project>` file, with an empty value where it has none yet: a deploy prompts for a declared param the file does not list, whatever its default, and fails outright when it cannot prompt.

**AWS credentials.** The function holds no AWS key. It runs as its own service account, `researcher-dashboard@<project>.iam.gserviceaccount.com`, mints a Google ID token for `RD_AWS_AUDIENCE` and exchanges it with `sts:AssumeRoleWithWebIdentity` for `RD_LAUNCHER_ROLE_ARN`'s credentials, minting a new token each time they near expiry. The storage broker mints its own token for each session and exchanges it for `RD_BROKER_ROLE_ARN`'s credentials, always with the session policy. The runner stack's roles trust only that account's unique ID, so no other function in the project can assume them. In the emulator there is no service account, so the function makes no AWS call unless you start it with `RD_EMULATOR_AWS=default-chain`, which uses your own AWS credentials for the MicroVM calls; the broker refuses in the emulator regardless.

**Deploy order.** A deploy of a function whose service account does not exist fails, so create the account in each project before the first deploy that includes `researcherDashboard`, even in a project with no runner stack yet:

```
scripts/setup-researcher-dashboard-iam.sh apply report-service-dev
scripts/setup-researcher-dashboard-iam.sh grant-deployer report-service-dev user:<deployer>@concord.org
```

Repeat for `report-service-pro`. `apply` creates the account and its grants, including Token Creator on itself, and enables the IAM Service Account Credentials API: `work` signs the runner's Firebase tokens as the account through that API. It is safe to rerun, and must be rerun in both projects, where the account already exists, before a runner that calls `work` is released, since `work` answers 502 until it has. `check` reports what is missing without changing anything, and makes a good preflight before a deploy. Both print the account's unique ID, which the runner stack takes as a parameter. Never delete and recreate the account: the new one gets a new unique ID, and the runner stack's roles refuse it until the stack is updated. Deploy report-server before the function, since a launch calls report-server's mint endpoint.

Deploy the watchdog, the activity trigger, the rules and the indexes with the function, in two commands: `firebase deploy --only firestore:rules,firestore:indexes`, then `firebase deploy --only functions:researcherDashboard,functions:researcherDashboardWatchdog,functions:researcherDashboardActivity,functions:deriveProfileWorker --force`. Firebase refuses to deploy `researcherDashboardActivity`, which has a failure policy, without `--force`, and `--force` on `firestore:indexes` would also delete every deployed index the file does not list, so the flag goes only on the functions command. The watchdog's collection-group queries fail until their two indexes have finished building.

**The broker's live check.** After a deploy against a runner stack, check the broker's sessions with real S3 calls, through the function's own broker code with the account's ID tokens. `setup-researcher-dashboard-iam.sh id-token` mints them with your own `gcloud` login, which needs only OpenID Token Creator on the account; take it for the check and give it back afterward. Use `id-token` for any check that needs the account's token: `gcloud auth print-identity-token --impersonate-service-account` mints an access token first, which that role does not allow.

```
scripts/setup-researcher-dashboard-iam.sh grant-operator report-service-dev user:<you>@concord.org
npm run build
RD_LIVE_PROJECT=report-service-dev RD_LIVE_AUDIENCE=researcher-dashboard-runner-staging \
RD_LIVE_ROLE_ARN=<BrokerRoleArn> RD_LIVE_BUCKET=<DataBucketName> RD_LIVE_PACKAGE_KEY=<a published packages/ key> \
node --test lib/researcher-dashboard/storage-broker.live.js
scripts/setup-researcher-dashboard-iam.sh revoke-operator report-service-dev user:<you>@concord.org
```

`deriveProfileWorker` deploys with `researcherDashboard` and must stay beside it: `derive-profile` queues its tasks on the `deriveProfileWorker` queue, which Firebase creates on the worker's first deploy, as it did for `taskWorker`. Each task carries an OIDC token for `researcher-dashboard@<project>`, the account `researcherDashboard` runs as. The worker's `invoker` option makes the deploy grant that account `run.invoker` on the worker and `cloudtasks.enqueuer` on its queue, and `setup-researcher-dashboard-iam.sh apply` grants it Service Account User on itself, which creating a task that names it requires. Under the emulator the derivation runs in the request's process instead, since Cloud Tasks cannot reach it.

## Chat tutor

The Activity Player's chat sidebar writes message docs to Firestore, and three triggers in `src/chat-tutor.ts` answer them. The fields each doc carries are the Activity Player's chat contract, sections C1 to C11 of `docs/chat-firestore-contract.md` in activity-player; this section covers the backend's side.

### Conversations and who writes what

All chat data lives under `sources/{source}/chats/`. A conversation is a parent doc with a `messages` subcollection:

| Conversation | Parent path | Client-written kinds |
|---|---|---|
| learner | `{uid}/offerings/{offeringId}` | `user`, `log`, `recovery`, `receipt`, `interactive`, `answer` |
| anonymous (`run_key` docs) and older Activity Player builds | `{key}/activities/{activityId}/pages/{pageId}` | `user`, `log` |

A learner conversation is one per student per offering, across every activity and page in it; each doc's `activityId` and `pageId` fields say where the student was. The other path is one conversation per page. A learner may write only in their own conversation: the path's `{uid}` is `request.auth.uid`, the token's `user_type` is `learner`, the path's `{offeringId}` and the doc's `resource_link_id` both equal the token's `offering_id`, and the doc carries no `run_key`. The rules (`../firestore.rules`) check each learner kind against its own field list (`chatUserKeys()`, `chatLogKeys()`, `chatRecoveryKeys()`, `chatReceiptKeys()`, `chatInteractiveKeys()`, `chatAnswerKeys()`), so a new client field is added to that kind's list. Every learner doc must also carry `activityId` and `pageId` as positive integers and `pageVisitId` as a string of 1 to 64 characters, and every `user`, `log`, `interactive` and `answer` doc an `activityUrl` string. A learner doc's `createdAt` must be the server's write time (`serverTimestamp()`), since Firestore orders every number before every timestamp and a mix could put a new doc behind the drain's cursor; the per-page path also accepts a number. The per-page path keeps its single field list, with `pageVisitId` optional because older builds write none. On both paths a `user` doc's `text` is at most 4,000 characters and an `activityUrl` at most 2,048, the limits the Activity Player's composer and contract set. On the learner path a `log` doc's `interactive_id` and `action` are strings of at most 256 characters and its `interactive_url` at most 4,096; its `value` and `data` may be any JSON value, with a string at most 16,384 characters and a map or list at most 100 top-level entries (rules cannot measure a map's bytes, so Firestore's 1 MiB document limit bounds the rest). A `receipt` doc's `sourceMessageId` and `stepId` are at most 128 characters and its `component` at most 128. No client creates or updates a parent, writes `assistant` or `delivery` docs, or updates or deletes a message. The backend creates the parent when it first takes the lock.

The old per-page learner path stays until every Activity Player deploy writes learner docs to the offering path; a cleanup PR then removes its rules and trigger handling.

### Triggers and the drain

| Export | Fires on |
|---|---|
| `chatTutorOnWrite` | a message on the per-page path |
| `chatTutorLearner` | a message on the learner path |
| `chatTutorWake` | a doc in the top-level `chatWakes` collection |

All three act only on a doc's creation, so the backend's own updates never start work. Only `chatTutorWake` retries, as below. A `user` or `log` doc takes the conversation's lock (`status: "generating"` with `lockedAt`, stale 30 seconds after the function's 120-second timeout, `STALE_LOCK_MS`) and drains the queue in order from the parent's cursor; a `recovery` doc does the same, and the drain hands each unconsumed control to the `recover` of the provider that wrote the delivery it names (below), in order with the turns, except that while a recorded delivery holds the queue, the recovery docs queued behind it run first (ForeverLearning, below), including one written while another invocation held the lock, since a recovery doc that finds the lock held leaves a `chatWakes` doc; a learner's `receipt` doc is relayed to ForeverLearning without the lock (below); anything else is ignored. A doc whose owner fields differ from the conversation's is stepped over and logged, and never changes its `status`.

A provider can set `maxTurnsPerDrain`. Once an invocation has run that many `user` units through a provider, answered or stepped over, the drain frees the lock before the next `user` unit routed to that provider (a turn for another provider still runs), leaves the status `generating`, and writes a `chatWakes` doc naming the conversation; `chatTutorWake` drains the rest in a fresh invocation and then deletes that doc. Log units never count. Without the setting (OpenAI) the drain runs until the queue is empty or it has run 100 provider units, log units included, and then hands the rest to a wake in the same way. Steps that call no provider (stepped-over docs, recovery controls, scans past replies) have their own budget of 500, and reaching it hands the rest to a wake in the same way rather than failing the conversation. `chatTutorWake` retries, since nothing else would drain a handed-off queue: a drain failure is recorded on the parent as usual and not retried, so only a failure before the drain (reading the parent, taking the lock) runs it again. A wake that finds the lock held throws and keeps its doc, since the holder may have died, so it is retried until the lock frees or goes stale; a wake whose parent is gone, or whose parent the lock refuses, is deleted.

### Provider seam and server-only state

The drain owns the lock and the cursor, and commits each turn's reply, state and cursor in one batch; a provider (`TutorProvider` in `src/chat/provider.ts`) gets one turn's unit, the conversation and its saved state, and returns its reply, its new state and any server-only docs. A provider may also write its own server-only state directly, outside the turn's batch (ForeverLearning's request doc and class session, below). The registry builds only the provider a turn needs, so a turn needs only that provider's secrets. The default provider is `openai`.

A turn on a learner conversation is routed by the assistant entry matched from its activity's key (below): the unit's `activityId` on the host of its first doc's `activityUrl`. Adjacent learner logs are merged into one unit only when their URLs name the same allowed host. A learner unit whose URL does not parse or is not on an allowlisted authoring host is refused: a `user` unit fails with `ACTIVITY_FETCH_FAILED` and a `log` unit is stepped over. A learner turn with no matching entry goes to the default provider; anonymous and per-page conversations always use the default provider. An entry naming a provider this deploy does not implement fails a `user` turn with `PROVIDER_UNAVAILABLE` and steps over a `log` unit without an error; it never falls back to another provider. The message is stepped over rather than held, so a missing provider never blocks the conversation's later messages behind an error on every trigger.

Provider state (`providerState`) is never written on a parent or a message. It lives in two server-only docs, which every client is denied (ForeverLearning adds a request doc, a record per reply and a doc per receipt being relayed under `{parent}/server/`, described below):

- `{parent}/server/session`, one per conversation (the rules match only `messages` below a parent, so any server-only doc added under `{parent}/server/` is denied to clients without a rules change): the conversation type and owner, the entry and provider of the last turn, `providerState` keyed by provider id with `providerEntries`, the entry each provider's state belongs to (a turn continues its provider's state only while that entry matches, so switching to another provider and back keeps both), `deliveryProvider`, the id of the latest delivery the parent recorded and the provider that wrote it, and `resend`, the message an accepted retry sends back through its provider. OpenAI keeps one model conversation per page there, keyed `<activityId>/<pageId>` because page ids repeat across a sequence's activities. An anonymous or per-page conversation that predates the session doc keeps its `conversationId` and `promptInstalled` on the parent; the next successful turn on that page moves them into the session doc, deleting them from the parent in the same commit.
- `sources/{source}/chats/{uid}/classes/{context_id}`, one per student per class, for learner conversations only: `learnerId`, the id a provider sends for the student (`ap-` and a random UUID, created once and never derived from a portal id, name or email), and each provider's state per student per class.

### ForeverLearning

The `foreverlearning` provider (`src/chat/fl/`) answers learner conversations whose assistant entry names it, one `user` turn per invocation (`maxTurnsPerDrain: 1`); anonymous and per-page conversations never reach it. It sends the learner's text with a context packet (`ap.context_packet.v1`: the activity, page and task prompt from the authoring JSON, placed through ForeverLearning's catalog for the session) and writes the reply's text, its `highlight` and `focus` labels, and `needsReservation` on a `reply` (plus `historyOnly` when ForeverLearning shows it nowhere); a `no_reply` is written with `userText: null` and is never reserved. The reply's directives and request id go in a server-only record at `{parent}/server/reply-<replyId>`, which the receipt relay reads. Log docs are taken in without a call: every turn sends an empty between-turn interval with `unknown_periods: true`, since ForeverLearning's automatic event help stays off until its attention path is in place. Saved answers are not sent either: ForeverLearning will take activity and saved answers as they happen through that path, and until it is enabled asks integrators not to batch them into turns. Every turn sends `interactive_context: null` and `feedback_context: []`, so ForeverLearning sends no directives until REPORT-216 sends interactive context.

**Staging pages.** ForeverLearning's catalog lists only the production Wildfire IDs, so a turn from Concord's staging copies of those sequences is sent with the production IDs it maps to in ForeverLearning's staging ID map (`fl-staging-id-map.json`, seeded into dev only; see Seeding the staging ID map). `buildContext` translates the six fields ForeverLearning names (`source.lesson_id`, `sequence_id`, `activity_id`, `page_id`, `task_id` and `content_sha256`) before the catalog lookup, and nothing else: the page visit, the task prompt and every Firestore doc keep the staging IDs. A staging page the map does not list, or a map whose hash for an activity differs from the catalog's, is `CATALOG_MISMATCH`. A lesson is translated only when the map lists it on a host other than the catalog's, and production has no map doc, so production turns are never translated.

**Class session and lease.** A student has one ForeverLearning session per class, shared by the class's offerings, kept in the class doc's `providerState.foreverlearning` and written only in transactions. Preparation runs under the class lease (below) with a key saved in the class doc, so two conversations preparing at once end with one session and a prepare that timed out gets the same session back next time; a refused prepare deletes the key before the lease is released, since ForeverLearning accepted nothing under it, and the next prepare uses a new one. Every prepare, catalog, chat and status call is made under a lease in the same doc (a receipt's delivery call is not; see Receipts), which names its holder and expires a few seconds after the call's own timeout; the transaction that takes it checks the turn's deadline, so no lease is taken after it; a turn that cannot get it in time for a prepare, catalog or chat call sends no chat and records a `SESSION_BUSY` delivery, `retryable` unless the turn was a retry resending a saved request under its own key, which is `unknown` so the key is kept; a status check gets one try at it even after the deadline, and one that cannot get it counts as unanswered, so the refusal is `unknown`. A session is closed when a stream says `session_ended`, or a `DEVELOPER_OPERATION_REFUSED` refusal (a 403 or a stream `error` event) is followed by a status check answering `closed`; every conversation that used it then gets the `closed` state on its next `user` message, with no call, unless that message's request is already saved: a saved request is resent under its own key, which ForeverLearning replays if it committed and refuses if it did not.

**Delivery and recovery.** Before a chat is sent, its exact body, `Idempotency-Key` and session are saved at `{parent}/server/request` (its `bodyJson` field exempt from indexing in `../firestore.indexes.json`), and the parent's `delivery` is set to `unknown` / `REQUEST_PENDING`. A failed chat writes the parent's `delivery` (`retryable`, `unknown`, `blocked`, `failed` or `closed`, mapped from ForeverLearning's error code by `refusalFailure` and `streamFailure` in `src/chat/fl/errors.ts`; the HTTP status decides only a 402 and a refusal whose code is missing or outside the table: a 402, a used-up balance or key budget, is `retryable` unless its code is a `failed` one or refuses the session, any other refusal with no code is `unknown` as `HTTP_<status>`, a refusal with a code outside the table is `retryable` below 500 and `unknown` from 500, and a stream `error` event with such a code is `unknown`) and a `delivery` notice doc, one per failure, and holds every later message until the student recovers. Refusals that accepted nothing and clear on ForeverLearning's side are `retryable`: a 402, `DEVELOPER_WORKSPACE_NOT_READY`, and the misuse pauses `DEVELOPER_MISUSE_COOLDOWN` and `DEVELOPER_MISUSE_REVIEW_REQUIRED`; `DEVELOPER_POLICY_BLOCKED`, the safety screening's refusal, is `failed`, so the student continues and the message is never resent; `IDEMPOTENCY_KEY_REUSED`, a damaged saved request, and a `DEVELOPER_OPERATION_REFUSED` whose session status check answers anything but `closed` are `blocked`; a `DEVELOPER_OPERATION_REFUSED` whose status check gets no answer (no response, a 408, a 429 or a 5xx) or cannot get the lease is `unknown`. The Activity Player picks its wording by the code. The Activity Player's `recovery` doc then resends the saved body under a new key (`retry` on `retryable`) or byte for byte under its own key, so ForeverLearning replays a committed result without a second charge (`retry` on `unknown`); consumes the failed turn without resending it (`continue` on `failed` or `blocked`); or moves to the class's open session (`new_session` on `closed`). While a failure holds the queue, the drain runs the recovery docs queued behind it first, finding them with a `kind == "recovery"` query (the `messages` (`kind`, `createdAt`) index in `../firestore.indexes.json`) so the logs queued behind a held turn are never read. Once a turn is pending it may have reached ForeverLearning, so any later error that is not a delivery failure is recorded as an `unknown` `DELIVERY_UNCONFIRMED` delivery at once, never as a plain `PROVIDER_ERROR`, and the student checks the same request rather than sending a new one; a `delivery` left at `REQUEST_PENDING` by a drain that died is turned into the same failure when the next drain starts. The provider that wrote each delivery, pending or failed, is kept in the session doc's `deliveryProvider` (which the student cannot read), written in the delivery's own commit; a pending delivery turned into a failure keeps it. A recovery doc goes to that provider, not to the provider of the conversation's last turn, so in an offering that mixes providers it reaches the one whose reply it recovers. A recovery doc naming any other delivery is consumed `stale_or_invalid` without calling a provider. An accepted `retry` records its message and the failure's notice as the session doc's `resend`, and the drain sends that message through the provider that accepted the retry, whatever the activity's entry routes to by then, and marks that notice `recovered` in the reply's commit; any other accepted control that clears the delivery clears `resend`. A session doc with no `deliveryProvider` sends it to the last turn's provider, whose own check of the recovery doc against the parent's `delivery` decides it.

**Receipts.** Each learner `receipt` doc is relayed to ForeverLearning's delivery endpoint, bound to the reply it names through that reply's record in the same conversation; it takes neither the lock nor the lease. A `reserved` receipt gets ForeverLearning's answer back as `mayPresent`, or `mayPresent: false` when it cannot be relayed; every relayed receipt gets `relayedAt` (a reserved one in the same write as its `mayPresent`), and a receipt is claimed (`relayingAt`) before it is sent, so it is relayed once unless its relay dies or, for a final receipt, its calls go unanswered (below). ForeverLearning refuses a final receipt (`rendered`, `stale`, `unavailable`, `unknown` or `dismissed`) that reaches it before its reservation, so a final receipt is held, unclaimed, until a reservation for the same reply and component (and the same step, when it names one) has `mayPresent`; writing that `mayPresent` relays the final receipts held for it. A final receipt with no reservation is never relayed. Within a receipt's relay, a delivery call that errors or times out (no answer, a 408, a 429, a 5xx, or a 200 without a true or false `may_present`) is made again with the identical body, up to three calls in all, since the first may have landed; a refusal (any other 4xx) is not, since ForeverLearning created nothing, and the Activity Player writes no final receipt for a reply whose reservation answered `false`. A reservation's repeated call that answers `false` means an earlier call landed: the reply is not presented (`mayPresent: false`) and the relay closes it with `unavailable`, which the Activity Player would not write for it. ForeverLearning decides only whether a reservation is new: its first answer is always `true`, and whether the reply is still current is the Activity Player's check (`rendered` or `stale`). A whole-tour `dismissed` with an empty `stepId` binds to the tour; any other whole-tour status is logged and not relayed. The Activity Player, not the backend, reserves each reply, because only the panel knows whether the reply's page visit is still current; ForeverLearning accepts either as the owner, but only one may claim a display. A receipt being relayed, or held, has a server-only `{parent}/server/relay-<receipt id>` doc until it is settled. A final receipt whose calls all go unanswered keeps its claim and its doc, for a later relay; one that is refused or cannot be bound gets `relayFailedAt` and loses its doc. After each receipt is relayed, its invocation finishes the conversation's relays whose doc is older than the stale-lock window, while it has time for another: it takes over the claim of a relay that died or went unanswered and makes its call again as a repeated call (so a reservation that answers `false` is closed as `unavailable`), relays a final receipt left held after its reservation was answered, and deletes the doc of a receipt already settled. A receipt gets three relays (`FL_RECEIPT_RELAYS`): one whose claim is taken over after its third is given up, a reservation with `mayPresent: false` and a final receipt with `relayFailedAt`. A relay started from within another (the final receipts a reservation's answer releases, or a dead relay's reservation) is not started past the invocation's time either; its doc leaves it to a later receipt. Once ForeverLearning has answered a receipt, its answer is written even if something fails afterwards. The Activity Player writes a final receipt for a reservation answered after its 75-second wait, so a late answer still closes the reply. A dead relay in a conversation that gets no further receipt stays open on ForeverLearning's side, like a reservation whose student closed the page. The rules let a learner write `dismissed` (the receipt status list in `chatLearnerKindOk`, `../firestore.rules`) for the Activity Player's tour dismissal, and the relay handles it.

**Timeouts** (`src/chat/fl/constants.ts`). The chat call times out at 50 seconds, every other ForeverLearning call at 5, and the activity fetch at 8. A receipt's three delivery calls, all failing, end well inside the Activity Player's 75-second wait for a reservation's answer. A turn's activity fetch, prepare, catalog and chat fit inside the Activity Player's 75-second wait for a reply, and a turn's lease waits end in time for a chat started then to end inside it too, so the student does not see the recovery row for a turn that is still running, given a warm function. The function timeout is 120 seconds and the lock goes stale 30 seconds after it.

**Configuration.** `FL_BASE_URL` and `FL_ASSIGNMENT_ID` are params in `.env.report-service-dev` and `.env.report-service-pro`; dev points `FL_BASE_URL` at ForeverLearning's production API, because ForeverLearning's Activity Player assignment is live-mode and it has no test-mode Activity Player assignment, and `FL_ASSIGNMENT_ID` is listed empty there: fill in the Activity Player's assignment from ForeverLearning's developer workspace in your local copy of `.env.report-service-dev`, without committing it, before a deploy that should run ForeverLearning entries; production lists both empty until an entry runs there. The API key is the `FL_API_KEY` secret (scopes `chat` and `sessions:read`), which must exist in a project before any deploy that declares it, production included.

**Locally.** The emulator tests run against a stub ForeverLearning (`src/chat/fl/stub.ts`) that replays the recorded and synthetic responses in `src/chat/fl/__fixtures__/` (its README says which is which); nothing in CI calls ForeverLearning. To run the functions emulator against it, start `npm run fl-stub` (port 5055), then put `FL_BASE_URL=http://localhost:5055` and any `FL_ASSIGNMENT_ID` in `functions/.env.local` and `FL_API_KEY=stub` in `functions/.secret.local`.

**Left to other stories.** REPORT-216 adds event and interactive turns (`system_event` triggers, `interactive_context`, Help with no text, opportunity receipts and `/recover`) and the reply doc's further directive fields (targets and bases on `highlights[]`, and a `tours[]` array whose steps carry their receipt step ids); the server-only reply record already keeps what they need. AP-157 acts on directives and tours in the Activity Player and writes their receipts. The client does not end sessions (`POST /v1/sessions/{id}/end`), since a session closes when the next session's first turn closes it, and does not look requests up (`GET /v1/requests/{request_id}`), since a lost reply is recovered by the same-key resend.

### Error codes

A failed turn sets `status: "error"`, `error` and `errorCode` on the parent; a conversation that settles to `idle` has them deleted. A drain in which no turn succeeds and no recovery control is accepted (a late trigger for a doc an earlier drain already took, or a control the provider rejects) leaves an existing error in place. The Activity Player shows the code and never branches on it, so a new code is an addition.

| Code | When |
|---|---|
| `ACTIVITY_FETCH_FAILED` | the activity URL is invalid, not https or not allowlisted (or, on a learner `user` doc, empty), the doc's `activityId` differs from its per-page path, or the fetch or parse fails |
| `PAGE_NOT_FOUND` | the unit's page is not a visible page of its activity |
| `PAGE_NOT_ENABLED` | a `user` doc's page is not in the entry's `pageIds` |
| `PROVIDER_ERROR` | the provider call failed (for ForeverLearning, only before its request was saved as pending; see Delivery and recovery) |
| `PROVIDER_UNAVAILABLE` | a `user` doc's entry names a provider with no implementation in this deploy |
| `CONTEXT_INVALID` | ForeverLearning: the context packet built for the turn fails `ap.context_packet.v1` |
| `CATALOG_MISMATCH` | ForeverLearning: the session's catalog has no place for the turn's activity, page or task, or a staging page is not in the staging ID map or its hash differs from the catalog's |
| `INTERNAL_ERROR` | anything else, including the drain's turn limit |

A ForeverLearning failure that holds the conversation is recorded as the parent's `delivery` instead, with ForeverLearning's own error code or one of these: `RESPONSE_INVALID` (a complete reply that is not JSON or fails `ap.response.v1`, `failed`), `SESSION_CLOSED` (the conversation's class session closed before the turn, `closed`), `DELIVERY_UNCONFIRMED` (no complete reply arrived, or a sent turn failed afterwards, `unknown`; or the saved request is missing or damaged, `blocked`), `SESSION_BUSY` (the class session's lease could not be had in time and no chat was sent: `retryable`, or `unknown` for a retry resending its saved request), `HTTP_<status>` (a refusal with no code: `retryable` for a 402, otherwise `unknown`) and `REQUEST_PENDING` (the turn is in flight).

### Assistant entries

`chat-assistants.json` holds one list of entries per project, `{"report-service-dev": [...], "report-service-pro": [...]}`; the emulator uses the dev list. Each entry:

| Field | Meaning |
|---|---|
| `id` | unique and stable; recorded on session docs |
| `enabled` | a disabled entry matches nothing |
| `provider` | a provider id the code knows (`KNOWN_PROVIDER_IDS`) |
| `activityUrls`, `sequenceUrls` | authoring URLs, in the Activity Player's or the authoring API's form; the seed expands each sequence into its activities |
| `intro` | text `matchAssistant` returns for the sidebar; never sent to a model. Student-facing, so left `null` until the activity's authors supply one |
| `view`, `studentCanChooseView` | what the sidebar shows by default and whether the student may change it; display settings the backend ignores |
| `forwardLogsWhileClosed` | whether the Activity Player sends logs while the sidebar is closed |
| `pageIds` | optional page ids; when set, only those pages reach the provider. The dev Wildfire entries list each sequence's visible pages that embed a `wildfire.concord.org` interactive; the entries for Concord's staging copies (767 and 768) list the staging pages the staging ID map pairs with those of 855 and 856 |

Every URL is keyed by one normalizer (`src/chat/normalize.ts`), shared by the seed, `matchAssistant` and turn routing, which is what keeps the lookup and routing in agreement. It drops leading zeros from an id, so a padded URL keys the same entry as the integer id a turn routes by.

### Seeding the entries

The entries take effect only once seeded into `config/chatAssistants`, which no client can read. Changing an entry is an edit to the file and a seed run, with no functions deploy; both readers cache the doc for a minute per instance.

```
gcloud auth application-default login
npm run seed:chat-assistants -- --project report-service-dev --dry-run   # validate and print
npm run seed:chat-assistants -- --project report-service-dev
npm run seed:chat-assistants -- --project report-service-dev --emulator  # localhost:9090
```

Production gets the rules and functions in the normal release but no seed: its list is empty until an assistant is meant to run there. The script validates every entry, fetches each sequence from its own authoring host, and refuses to write anything when an entry is malformed, a URL is not an authoring URL, a sequence cannot be fetched, a listed page is not visible, or two enabled entries claim the same activity or sequence. Re-run it when a listed sequence gains or loses an activity: until then `matchAssistant` matches the sequence, but turns on the new activity route to the default provider.

### Seeding the staging ID map

ForeverLearning's staging ID map (`fl-staging-id-map.json`, kept exactly as ForeverLearning sent it) takes effect only once seeded into `config/flStagingIdMap`, which no client can read. A new map from ForeverLearning is a replaced file and a seed run, with no functions deploy; each function instance caches the doc for a minute.

```
gcloud auth application-default login
npm run seed:fl-staging-map -- --project report-service-dev --dry-run   # validate and count
npm run seed:fl-staging-map -- --project report-service-dev
npm run seed:fl-staging-map -- --project report-service-dev --emulator  # localhost:9090
```

The script writes to `report-service-dev` only and refuses any other project: production never has a map. It refuses the whole file when it is malformed, for example when a page's `page:` task does not map to its catalog page, an activity's sequence pair is not in `sequences`, or a staging lesson is on the catalog's host.

### `matchAssistant`

A 1st-gen HTTPS callable in the default region, `us-central1`, that refuses unauthenticated calls. It takes `{resourceUrl}` and returns `{provider, intro, view, studentCanChooseView, forwardLogsWhileClosed, pageIds?}` for the enabled entry whose sequence or activities include the URL, or `null`. It never throws for a URL it cannot match.

### Deploying the chat tutor

The functions declare the `FL_API_KEY` secret, so set it in a project before its first deploy of them, production included (the CLI prompts for the value):

```
firebase functions:secrets:set FL_API_KEY --project report-service-dev
firebase functions:secrets:set FL_API_KEY --project report-service-pro
```

Deploy the rules and indexes before the functions, and never with `--force`: `report-service-dev` has composite indexes the file does not list, and `--force` would delete them.

```
firebase deploy --only firestore:rules,firestore:indexes
npm run deploy
```

After each deploy to `report-service-dev`, smoke-test OpenAI: run a published authoring activity anonymously with `?activity=<authoring activity URL>&chat=true`, ask one question, and check that it is answered and that the conversation's `server/session` doc and the `assistant` doc look right in the console. Use a published authoring activity, not a sample activity: a sample activity has no `id`, and its bare-name `activityUrl` is rejected as an invalid URL.

## Rules

The firestore rules are maintained in `../firestore.rules`

### request.resource

The rules refer to `request.resource` a lot. This represents the pending document
that will be saved during a create or update operation.  With a create the uploaded
document must be the full document, but during an update the uploaded document is
just the properties of the original document that should be changed.

Based on this doc: https://firebase.google.com/docs/firestore/security/rules-conditions

> For update operations that only modify a subset of the document fields,
> the request.resource variable will contain the pending document state after the operation.

So even if the client code uses an update to change some other property we can still verify that
the pending document matches all of the correct identifying properties

### Testing the rules

The firebase emulator is used to test the rules: https://firebase.google.com/docs/firestore/security/test-rules-emulator

The tests are in the `tests` folder.

Within the `tests` folder install the dependencies

    npm install

Start the emulator

    npx firebase -c ../firebase.json emulators:start --only firestore

In a new terminal run

    FIRESTORE_EMULATOR_HOST=localhost:8080 npm test

To run the emulator you need java installed.

### Deploying rules

    cd .. && firebase deploy --only firestore:rules

This deploys to whichever project `firebase use` currently selects, so check that first. Nothing in CI
deploys the rules, and `npm run deploy` in this folder only deploys functions, so a rules change reaches
an environment only when someone runs this command against it.
