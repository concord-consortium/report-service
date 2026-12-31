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
* if `../firestore.indexes.json` (a composite index or a TTL policy) or `../firestore.rules` changed, deploy them first: `firebase deploy --only firestore:rules,firestore:indexes` (see [Indexes](#indexes) and [Deploying rules](#deploying-rules)); never with `--force`
* deploy the functions: `npm run deploy` (this generates the build info)

### To deploy to the production server:

* update the version number in functions/package.json
* set the current project to production: `firebase use report-service-pro`
* if `../firestore.indexes.json` (a composite index or a TTL policy) or `../firestore.rules` changed, deploy them first: `firebase deploy --only firestore:rules,firestore:indexes` (see [Indexes](#indexes) and [Deploying rules](#deploying-rules)); never with `--force`
* deploy the functions: `npm run deploy` (this generates the build info)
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

A learner conversation is one per student per offering, across every activity and page in it; each doc's `activityId` and `pageId` fields say where the student was. The other path is one conversation per page. A learner may write only in their own conversation: the path's `{uid}` is `request.auth.uid`, the token's `user_type` is `learner`, the path's `{offeringId}` and the doc's `resource_link_id` both equal the token's `offering_id`, and the doc carries no `run_key`. The rules (`../firestore.rules`) check each learner kind against its own field list (`chatUserKeys()`, `chatLogKeys()`, `chatRecoveryKeys()`, `chatReceiptKeys()`, `chatInteractiveKeys()`, `chatAnswerKeys()`), so a new client field is added to that kind's list. Every learner doc must also carry `activityId` and `pageId` as positive integers and `pageVisitId` as a string of 1 to 64 characters, and every `user`, `log`, `interactive` and `answer` doc an `activityUrl` string. A learner doc's `createdAt` must be the server's write time (`serverTimestamp()`), since Firestore orders every number before every timestamp and a mix could put a new doc behind the drain's cursor; the per-page path also accepts a number. The per-page path keeps its single field list, with `pageVisitId` optional because older builds write none. On both paths a `user` doc's `text` (and on the learner path an `interactive` doc's) is at most 4,000 characters and an `activityUrl` at most 2,048, the limits the Activity Player's composer and contract set. On the learner path a `log` doc's `interactive_id` and `action` are strings of at most 256 characters and its `interactive_url` at most 4,096; its `value` and `data` may be any JSON value, with a string at most 16,384 characters and a map or list at most 100 top-level entries (rules cannot measure a map's bytes, so Firestore's 1 MiB document limit bounds the rest). A `receipt` doc's `sourceMessageId`, `component` and `stepId` are each at most 128 characters. No client creates or updates a parent, writes `assistant` or `delivery` docs, or updates or deletes a message. The backend creates the parent when it first takes the lock.

The old per-page learner path stays until every Activity Player deploy writes learner docs to the offering path; a cleanup PR then removes its rules and trigger handling.

### Triggers and the drain

| Export | Fires on |
|---|---|
| `chatTutorOnWrite` | a message on the per-page path |
| `chatTutorLearner` | a message on the learner path |
| `chatTutorWake` | a doc in the top-level `chatWakes` collection |

All three act only on a doc's creation, so the backend's own updates never start work. Only `chatTutorWake` retries, as below. A `user`, `interactive`, `log` or `answer` doc takes the conversation's lock (`status: "generating"` with `lockedAt`, stale 30 seconds after the function's 120-second timeout, `STALE_LOCK_MS`) and drains the queue in order from the parent's cursor; a `recovery` doc does the same, and the drain hands each unconsumed control to the `recover` of the provider that wrote the delivery it names (below), in order with the turns, except that while a recorded delivery holds the queue, the recovery docs queued behind it run first (ForeverLearning, below), including one written while another invocation held the lock, since a recovery doc that finds the lock held leaves a `chatWakes` doc; a learner's `receipt` doc is relayed to ForeverLearning without the lock (below); anything else is ignored. A doc whose owner fields differ from the conversation's is stepped over and logged, and never changes its `status`.

A lone `user` or `interactive` doc is a unit; so is a run of up to 20 adjacent `log` docs, or of up to 20 adjacent `answer` docs, cut where the page, activity, owner or authoring host changes, and after a log that starts an event turn (see Event turns). A provider can set `maxTurnsPerDrain`. Once an invocation has run that many counted units through a provider (a `user` or `interactive` unit, or a log unit that starts an event turn), answered, stepped over or settled quietly, the drain frees the lock before the next counted unit routed to that provider (a turn for another provider still runs), leaves the status `generating`, and writes a `chatWakes` doc naming the conversation; `chatTutorWake` drains the rest in a fresh invocation and then deletes that doc. Other log units and `answer` units never count toward `maxTurnsPerDrain`, so they run in the invocation that reaches them. Whatever the setting, an invocation runs at most 100 provider units, log and `answer` units included, and then hands the rest to a wake in the same way; without the setting (OpenAI) that is the only limit. Steps that call no provider (stepped-over docs, recovery controls, scans past replies) have their own budget of 500, and reaching it hands the rest to a wake in the same way rather than failing the conversation. `chatTutorWake` retries, since nothing else would drain a handed-off queue: a drain failure is recorded on the parent as usual and not retried, so only a failure before the drain (reading the parent, taking the lock) runs it again. A wake that finds the lock held throws and keeps its doc, since the holder may have died, so it is retried until the lock frees or goes stale; a wake whose parent is gone, or whose parent the lock refuses, is deleted.

### Provider seam and server-only state

The drain owns the lock and the cursor, and commits each turn's reply, state and cursor in one batch; a provider (`TutorProvider` in `src/chat/provider.ts`) gets one turn's unit, the conversation and its saved state, and returns its reply, its new state and any server-only docs. A provider may also write its own server-only state directly, outside the turn's batch (ForeverLearning's request doc and the session records in its class doc, below). The registry builds only the provider a turn needs, so a turn needs only that provider's secrets. The default provider is `openai`.

A turn on a learner conversation is routed by the assistant entry matched from its activity's key (below): the unit's `activityId` on the host of its first doc's `activityUrl`. Adjacent learner `log` or `answer` docs are merged into one unit only when their URLs name the same allowed host. A learner unit whose URL does not parse or is not on an allowlisted authoring host is refused: a `user` or `interactive` unit fails with `ACTIVITY_FETCH_FAILED` and a `log` or `answer` unit is stepped over. Every unit, on either provider, fetches its activity from the host of its first doc's own `activityUrl`; the project's `AUTHORING_HOST` is used only for a doc that carries none (anonymous and per-page logs from older Activity Player builds), so a log-first learner turn on a production activity fetches from production authoring even where `AUTHORING_HOST` is staging. A learner turn with no matching entry goes to the default provider; anonymous and per-page conversations always use the default provider. An entry naming a provider this deploy does not implement fails a `user` or `interactive` turn with `PROVIDER_UNAVAILABLE` and steps over a `log` or `answer` unit without an error; it never falls back to another provider. The message is stepped over rather than held, so a missing provider never blocks the conversation's later messages behind an error on every trigger.

Provider state (`providerState`) is never written on a parent or a message. It lives in two server-only docs, which every client is denied (ForeverLearning adds a request doc, a record per reply and a doc per receipt being relayed under `{parent}/server/`, described below):

- `{parent}/server/session`, one per conversation (the rules match only `messages` below a parent, so any server-only doc added under `{parent}/server/` is denied to clients without a rules change): the conversation type and owner, the entry and provider of the last turn, `providerState` keyed by provider id with `providerEntries`, the entry each provider's state belongs to (a turn continues its provider's state only while that entry matches, so switching to another provider and back keeps both), `deliveryProvider`, the id of the latest delivery the parent recorded and the provider that wrote it, `resend`, the message an accepted retry sends back through its provider, `eventRuns`, the last `runId` that started an event turn for each interactive id (see Event turns), and `activityCurrent`, the activity the conversation last saw, kept outside `providerState` so a change of entry or provider does not lose it (see Sessions per activity). OpenAI keeps one model conversation per page there, keyed `<activityId>/<pageId>` because page ids repeat across a sequence's activities. An anonymous or per-page conversation that predates the session doc keeps its `conversationId` and `promptInstalled` on the parent; the next successful turn on that page moves them into the session doc, deleting them from the parent in the same commit.
- `sources/{source}/chats/{uid}/classes/{context_id}`, one per student per class, for learner conversations only: `learnerId`, the id a provider sends for the student (`ap-` and a random UUID, created once and never derived from a portal id, name or email), and each provider's state per student per class. ForeverLearning keeps its Attention queue, saved batch and safety records in the class doc's `attentionQueue`, `attentionBatches` and `attentionReceipts` subcollections (see Attention), which the rules, matching nothing below a class doc, deny to clients.

### ForeverLearning

The `foreverlearning` provider (`src/chat/fl/`) answers learner conversations whose assistant entry names it, one counted turn per invocation, a `user`, `interactive` or event turn (`maxTurnsPerDrain: 1`), with the log and `answer` units before the next counted turn handled in the same invocation; anonymous and per-page conversations never reach it. It sends the learner's text with a context packet (`ap.context_packet.v1`: the activity, page and task prompt from the authoring JSON, placed through ForeverLearning's catalog for the session) and writes the reply's text, its `highlights` and `tours` (see Directives), and `needsReservation` on a `reply` (plus `historyOnly` when ForeverLearning shows it nowhere); a `no_reply` to a typed or interactive turn is written with `userText: null` and is never reserved (an event turn's writes nothing; see Event turns). The reply's directives and request id go in a server-only record at `{parent}/server/reply-<replyId>`, which the receipt relay reads. Log docs ask for no reply of their own (unless one starts an event turn), though a log may prepare its activity's session, and are kept as events for the next turn (see The log buffer): every turn sends them as its between-turn interval, with `unknown_periods: true` except on an event turn, which sends its triggering log's completeness. Activity and saved answers reach ForeverLearning as Attention uploads (see Attention), never in `prompt`; answers no receipt covers before a tutor request go in `context.unsaved_answers`. A turn whose doc has an `interactive` map sends `interactive_context` and `feedback_context` from it, any other turn `null` and `[]`, and a reply keeps only the directives that name targets and operations the turn advertised (see Interactive context and Directives).

**Staging pages.** ForeverLearning's catalog lists only the production Wildfire IDs, so a turn from Concord's staging copies of those sequences is sent with the production IDs it maps to in ForeverLearning's staging ID map (`fl-staging-id-map.json`, seeded into dev only; see Seeding the staging ID map). `buildContext` translates the six fields ForeverLearning names (`source.lesson_id`, `sequence_id`, `activity_id`, `page_id`, `task_id` and `content_sha256`) before the catalog lookup, and Attention signals and `unsaved_answers` carry the same translated ids (see Attention); the page visit, the task prompt and the learner's own docs keep the staging IDs. A staging page the map does not list, or a map whose hash for an activity differs from the catalog's, is `CATALOG_MISMATCH`. A lesson is translated only when the map lists it on a host other than the catalog's, and production has no map doc, so production turns are never translated.

**The log buffer.** Each `log` doc the drain hands a ForeverLearning conversation becomes one event in a buffer in the conversation's provider state (`src/chat/fl/activity-buffer.ts`), and every turn (typed, interactive or event) sends the buffered events as `between_turn_activity.events`, with `from_revision` the revision ForeverLearning last accepted and `to_revision` the last one taken. An event's `event_id` is the log doc's id (`h-` and the first 40 hex digits of its SHA-256 when over 128 characters), `observation_cursor` its revision in the buffer's capture epoch, `name` the log's `action` cut to 80 characters (`InteractiveLog` without one), `actor` `system` for Hazbot's `HazbotFeedbackShown`, `HazbotTourCompleted` and `HazbotTourDismissed` and `student` for any other, `occurred_at` the log's `createdAt`, `run_id` its `runId`, or `null` without one or when it is over 128 characters, and `details` its `value` and `data` flattened by the rules in Interactive context (at most 12 scalars, strings up to 64 characters). The buffer holds at most 12 events and folds the rest into `completeness.coalesced` in this order: the oldest setting change (`WindUpdated`, `ZoneUpdated`, `ZonesCountChanged`) first, then the oldest other log, and a run's own event (`SimulationEnded`, or a log whose `observation.completedRun` is true) only when nothing else is left; a built context over the packet's 24,576 bytes has more events folded in the same order (`unsaved_answers` has its own 16,384 bytes and does not count). The buffer names the first 200 logs it folded until an accepted interval covers their revisions, and counts the rest until one covers the newest of them. A reply's or a suppressed receipt's accepted interval drops the events it covers, and a failed turn keeps them. Turns other than event turns send `completeness` `{collection_active: true, unknown_periods: true, dropped: 0}` with the buffer's `coalesced`; what an event turn sends is in Event turns. The buffer belongs to the activity session it was collected in: a log or turn in another session starts a new capture epoch with an empty buffer, and a log in an activity with no session yet (its preparation failed) starts an empty buffer of no session, which only that activity's next session takes. OpenAI conversations keep no buffer.

**Sessions per activity.** A student has one ForeverLearning session per activity and offering, a record at `providerState.foreverlearning.activities.<resource_link_id>:<activityId>` in the class doc, written in transactions, except the marker of a session's queued first upload, which commits with the drain's cursor; the offering is in the key because one activity reached through two offerings of a class (on its own and in a sequence, or in two sequences) would otherwise share a session that either could close. A record holds the session id, its preparation key, `closed`, the `contentRelease` and `expiresAt` the preparation answered, `preparedAt`, `firstUploadAt` (the first upload's receipt, or the last re-read below), `restoredAt` (see Attention) and `tutorRequests`, the `Idempotency-Key`s of the tutor requests that count. The activity the student is in, `current`, is the conversation's session doc's `activityCurrent`, so two offerings of a class open at once never close each other's sessions. A learner `user`, `interactive` or `log` doc in an activity with no open session starts it: a log prepares the session at once, its calls ending within 110 seconds of its drain's start as an event turn's do (no prepare starts with less than a request's time left, and a first upload without the time of an activity fetch and a catalog call is left to the unit's commit), a `user` or `interactive` doc's turn prepares it inside its own budget, and an `answer` doc prepares one only for the `current` activity, and only when its entry would take the answer (the Memory key set, `uploadInteractiveState` on and its page in `pageIds`). A `user`, `interactive` or `log` doc whose `activityId` differs from `current` (never an `answer` doc, which may arrive after the student has left its activity) sets `current` and records a close for the earlier activity's session, kept by session id at `providerState.foreverlearning.closes` in the class doc with an `operationId` (sent as `operation_id`) saved before the call: an end (`POST /v1/sessions/{id}/end`) when the session has a tutor request, else a discard (`/discard`), decided when it is sent, or, once its record names a newer session, when the close was recorded. A tutor request counts from the moment it is saved, before it is sent, and stops counting when it is answered with a suppressed receipt, by its turn or by a later check (see Later checks), or is never accepted by ForeverLearning (refused at the door as `retryable` or `failed`, a refused session, or a `retryable` `SESSION_BUSY`). A door refusal of a resend under the key of a send that may have landed (an event turn's identical resend after a chat that got no HTTP answer, or a retry resending a saved request under its own key) leaves it counted, since the door's refusal says nothing of that first send. Closes are sent oldest first under the class lease: after the turn commits on a drain with a turn, at the end of a drain with none (never when the drain hands a waiting turn to a wake, which sends them, or has less than one request's time left), and only once that session's waiting Attention signals are uploaded, unless uploads are off or refused. `completed` and a refusal (a 4xx other than 408, 409 and 429; any but a `403` logged as a warning naming its status) drop a close; any other answer (`pending`, a `409`, a 408, a 429, a 5xx, or none) keeps it, with its `operationId`, for the next drain, except that an end answered `409` `REQUEST_FAILED`, which is final for that id, is kept with a new one. An end is answered with the event stream of the session's last turn, `completed` only once it has both `session_ended` and `done`, as ForeverLearning's closeout contract requires (a failure sends `error` in place of `done`); a discard is answered with JSON, and a refusal of either is JSON. ForeverLearning takes 10 to 29 seconds to end a session, usually about 15, longer than `FL_REQUEST_TIMEOUT_MS`, so an end's first try usually times out and later drains are refused `409` `REQUEST_IN_PROGRESS` until one gets the saved answer; ends keep that limit because closes are sent under the class lease, so a longer one would hold up a student's message. A failed end's new operation ids need no limit here: ForeverLearning gives a session three tries at ending and then answers `403`, which drops the close. A student whose conversation changes entry or provider still moves on, and nothing ends a session when the student simply stops. Discarding an unused session on moving to another activity follows the Jira story rather than ForeverLearning's guide, which keeps it until the activity is finished for good: a return prepares a new session, which costs nothing, and its first upload restores the saved answers, so the backend never has to decide when an activity is finished. A session is open while it has a session id, is not `closed`, has no close waiting, is not unused past its `expiresAt`, and, unless its activity is `current`, is not past nine tenths of `FL_ATTENTION_RETENTION_DAYS` (27 days at 30) from `firstUploadAt` or, without one, `preparedAt`; a reload or a return to an open session reuses it and uploads nothing again. A return to an activity past that limit closes its session and prepares a new one; while the activity stays `current` past the limit, the next page change or tutor request reads its saved answers again in place. Preparation runs under the class lease (below) with a key saved in the record, so two conversations preparing at once end with one session and a prepare that timed out gets the same session back next time; a refused prepare deletes the key before the lease is released, since ForeverLearning accepted nothing under it, and the next prepare uses a new one. A `429 DEVELOPER_PREPARATION_LIMIT` or a `403 DEVELOPER_OPERATION_REFUSED` discards the student's oldest unused session in the class doc and, once that discard is `completed`, prepares once more; a session prepared `closed` is prepared once more under a new key; anything else fails a turn's preparation with `PROVIDER_ERROR`; a log's or answer's failed preparation fails nothing, and later logs and answers in the same invocation leave that record unprepared for 30 seconds (`FL_PREPARE_RETRY_MS`). A tutor request answered `409` with `DEVELOPER_REQUEST_IN_PROGRESS` or `REQUEST_IN_PROGRESS` (the first request in a new session while another was left open) is sent again once with the same body and `Idempotency-Key` after one second (`FL_IN_PROGRESS_RETRY_MS`), or after a check of the session's unsettled event turn in place of that wait (see Later checks), within the turn's budget; a second `409` is an unconfirmed outcome. Every prepare, catalog, chat, status, recover, end and discard call is made under a lease in the class doc (a receipt's delivery call and an event turn's result fetch are not; see Receipts), which names its holder and expires a few seconds after the call's own timeout; the transaction that takes it checks the turn's deadline, so no lease is taken after it; a turn that cannot get it in time for a prepare, catalog or chat call sends no chat and records a `SESSION_BUSY` delivery, `retryable` unless the turn was a retry resending a saved request under its own key, which is `unknown` so the key is kept; a status check gets one try at it even after the deadline, and one that cannot get it counts as unanswered, so the refusal is `unknown`. A session is closed when a stream says `session_ended`, or a `DEVELOPER_OPERATION_REFUSED` refusal (a 403 or a stream `error` event) is followed by a status check answering `closed`; every conversation that used it then gets the `closed` state on its next typed turn in that activity (a `user` doc, or an `interactive` doc answered in the chat), with no call, unless that message's request is already saved: a saved request is resent under its own key, which ForeverLearning replays if it committed and refuses if it did not. An unused session past its `expiresAt` is treated as closed the same way.

**Delivery and recovery.** Before a chat is sent, its exact body, `Idempotency-Key` and session are saved at `{parent}/server/request` (its `bodyJson` field exempt from indexing in `../firestore.indexes.json`), and the parent's `delivery` is set to `unknown` / `REQUEST_PENDING`. A failed chat writes the parent's `delivery` (`retryable`, `unknown`, `blocked`, `failed` or `closed`, mapped from ForeverLearning's error code by `refusalFailure` and `streamFailure` in `src/chat/fl/errors.ts`; the HTTP status decides only a 402 and a refusal whose code is missing or outside the table: a 402, a used-up balance or key budget, is `retryable` unless its code is a `failed` one or refuses the session, any other refusal with no code is `unknown` as `HTTP_<status>`, a refusal with a code outside the table is `retryable` below 500 and `unknown` from 500 (a `409` in progress is sent again once; see Sessions per activity), and a stream `error` event with such a code is `unknown`) and a `delivery` notice doc, one per failure, and holds every later message until the student recovers. Refusals that accepted nothing and clear on ForeverLearning's side are `retryable`: a 402, `DEVELOPER_WORKSPACE_NOT_READY`, and the misuse pauses `DEVELOPER_MISUSE_COOLDOWN` and `DEVELOPER_MISUSE_REVIEW_REQUIRED`; `DEVELOPER_POLICY_BLOCKED`, the safety screening's refusal, is `failed`, so the student continues and the message is never resent; `IDEMPOTENCY_KEY_REUSED`, a damaged saved request, and a `DEVELOPER_OPERATION_REFUSED` whose session status check answers anything but `closed` are `blocked`; a `DEVELOPER_OPERATION_REFUSED` whose status check gets no answer (no response, a 408, a 429 or a 5xx) or cannot get the lease is `unknown`. The Activity Player picks its wording by the code. The Activity Player's `recovery` doc then resends the saved body under a new key (`retry` on `retryable`) or byte for byte under its own key, so ForeverLearning replays a committed result without a second charge (`retry` on `unknown`); consumes the failed turn without resending it (`continue` on `failed` or `blocked`); or moves to the activity's open session, preparing one if needed (`new_session` on `closed`). While a failure holds the queue, the drain runs the recovery docs queued behind it first, finding them with a `kind == "recovery"` query (the `messages` (`kind`, `createdAt`) index in `../firestore.indexes.json`) so the logs queued behind a held turn are never read. Once a turn is pending it may have reached ForeverLearning, so any later error that is not a delivery failure is recorded as an `unknown` `DELIVERY_UNCONFIRMED` delivery at once, never as a plain `PROVIDER_ERROR`, and the student checks the same request rather than sending a new one; a `delivery` left at `REQUEST_PENDING` by a drain that died is turned into the same failure when the next drain starts. The provider that wrote each delivery, pending or failed, is kept in the session doc's `deliveryProvider` (which the student cannot read), written in the delivery's own commit; a pending delivery turned into a failure keeps it. A recovery doc goes to that provider, not to the provider of the conversation's last turn, so in an offering that mixes providers it reaches the one whose reply it recovers. A recovery doc naming any other delivery is consumed `stale_or_invalid` without calling a provider. An accepted `retry` records its message and the failure's notice as the session doc's `resend`, and the drain sends that message through the provider that accepted the retry, whatever the activity's entry routes to by then, and marks that notice `recovered` in the reply's commit; any other accepted control that clears the delivery clears `resend`. A session doc with no `deliveryProvider` sends it to the last turn's provider, whose own check of the recovery doc against the parent's `delivery` decides it. All of this is for turns a student waits on in the chat: an `interactive` turn answered in the interactive and an event turn hold the in-flight `REQUEST_PENDING` delivery while their request is out, but a failure never records a failed delivery or a notice (see Interactive turns and Event turns), and an `interactive` turn answered in the chat recovers as a `user` turn does, its retry resent through the provider that sent it. The client ends or discards an activity's session when the student moves to another activity (see Sessions per activity), and looks a request up with `GET /v1/requests/{request_id}` only for an event turn whose `/recover` answers `committed`; a typed turn's, or a chat-answered interactive turn's, lost reply is recovered by the same-key resend.

**Receipts.** Each learner `receipt` doc is relayed to ForeverLearning's delivery endpoint, bound to the reply it names through that reply's record in the same conversation; it takes neither the lock nor the lease. A `reserved` receipt gets ForeverLearning's answer back as `mayPresent`, or `mayPresent: false` when it cannot be relayed; every relayed receipt gets `relayedAt` (a reserved one in the same write as its `mayPresent`), and a receipt is claimed (`relayingAt`) before it is sent, so it is relayed once unless its relay dies or, for a final receipt, its calls go unanswered (below). ForeverLearning refuses a final receipt (`rendered`, `stale`, `unavailable`, `unknown` or `dismissed`) that reaches it before its reservation, so a final receipt is held, unclaimed, until a reservation for the same reply and component (and the same step, when it names one) has `mayPresent`; writing that `mayPresent` relays the final receipts held for it. A final receipt with no reservation is never relayed. Within a receipt's relay, a delivery call that errors or times out (no answer, a 408, a 429, a 5xx, or a 200 without a true or false `may_present`) is made again with the identical body, up to three calls in all, since the first may have landed; a refusal (any other 4xx) is not, since ForeverLearning created nothing, and the Activity Player writes no final receipt for a reply whose reservation answered `false`. A reservation's repeated call that answers `false` means an earlier call landed: the reply is not presented (`mayPresent: false`) and the relay closes it with `unavailable`, which the Activity Player would not write for it. ForeverLearning decides only whether a reservation is new: its first answer is always `true`, and whether the reply is still current is the Activity Player's check (`rendered` or `stale`). A whole-tour `dismissed` with an empty `stepId` binds to the tour; any other whole-tour status is logged and not relayed. The Activity Player, not the backend, reserves each reply, because only the panel knows whether the reply's page visit is still current; ForeverLearning accepts either as the owner, but only one may claim a display. A receipt being relayed, or held, has a server-only `{parent}/server/relay-<receipt id>` doc until it is settled. A final receipt whose calls all go unanswered keeps its claim and its doc, for a later relay; one that is refused or cannot be bound gets `relayFailedAt` and loses its doc. After each receipt is relayed, its invocation finishes the conversation's relays whose doc is older than the stale-lock window, while it has time for another: it takes over the claim of a relay that died or went unanswered and makes its call again as a repeated call (so a reservation that answers `false` is closed as `unavailable`), relays a final receipt left held after its reservation was answered, and deletes the doc of a receipt already settled. A receipt gets three relays (`FL_RECEIPT_RELAYS`): one whose claim is taken over after its third is given up, a reservation with `mayPresent: false` and a final receipt with `relayFailedAt`. A relay started from within another (the final receipts a reservation's answer releases, or a dead relay's reservation) is not started past the invocation's time either; its doc leaves it to a later receipt. Once ForeverLearning has answered a receipt, its answer is written even if something fails afterwards. The Activity Player writes a final receipt for a reservation answered after its 75-second wait, so a late answer still closes the reply. A dead relay in a conversation that gets no further receipt stays open on ForeverLearning's side, like a reservation whose student closed the page. The rules let a learner write `dismissed` (the receipt status list in `chatLearnerKindOk`, `../firestore.rules`) for the Activity Player's tour dismissal, and the relay handles it.

**Timeouts** (`src/chat/fl/constants.ts`). The chat call times out at 50 seconds (an event turn's at the end of its turn when that comes first), an event turn's result fetch and its same-key resend at whatever remains of its turn, its `/recover` and its status check after a refused session at 5 or what remains if less, every other ForeverLearning call at 5, and the activity fetch at 8 (an event turn's at what remains if less, its turn failing with `ACTIVITY_FETCH_FAILED` when nothing does). A receipt's three delivery calls, all failing, end well inside the Activity Player's 75-second wait for a reservation's answer. A turn's activity fetch, prepare, catalog and chat fit inside the Activity Player's 75-second wait for a reply, and a turn's lease waits end in time for a chat started then to end inside it too, so the student does not see the recovery row for a turn that is still running, given a warm function. The function timeout is 120 seconds and the lock goes stale 30 seconds after it.

**A second try.** A prepare, a catalog read or a session status check that gets no answer (a network error, or no answer within its 5 seconds) is made once more, a prepare under the same `Idempotency-Key`, on a connection of its own (an undici `Agent` made for that one request), since a pooled connection can go stale while idle and take the whole 5 seconds without the request reaching ForeverLearning; any answer, a 5xx or a 429 included, is not tried again, nor is a chat, a delivery or a `/recover`. The second try is made only when it can end inside the class lease the call holds (a catalog read and a status check hold it for two requests' time and a second to start them, `FL_RETRIED_CALL_MS`) and, in a turn, before the turn's limit less the chat's 50 seconds; a catalog read's second try never shortens the chat, but a prepare's can, by up to the activity fetch and catalog read that still follow it (13 seconds at most), as long lease waits already can; a status check after a refused session ends by the turn's limit. A second try that gets no answer either fails as the first did. A session's catalog never changes, so the first read is kept as JSON in `sessionCatalogs/{sessionId}` under the learner class doc (about 40 KB, a doc of its own rather than a field of the activity's record, its `catalog` field exempt from indexing in `../firestore.indexes.json`, with an `expireAt` 30 days on, `FL_CATALOG_TTL_MS`, for Firestore's TTL), and an instance with nothing in its memory cache reads it there before calling ForeverLearning.

**Configuration.** `FL_BASE_URL` and `FL_ASSIGNMENT_ID` are params in `.env.report-service-dev` and `.env.report-service-pro`; dev points `FL_BASE_URL` at ForeverLearning's production API, because ForeverLearning's Activity Player assignment is live-mode and it has no test-mode Activity Player assignment, and `FL_ASSIGNMENT_ID` there is the Activity Player's assignment from ForeverLearning's developer workspace; production lists both empty until an entry runs there. The API key is the `FL_API_KEY` secret (scopes `chat` and `sessions:read`), which must exist in a project before any deploy that declares it, production included. Attention uploads use a second key, the `FL_MEMORY_KEY` secret (the Memory key, scope `attention:write`), under the same rule: set it in both projects before the deploy that declares it, with `firebase functions:secrets:set FL_MEMORY_KEY --project <project>`; while it is empty nothing is queued or uploaded. Two more params sit beside the others in both `.env` files: `FL_MEMORY_ASSIGNMENT_ID`, the Memory assignment sent as `X-Assignment-Id` on uploads (`9564f9dd-bb9a-44fa-8892-73c018694ad7` in both), and `FL_ATTENTION_RETENTION_DAYS`, how long ForeverLearning keeps uploaded signals (`30`; an empty or non-numeric value means 30), which sets the 27-day limit in Sessions per activity. Uploads and tutor requests send the same `X-User-Id`, the class doc's `learnerId`.

**Locally.** The emulator tests run against a stub ForeverLearning (`src/chat/fl/stub.ts`) that replays the recorded and synthetic responses in `src/chat/fl/__fixtures__/` (its README says which is which); nothing in CI calls ForeverLearning. To run the functions emulator against it, start `npm run fl-stub` (port 5055), then put `FL_BASE_URL=http://localhost:5055` and any `FL_ASSIGNMENT_ID` in `functions/.env.local` and `FL_API_KEY=stub` (with `FL_MEMORY_KEY=stub` to upload Attention signals to the stub too) in `functions/.secret.local`.

**Left to other stories.** The Activity Player acts on directives and tours and writes their receipts.

### Interactive turns

An `interactive` doc is a turn an interactive starts, such as a help button, written by the Activity Player on the learner path only. Beside a `user` doc's place, owner fields, `activityUrl` and four orientation fields, it carries an optional `text` (empty or absent for a help button) and three required fields: `replyTo` (`"interactive"` or `"chat"`), `targetId` (the control the turn came from, 1 to 128 characters) and an `interactive` map. The map, which is optional on a `user` doc (the interactive a typed turn is about) and on a `log` doc (see Event turns), holds only `interactiveId` (the embed's `ref_id`, 1 to 128 characters), `targets` (at most 64 declared guidance targets, `{id, label, visible}`), `basis` (`stateEpoch`, 1 to 128 characters, and `stateCursor`, 1 to 20) and an optional `contextJson`, the interactive's free-form context as JSON, at most 16,384 characters. It is a kind of its own rather than a `user` doc with a flag because the Activity Player shows every `user` doc as the student's message and the rules require a `user` doc's `text`. An `interactive` doc is a lone unit like a `user` doc, answered in order, routed by its own `activityUrl` and `activityId`, and refused off the entry's `pageIds` (`PAGE_NOT_ENABLED`). Its reply is an `assistant` doc whose `sourceMessageId` is the interactive doc's id, which is how the Activity Player routes it to the surface the doc names; the reply carries no surface.

OpenAI answers an `interactive` doc whose trimmed `text` is not empty exactly as a `user` doc with that text; one without text gets an `assistant` doc with `userText: null` and `errorCode: "TEXT_REQUIRED"`, with no OpenAI call, and the conversation settles `idle`, so the interactive falls back to its own help. ForeverLearning sends it with trigger `kind` `learner_text` (the trimmed text as `prompt`) or, without text, `learner_help` (an empty `prompt`), `origin: "interactive"`, and `target` `{interactive_id: <interactiveId>, target_id: <targetId>}` whether or not the catalog lists the target; a typed `user` turn keeps `learner_text` and `origin: "chat"`. A `no_reply` to either `replyTo` is an `assistant` doc with `userText: null` and no `needsReservation`, `highlights` or `tours`, so nothing is reserved for it. A message receipt binds to the reply packet's `delivery.interactive_id`, kept in the reply record as `deliveryInteractiveId`: the interactive's id for a reply shown in the interactive, `null` for one shown in the chat.

A turn from an `interactive` doc with `replyTo: "interactive"` is quiet, since no student waits on it in the chat. When it fails for any reason on either provider (a delivery failure in any state, a permanent error such as `CONTEXT_INVALID` or `PAGE_NOT_FOUND`, a transient one such as `PROVIDER_ERROR`, or a routing refusal), the drain writes in one batch an `assistant` doc with `userText: null`, `errorCode` the failure's code, `sourceMessageId` the doc's id, `kind`, `createdAt`, `activityId`, `pageId` and the owner fields; deletes the in-flight `REQUEST_PENDING` delivery and the saved request; and advances the cursor, logging `[chat] quiet failure <code> on interactive <doc id>`. No notice or `error` is written, the conversation settles `idle`, nothing is retried, and the queue is never held: the interactive falls back at once. A quiet turn a dead drain left pending, or whose reply was answered but not saved, is settled the same way. When a quiet turn on ForeverLearning finds its activity's session closed (the class doc's record names another session, is marked closed, has a close waiting, or is unused past its `expiresAt`), it moves to the activity's open session, preparing one with its first upload if there is none, and is sent there with no delivery or notice. When the close shows only as its own request refused at the door with a status check answering `closed`, the record is marked closed, a new session is prepared, and the turn is sent once more as a new request, with a new `client_request_id` and `Idempotency-Key`, within what remains of the turn's budget; if that fails or no time is left, the turn ends as above and the conversation keeps no session for the activity, so its next turn there prepares one.

### Interactive context

An interactive's context is free-form JSON it owns. The backend flattens the parsed `contextJson` into ForeverLearning's `snapshot`, at most 12 scalar values, by these rules (`src/chat/interactive-context.ts`), which name no provider and which any interactive can rely on:

1. **Leaves.** Every value except the top-level `aiFeedbackItems` key is walked. A leaf is a string, number, boolean or `null` at any depth inside maps and lists, and its snapshot key is its path: the map keys and list indexes from the top, joined with `.` (`hazbot.categoryId`, `simulation.zones.1.vegetation`). Empty maps and lists give nothing, every key is an ordinary key (`__proto__` included), and when two leaves join to the same key (a key holding `.`), the first in rule 4's order is kept.
2. **Values.** A string of 1 to 64 characters is kept as it is, an empty string becomes `null`, and a longer one is cut to its first 63 characters followed by `…`, counting Unicode code points so a cut never splits one. A non-finite number becomes `null`.
3. **Long paths.** A leaf whose path is longer than 64 characters is left out.
4. **More than 12.** Leaves are ranked by depth (the number of keys and indexes in the path, fewest first), then by path in code-unit order, then by their path segments, and the first 12 are kept. Top-level values always win over nested detail, so put what the tutor most needs at the top or one level down. The order keys were written or stored never matters.
5. **Determinism.** The same context always gives the same snapshot.
6. **Logging.** When leaves are left out, the backend logs the conversation, the interactive id and the count (`[chat] snapshot dropped`), never the values. A `contextJson` that does not parse or is not a JSON object gives `{}` and is logged too; an absent one gives `{}`.
7. **Feedback items.** The top-level `aiFeedbackItems` key is reserved for a list of feedback texts. Each non-empty string becomes a `feedback_context` item `{source: "interactive", text, run_id: null, rule_id: null}`, its text cut to 512 characters by rule 2's method (64 applies only to snapshot values); any other item is skipped, and only the first four kept items are sent. `aiFeedbackItems` never appears in the snapshot.

Hazbot's help turn, for example, sends this context, with its student action and feedback text as the two items:

```
{"hazbot": {"ruleSetId": "23", "categoryId": 1}, "aiFeedbackItems": ["<student action>", "Try a lower wind speed."]}
```

It gives the snapshot `{"hazbot.categoryId": 1, "hazbot.ruleSetId": "23"}` and two `feedback_context` items with `source: "interactive"`. The rest of `interactive_context` comes from the doc's map and the session catalog (`src/chat/interactive-packet.ts`): `interactive_id` the map's `interactiveId`; `model_url` the session catalog's model URL for the page, exactly as the catalog lists it, since ForeverLearning admits only those: a page listing one sends it, and a page listing several sends the one whose setup the authored embed has (the visible embed on the turn's page whose `ref_id` is that id: an `MwInteractive`'s `url` or a `ManagedInteractive`'s library `base_url`). A setup is a URL's query parameters other than the display-only ones (`DISPLAY_ONLY_PARAMS`: `hazbotMode`), in any order, whatever its host and path, so a branch or release build of the model, or chat mode, still names the catalog's model; a new setup needs a new catalog version from ForeverLearning; `basis` `{state_epoch, state_cursor}`; `capabilities.target_ids` the ids of the map's `targets` that the catalog lists for the page, in the catalog's order, at most 16; and `capabilities.operations` the catalog's operations for the page when any target is advertised, else `[]`. A page with no such embed, an embed whose URL is missing or empty, or a catalog page with no model of the embed's setup (or none at all) sends `interactive_context: null` and `feedback_context: []` (an interactive turn still names its `target`); the last two log a warning naming the page, the authored URL and the catalog version, as does a page's one model sent for an embed whose setup differs.

### Directives

ForeverLearning's directives reach the reply doc only within what the turn advertised (`src/chat/directives.ts`): every target a directive names must have the turn's `interactive_context.interactive_id` and a `target_id` in its `target_ids`, and its `op` must be in its `operations`. A turn sent with `interactive_context: null` keeps none, and a tour with any step that fails is dropped whole, so anything the interactive did not declare is dropped; each dropped directive is logged with its id and reason (`no_context`, `op_not_advertised` or `target_not_advertised`). The check reads what the sent body advertised, so a resent request is checked against its own body. A kept `highlight` or `focus` becomes a `highlights` entry `{label, op, interactiveId, targetId, directiveId, basis: {stateEpoch, stateCursor}, order}`, and a kept `tour` an entry in the reply's `tours` list, in the tour runner's format `{tourId, basis, order, steps: [{interactiveId, targetId, text, advance: "button", receiptStepId}]}`: `tourId` the `directive_id`, each step's `text` its `caption`, `advance: "button"` for ForeverLearning's `learner_next`, and `receiptStepId` the step's `step_id`, which the Activity Player reports as the receipt's `stepId`. `order` is the directive's index in ForeverLearning's list, so a reply's highlights and tours can be acted on in that order; each list is left out when empty. Reply and step text are written as ForeverLearning sent them, plain text with `**bold**`, and no other part of a reply becomes a directive.

### Event turns

A learner conversation whose entry has `eventTurns: true` and whose provider takes event turns (ForeverLearning; OpenAI does not) gets a turn no student typed when an interactive's run completes. On every log of an interactive that has reported a run, the Activity Player writes an `observation` map (`current`, `completedRun`, `runActive`, `learnerRequestActive`, `typing`, `guidanceActive`, each a boolean), `runId` (1 to 128 characters, absent while the run is idle), the page visit's `completeness` (`collectionActive` and `unknownPeriods` booleans and `dropped`, an integer of 0 or more, counting the Activity Player's failed log writes only, not the bursts of one action it merges into one log) and the `interactive` map of the interactive whose run completed. A log whose `observation.completedRun` is `true` and that carries a non-empty `runId` and a non-empty string `interactive_id` that can be a Firestore field name (not of the form `__name__`) starts an event turn, unless the session doc's `eventRuns` already holds that `runId` for that `interactive_id`; since the Activity Player keeps `completedRun` true until the run changes, only the first such log of a run starts one. That log ends its unit, so plain logs just before it go with it, and `eventRuns` records the run in the unit's commit whatever the outcome. A log on a page outside the entry's `pageIds` starts nothing, and with `eventTurns` off or absent, or on OpenAI, an observation changes nothing. `matchAssistant` never returns `eventTurns`; the dev entries `wildfire-855`, `wildfire-856`, `wildfire-767` and `wildfire-768` set it. The backend has no cadence of its own: whether a completed run is worth help, and how often, is ForeverLearning's decision.

An event turn sends `prompt: ""` and trigger `{kind: "system_event", origin: "activity_player", opportunity_id, reason: "run_completed"}`, where `opportunity_id` is `opportunity-<log doc id>` (hashed as an event id is when over 128 characters), the same on every resend. Its `between_turn_activity` is the log buffer's events and the unit's logs, ending with one `APOpportunityObserved` event: `event_id` the `opportunity_id`, `observation_cursor` equal to `to_revision`, `actor: "system"`, `occurred_at` the log's `createdAt`, `run_id` its `runId`, and `details` the six flags as `current`, `completed_run`, `run_active`, `learner_request_active`, `typing` and `guidance_active`; when the buffer already holds 12 events one more is folded first, and the next log takes a revision above `to_revision`. Its `completeness` is the triggering log's, passed through, except that `dropped` gains each event folded out of the interval that ForeverLearning did not get another way: a run's own event, and any other folded log unless an upload receipt accepted every Attention signal made from it (the activity record's `acceptedLogs`, the latest 300, read after the turn's pre-request upload so a receipt it brings counts), and every fold past the 200 the buffer names. A triggering log without `completeness` starts from `{collection_active: true, unknown_periods: true, dropped: 0}`, and `dropped` gains folded events in the same way. `interactive_context` and `feedback_context` come from the triggering log's `interactive` map, so an event reply may carry directives; the trigger names no `target`.

A suppressed opportunity (`ap.opportunity_receipt.v1`, a JSON body rather than a stream) and a `no_reply` write nothing and leave the conversation `idle`; the receipt's accepted interval advances the buffer as a reply's does, and the saved request is deleted. A reply is an `assistant` doc like any other ForeverLearning reply, with `sourceMessageId` the triggering log's id and its `activityId` and `pageId`, shown in the chat panel. A failed event turn (a refusal, a lost outcome, or an activity fetch, session, catalog or packet failure) is quiet: it is logged and stepped over with no `assistant` doc, failed delivery, notice or `error`, it is not retried, and its logs stay in the buffer for the next turn (on the new session, when it moved to one). An event turn on a closed session moves as a quiet interactive turn does (see Interactive turns). An event turn, with any recovery below, ends within 110 seconds of the start of the drain that sends it (`FL_EVENT_TURN_DEADLINE_MS`), so the drain's earlier work counts against it, inside the function's 120-second timeout: its lease waits end 5 seconds before then, so a call started under the lease still has a request's time, and every call it makes, the chat included, times out by then.

**Recovery.** When an event turn's outcome is unconfirmed and its `request_id` is known (the stream's `metadata` event, else the chat answer's `X-Request-Id` header, a refusal body, an opportunity receipt with any status but `suppressed`, or the id already saved with the request), the provider calls `POST /v1/activity-player/sessions/{id}/recover` once with `{request_id}` while at least 5 seconds of the turn remain (otherwise it leaves a later check): `committed` fetches the result with `GET /v1/requests/{request_id}` and handles it as the first answer would have been (a pending replay counts as `in_progress`); `recoverable` sends the saved body again under the same `Idempotency-Key` (each only while at least 5 seconds of the turn remain; otherwise the turn fails and leaves a later check); `suppressed` is a suppressed opportunity; and `in_progress`, `retired`, `failed`, any other answer, or a fetch or resend that fails ends the turn as a failure. A `/recover` that is refused (a 4xx other than 408 and 429), or a resend after `recoverable` refused outright, leaves no later check; a `/recover` with no answer, a 408, a 429 or a 5xx leaves one. When the chat got no HTTP answer at all there is no `request_id` to name, so the saved request is sent once more, identical: a stored reply goes on as the first answer would have, `409 REQUEST_FAILED` ends the opportunity, `422 IDEMPOTENCY_KEY_REUSED` ends it with an error logged, and `409 REQUEST_IN_PROGRESS` leaves it to a later check. No event turn is sent under a new key except by a closed session's move.

**Later checks** (`src/chat/fl/event-recovery.ts`). An event turn ForeverLearning may still commit holds automatic help for its page visit until a receipt, and while a request in a session is unsettled ForeverLearning answers `409 REQUEST_IN_PROGRESS` to every request in it, typed and Help included, until a `/recover` call clears it. So when recovery leaves a turn unsettled (`/recover` answering `in_progress` or not at all, a failed result fetch, a resend unconfirmed again, `409 REQUEST_IN_PROGRESS` on the identical resend, a committed reply whose display part does not parse or fails `ap.response.v1`, or a turn lost by a drain that died or a reply commit that failed), the provider records a check at `providerState.foreverlearning.eventChecks.<sessionId>` in the class doc: the `request_id` (or the saved body and key, for a turn with none, and for a chat that got no HTTP answer whose identical resend was refused before any stream began, whatever id the refusal names), the record key and `Idempotency-Key` the request is counted under, the turn's time and the reply's binding (`page_visit_id` from the request, `basis: null`, and `interactive_id` only for an interactive-origin request). A check is one `/recover` call, or the identical resend, made at the end of any drain of the conversation once it is due (except a drain that hands a waiting turn to a wake, which leaves it to that wake, or one that ends on a delivery failure; see A message during idle work) (67 seconds after the turn, then 193, 251 and 317 seconds apart, then every 317 seconds: `FL_EVENT_RECHECK_MS`), before an event turn on that session, and, in its `/recover` form, in place of the one-second wait when a tutor request on that session is answered `409 REQUEST_IN_PROGRESS`. A claim keeps two drains from running one at once, and there is no timer. `committed` (from `/recover`, or as the identical resend's receipt, under the receipt's `request_id`), or a reply other than a `no_reply` that the identical resend returns (even one whose display part does not parse), reserves the reply's `message` and reports it `stale` without fetching it, which releases the hold without using a delivery limit; any refusal of either call ends the check (a `400` logged as an error); `409 REQUEST_IN_PROGRESS`, a 408, a 429, a 5xx or no answer keeps it. From `/recover`, `recoverable`, `retired`, `failed` and `suppressed` end the check with nothing sent. As the identical resend's receipt, `in_progress`, `recoverable` and `claimed` keep the check, moved to its `/recover` form under the receipt's `request_id`, and any other status but `committed` ends it. An identical resend whose answer named its request (by `X-Request-Id` or its stream's `metadata`) and then went unconfirmed, such as a stream cut short, also keeps the check, moved to its `/recover` form under that `request_id`; a refusal before any stream began that keeps the check leaves it in its resend form, whatever id the refusal names. `suppressed` (from `/recover`, or as the identical resend's receipt) also stops the request counting toward its session's end; `in_progress` or no answer keeps it, until 24 hours after the turn (`FL_EVENT_RECHECK_MAX_MS`), when it ends with no call and a warning. While a check stays, an event turn that would be sent on that session (its saved request's, else its activity's open session) is not sent (a failure, its logs kept); one sent after its check settles starts its lease waits then and ends its chat by the turn's limit. Typed and interactive turns are sent as usual. Every check logs one `[fl] event recovery` line with the conversation path, session id, `request_id` and the turn's time. Very occasionally ForeverLearning loses a tutor call's result: `/recover` then answers `in_progress` with no limit and every request in the session answers `409`, a new session's first included, so the student cannot use the tutor in that assignment until ForeverLearning clears the session, by hand from the session id and turn time those log lines give, until a ForeverLearning release clears such sessions on its own. The backend does nothing more than its 24-hour stop.

**A message during idle work.** A drain's idle work (its due checks, its upload and its closes) starts each step only when no `user` or `interactive` doc is queued after its cursor, so a student's message that arrives during it waits only for the step already running; once that step ends the drain takes the message, or, when it has already run its turn, hands it to a wake at once. That step is the known limit, and it is bounded: a due check in its `/recover` form takes at most one request's time (5 seconds, its lease wait included) and its release at most two more (the `reserved` and `stale` reports), about 15 seconds in all; one in its identical-resend form takes at most the chat's 50 seconds and its release, about 60; an upload or a close at most 5 seconds; and none runs past the drain's 110-second limit. On a recorded delivery failure, or at the fence that holds the queue for one, the idle work runs before the failure is written and the lock released, makes no event check, and never yields, since the held queue gives the student nothing to wait on: the upload and the closes run in the time left, and a Retry the student sends on seeing the failure finds the idle work done.

### Attention

ForeverLearning's tutor reads what the student did and saved in an activity from its Attention store, and only the signals stored under the session it answers in, which is why sessions are per activity. Two assistant entry switches turn uploads on, both off when absent: `uploadInteractiveLogs` for signals made from the conversation's forwarded logs and the pages its docs name, and `uploadInteractiveState` for the student's saved answers; a new session's `activity_opened` is sent with either switch on. `matchAssistant` returns `uploadInteractiveState`, always, as a boolean, so the Activity Player knows to forward answers, and never returns `uploadInteractiveLogs`. Uploads also need the `FL_MEMORY_KEY` secret set, and only ForeverLearning acts on the switches; on OpenAI, `answer` docs are drained with no effect. The dev entries `wildfire-855`, `wildfire-856`, `wildfire-767` and `wildfire-768` turn both on; production's list is empty, so nothing is uploaded for real students until Concord and ForeverLearning agree to it. With both switches off nothing is queued, uploaded or read and no request carries `unsaved_answers`, while sessions stay one per activity; a queued signal whose entry has since turned its switch off is never sent: it is deleted when a batch is next built from its session, or by its `expireAt`.

**`answer` docs.** With `uploadInteractiveState` on, the Activity Player writes a learner `answer` doc after each save of an open response, multiple choice or image question answer on the pages the chat appears on: the place and owner fields, `activityUrl`, `refId` (the question's embed `ref_id`, 1 to 128 characters), and `answerText` (at most 16,384 characters) with `cleared: false`, or `cleared: true` with no `answerText` for an emptied answer. A multiple choice answer is the chosen choices' authored `content` in `choice_ids` order joined with `", "`, never the saved `answer_text`, which marks the correct choices; an image question with a drawing and no text is `"(drawing, no text)"`. A run of adjacent `answer` docs is a unit that never reaches `processTurn` and never counts toward `maxTurnsPerDrain` (it does count toward an invocation's 100 provider units): ForeverLearning's `onAnswers` queues their signals in the commit that moves the cursor, after checking that the entry has `uploadInteractiveState` on, the doc's page is in its `pageIds` (any page when unset), and `refId` names an open response, multiple choice or image question embed on that page whose task the catalog lists there; with the switch off the answers are skipped silently, and anything else is skipped and logged, and a failure building the signals drops them with a log line rather than putting the conversation in error. Answers are forwarded this way rather than read by a trigger on the answer docs, which would run on every Activity Player answer write in every activity, chat or not; a forwarded doc reaches the drain that already holds the conversation's lock and order. An `answer` doc for an activity other than `current` goes under that activity's session if it has one that is not closed, has no close waiting and has not expired unused (the 27-day limit does not apply), and otherwise reaches Attention through the activity's next restore read.

**Signals** (`src/chat/fl/attention-signals.ts`, `attention-answers.ts`). Every signal's `session_ref` is its activity's session id, and its ids (`activity_id`, `sequence_id`, `page_id`, `question_id`) are the catalog ids the turn's `activity_context` would send, translated through the staging ID map on dev. A value outside its field's range or list, or an id over 64 characters, is left out of that signal rather than refuse the batch; the exception is an answer whose `question_id` would be over 64 characters, which is logged and neither queued nor restored, since an answer signal with no question is of no use. Only logs whose `interactive_url` is on `wildfire.concord.org` give log signals.

| Signal | From |
|---|---|
| `activity_opened` (`system`) | a new session, the first signal of its session: `activity_id`, `sequence_id`, and `restored_answers`, the number of restored answers that follow |
| `page_opened` (`user`) | the first learner doc of a new `pageVisitId`: `page_id` |
| `setting_changed` (`user`) | `WindUpdated` (`wind_speed`, `wind_direction`), `ZoneUpdated` (`zone_terrain`, `zone_vegetation`, `zone_drought`, one signal each) and `ZonesCountChanged` (`zone_count`), as `interactive_id` and `setting`; repeated changes of one setting of one interactive while it waits merge into one signal |
| `sim_run` (`user`) | a run's first `SimulationEnded`, with the setup of the run's latest `SimulationStarted` in the same page visit: `interactive_id`, `run_id` (the log's `runId`), `ended_by`, `duration_ms` from the run's first start (pauses included), `simulated_hours`, `wind_speed_mph`, `wind_direction_deg`, `sparks`, `towns_burned`, `zones`, and for up to three zones `zoneN_terrain`, `zoneN_vegetation`, `zoneN_drought` and `zoneN_burn_percent` |
| `feedback_shown` (`system`) | `HazbotFeedbackShown`, `HazbotTourCompleted` and `HazbotTourDismissed`, as `kind` `feedback`, `walkthrough_finished` and `walkthrough_closed`: `interactive_id`, `rule_set_id`, `category`, `level` |
| `answer_saved` (`user`, or `system` from a restore read or a resend as `restored`; a resend as `cleared` keeps its signal's actor) | a forwarded `answer` doc (`origin` `saved`, or `cleared` with no answer, `saved_before_ms` 0), or a restore read (`origin: "restored"`, `occurred_at` the read's time, `saved_before_ms` how long before it the answer was written) |

**Signal memory.** What the log signals need to remember across docs is kept per activity record in the class doc's top-level `attention.memory.<resource_link_id>:<activityId>` (the session record's key, but outside `providerState`), written with `uploadInteractiveLogs` on in the commit that moves the drain's cursor: `pageVisits`, the latest 16 page visits seen, so a visit gives one `page_opened`; `runs`, the latest 16 interactives' runs (a run's first start, page visit, latest setup and whether it is paused, or that it ended), so a `sim_run` carries its run's setup and duration; and `unknownLabels`, the first 32 unknown Wildfire labels, each logged once. Like the rest of the class doc it is server-only, denied to every client. It is never deleted, so a new session for the activity keeps it.

**Saved answers.** When an activity's session is prepared with `uploadInteractiveState` on, the restore read queries `sources/{source}/answers` for the conversation's `platform_user_id` and `resource_link_id`, checks each doc's `platform_id` and `context_id` too (the Admin SDK bypasses the rules that check them on write), and keeps the open response, multiple choice and image question answers (never `interactive_state`) for embeds on this activity's pages in the entry's `pageIds` (every page when unset) whose task the catalog lists, with text by the same rules as an `answer` doc; an emptied answer is not restored. The read's server time is the record's `restoredAt`, and its answers follow `activity_opened` in the session's first upload, in batches of at most 8 written answers. A session whose first upload went with saved answers off gets the restore read with the first unit after they are turned on, with no second `activity_opened`. A forwarded `answer` doc whose `createdAt` is at or before `restoredAt` is skipped, since the read saw that save or a later one, and one whose text matches the newest version held for its question (its waiting signal, else the one in the saved batch, else the last text a receipt covered, kept as a hash in the record's `uploaded`) sends nothing; several saves of one question while it waits become one signal with the latest text. A hash is written only from a receipt, so a new session's first upload sends every answer again. An answer over 4,000 characters, or holding a `[--name--]` tag or a control character other than a tab or line break, is cut there with `over_length: true`.

**The queue and when it is uploaded.** Signals wait in the class doc's `attentionQueue`, one doc per signal (one per question for answers, one per setting of an interactive for settings) under an id fixed by its signal, written in the same commit as the drain's cursor (a session's first signals in the transaction that stores the session, a re-read in its own, a resend in its receipt's), so nothing is queued twice; each carries `expireAt`, its signal's time plus 26 hours (`FL_SIGNAL_TTL_MS`), and a Firestore TTL policy deletes what expires with no function running. An upload skips any signal older than 24 hours. A drain makes at most one upload, one HTTP request with one batch: at idle (the drain's end), or as a turn's pre-request upload, never both. If the student's last upload was less than 5 seconds ago (`FL_UPLOAD_SPACING_MS`), the drain does not upload and does not wait: the signals stay queued for a later drain, which keeps every student under ForeverLearning's 12 uploads a minute. The idle upload is skipped when the drain hands the rest of its queue to a wake, which uploads in its place, or when less than one request's time is left, and any upload whose lease is taken with less than a second left before its deadline (`FL_UPLOAD_MIN_CALL_MS`) sends nothing and leaves its signals queued. Nothing waits on a clock, so the signals left when a student stops, or by a drain that came too soon after the last upload, wait for the student's next doc, at most 24 hours. Uploads take their own lease, `uploadLease`, rather than the class lease a chat holds, and `streamEpoch` (a UUID created with the student's first upload), the running `seq` and the saved batch, all per student under `providerState.foreverlearning.attention` and `attentionBatches`, change only under it. One batch is sent at a time per student, the saved batch first, built from one session's signals oldest first (a new session's restored answers, dated at the read, are queued right after its `activity_opened`, ahead of the opening doc's own signals) and split at 100 signals, 8 written answers or 131,072 bytes; it is saved with its `batch_id`, body bytes, `seq` numbers, `Idempotency-Key` and `expireAt` before it is sent, and a saved batch holding a signal past 24 hours, or one its entry's switch does not allow, is rebuilt without it under a new `batch_id` and key.

**Receipts and retries.** A receipt completes the batch: the saved batch is deleted (its signals left the queue when it was built), its answers' hashes are written, a log joins `acceptedLogs` once every signal made from it is accepted (not while another of its signals waits in the queue, and never once one is dropped by a receipt or a `400`, which puts the log in the record's `droppedLogs`, the latest 300; a signal standing for more than 50 logs, as a run of setting changes can, carries only its newest 50, so the rest count as dropped), a signal it names in `dropped_events` is never sent again (except a current answer dropped as `too_old` or `out_of_order`, resent once with a new `event_id`, as `restored`, or as `cleared` when it was cleared), `dropped_fields` above 0 is logged, and an answer it names `screened` is remembered by its text's hash so it is never put in `unsaved_answers`. A receipt whose `safety` block is not `null` and whose level is not `unknown` has the block's `level`, `source` and `crisis_resources` (a missing one as `null`, any other key left out) recorded in the class doc's `attentionReceipts/{batch_id}` with the upload's `request_id`, the session and the time, kept for 90 days (`FL_SAFETY_RECEIPT_TTL_MS`, by the collection's `expireAt` TTL policy), and a `critical` level is also logged as an error; a receipt without a safety block, or with level `unknown`, leaves no record of its own. No answer, a timeout, `408`, `425`, a `5xx`, a success with no receipt, or a `409` `DEVELOPER_REQUEST_IN_PROGRESS`, `REQUEST_IN_PROGRESS` or `DEVELOPER_MEMORY_CONFLICT` keeps the batch, same bytes and key, for the next upload, with a warning naming the answer's status and code, or the error when none came; a `429` does the same and skips uploads until its `Retry-After`. `409 REQUEST_FAILED` and `422 IDEMPOTENCY_KEY_REUSED` give the batch a new key, at most five times, then count as a refusal, each with a warning naming the answer's status and code. A `400` naming one signal drops it and sends the rest under a new `batch_id` with the same `seq` numbers; one naming none drops the batch. `409 DEVELOPER_ERASE_IN_PROGRESS` drops everything waiting for the student. Any other `4xx` keeps what waits and skips uploads for 5 minutes (`FL_UPLOAD_REFUSED_MS`), checked when the next upload would run, trimming the queue to 1,000 signals, the oldest non-answer signals first. A tutor request never depends on an upload.

**Before a tutor request.** Every ForeverLearning tutor request (typed, interactive or event) in a session whose `contentRelease` is in `FL_ATTENTION_RELEASES` (`ap-learn-attention-v1`, `ap-learn-task-reference-v1`, `ap-learn-round-two-v1` and `ap-learn-setting-changes-v1`), with either switch on, first makes the drain's one upload and waits up to 3 seconds (`FL_ATTENTION_WAIT_MS`) for its receipt; the upload is skipped when the drain has already uploaded, the last upload was less than 5 seconds ago, a `429`'s `Retry-After` has not passed, or uploads are refused, and a saved request's resend makes none. A record past the 27-day limit while `current` has its saved answers read again first. Each changed answer no receipt covers yet then goes in `context.unsaved_answers`, `{question_id, text, saved_before_ms}` or `{question_id, cleared: true, saved_before_ms}`: each question's newest save, newest first, at most 20 items and 16,384 bytes, `saved_before_ms` at most one day, and never an answer cut for its signal or one a receipt named `screened`; an empty list is left out. A session on any other release never gets the list, since ForeverLearning refuses it there. The rest, and a batch whose receipt did not come in time, waits for the next upload. `prompt` is the student's typed text and nothing else.

**Not built.** Attention's export and erase calls and `DELETE /v1/sessions/{id}` (they need key scopes of their own); any response to an upload's safety level beyond recording it; and a browser-side queue, upload endpoint or timed pacing, hold or backoff, which matter less when the functions make every upload.

### Error codes

A failed turn sets `status: "error"`, `error` and `errorCode` on the parent; a conversation that settles to `idle` has them deleted. A drain that commits no unit, settles no quiet turn and accepts no recovery control (a late trigger for a doc an earlier drain already took, or a control the provider rejects) leaves an existing error in place; any committed unit, a forwarded `log` or `answer` included, settles the conversation `idle` and deletes them. The Activity Player shows the code and never branches on it, so a new code is an addition.

| Code | When |
|---|---|
| `ACTIVITY_FETCH_FAILED` | the activity URL is invalid, not https or not allowlisted (or, on a learner `user` or `interactive` doc, empty), the doc's `activityId` differs from its per-page path, or the fetch or parse fails |
| `PAGE_NOT_FOUND` | the unit's page is not a visible page of its activity |
| `PAGE_NOT_ENABLED` | a `user` or `interactive` doc's page is not in the entry's `pageIds` |
| `PROVIDER_ERROR` | the provider call failed (for ForeverLearning, only before its request was saved as pending; see Delivery and recovery) |
| `PROVIDER_UNAVAILABLE` | a `user` or `interactive` doc's entry names a provider with no implementation in this deploy |
| `CONTEXT_INVALID` | ForeverLearning: the context packet built for the turn fails `ap.context_packet.v1` |
| `CATALOG_MISMATCH` | ForeverLearning: the session's catalog has no place for the turn's activity, page or task, or a staging page is not in the staging ID map or its hash differs from the catalog's |
| `TEXT_REQUIRED` | OpenAI: an `interactive` doc with no text; written only on its `assistant` reply, never on the parent |
| `INTERNAL_ERROR` | anything else |

A ForeverLearning failure that holds the conversation is recorded as the parent's `delivery` instead, with ForeverLearning's own error code or one of these: `RESPONSE_INVALID` (a complete reply that is not JSON or fails `ap.response.v1`, `failed`), `SESSION_CLOSED` (the conversation's session for the activity closed before the turn, `closed`), `DELIVERY_UNCONFIRMED` (no complete reply arrived, or a sent turn failed afterwards, `unknown`; or the saved request is missing or damaged, `blocked`), `SESSION_BUSY` (the class doc's lease could not be had in time and no chat was sent: `retryable`, or `unknown` for a retry resending its saved request), `HTTP_<status>` (a refusal with no code: `retryable` for a 402, otherwise `unknown`) and `REQUEST_PENDING` (the turn is in flight).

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
| `eventTurns` | optional boolean, off when absent: whether a completed run starts an event turn (see Event turns); never returned by `matchAssistant` |
| `uploadInteractiveLogs` | optional boolean, off when absent: whether signals from forwarded logs and opened pages are uploaded to Attention (a new session's `activity_opened` goes with either switch; see Attention); never returned by `matchAssistant` |
| `uploadInteractiveState` | optional boolean, off when absent: whether saved answers are uploaded to Attention; returned by `matchAssistant` |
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

A 1st-gen HTTPS callable in the default region, `us-central1`, that refuses unauthenticated calls. It takes `{resourceUrl}` and returns `{provider, intro, view, studentCanChooseView, forwardLogsWhileClosed, uploadInteractiveState, pageIds?}` for the enabled entry whose sequence or activities include the URL, or `null`. `uploadInteractiveState` is always a boolean (`false` when the entry leaves it out); `eventTurns` and `uploadInteractiveLogs` stay backend-only. It never throws for a URL it cannot match.

### Deploying the chat tutor

The functions declare the `FL_API_KEY` and `FL_MEMORY_KEY` secrets, so set both in a project before its first deploy of them, production included (the CLI prompts for each value):

```
firebase functions:secrets:set FL_API_KEY --project report-service-dev
firebase functions:secrets:set FL_API_KEY --project report-service-pro
firebase functions:secrets:set FL_MEMORY_KEY --project report-service-dev
firebase functions:secrets:set FL_MEMORY_KEY --project report-service-pro
```

Deploy the rules and indexes before the functions, and never with `--force`: `report-service-dev` has composite indexes the file does not list, and `--force` would delete them. The indexes deploy also carries the TTL policies on `expireAt` for the `attentionQueue`, `attentionBatches`, `attentionReceipts` and `sessionCatalogs` collection groups (their `fieldOverrides` in `../firestore.indexes.json`), so it goes before the first functions deploy that queues Attention signals.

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
