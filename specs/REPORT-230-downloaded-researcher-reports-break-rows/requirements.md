# Keep Each Downloaded Report Row on One Line

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-230
**Repo**: https://github.com/concord-consortium/report-service
**Implementation Spec**: [implementation.md](implementation.md)
**Status**: **In Development**

## Overview

Researchers download answers and log reports from the report server as CSV files, and Excel starts a new row at every line break inside a cell, even a quoted one. The Athena SQL that builds those files, and the post-processing step that rewrites some of them, will turn each run of line breaks, with the whitespace around it, into one space, so every record opens in Excel as one row.

## Project Owner Overview

A researcher who opens a downloaded report in Excel today can see one student's record spill across several rows whenever a cell holds multi-line text: a prompt, a multiple-choice option, an answer typed on several lines, or a logged value. Google Sheets reads the same file correctly, so the file is valid CSV, but Excel is what most researchers use, and repairing the file by hand is slow and error-prone.

After this change, line breaks inside a cell become a single space, the same rule the teacher dashboard's CSV adopted in CLASSDASH-129. Post-processed reports get the same rule, so a merged-user answer that today lists each account's value on its own line within the cell lists them separated by spaces instead, and likewise for glossary definitions. Only report runs made after the change are affected; an existing run is regenerated with "Duplicate". Typed open-response answers keep their current form (their line breaks already appear as the two characters `\n` and do not split rows); decoding them is a separate decision.

## Background

Researchers get Athena's result CSV as-is: the website, the API and cc-data all hand out a presigned S3 link to the file Athena wrote. So the fix belongs in the generated SQL (Jira's AI instructions). Two builders produce that SQL:

- `ReportServer.Reports.Athena.SharedQueries` (`server/lib/report_server/reports/athena/shared_queries.ex`) builds the answers and usage reports. `generate_resource_sql/4` emits two header rows (Prompt and Correct answer) above the data rows, and `get_columns_for_question/6` builds each question's columns.
- `ReportServer.Reports.ReportQuery.get_log_cols/1` (`server/lib/report_server/reports/report_query.ex`) lists the log columns for the student-actions reports (via `get_athena_query/3`) and the teacher-actions report.

A run with post-processing steps is different: `ReportServer.PostProcessing.Job` reads Athena's CSV and writes a new one with `CSV.encode/1` (`post_processing/job.ex`), which keeps line breaks inside cells. Copied cells inherit the SQL fix, but two steps add line breaks on purpose: `merge_to_primary_user` joins differing per-account values as `"id: value"` lines with `"\n"`, in every `res_N_*` column, and `glossary_data` joins one definition line per word with `"\n"`. `transcribe_audio` writes the speech service's transcript and error text unchanged. Post-processing exists only for the answers ("details") report (`has_audio`, `transcribe_audio`, `glossary_data`, `merge_to_primary_user`) and the two student-actions reports (`clue_link_to_work`, `link_to_history`, which add URLs) (`job_server.ex` `get_steps/1`). No step parses the text the rule flattens: columns are found by header name, and merging compares values only for equality.

The teacher dashboard fixed the same problem in CLASSDASH-129 (portal-report PR #527, `d597f91`, `js/util/csv.ts` `joinLines`): a cell is split at each line break with the whitespace after it, the whitespace before each break is trimmed, blank lines are dropped, and the rest is joined with single spaces. The effect: each run of line breaks with its surrounding whitespace becomes one space, a break at the start or end of a cell disappears, and a cell with no break is unchanged.

### Which columns carry raw line breaks

Each family the AI instructions list, checked against the code:

| Family | Column(s) | Source of the line break |
|---|---|---|
| Image question and CLUE text tile text | `res_N_<q>_text` for `image_question` and `clue_text_tile` | `json_extract_scalar(answer, '$.text')` decodes the JSON string, so an encoded `\n` comes out as a real line break. |
| Prompt and Correct answer header rows | every question column's `header` (`activities_N.questions['<q>'].prompt`) and the multiple-choice `second_header` (`...correctAnswer`) | `ResourceData.denormalize_question/2` builds the prompt with `Floki.text/1`, which keeps the newlines in the authored HTML, and builds `correctAnswer` from raw choice content. |
| Multiple-choice choice text | `res_N_<q>_choice` | `array_join` over raw authored `choices[...].content`. |
| Log `event_value` | `event_value` from `get_log_cols/1` | The log ingester stores `String(rawData.event_value)` in a `string` column (`cloud-formation/log-ingester.json`), with no encoding, while `parameters` and `extras` go through `JSON.stringify`. The Activity Player logs the text it reads aloud as `event_value` (`read_aloud`, `activity-player/src/components/app.tsx`), so multi-line authored text reaches it. Two production log datasets held locally (14,806 and 1,918 rows) have no raw break in any log column, so these rows are uncommon. |
| Answers stored before April 2021 | `res_N_<q>_text` for `open_response` | `functions/src/auto-importer.ts` has JSON-encoded every answer since `dd423b71` (2021-04-21); before that an open-response answer was written as the raw string. The other answer columns hold objects or interactive-state JSON, which never contains a raw line break. |

Typed open-response answers written since April 2021 are stored JSON-encoded, so their text reaches the CSV as `"line one\nline two"` with a literal backslash and `n`. Wrapping the open-response text column leaves those bytes unchanged (no raw break to match) while fixing the pre-2021 ones, which is what "leave them as they are" requires.

## Requirements

### The rule

- Define the rule once: one pair of patterns, from which both an SQL expression (for Athena) and an Elixir function (for post-processing) are built. Both must give the CLASSDASH-129 results:
  - each run of line breaks (`\r`, `\n`, or `\r\n`), together with the whitespace before and after it, becomes one space;
  - a run at the start or end of the cell is removed rather than replaced by a space;
  - whitespace not next to a line break is kept, so a cell with no line break is unchanged;
  - NULL stays NULL, and an empty string stays empty.
- The expression must run in time linear in the cell's length. A cell holding a long run of spaces must not make the query slow (the CLASSDASH-129 suite tests 100,000 spaces).

### Where it applies

- The `_text` column of `image_question`, `clue_text_tile` and `open_response`.
- The `_choice` column of `multiple_choice`, applied to the whole cell after the choices are joined.
- Every non-null value in the Prompt and Correct answer header rows of the answers report: the question prompts and the multiple-choice `correctAnswer`.
- The `event_value` column produced by `get_log_cols/1`, in the student-actions, student-actions-with-metadata and teacher-actions reports, and in the class recent-logs JSON read, so the two reads that meet at `window_start` show each value in one form.

- Every cell of a post-processed CSV, header row included, as the job writes it: so the line breaks `merge_to_primary_user` and `glossary_data` add become single spaces (`266: 540 267: 541`), as do any in transcript or error text. A non-string cell is written as it is, and a cell already on one line is unchanged, so cells the SQL already flattened pass through.
- Applying the rule must not slow a large post-processed run noticeably: a cell with no line break skips the pattern match.

### What stays as it is

- The column names, column order and row order of every report.
- JSON columns (`_json`, `_answer`, `parameters`, `extras`) and URL columns. They hold JSON or URLs, which carry no raw line break.
- The open-response placeholder blanking: an unanswered or cleared open response still yields an empty cell.
- The JSON-encoded open-response text, byte for byte.

### Tests

- ExUnit tests on the query builders, each named for the mutation it catches:
  - the rule's results on the CLASSDASH-129 cases, run on the pattern read back out of the generated SQL (catches a pattern that differs from the rule, and an escaping mistake);
  - a long run of spaces before a line break, and a long run of line breaks between words, each finish quickly (catches a pattern that backtracks quadratically);
  - each listed column, header row and `event_value` is wrapped (catches a family left out);
  - JSON, URL and the other log columns are not wrapped (catches wrapping too much);
  - a JSON-encoded open-response answer is unchanged (catches breaking the "leave as it is" rule);
  - the Elixir function gives the same results as the SQL expression on every rule case (catches the two drifting apart);
  - a post-processing job with no steps writes a multi-line input cell on one line (catches the writer not applying the rule); the two `merge_to_primary_user` tests in `job_test.exs` expect space-separated merged values.

### Verification

- A staging run of an answers report and a student-actions report, opened in Excel, shows one row per record, and so does the answers run post-processed with `merge_to_primary_user` (needs a student with a merged second account who answered differently in each) and `glossary_data` (needs a glossary with two or more defined words). The run is Doug's go, not part of the automated work. The staging data needs a line break in each family: a multi-line prompt and multiple-choice option in an authored activity, a multi-line answer to an image question (or a CLUE text tile), and a `read_aloud` log event from reading a multi-line text block aloud in the Activity Player. Pre-2021 answers cannot be made on staging; their column shares the expression with the other `_text` columns and is covered by the tests.
- An existing run must be duplicated to pick up the change.

## Technical Notes

- Athena engine version 3 is built on Trino, whose regular-expression functions use Java pattern syntax. The pattern was run on a local Trino container (`trinodb/trino:latest`) and in Elixir's PCRE over the CLASSDASH-129 cases, with matching results in both.
- A plain `\s*[\r\n]\s*` pattern backtracks quadratically on a long run of spaces with no line break after it: Trino did not finish 100,000 spaces within 120 seconds, and PCRE took about 1.5 seconds for 20,000 and 10 seconds for 50,000. A negative lookbehind, `(?<!\s)`, which starts a match only at the beginning of a whitespace run, made both linear (the end of a value is matched with `\z`, as in `open_response_text/1`, since `$` also matches before a final line break): Trino finished 100,000 spaces in about 2 seconds including startup, and PCRE in 31 ms. The end-of-value alternative also needs a lookahead, `(?=\s*\z)`, so it is tried only where the rest of the value is whitespace: without it, a long run of line breaks between words backtracks over every break (100,000 took 84 seconds on Trino), and with it Trino took 1.1 seconds including startup. CLASSDASH-129 tests the same case.
- The expression as Elixir would emit it (patterns held in `~S` sigils, interpolated into single-quoted SQL literals) was run on Trino: it flattens a decoded `json_extract_scalar` value (`"a\n\nb"` becomes `a b`), leaves a JSON-encoded string unchanged, and passes NULL through. The patterns contain no single quote, so no SQL escaping is needed.
- Applied to the whole `_choice` cell, a choice whose content ends in a line break yields a space before the joining comma (`x , y`). That is the CLASSDASH-129 rule applied to the cell as the dashboard does, and still one line.
- `ReportUtils` is already aliased in both builder modules and holds the shared SQL-literal helpers, so the expression has an obvious single home there.
- The writer was tried as throwaway code: flattening every cell just before `CSV.encode/1` changed only the two `merge_to_primary_user` tests, and only by turning each in-cell `\n` into a space (and dropping the quotes such cells no longer need). A cell with no line break costs one substring check: one million cells took 0.8 seconds with that check, 6 seconds without it. `CSV.decode/1` already normalizes an in-cell `\r\n` to `\n`.
- Side effect of flattening before `merge_to_primary_user` compares values: two accounts whose answers differ only in line breaks now count as one value and are no longer listed per account.
- Existing tests that pin the exact SQL will change: the open-response value and pattern read-back in `shared_queries_test.exs`, and the select lists in `report_query_test.exs` and `recent_logs_test.exs`.

## Out of Scope

- Decoding JSON-encoded open-response text into plain text. It changes what existing users see and needs its own decision (Jira).
- Raw interactive-state JSON in unanswered cells, already fixed by REPORT-162 (Jira).
- Rewriting existing report runs. A run is regenerated with "Duplicate" (Jira).
- Choosing a different separator for merged per-account values or glossary definitions; they get the same single space as every other cell.
- Columns the Jira story does not list, such as learner names, class and school names, and teacher names.
- The legacy JavaScript query builder in `query-creator/`.

## Open Questions

### RESOLVED: Judgment call: flatten the header text once per activity, not in each header cell
**Context**: The prompt and correct answer could be wrapped in each header cell, or once per activity where the `activities_N` CTE reads `activity_structure`.
**Options considered**:
- A) Wrap each header cell where the Prompt and Correct answer rows are emitted.
- B) Flatten `prompt` and `correctAnswer` once per activity with `transform_values` in the CTE, and have the header cells read the flattened maps.

**Decision**: B. Athena caps a query at 262,144 bytes and each wrapper adds 112, and the Prompt row repeats a question's prompt in every one of its columns, so A cost three or four wrappers per question: a 240-question report grew 31% and went over the cap. B costs two per activity, and a test pins that the header rows add no wrapper per question.

### RESOLVED: Judgment call: fix in the SQL rather than in `ResourceData` for prompts and choices
**Context**: Prompts, choices and `correctAnswer` are built in Elixir (`ResourceData.denormalize_question/2`) before being uploaded as `activity_structure`, so they could be flattened there instead.
**Options considered**:
- A) Flatten them in the SQL, like the answer columns.
- B) Flatten them in `ResourceData` before upload.

**Decision**: A. Jira places the fix in the query builders, one rule in one place serves every family, and the uploaded structure keeps the authored text for anything else that reads it.

### RESOLVED: Judgment call: wrap the open-response text column for pre-2021 answers
**Context**: Jira says to leave the JSON-encoded open-response text as it is, but also lists pre-April-2021 answers, which in practice are open-response text.
**Options considered**:
- A) Wrap the open-response `_text` column; encoded answers contain no raw break, so they pass through unchanged.
- B) Leave the open-response column alone and accept that old runs still break rows.

**Decision**: A. It satisfies both Jira statements; a test pins that an encoded answer is unchanged.

### RESOLVED: Should the recent-logs API take the change too?
**Context**: `get_log_cols/1` has a third caller, `RecentLogs.sql/2`, behind the class recent-logs JSON route, where a line break does not split a row. Its rows meet a student-actions run at `window_start`.
**Options considered**:
- A) Apply it in `get_log_cols/1` for all callers, recent logs included.
- B) Apply it only to the downloaded log reports, with an opt-out for `RecentLogs.sql/2`.

**Decision**: A (Doug). The two reads join at `window_start`, so each value should have one form in both; the JSON route's consumers rely on nothing the change removes.

### RESOLVED: Do post-processed CSVs need the same treatment for the columns they add?
**Context**: The SQL fix cannot reach the post-processing writer, and `merge_to_primary_user` and `glossary_data` add in-cell line breaks on purpose, so those runs would still split rows in Excel.
**Options considered**:
- A) Out of scope; a follow-up story.
- B) Flatten every cell in the post-processing writer, in this story.
- C) Change only the two deliberate `"\n"` joins to an in-line separator.

**Decision**: B (Doug). Jira's expected result is one row per record for every downloaded report, and one place in the writer covers every step, present and future.

### RESOLVED: Low confidence: Athena's regex engine accepts the lookbehind
**Context**: The pattern was verified on a local Trino container, not on Athena. If Athena's engine refused `(?<!\s)`, every answers and log report would fail rather than merely keep its line breaks.
**Options considered**:
- A) Rely on Trino's Java-syntax engine as verified locally, and treat the staging run as the gate before production.
- B) Drop the lookbehind and accept quadratic time on long whitespace runs.

**Decision**: A. Athena engine version 3 is Trino, whose regex functions document Java pattern syntax, and Java syntax includes fixed-width lookbehind; the local Trino run exercised exactly the generated expression. The staging run Jira already requires is the gate: a refused pattern fails the run outright, which is impossible to miss, and nothing reaches production before it. Option B trades a visible, testable failure mode for a silent slow query on adversarial input.

## Self-Review

Roles: Senior Engineer, QA Engineer, Education Researcher, DevOps Engineer.

### Senior Engineer

#### RESOLVED: The log column's type and the JSON columns' encoding were asserted, not shown
The table claimed `event_value` carries raw breaks and `parameters`/`extras` do not, from sample data only. The log ingester (`cloud-formation/log-ingester.json`) stores `event_value` as `String(...)` in a `string` column and `JSON.stringify`s the other two, which also confirms `regexp_replace` gets a varchar. Fixed in place in the Background table.

### QA Engineer

#### RESOLVED: The staging check named no way to produce a multi-line log value
"Data that holds line breaks in each family" gave no recipe, and for logs none was obvious. The Activity Player's `read_aloud` event logs the text read aloud as `event_value`, so reading a multi-line text block aloud produces one. Fixed in place in Verification, with a recipe per family and the pre-2021 family left to the tests.
