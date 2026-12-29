# Filter Learner Mode Accounts Out of Reports

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-219
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

A teacher can switch into Learner Mode and work through an assignment as a student, and that work currently lands in research reports beside real students' work. This story lets a researcher choose, per report, whether those teacher learner accounts are left out, with leaving them out as the default, and applies the choice to the CSVs, including the student counts in the summary reports, and to what the researcher dashboard reads.

## Project Owner Overview

Researchers sometimes want a teacher's own Learner Mode work (teacher PD courses where the teachers are the learners) and sometimes do not (a teacher trying an assignment before giving it to a class). REPORT-210 marked every learner row with a `student_user_type` column so a researcher could tell the two apart, but nothing is filtered: every report still carries the teacher learner rows and the researcher has to remove them by hand. This story adds a control so the researcher decides when the report is made, and leaves teacher learners out unless the researcher asks for them.

The control lives where the researcher already sets a report's other options. When teacher learners are left out they are absent from every file the report produces and from the data the researcher dashboard's packages pull through report-service. When they are included they appear in every file and export of that report run; the dashboard always gets the default.

## Background

**Learner Mode accounts.** On the portal (RIGSE-378), a teacher can switch into learner mode, which signs them in to a second user with its own student record, marked by `portal_students.is_teacher_preview_student` and linked from `portal_teachers.teacher_preview_student_id`. That user is not a secondary account of the teacher's (`primary_account_id` is unset), so `primary_user_id` does not tie it back to the teacher. REPORT-210 (PR #450, merge `8ce9c94b`) added `student_user_type` to every report and export with a row per learner: `teacher_learner` for that student record and `student` for everyone else. It is computed in one place, `LearnerBaseQuery.student_user_type_sql/0`, over the `pstu` join to `portal_students`. REPORT-210's README section says "Nothing is filtered out: a consumer keeps or drops those rows on this column". This story adds the filter.

**One learner query feeds every learner-level output.** `ReportServer.Reports.LearnerBaseQuery.build/4` is the filtered, user-scoped learner query over the portal's `report_learners`. Everything that turns a report run into learner rows goes through it:

- `Athena.LearnerData.fetch/3`, which the Athena reports use to build and upload the learners file their SQL joins (`Student Actions`, `Student Actions with Metadata`, `Student Answers`, `Assignment Usage by Student`). The log reports join log rows to that file on `run_remote_endpoint`, so a learner left out of it has no log rows either.
- The two portal student reports, `Student ID Mapping` and `Student Metadata`, which project their columns onto it and are recomputed on every download.
- `Api.V1.EndpointSet.fetch_learners/3`, which re-derives a run's learners from its stored `report_filter` for the run-keyed exports: `GET /api/v1/reports/:id/answers` and `/history` (bulk export), `/clue/documents`, `/clue/history`, `/clue/content` (CLUE export) and `POST /reports/:id/attachments`. It does this for every report except the two geography reports (`derives_learner_data: false`), so a Teacher Status or Resource Metrics run has bulk exports too.
- `LearnerData.count/2`, the learner count behind the partition-limit warning on the form.
- `RecentLogs.Access.learners/2`, the learners of `GET /api/v1/classes/:class_id/recent-logs`, which builds a `%ReportFilter{class: [class_id]}` with no report run behind it.

**Run options live on `ReportFilter`.** A run's options (`hide_names`, `exclude_internal`, `remove_open_response_urls`) are booleans on `%ReportFilter{}`, stored with the run as JSON through `Types.EctoReportFilter`, set by form checkboxes (`ReportFilter.from_form/2`), accepted by the API (`FilterParams.parse/1`, which treats an absent key as `false`), emitted by `GET /api/v1/reports/:id` (`ReportJSON.report_filter_json/1`), copied by duplication, and listed on the run page (`CustomComponents`, "Exclude CC users", "Hide Names"). `exclude_internal` is applied inside `LearnerBaseQuery.apply_filters/3`, the same place this filter belongs. A stored run is loaded with `struct!(ReportFilter, data)`, so a key the stored JSON lacks takes the struct's default.

**The researcher dashboard** (`~/projects/researcher-dashboard`) has two halves and neither downloads report data itself. Its browser app shows what packages wrote and reads learner activity documents straight from Firestore. Its runner runs analysis packages (`~/projects/cc-data-studies`), and each package pulls its own data through `cc-data` (`~/projects/cc-data-cli`):

- Runs it creates with `reports create --report-filter {"class":[id]}` (plus `app` for a CLUE log run), and runs it adopts: a package lists the researcher's runs and reuses any whose filter is exactly that class with no dates, including runs created by hand on the report form and runs created before this story. The slugs used are `student-id-mapping`, `student-actions`, `student-actions-with-metadata` and `student-answers`.
- The run-keyed exports above (`get answers`, `get clue-*`).
- `get recent-logs <class_id>`, the class-keyed `recent-logs` route, which has no run and no options. Its rows reach the wildfire and CLUE packages' log counts and events unfiltered.

`cc-data` sends `report_filter` through as given, so a new key reaches report-server without a cc-data change. No dashboard or package code reads `student_user_type` today.

## Requirements

### The choice

- A report run records whether teacher learners (learners whose `student_user_type` is `teacher_learner`) are included. The default is to leave them out: a run whose filter does not say to include them leaves them out. That includes every run made before this release: its portal downloads and run-keyed exports leave teacher learners out from the release on, while its Athena CSV, already computed, keeps whatever it had.
- The report form offers the choice as a checkbox, unchecked by default, labeled so that checking it includes Learner Mode accounts, on the six reports with a row per learner (Student Actions, Student Actions with Metadata, Student Answers, Assignment Usage by Student, Student ID Mapping and Student Metadata) and the five that count students (Summary Metrics by Assignment, Detailed Metrics by Assignment, Teacher Status, Detailed Metrics by School and Summary Metrics by Subject Area). The checkbox has a visible label tied to it, as the form's other checkboxes do, so it is reachable by keyboard and named for a screen reader.
- When a run includes teacher learners, its run page and its row in the run lists (the form's Previous Runs, My Runs, All Runs) say so, as they do for the other options that are on. A run that leaves them out says nothing, like an option that is off.
- `GET /api/v1/reports/:id` and the run list emit the choice in `report_filter`, and `POST /api/v1/reports` accepts it in `report_filter`. An absent key means leave them out; a value that is not a boolean is a 400, as for the other options. Duplicating a run (form or API) keeps the choice.

### Where it applies

- When teacher learners are left out, no teacher learner appears in, and no teacher learner's data contributes to:
  - the CSV of Student Actions, Student Actions with Metadata, Student Answers, Assignment Usage by Student, Student ID Mapping and Student Metadata;
  - the run-keyed exports: bulk answers and history, the three CLUE export routes, and attachment URLs;
  - the learner count behind the form's partition warning;
  - the CSV of the five reports that count students: no teacher learner is counted as a student (started, or in the class), none of their runs is counted or sets a first or last run date, and a teacher, class, school or assignment row that only a teacher learner's activity would put in the report (for example, inside a date range) is not there.
- The run-keyed exports of a Teacher Actions run follow the same stored choice: left out unless the run's filter, sent through the API, includes them.
- When teacher learners are included, every one of those outputs carries them exactly as it does today, with `student_user_type` = `teacher_learner` on their rows.
- `GET /api/v1/classes/:class_id/recent-logs` leaves teacher learners out by default.
- A filter whose learners are all teacher learners, with teacher learners left out, behaves as a filter that selects no learners does today (the Athena reports' "No learners were found" error, an empty portal report, an empty export).
- `student_user_type` stays in every report's columns whichever way the choice is set.
- Leaving teacher learners out is not a filter of its own: a run, download or count that is refused today for naming no filter ("Cannot run query with no filters", or the API's "a filter must name at least one dimension, date or application") is still refused.

### Docs

- `server/README.md`'s "Teacher learner accounts" section says teacher learners are left out unless a run includes them, in place of "Nothing is filtered out", and the recent-logs section says how that route treats them.
- The same README section says what rolling back past this release requires (removing the new key from stored filters first) and gives the statement that does it.

### Tests and staging check

- Each behavior above has a test named for the mutation it catches (for example, deleting the exclusion clause, inverting the default, or dropping the key from the API parse or JSON), run against the `:portal_db` fixture where the behavior is the rows a query returns. The fixture already has a teacher learner (student 73, learner 903) beside ordinary students.
- A staging check, with Doug's go, on a class that has both a student and a teacher learner: a Student ID Mapping run, a Student Answers run and a Teacher Status run each way, a bulk answers export from each Student Answers run, and a recent-logs read, confirming teacher learners are absent by default and present when included.

## Technical Notes

- Every learner-level output shares `LearnerBaseQuery.apply_filters/3`, so the exclusion is one `WHERE` clause there on the existing `pstu` join (`pstu.is_teacher_preview_student = 0`, or the negation of the `CASE` REPORT-210 added), and every path above inherits it. REPORT-210's `student_user_types/0` and `student_user_type_sql/0` are the definitions to build on; nothing re-derives Learner Mode.
- `ReportQuery.update_query/2` refuses a query whose join and where lists are both empty, which is how an unfiltered admin query is refused. A clause added to `where` on every query would make every query pass that check, so the exclusion has to be added without counting toward it. `FilterValidation.check_constrains_anything/1`, the API's guard for an Athena create, already treats the other options as modifiers and needs the same for this one.
- `RecentLogs.Access.learners/2` builds a bare `%ReportFilter{class: [class_id]}`, so it gets whatever the struct's default is, which is the "left out" default with no change to that file.
- `Types.EctoReportFilter.load/1` uses `struct!/2`, which raises on a key the struct does not define. A run created after this release carries the new key, so after a rollback to a release without it every page or API call that loads such a run raises (confirmed with a throwaway load of a filter carrying an extra key: `KeyError`). Rolling back therefore needs those runs' key removed first, or the release has to make loading tolerate an unknown key before the key is ever written; the release notes say which.
- Teacher Actions carries no learner rows (it is teacher log events), so its CSV is unchanged; its bulk exports derive learners like any other run's and so follow the choice.
- The five reports that count students build their own portal SQL, not `LearnerBaseQuery`, so the base-query clause does not reach them. Each joins class membership (`portal_student_clazzes psc`), then learners, students, users and runs off it, all as left joins; the exclusion goes on the `psc` join condition, so every join after it drops teacher learners and a class with no other students still has its row. A condition on the later `portal_students` join would drop teacher learners from the student count only: their runs hang off `portal_learners`, so run counts, run dates and date-filtered rows would still carry them (seen on a scratch database: a class whose only student is a teacher learner, with a date range, kept a row reading 0 students and 1 run). Teacher Status also counts a class's members in a subquery, which takes the same condition. A teacher learner adds to these counts only after it joins the class and runs the assignment: the portal creates it with no class (`Portal::Teacher#create_teacher_preview_student_user!`).
- Repos: report-service carries this story. `cc-data` passes the new key through unchanged. The researcher dashboard and its packages need no change: they pull report output through report-service and so get the default.

### Verified before planning

A throwaway patch (since reverted) added `include_teacher_learners: false` to `ReportFilter` and `pstu.is_teacher_preview_student = 0` to the base query's own `where` in `LearnerBaseQuery.build/4`, then ran against the `:portal_db` fixture:

- Student ID Mapping and Student Metadata for classes 601 and 602 return learners 901, 902 and 904 when left out, and 901 to 904 when included; `LearnerData.count/2` gives 3 and 4.
- `LearnerData.fetch/3` for a filter selecting only student 73 (the teacher learner) gives `:error` (the "No learners were found" path) when left out, and `{:ok, []}` with `allow_empty: true`, which is what the run-keyed exports and recent logs use.
- An admin's empty filter is still refused with "Cannot run query with no filters": `ReportQuery.update_query/2` checks only the join and where lists it is given, not the base query's, so a clause on the base query does not count as a filter.
- The column exists on the fixture as `tinyint(1) NOT NULL DEFAULT 0`, as on the portal (REPORT-210's migration), so `= 0` needs no NULL handling.
- The full suite then had 12 failures, every one a test that expects learner 903 under a default filter: `LearnerBaseQueryTest`'s SQL strings, `RecentLogs.AccessTest`, `LearnerScopingDbTest` (3), `CohortFilterDbTest`, `StudentIdMappingReportDbTest` (2), `StudentMetadataReportDbTest` (3) and `LearnerDataPortalTest`. Each has to say which way it wants teacher learners rather than lose its coverage of them.

## Out of Scope

- Changing how `student_user_type` is computed, or its values.
- Adult learners (RIGSE-406) and the `(LM)` name tag (AP-159).
- The legacy `query-creator` Lambda, whose learner rows come from the portal's learners API rather than report-server.
- The usage-data monthly archive (REPORT-220), which publishes raw tables and documents its own exclusion of teacher preview students.
- The researcher dashboard app's own counts and re-run triggers, which read Firestore activity documents rather than report output, and any dashboard-side control for including teacher learners.
- Recomputing results already downloaded: a CSV or dataset a researcher or package already holds stays as it was.

## Open Questions

### RESOLVED: Where does the control live?
**Context**: Jira says "from the report generation page or other convenient location". The report form already holds every per-run option, and every learner-level output reads the run's stored filter, so the form is the one place that reaches all of them.
**Options considered**:
- A) A checkbox on the report form, beside "Exclude Concord Consortium user accounts", shown on every report whose runs derive learner data.
- B) A per-researcher preference, set once and applied to every run they make.
- C) Both: the preference sets the form's default, the checkbox decides per run.

**Decision**: A. Jira names the report generation page first, and the form is where every other per-run option already lives. A preference (B, C) is a new kind of stored user setting that nothing in the story asks for.

### RESOLVED: Is the choice saved with each report run?
**Context**: The run-keyed exports (bulk answers and history, CLUE, attachments) re-derive a run's learners from its stored filter long after the run was made, and portal reports are recomputed on every download. If the choice is not stored with the run, those later reads cannot know it and can disagree with the CSV the run produced.
**Options considered**:
- A) Stored in the run's `report_filter`, like `hide_names` and `exclude_internal`, so every later read of the run applies the same choice.
- B) Not stored; each download decides.

**Decision**: A. B cannot meet the requirement that the run-keyed exports follow the choice: `EndpointSet.fetch_learners/3` re-derives a run's learners from its stored filter on every request (checked against the fixture: a stored student-answers run for class 602 gives learners 903 and 904), and a portal report is recomputed on every download, so anything not stored is lost by the next request.

### RESOLVED: How do runs made before this release behave?
**Context**: Their stored filters have no key, and their Athena CSVs already include teacher learners. Portal reports, bulk and CLUE exports and attachments are recomputed from the stored filter on every request, and dashboard packages keep adopting old runs. Treating a missing key as "left out" changes what those later reads return for an old run; treating it as "included" keeps them as they were but gives a missing key two meanings.
**Options considered**:
- A) A missing key means left out, for old runs as for new: simple and matches the default, but an old run's exports stop matching its CSV.
- B) Old runs keep including teacher learners (stored filters are backfilled with the include value, or load treats a missing key as included) while new runs default to left out.
- C) As B, and the run page marks such runs.

**Decision**: A (Doug, 2026-12-22): a missing key means left out, with no backfill. Teacher learner accounts exist only since portal v2.32.0 (its flag was added 2026-11-17; production and staging run v2.33.0), so the runs whose recomputed outputs change are the few weeks of runs since then that cover a class where a teacher used Learner Mode. A researcher who wants teacher learners in one of them duplicates it with the box checked.

### RESOLVED: How does a researcher include teacher learners in the researcher dashboard?
**Context**: Jira: "When the Learner Mode data is turned on the data does appear in all data locations." Dashboard packages create runs with `{"class": [id]}` and read the class-keyed recent-logs route, neither of which carries a researcher's choice, so with no further change the dashboard always leaves teacher learners out. Packages do adopt a hand-made run with the same class filter, and today's adoption check compares only `filters`, the class list and dates, so it would adopt such a run whichever way it was set.
**Options considered**:
- A) report-service only: the dashboard always leaves teacher learners out, and a researcher who wants them uses report runs directly. Document the limit.
- B) A dashboard-side setting passed to packages, which pass it to `reports create` and a new recent-logs parameter (changes in researcher-dashboard, cc-data-studies, cc-data-cli and report-service).
- C) A per-class or per-researcher setting stored in report-server that the recent-logs route and new runs both read (report-service only, but a new kind of stored setting).

**Decision**: A (Doug, 2026-12-23): this story is about what the reports output. The dashboard's packages get report output through report-service, so they get the default (left out) with no dashboard-side control. A researcher who wants teacher learners checks the box on a report run. Nothing in researcher-dashboard, cc-data-studies or cc-data-cli changes.

### RESOLVED: Do the dashboard app's own activity counts leave teacher learners out?
**Context**: The dashboard app counts "Active students" and "Students who saved work", and triggers package re-runs, from Firestore activity documents it reads directly, not through report-service. Leaving teacher learners out there means the app has to know which users are teacher learners, which today only the portal knows.
**Options considered**:
- A) Out of scope for this story: "researcher dashboard" here means the data packages pull through report-service; a follow-up story covers the app's counts.
- B) In scope: the app leaves teacher learners out of its counts and re-run triggers (a researcher-dashboard change, plus a way for it to learn which users are teacher learners).

**Decision**: A (Doug, 2026-12-23): out of scope. The app's counts come from Firestore activity documents, not from report output.

### RESOLVED: Do the aggregate reports' student counts follow the choice?
**Context**: Summary and Detailed Metrics by Assignment, Teacher Status, Detailed Metrics by School and Summary Metrics by Subject Area count students with `count(distinct coalesce(stu.primary_account_id, stu.id))`. The portal links a teacher to its learner account through `portal_teachers.teacher_preview_student_id` and leaves the learner user's `primary_account_id` unset (`Portal::Teacher#create_teacher_preview_student_user!`), so each teacher learner who started an assignment is counted as one more student. These reports have no learner rows, so the Jira criteria ("LM accounts are not included" in the CSV) do not clearly reach them.
**Options considered**:
- A) Unchanged: the choice covers reports with learner rows and the per-learner exports.
- B) Their student counts follow the choice too, and the checkbox shows on those five reports as well.

**Decision**: B (Doug, 2026-12-23), with the condition on the class-membership join rather than the student join, so run counts, run dates and date-filtered rows follow the choice as well as student counts (see Technical Notes). These counts are report output, and under A one default Teacher Status run would count a teacher learner in its CSV while its answers export, which goes through `LearnerBaseQuery`, left it out.

### RESOLVED: Judgment call: the stored key says "include", not "exclude"
**Options considered**:
- A) `include_teacher_learners`, default `false`.
- B) `exclude_teacher_learners`, default `true`, like an "Exclude ..." checkbox that starts checked.

**Decision**: A. An absent key then means the default everywhere it can be absent: an unchecked box, an API body that omits it, `cc-data` and the dashboard packages that do not know it, and the bare `%ReportFilter{}` recent-logs builds. Option B needs every one of those to remember to set `true`, and a form checkbox that starts checked needs initial form state the form does not have today.

### RESOLVED: Judgment call: an explicitly chosen teacher learner is still left out unless included
**Options considered**:
- A) The choice applies after every other filter, so a teacher learner picked in the Student filter is left out unless the run includes teacher learners.
- B) Picking a student by name overrides the choice for that student.

**Decision**: A. One rule, applied in one place, and B would make the stored choice not describe the run. The Student filter's options are unchanged.

### RESOLVED: Low confidence: recent-logs leaving teacher learners out by default is a contract change for its callers
**Context**: The route's rows today include teacher learners; after this story they do not, with no request change. Its only callers are `cc-data` (`get recent-logs`) and the dashboard packages that use it (wildfire-simulation-use, clue-dataflow-systematicity); none reads `student_user_type`, and the Jira criteria want the dashboard filtered.
**Options considered**:
- A) Default left out, with no parameter, unless the dashboard question picks a design that needs one.
- B) Default left out, plus an `include_teacher_learners=true` query parameter now.

**Decision**: A. A parameter nobody sends is an untested contract, and with no dashboard-side control (resolved above) nothing would send it.

## Cross-Reference (stage 8)

Every requirement maps to a step in the implementation spec. Four gaps were found and settled without needing a decision:

- The run-keyed exports were tested only through `LearnerData`. Resolved by implementing: the first step adds an `EndpointSet` test against the fixture (a throwaway run of it returned learners 903 and 904 for a stored class-602 run).
- The plan showed the run-page line in the run lists too, which no requirement said. Resolved by updating the requirement above: the component that lists a run's options renders in both.
- The rollback statement was only in Technical Notes. Resolved by adding it to the Docs requirements, where the plan already writes it.
- A portal report whose filter matches only teacher learners has no test of its own. Left as is: it is the same base-query clause the Student ID Mapping and `LearnerData` tests already catch being dropped, and an empty portal report is existing behavior.

## Self-Review

Roles: Senior Engineer, Education Researcher, QA Engineer, Security Engineer, Operator, WCAG Accessibility Expert. Each finding below was checked against the code before it was written down; the ones that did not hold are not recorded.

### Education Researcher

#### RESOLVED: The checkbox on aggregate and teacher reports would not change their CSV
The draft showed the checkbox on every report whose runs derive learner data, which includes Teacher Actions, Teacher Status and the two Metrics by Assignment reports. None of their CSVs has learner rows (`teacher_actions_report.ex` reads teacher log events; the others count with their own portal SQL), so the box would do nothing visible there. Fixed: the box shows only where it changes the CSV: the six reports with a row per learner and, once the aggregate question resolved B, the five that count students. Teacher Actions' run-keyed exports follow the stored value, which the API can set.

#### RESOLVED: A CSV does not say whether teacher learners were left out
Nothing in a CSV records the choice, and with the default silent on the run page, a researcher comparing two runs could not tell them apart. Fixed: the run page states it when teacher learners were included (narrowed by the second review pass below).

### Operator

#### RESOLVED: A rollback cannot load runs that carry the new key
`EctoReportFilter.load/1` builds the struct with `struct!/2`; a throwaway load of a stored filter with an extra key raised `KeyError`. Fixed in Technical Notes: the rollback cost is stated, and the release either makes loading tolerant first or documents the cleanup.

### WCAG Accessibility Expert

#### RESOLVED: The new checkbox's labeling was unstated
Fixed: the requirement says the box has a visible label tied to it, as `exclude_internal` and `hide_names` do (`<label for=...>` in `form.html.heex`).

### QA Engineer

No finding survived. The fixture already holds a teacher learner beside students (student 73, learner 903), and a throwaway query against it showed the exclusion clause removes exactly learner 903 from Student ID Mapping, `LearnerData` and the learner count, so the requirements are testable as written.

### Security Engineer

No finding survived. Including teacher learners widens nothing a caller can already see: the rows pass the same project scoping, and `HideNames.enforce/2` still hides the teacher's name on a teacher learner row for anyone not allowed names.

### Second review pass (Education Researcher, scope reviewer)

#### RESOLVED: The run-page line says "Left out" on Athena runs whose CSV included teacher learners
A run made before the release has no stored key and loads as left out (`struct!/2` fills the default), so its run page and run-list rows will say "Left out". For a portal report that is true, since it is recomputed. An Athena run's CSV is fixed once its query succeeds (`athena_query_id`, `athena_result_url` on `ReportRun`), so a pre-release Student Actions, Student Answers or Assignment Usage by Student CSV still holds teacher learners while its page says they were left out. That contradicts this line's own purpose ("a researcher holding the CSV ... can tell which it is"). The line itself is an addition from the first review, not a Jira criterion.
**Options considered**:
- A) Keep the line as specified and add one README sentence: an Athena run made before the release says "Left out" but its CSV was computed with teacher learners in; duplicate it to get a CSV that matches. Affected runs are those since portal v2.32.0 (2026-11-17) on a class where a teacher used Learner Mode.
- B) Show the line only when the stored filter carries the key, so pre-release runs say nothing. Loading cannot tell "absent" from `false` with a `false` struct default, so this needs a `nil` default or a change to `EctoReportFilter.load/1`, which revisits the settled `default false` decision.
- C) Show the line only when teacher learners were included, as the other options' lines do ("True" only when set). Never wrong, and drops the per-row line from every run list, but a default run is silent, which the first review rejected.

**Decision**: C (Doug, 2026-12-23). The other options (`exclude_internal`, `hide_names`, `remove_open_response_urls`) each show a row only when on (`custom_components.ex`), so this matches them, is never wrong for an old run, and keeps the default decision as it is.
