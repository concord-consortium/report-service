# Implementation Plan: Filter Learner Mode Accounts Out of Reports

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-219
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

This plan implements the requirements' decisions: the control is a form checkbox, the choice is stored on the run, and runs made before the release read as left out with no backfill. The dashboard gets the default with no dashboard-side control, and the five reports that count students follow the choice too. Everything is in report-service's `server/`; no other repo changes under these answers.

## Implementation Plan

### Leave teacher learners out of the learner query unless a filter includes them

**Summary**: Adds `include_teacher_learners` to `%ReportFilter{}` and the exclusion clause to the one learner query, so every learner-level output (both families of student reports, the run-keyed exports, the learner count and recent logs) follows it at once. The existing tests that relied on learner 903 under a default filter are made to say which way they want it. This step changes behavior on its own: from here every run and every recent-logs read leaves teacher learners out, and nothing can yet include them except a test or the console.

**Files affected**:
- `server/lib/report_server/reports/report_filter.ex`: the field.
- `server/lib/report_server/reports/learner_base_query.ex`: the clause, and the `student_user_type` doc.
- `server/test/report_server/reports/learner_base_query_test.exs`: pinned SQL, plus the clause tests.
- `server/test/report_server/reports/portal/student_id_mapping_report_db_test.exs`, `student_metadata_report_db_test.exs`, `athena/learner_data_portal_test.exs`, `learner_scoping_db_test.exs`, `cohort_filter_db_test.exs`, `recent_logs/access_test.exs`: the 12 tests that expect learner 903 (see the requirements' "Verified before planning").
- `server/test/report_server_web/api/v1/endpoint_set_db_test.exs`: new, the run-keyed exports against the fixture.
- `server/README.md`: "Teacher learner accounts" and "Recent logs for a class".

**Estimated diff size**: ~240 lines, most of it tests.

`report_filter.ex`, the struct:

```elixir
  defstruct filters: [], cohort: nil, school: nil, teacher: nil, assignment: nil, class: nil, student: nil,
    permission_form: nil, country: nil, state: nil, subject_area: nil, start_date: nil, end_date: nil,
    hide_names: false, exclude_internal: false, app: nil, remove_open_response_urls: false,
    include_teacher_learners: false
```

`learner_base_query.ex`: the clause goes on the base `%ReportQuery{}` that `build/4` makes, not through `apply_filters/3`. `ReportQuery.update_query/2` refuses only when the join and where lists *it is given* are both empty, so a clause already on the base query leaves the "Cannot run query with no filters" guard exactly as it is (checked with a throwaway patch: an admin's empty filter is still refused).

```elixir
    query = %ReportQuery{
      cols: cols,
      from: @from,
      join: [@join ++ List.wrap(AllowedProjects.admin_class_join(allowed)) ++ List.wrap(AllowedProjects.whole_class_join(allowed))],
      where: teacher_learner_where(report_filter),
      group_by: Keyword.get(opts, :group_by, ""),
      order_by: Keyword.get(opts, :order_by, [])
    }
```

```elixir
  # on the base query rather than through `update_query/2`, so it never counts as the filter a
  # query must have
  defp teacher_learner_where(%ReportFilter{include_teacher_learners: true}), do: []
  defp teacher_learner_where(%ReportFilter{}), do: ["pstu.is_teacher_preview_student = 0"]
```

The `pstu` join is already in `@join` (REPORT-210), and the column is `NOT NULL DEFAULT 0` on the portal and the fixture, so `= 0` needs no NULL case. The `student_user_type_sql/0` doc's last sentence ("A researcher filters on it to keep or drop a teacher's own trial runs") becomes: "Teacher learners are left out unless the filter sets `include_teacher_learners`; this column tells them apart when they are in."

Matching on `true` rather than truthiness keeps a stored `nil` (a filter written by hand) on the default.

Tests, each named for the mutation it catches:

- `learner_base_query_test.exs`: the six pinned SQL strings gain `(pstu.is_teacher_preview_student = 0) AND ` as the first `WHERE` clause, which is where `get_sql/1` puts a base-query clause (seen in a throwaway build: `WHERE (pstu.is_teacher_preview_student = 0) AND (rl.class_id IN (600)) AND (1 = 0)`). Regenerate them and read the diff: only that clause may change. This catches any change to the clause's text.
- `learner_base_query_test.exs`, new: "an included filter's SQL has no teacher learner clause". Builds `class only` with `include_teacher_learners: true` and asserts the SQL does not contain `is_teacher_preview_student = 0` while the default's does. Catches the clause being added unconditionally.
- `learner_base_query_test.exs`, existing: "a filter with nothing to constrain it is rejected rather than run unscoped" already asserts `LearnerBaseQuery.build(%ReportFilter{}, super_admin, cols)` is `{:error, "Cannot run query with no filters"}`, so it catches the clause being moved into `apply_filters/3`'s `where` with no new test.
- `student_id_mapping_report_db_test.exs`: "student_user_type marks a teacher's learner mode account and no one else" runs with `include_teacher_learners: true` and keeps its exact map (903 included). "a project researcher sees a strict subset of the project admin's learners" tests scoping, so its two calls also include teacher learners and keep `[901, 903, 904]` (the file's `learner_ids/1` helper gains a filter argument). New: "teacher learners are left out by default", asserting the default run's learners are exactly `[901, 902, 904]`. The pair catches an inverted default and a clause that drops everyone or no one.
- `student_metadata_report_db_test.exs`: new, "teacher learners are left out by default and present when included", over `[601, 602]`, asserting `[901, 902, 904]` and `[901, 902, 903, 904]`. Catches Student Metadata not going through the base query's where (it projects its own columns, so it is the report most likely to be broken by a refactor).
- `learner_data_portal_test.exs`: "each learner carries its student_user_type into the upload" sets `include_teacher_learners: true` and keeps `%{903 => "teacher_learner", 904 => "student"}`. New: "a filter selecting only a teacher learner finds no learners unless it includes them": `%ReportFilter{filters: [:student], student: [73]}` gives `:error`-tagged `no_learners_error()` by default and `{:ok, [group]}` with one learner 903 when included; `allow_empty: true` gives `{:ok, []}` by default. Catches the Athena reports and run-keyed exports diverging from the portal reports.
- `learner_data_portal_test.exs`, new: "the learner count follows the choice": `LearnerData.count/2` over `[601, 602]` is 3 by default and 4 included. Catches the form's partition estimate counting teacher learners.
- `test/report_server_web/api/v1/endpoint_set_db_test.exs`, new and tagged `:portal_db`: "a stored run's run-keyed exports leave teacher learners out unless the run includes them". Calls `EndpointSet.fetch_learners/2` with an admin and a `%ReportRun{report_slug: "student-answers", report_filter: %ReportFilter{filters: [:class], class: [602]}}`, asserting learner `[904]`, then with `include_teacher_learners: true`, asserting `[903, 904]` in either order. Catches the exports deriving learners with a filter of their own instead of the run's stored one.
- `recent_logs/access_test.exs`: "a class with a teacher's learner mode account reads it as teacher_learner, which the SQL accepts" no longer has a teacher learner to read through `Access.learners/2`; it keeps the SQL half by building its learner list from `LearnerData.fetch(%ReportFilter{class: [602], include_teacher_learners: true}, admin())`, and a new test "a class's recent-logs learners leave teacher learners out" asserts `Access.learners(admin(), 602)` gives only learner 904. Catches recent logs being given its own filter that includes them.
- `learner_scoping_db_test.exs` (3) and `cohort_filter_db_test.exs` (1): these test project scoping and cohorts, not this filter. Their filters gain `include_teacher_learners: true` so their expected learner sets, which include 903, keep covering the teacher learner's scoping. (Changing the expectations instead would silently stop testing that a teacher learner is scoped like any student.)
- `student_metadata_report_db_test.exs` (3): "a teacher with no school and an id with no teacher row keep their positions" reads learner 903's teacher columns because of where it sits in the fixture, not because it is a teacher learner, and "the two reports emit the same learners and join 1:1 on learner_id" expects 4 rows; both gain `include_teacher_learners: true`. "the row count the web UI computes matches the rows the report emits" runs both ways (3 and 4), since the count and the rows must agree under either setting.

`server/README.md`, "Teacher learner accounts": replace "Nothing is filtered out: a consumer keeps or drops those rows on this column." with "Every report and export leaves those rows out unless its run includes them: the report form's Learner Mode checkbox, or `include_teacher_learners: true` in an API run's `report_filter`. `student_user_type` stays in the columns either way." Add a paragraph:

> **Rolling back past this release.** A run created from this release on stores `include_teacher_learners` in its `report_filter`, and an earlier release cannot load a filter with a key it does not know (`EctoReportFilter.load/1` builds the struct with `struct!/2`, which raises). Before rolling back, remove the key:
>
> ```
> UPDATE report_runs SET report_filter = JSON_REMOVE(report_filter, '$.include_teacher_learners')
> WHERE JSON_CONTAINS_PATH(report_filter, 'one', '$.include_teacher_learners');
> ```

(That statement was run against MySQL 8.0 on a scratch table, including a NULL filter and rows with the key `true`, `false` and absent.) "Recent logs for a class": the last sentence gains ", so teacher learners are left out".

---

### Offer the choice on the form, the run page and the API

**Summary**: Lets a researcher include teacher learners: the form checkbox on the six learner-row reports (the next step adds it to the five that count students), the run page line, and the API key in and out. Separate from the step above because it is the UI and contract surface, reviewable on its own, and the step above is complete without it.

**Files affected**:
- `server/lib/report_server/reports/tree.ex`: `enable_include_teacher_learners: true` in the `form_options` of the six reports.
- `server/lib/report_server/reports/filter_validation.ex`: `offers_include_teacher_learners?/1`.
- `server/lib/report_server/reports/report_filter.ex`: `from_form/2`.
- `server/lib/report_server_web/live/report_live/form.ex` and `form.html.heex`: the checkbox.
- `server/lib/report_server_web/components/custom_components.ex`: the run page line when included.
- `server/lib/report_server_web/api/v1/filter_params.ex`, `report_json.ex`: the key.
- `server/lib/report_server_web/api/v1/filter_options_controller.ex`: the moduledoc's list of emitted keys that narrow nothing gains `include_teacher_learners` (the Student options are unchanged).
- Tests: `report_form_live_test.exs`, `custom_components_test.exs`, `filter_params_test.exs`, `report_controller_test.exs`, `report_create_test.exs`, `report_filter_test.exs`, and the two `form_options` assertions in `student_id_mapping_report_test.exs` and `student_metadata_report_test.exs`.

**Estimated diff size**: ~200 lines.

`tree.ex`: Student Actions, Student Actions with Metadata, Student Answers, Student ID Mapping and Student Metadata add `enable_include_teacher_learners: true` to their `form_options`; Assignment Usage by Student does too. Student ID Mapping has no `form_options` today and gains `form_options: [enable_include_teacher_learners: true]`.

`filter_validation.ex`, beside `offers_remove_open_response_urls?/1`, for the form:

```elixir
  @doc "Whether the Learner Mode choice changes the report's CSV, so its form offers it."
  def offers_include_teacher_learners?(%Report{form_options: form_options}),
    do: Keyword.get(form_options, :enable_include_teacher_learners, false)
```

No refusal goes with it, unlike `remove_open_response_urls`: the requirements let an API run of any report set the key, because the run-keyed exports of a Teacher Actions run derive learners too.

`report_filter.ex`, `from_form/2`, after `remove_open_response_urls`:

```elixir
    |> Map.put(:include_teacher_learners, form.params["include_teacher_learners"] == "true")
```

`form.ex`, `get_form_options/2`: `enable_include_teacher_learners: FilterValidation.offers_include_teacher_learners?(report)`.

`form.html.heex`, after the hide names block, inside the `filter1` block like the other run options:

```heex
      <div :if={@form_options.enable_include_teacher_learners}>
        <div class="flex gap-2 items-center">
          <.input type="checkbox" id="include_teacher_learners" field={@form["include_teacher_learners"]} />
          <label for="include_teacher_learners">Include Learner Mode (teacher learner) accounts</label>
        </div>
      </div>
```

`custom_components.ex`, `report_filter_values/1`, after the Remove Open Response Links row and in its shape:

```heex
      <div class="table-row" :if={@report_filter.include_teacher_learners}>
        <div class="table-cell capitalize font-bold">Include Learner Mode Accounts</div>
        <div class="table-cell pl-3">True</div>
      </div>
```

Like the other option rows it shows only when on, and on any report, since an API run of any report can set the key. A run made before the release has no key, so it shows nothing, which stays true even for an old Athena CSV computed with teacher learners in. The component renders on the run page (`report_run_live/show.html.heex`) and in every row of the runs tables (`CustomComponents.report_runs/1`), so the row shows in both.

`filter_params.ex`, `base/1`: `{:ok, include_teacher_learners} <- boolean(filter, "include_teacher_learners")` and the field in the struct literal. The moduledoc needs no change: an absent key is `false` like the other booleans. `report_json.ex`, `report_filter_json/1`: `include_teacher_learners: !!report_filter.include_teacher_learners`.

`FilterValidation.check_constrains_anything/1` needs no change: it counts dimensions, dates and applications only, so the new boolean is already a modifier there. Its doc lists the modifiers by name and gains this one.

Tests:

- `report_form_live_test.exs`, a describe block modeled on the remove-open-response one: "renders unchecked with its label on student id mapping" (catches the box defaulting on or losing its label); "does not render on teacher actions" (catches it showing on a report whose CSV it cannot change); "checking it stores the option on the run" and "leaving it alone stores the option off" (catch a broken `from_form/2` line in either direction).
- `custom_components_test.exs`: "report_filter_values shows Include Learner Mode Accounts when the run includes them" and "... says nothing about Learner Mode accounts for a default run" (catch the row missing or shown unconditionally). The existing nil-filter test gains `refute html =~ "Learner Mode"`.
- `filter_params_test.exs`: "include_teacher_learners is carried and defaults to false" and the non-boolean case in the existing malformed-values test (`include_teacher_learners must be true or false`). Catch the key not being parsed and a truthy string slipping through.
- `report_controller_test.exs`: `@filter_keys` gains `include_teacher_learners`; the two exact-key-set assertions then catch the key missing from the JSON.
- `report_create_test.exs`, beside the `remove_open_response_urls` create test: "a created run keeps include_teacher_learners and its duplicate keeps it too", posting `true` and reading it back from the create and from `POST /reports/:id/duplicate`, in the JSON and the stored run. Catches the create path or the duplicate dropping it.
- `student_id_mapping_report_test.exs` and `student_metadata_report_test.exs` pin each report's `form_options`; they gain the new flag.
- `tree_test.exs`, new: "the Learner Mode checkbox is offered on exactly the reports whose CSV it changes", the sorted set of slugs whose `form_options` carry the flag. Catches the flag missing from, or added to, any one report; the next step adds its five reports to the set.
- `test/report_server/report_filter_test.exs`, beside "reads the remove open response links checkbox" in its `from_form/2` block: `"true"` reads as `true`, and `"false"` and an absent key as `false`. In its `EctoReportFilter.load/1` block: "a run stored before include_teacher_learners existed loads with teacher learners left out", which catches the struct default changing and the pre-release runs with it.

---

### Apply the choice to the reports that count students

**Summary**: The five reports that count students (Summary and Detailed Metrics by Assignment, Teacher Status, Detailed Metrics by School, Summary Metrics by Subject Area) build their own portal SQL, so the base-query clause does not reach them. This step puts the same choice on their class-membership join and shows the checkbox on them. It comes after the form step because it adds to that step's `form_options` flag.

**Files affected**:
- `server/lib/report_server/reports/report_utils.ex`: the join condition.
- `server/lib/report_server/reports/portal/resource_metrics_summary_report.ex`, `resource_metrics_details_report.ex`, `teacher_status_report.ex`, `detailed_metrics_by_school_report.ex`, `summary_metrics_by_subject_area_report.ex` (two query bodies): the `psc` join, and Teacher Status's class-members subquery.
- `server/lib/report_server/reports/tree.ex`: `enable_include_teacher_learners: true` on the five.
- `server/test/support/portal_fixture.sql`: run times, offering dates, and a class for these reports.
- Tests: `teacher_status_report_test.exs`, `detailed_metrics_by_school_report_test.exs`, `summary_metrics_by_subject_area_report_test.exs`, new `resource_metrics_summary_report_test.exs` and `resource_metrics_details_report_test.exs` (neither report has a SQL test today), a new `aggregate_teacher_learners_db_test.exs`, `report_form_live_test.exs`.
- `server/README.md`: one sentence.

**Estimated diff size**: ~200 lines, most of it tests and fixture.

`report_utils.ex`:

```elixir
  @doc """
  The condition a report adds to its `portal_student_clazzes psc` join, so that every join built on
  the class membership (learners, students, runs) leaves teacher learners out unless the filter
  includes them. On the join, not in `WHERE`, so a class keeps its row when no other student is in it.
  """
  def teacher_learner_clazz_condition(true), do: ""
  def teacher_learner_clazz_condition(_include_teacher_learners),
    do: " and exists (select 1 from portal_students tl where tl.id = psc.student_id and tl.is_teacher_preview_student = 0)"

  def teacher_learner_student_condition(true, _table), do: ""
  def teacher_learner_student_condition(_include_teacher_learners, table), do: " and #{table}.is_teacher_preview_student = 0"
```

The helpers take the boolean, not the struct: `ReportFilter` imports `ReportUtils` at compile time, so a `%ReportFilter{}` pattern in `ReportUtils` deadlocks the compiler (seen in a throwaway build).

Each report's join becomes, for example, `"left join portal_student_clazzes psc on (psc.clazz_id = pc.id#{ReportUtils.teacher_learner_clazz_condition(report_filter.include_teacher_learners)})"` (`po_class.id` in the school and subject-area reports). `get_query/2` already has the filter in hand in all five. Teacher Status's `students_in_class_subquery` gains `teacher_learner_student_condition(report_filter.include_teacher_learners, "pst2")` at the end of its `where`.

The condition goes on `psc` rather than the later `portal_students pst` join because the runs hang off `portal_learners`: on `pst` it would drop teacher learners from the student counts only, leaving their runs in `number_of_runs`, `first_run` and `last_run`, and keeping a row alive inside a date range with 0 students and N runs. A throwaway build of this step against the `:portal_db` fixture (below) gave, for Teacher Status by default, 1 student in class, 1 started, 1 run and the ordinary student's dates; included, 2, 2, 3 and the wider dates; with a start date after the ordinary student's run, no row by default. Summary Metrics by Assignment, Detailed Metrics by School and Summary Metrics by Subject Area each counted 1 student by default and 2 included. Both join placements were also run against a scratch MySQL 8 database with Teacher Status's joins (a class with a student and a teacher learner, a class with only a teacher learner, and an empty class). On `psc`, by default the first class read 1 student and 1 run, the second read like the empty class (0 and 0), and with a start date after the real student's run no row was left; with the condition absent the counts were 2 students and 3 runs, and 1 student and 1 run.

`tree.ex`: none of the five has `form_options` today; each gains `form_options: [enable_include_teacher_learners: true]`, so the checkbox from the step above appears on them with no other change.

`portal_fixture.sql`, appended at the end so no existing insert changes: `ALTER TABLE portal_offerings ADD COLUMN created_at DATETIME NULL` and `ALTER TABLE portal_runs ADD COLUMN start_time DATETIME NULL`, then teacher 38 (user 138) with class 606, offering 706 of activity 801 (`created_at` 2026-03-01), ordinary student 81 (user 111) and teacher learner student 82 (user 112, `is_teacher_preview_student` 1), learners 910 and 911, and runs 10 (910, 2026-04-10), 11 and 12 (911, 2026-04-12 and 2026-04-14). Teacher 38 has no school: a school for it changes the existing country-option test in `report_filter_query_db_test.exs`, since activity 801 is tagged Science. With these rows and the first step's clause, the only suite failures are the 12 tests the first step lists. Teacher Status and Summary Metrics by Assignment need no other fixture change; the school, subject-area and Details reports would need `portal_grade_levels`, `portal_grades`, `portal_schools.city` and `portal_countries.two_letter`, and Details is refused outright by the fixture MySQL's `ONLY_FULL_GROUP_BY` mode, so those three are covered by their SQL tests only.

Tests, each named for the mutation it catches:

- Each of the five reports' SQL tests: new, "leaves teacher learners out of the class membership by default and keeps them when included", asserting the default SQL contains `tl.is_teacher_preview_student = 0` inside the `portal_student_clazzes psc` join and the included SQL does not. Catches the condition missing from any one report (each file builds its own joins). Summary Metrics by Subject Area asserts it for both query bodies. Teacher Status also asserts `pst2.is_teacher_preview_student = 0` by default. The existing tests assert SQL fragments, not whole statements, so none of them changes.
- `aggregate_teacher_learners_db_test.exs`, new and tagged `:portal_db`, with `%ReportFilter{filters: [:teacher], teacher: [38]}` (these reports have no class filter):
  - "Teacher Status counts no teacher learner by default": `num_students_in_class` 1, `num_students_started` 1, `number_of_runs` the ordinary student's, `first_run` and `last_run` the ordinary student's dates. With `include_teacher_learners: true`: 2, 2, both students' runs and the wider dates. Catches the condition on `pst` instead of `psc` (run counts and dates would keep the teacher learner) and a missing subquery condition.
  - "a date range holding only a teacher learner's runs gives no row by default": `start_date` 2026-04-11, after the ordinary student's run; included, one row with 1 started and 2 runs. Catches the same misplacement through the date filters.
  - "Summary Metrics by Assignment counts no teacher learner by default": `number_of_students` 1, and 2 included. Catches the condition on Teacher Status alone.
- `report_form_live_test.exs`: "renders on teacher status" beside the existing unchecked-render test. Catches the five reports missing from `tree.ex`.
- `tree_test.exs`: the Learner Mode set from the step above gains the five slugs, so dropping the flag from any one of them fails it.

`server/README.md`, "Teacher learner accounts": after the new sentence from the first step, "The reports that count students (Teacher Status and the Metrics reports) leave them out of every count, run total and run date the same way."

---

### Staging check

Not a commit. After deploying to staging, with Doug's go for each step that runs a report:

1. On the staging portal, pick or make a class with at least one student and one teacher who has worked an assignment in Learner Mode.
2. Run Student ID Mapping on that class with the checkbox off, then on. The CSVs have the teacher learner row only in the second, with `student_user_type` `teacher_learner`; only the second run's page shows "Include Learner Mode Accounts: True".
3. Run Student Answers on the same class both ways and read both CSVs the same way.
4. Run Teacher Status on the same class both ways: by default students started, students in class and runs exclude the teacher learner; included, they count it.
5. `cc-data get answers <run>` on each Student Answers run: the teacher learner's answers appear only for the included run.
6. `cc-data get recent-logs <class_id>`: no row has `student_user_type` `teacher_learner`.
7. If a run of that class made before the deploy exists, downloading its Student ID Mapping again leaves the teacher learner out and its run page says nothing about Learner Mode accounts.

## Open Questions

### RESOLVED: Judgment call: the clause lives on the base query, not in `apply_filters/3`
**Options considered**:
- A) On the base `%ReportQuery{}` built in `build/4`.
- B) In `apply_filters/3`'s `where`, beside `exclude_internal`, with a separate check that the filter names something.

**Decision**: A. `update_query/2`'s no-filters guard checks only what it is handed, so A keeps that guard with no new code, and the throwaway patch confirmed it; B would need the guard rebuilt.

### RESOLVED: Judgment call: the API accepts the key on every report rather than refusing it where the form hides it
**Options considered**:
- A) Accept everywhere.
- B) Refuse `true` on reports that do not offer the checkbox, like `remove_open_response_urls`.

**Decision**: A. The requirements make a Teacher Actions run's run-keyed exports follow the stored choice, and B would leave no way to include teacher learners in them.

### RESOLVED: Judgment call: a rollback is handled by a cleanup statement, not by making `load/1` tolerant
**Options considered**:
- A) Document the `JSON_REMOVE` statement to run before rolling back.
- B) Make `EctoReportFilter.load/1` drop unknown keys.

**Decision**: A. B only protects a rollback *to* a release that already has it, so it cannot help with the rollback past this one, and it would change what loading does for every future key, which nothing here asks for.

## Self-Review

Roles: commit reviewer, test writer, operator, senior engineer, security engineer. Each finding was checked by building the first step for real as throwaway code (since reverted) against the `:portal_db` fixture; claims that held are not recorded.

### Test writer

#### RESOLVED: The pinned SQL change was described in the wrong place
The plan said the six pinned strings gain `AND (pstu...)`; a throwaway build showed `get_sql/1` puts the base-query clause first, `WHERE (pstu.is_teacher_preview_student = 0) AND ...`. Fixed in the step's test list.

#### RESOLVED: Student Metadata's three affected tests needed individual treatment
The plan grouped them under "same treatment unless about row counts". Reading them: one uses learner 903 only as a fixture row with three teachers, one expects four rows, one compares a count to rows. Fixed: each is named with its treatment.

### Senior engineer

#### RESOLVED: The run-page line also appears in every runs table
`report_filter_values/1` is rendered in `report_runs/1` as well as on the run page. Fixed: the plan says so.

### Commit reviewer

No finding survived. The first step compiles and passes on its own once its listed tests are updated (the throwaway build of it ran the base query, `LearnerData.fetch/3` and `Access.learners/2` as the plan describes: a filter selecting only learner 903 gives "No learners were found matching the filters you selected." by default and `[903]` when included, and class 602's recent-logs learners are `[904]`). The second step only adds surfaces over the first step's field.

### Implementation review of the aggregate-reports step

Run after the aggregate question resolved B, by building the step as throwaway code (since reverted) against the `:portal_db` fixture and running the full suite.

#### RESOLVED: The helper as first written did not compile
It matched `%ReportFilter{}` inside `ReportUtils`, which `ReportFilter` imports at compile time, and the build deadlocked. Fixed: the helpers take the boolean.

#### RESOLVED: The fixture plan did not fit the reports
These reports have no class filter, the planned rows needed a column-list rewrite of existing inserts, a school for the new teacher broke an existing country-option test, and three of the five reports need tables the fixture lacks (one is refused by `ONLY_FULL_GROUP_BY`). Fixed: the rows are appended with `ALTER`s, the DB tests filter by teacher and cover Teacher Status and Summary Metrics by Assignment, and the rest rely on SQL tests.

#### RESOLVED: The tests named files and pinned strings that do not exist
Neither Resource Metrics report has a SQL test file, and the school and subject-area tests assert fragments, not whole statements. Fixed: two new SQL test files, and no existing assertion changes.

### Security engineer

No finding survived. The new boolean is parsed with the same strict `boolean/2` as the other options, and it is spliced into SQL only as one of two constant strings.

### Second review pass (senior engineer, test writer, scope reviewer)

Checked by rebuilding the first step and the Teacher Status and Summary Metrics by Assignment parts of the aggregate step as throwaway code against the `:portal_db` fixture, plus the full suite.

#### RESOLVED: One of the 12 failing tests had no treatment
`StudentIdMappingReportDbTest`'s "a project researcher sees a strict subset of the project admin's learners" fails under the clause (it expects `[901, 903, 904]` for the project admin) but the plan named only the file's other failure. Fixed: it includes teacher learners, since it tests scoping.

#### RESOLVED: A moduledoc that lists the filter's keys was not in the plan
`FilterOptionsController`'s moduledoc names every key `GET /api/v1/reports/:id` emits that narrows nothing there; the new key is one of them. Fixed: added to the form and API step.

#### RESOLVED: Small inaccuracies in the plan
The five aggregate reports have no `form_options` today, and the "1579 tests" count was not measured on the head commit. Fixed in place.
