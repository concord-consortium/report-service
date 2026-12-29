# Implementation Plan: Keep Each Downloaded Report Row on One Line

**Jira**: https://concord-consortium.atlassian.net/browse/REPORT-230
**Requirements Spec**: [requirements.md](requirements.md)
**Status**: **In Development**

## Implementation Plan

Four commits, each compiling and passing on its own: the shared expression, the answers report, the log columns, the post-processing writer. All paths are under `server/`. Run the tests with the dummy environment the suite needs:

```shell
SERVER_ACCESS_KEY_ID=test SERVER_SECRET_ACCESS_KEY=test REPORT_SERVICE_TOKEN=test HIDE_USERNAME_HASH_SALT=test mix test
```

### Add the single-line rule to ReportUtils

**Summary**: The CLASSDASH-129 rule as one pair of patterns, with the two functions built from them: one wraps a SQL expression so its value comes out on one line, the other applies the same rule to a string in Elixir. Plus the tests that pin the rule. Nothing calls them yet.

**Files affected**:
- `lib/report_server/reports/report_utils.ex`: `single_line_sql/1` and `single_line/1`
- `test/report_server/reports/report_utils_test.exs`: a `describe "single_line_sql/1 and single_line/1"` block

**Estimated diff size**: ~90 lines

```elixir
  # Runs of line breaks at the edges of a value (removed), then inner runs (one space). The lookarounds
  # start each match once per whitespace run, so a long run of spaces or line breaks stays linear.
  @line_break_at_edge ~S"^\s*[\r\n]\s*|(?<!\s)(?=\s*\z)\s*[\r\n]\s*\z"
  @line_break ~S"(?<!\s)\s*[\r\n]\s*"
  @line_break_at_edge_regex Regex.compile!(@line_break_at_edge)
  @line_break_regex Regex.compile!(@line_break)

  @doc """
  Wraps the Athena expression `expr` so its text comes out on one line: each run of line breaks,
  with the whitespace around it, becomes one space, and a run at the start or end is removed. Excel
  ends a CSV row at a line break even inside a quoted cell. This is the rule the teacher
  dashboard's CSV uses.
  """
  def single_line_sql(expr) do
    "regexp_replace(regexp_replace(#{expr}, '#{@line_break_at_edge}', ''), '#{@line_break}', ' ')"
  end

  @doc """
  Applies the `single_line_sql/1` rule to a string. Any other value is returned as it is.
  """
  def single_line(value) when is_binary(value) do
    if String.contains?(value, ["\n", "\r"]) do
      Regex.replace(@line_break_regex, Regex.replace(@line_break_at_edge_regex, value, ""), " ")
    else
      value
    end
  end

  def single_line(value), do: value
```

The `String.contains?/2` check skips both regex passes for the common cell with no line break, which matters for a large post-processed run (requirements, Technical Notes).

Tests. The SQL only renders here, so the helper reads both patterns back out of the emitted SQL and runs them with `Regex`, which is what catches a pattern or escaping mistake (the same approach as `blanked?/1` in `shared_queries_test.exs`). The helper also asserts that `single_line/1` gives the same answer, so every case checks both functions. PCRE and Trino gave the same results on these cases (requirements, Technical Notes).

```elixir
  describe "single_line_sql/1 and single_line/1" do
    ## Evaluates the emitted expression as Athena would: both patterns are read back out of
    ## the SQL and applied in order. single_line/1 must agree.
    defp single_line(text) do
      literal = "'((?:[^']|'')*)'"

      [_, at_edge, anywhere] =
        Regex.run(
          ~r/\Aregexp_replace\(regexp_replace\(x, #{literal}, ''\), #{literal}, ' '\)\z/,
          ReportUtils.single_line_sql("x")
        )

      compile = &(&1 |> String.replace("''", "'") |> Regex.compile!())
      result = Regex.replace(compile.(anywhere), Regex.replace(compile.(at_edge), text, ""), " ")

      assert ReportUtils.single_line(text) == result
      result
    end

    test "replaces each run of line breaks, with the spaces around it, by one space" do
      assert single_line("line 1\nline 2") == "line 1 line 2"
      assert single_line("line 1\r\nline 2") == "line 1 line 2"
      assert single_line("line 1\rline 2") == "line 1 line 2"
      assert single_line("1. mean  \n\n  2. median\n3. mode") == "1. mean 2. median 3. mode"
    end

    test "drops line breaks at the start and end of a value" do
      assert single_line("\n\n answer \n") == "answer"
      assert single_line("a \n b \n") == "a b"
      assert single_line("\r\n") == ""
      assert single_line("\rx\r") == "x"
    end

    test "leaves whitespace alone where there is no line break" do
      assert single_line("  two  spaces ") == "  two  spaces "
      assert single_line("  x\ny  ") == "  x y  "
    end

    test "leaves a JSON-encoded line break, which is two characters, unchanged" do
      encoded = Jason.encode!("line 1\nline 2")

      assert single_line(encoded) == encoded
    end

    test "stays fast on a long run of spaces with no line break after it" do
      ## A pattern without the lookbehind takes about 10 seconds here, and over two minutes on Trino at 100,000.
      text = "a" <> String.duplicate(" ", 50_000) <> "b\nc"

      {micros, result} = :timer.tc(fn -> single_line(text) end)

      assert result == "a" <> String.duplicate(" ", 50_000) <> "b c"
      assert micros < 1_000_000
    end

    test "stays fast on a long run of line breaks between words" do
      ## Without the lookahead the end alternative backtracks over every line break in the run.
      text = "a" <> String.duplicate("\n", 100_000) <> "b"

      {micros, result} = :timer.tc(fn -> single_line(text) end)

      assert result == "a b"
      assert micros < 1_000_000
    end

    test "single_line/1 returns a value that is not a string as it is" do
      assert ReportUtils.single_line(true) == true
      assert ReportUtils.single_line(nil) == nil
    end
  end
```

Mutations each test catches: dropping the `\r` from the anywhere pattern (first test); dropping the `\r` from the edge pattern, dropping the edge pattern, or replacing edges with a space (second); a pattern that eats whitespace with no line break, such as `\s+` (third); matching the backslash-n pair (fourth); removing the anywhere pattern's lookbehind (fifth); removing the edge pattern's lookbehind (fifth and sixth); dropping the lookahead (sixth); either function's patterns or replacements drifting from the other's (every test); dropping the catch-all clause, which a `has_audio` boolean cell would hit (seventh).

---

### Put the answers report's text, choice and header cells on one line

**Summary**: Wrap the four text column families and the two header rows of `generate_resource_sql/4` with `single_line_sql/1`, and pin each one in the tests.

**Files affected**:
- `lib/report_server/reports/athena/shared_queries.ex`
- `test/report_server/reports/athena/shared_queries_test.exs`

**Estimated diff size**: ~120 lines

Changes in `get_columns_for_question/6`:

- `clue_text_tile` `_text`: `value: ReportUtils.single_line_sql("json_extract_scalar(#{answer}, '$.text')")`
- `image_question` `_text`: the same.
- `open_response` `_text`: `value: ReportUtils.single_line_sql(open_response_text(answer))`. The comment above that branch gains one line saying the text is put on one line for answers stored unencoded, since an encoded answer has no raw line break to change.
- `multiple_choice` `_choice`: `value: ReportUtils.single_line_sql("array_join(transform(...), ', ')")`, wrapping the whole joined cell.

The prompts and correct answers are flattened once per activity rather than in each header cell, since every wrapper adds 112 bytes to a query Athena caps at 262,144 (`AthenaDb.check_query_size/1`), and the Prompt row repeats a question's prompt in each of its columns. The `activities_N` CTE in `generate_resource_sql/4` gains two maps, and the column maps read from them:

```elixir
          "activities_#{res_index} AS (SELECT *, cardinality(questions) AS num_questions, #{single_line_question_field("prompt")} AS prompts, #{single_line_question_field("correctAnswer")} AS correct_answers FROM \"report-service\".\"activity_structure\" WHERE structure_id = '#{ReportUtils.escape_single_quote(query_id)}')"
```

```elixir
  # Prompts and correct answers are authored text, so they can hold line breaks. They are flattened once per
  # activity rather than in each header cell, since every wrapper adds to a query whose size Athena caps.
  defp single_line_question_field(field) do
    "transform_values(questions, (k, v) -> #{ReportUtils.single_line_sql("v.#{field}")})"
  end
```

- `prompt_header` becomes `"#{activities_table}.prompts['#{question_id}']"`.
- The multiple-choice `second_header` becomes `"#{activities_table}.correct_answers['#{question_id}']"`.
- The header selects stay as they are, with `null` for a column with no header.

On a local Trino container, `transform_values` over a `map(varchar, row(prompt, correctAnswer, ...))` flattened both fields and kept a NULL correct answer NULL. For 3 activities of 80 mixed questions the SQL is 260,963 bytes, against 243,086 before this story and 319,043 with a wrapper in each header cell.

Existing tests that change:

- The pinned `header` values in the CLUE and open-response tests become `"activities_1.prompts['#{@key}']"`.
- `"by default emits the text and the single-question link"`: the expected `_text` value becomes `ReportUtils.single_line_sql("CASE WHEN regexp_like(...) THEN '' ELSE (#{answer}) END")`, built from the same literal it pins today.
- `blanked?/1`: its read-back regex drops the `\A` and `\z` anchors, so it finds the `CASE` inside the wrapper. The placeholder tests then run unchanged.
- The moduledoc gains a paragraph: text, choice and header cells are put on one line because Excel ends a row at a line break inside a quoted cell, and JSON and URL cells are left as they are.

New tests, in a `describe "line breaks in text cells"` block (`alias ReportServer.Reports.ReportUtils` added at the top):

```elixir
    test "the text column of each text question type is put on one line" do
      ## Catches a type whose text column is left out.
      for type <- ["clue_text_tile", "image_question", "open_response"] do
        text = columns(type) |> Enum.find(&String.ends_with?(&1.name, "_text"))

        assert String.starts_with?(text.value, "regexp_replace(regexp_replace("), "#{type} text is not on one line"
      end
    end

    test "the image question text is the decoded text, put on one line" do
      ## Catches wrapping the raw answer instead of the extracted text.
      text = columns("image_question") |> Enum.find(&String.ends_with?(&1.name, "_text"))

      assert text.value ==
               ReportUtils.single_line_sql("json_extract_scalar(learners_and_answers_1.kv1['#{@key}'], '$.text')")
    end

    test "JSON, answer and URL columns are left as they are" do
      ## Catches wrapping every column rather than the text ones.
      for type <- ["image_question", "clue_text_tile", "open_response", "iframe_interactive", "clue_question", "clue_tile", "unknown_type"],
          column <- columns(type),
          not String.ends_with?(column.name, "_text") do
        refute column.value =~ "regexp_replace(regexp_replace(", "#{type} #{column.name} was changed"
      end
    end
```

The multiple-choice and header-row tests need a resource with a multiple-choice question, through `generate_resource_sql/4`. `get_columns_for_question/6` reads choices by the string key `"choices"`, so the fixture uses that key with a correct choice, which also makes `answer_score` take its `IF(...)` branch:

```elixir
    @choice_question "qchoice1"

    defp choice_sql do
      denormalized = %{
        "choices" => %{@choice_question => %{"c1" => %{"content" => "yes", "correct" => true}}},
        questions: %{@choice_question => %{type: "multiple_choice", prompt: "p", required: false}},
        question_order: [@choice_question]
      }

      resource_data = [
        %{runnable_url: "https://activity-player.concord.org/branch/master?activity=1", query_id: "q1", resource: nil, denormalized: denormalized}
      ]

      {:ok, query} = SharedQueries.generate_resource_sql(:answers, %ReportFilter{}, resource_data, @auth_domain)
      query.raw_sql
    end

    test "the multiple choice cell is put on one line after its choices are joined" do
      ## Catches the choice column being left out.
      assert choice_sql() =~ ~r/regexp_replace\(regexp_replace\(array_join\(transform\(/
    end

    test "the prompt and correct answer header rows are put on one line" do
      ## Catches either header row reading the raw authored text, and a column with no header being wrapped.
      sql = choice_sql()

      assert sql =~ "transform_values(questions, (k, v) -> #{ReportUtils.single_line_sql("v.prompt")}) AS prompts"
      assert sql =~ "transform_values(questions, (k, v) -> #{ReportUtils.single_line_sql("v.correctAnswer")}) AS correct_answers"
      assert sql =~ "activities_1.prompts['#{@choice_question}'] AS res_1_#{@choice_question}_choice"
      assert sql =~ "activities_1.correct_answers['#{@choice_question}'] AS res_1_#{@choice_question}_choice"
      refute sql =~ "questions['#{@choice_question}']"
      assert sql =~ "null AS user_id"
      refute sql =~ "regexp_replace(regexp_replace(, "
    end

    test "the header rows add no wrapper per question" do
      ## Athena caps the query's size, so a wrapper in every header cell would shrink the largest report that runs.
      ids = for n <- 1..20, do: "qimage#{n}"

      denormalized = %{
        questions: Map.new(ids, &{&1, %{type: "image_question", prompt: "p", required: false}}),
        choices: %{},
        question_order: ids
      }

      resource_data = [
        %{runnable_url: "https://activity-player.concord.org/branch/master?activity=1", query_id: "q1", resource: nil, denormalized: denormalized}
      ]

      {:ok, query} = SharedQueries.generate_resource_sql(:answers, %ReportFilter{}, resource_data, @auth_domain)

      assert length(Regex.scan(~r/regexp_replace\(regexp_replace\(/, query.raw_sql)) == 2 + length(ids)
    end
```

---

### Put the log reports' event_value on one line

**Summary**: Wrap `event_value` in `ReportQuery.get_log_cols/1`, which serves the student-actions, student-actions-with-metadata and teacher-actions reports and the recent-logs read, and update the tests that pin the select list.

**Files affected**:
- `lib/report_server/reports/report_query.ex`
- `test/report_server/report_query_test.exs`
- `test/report_server/recent_logs_test.exs`

**Estimated diff size**: ~40 lines

```elixir
  def get_log_cols(opts \\ []) do
    hide_names = Keyword.get(opts, :hide_names, false)
    remove_username = Keyword.get(opts, :remove_username, false)

    ["id", "session", "username", "application", "activity", "event", "event_value", "time", "parameters", "extras", "run_remote_endpoint", "timestamp"]
      |> Enum.map(&(to_tuple("log", &1)))
      |> Enum.filter(&(!(is_username?(&1) && remove_username)))
      |> Enum.map(&(hash_username(&1, hide_names)))
      |> Enum.map(&single_line_event_value/1)
  end
```

```elixir
  # Logging clients send event_value as free text, so it can hold line breaks.
  defp single_line_event_value({table_and_col, col = "event_value"}), do: {ReportUtils.single_line_sql(table_and_col), col}
  defp single_line_event_value(tuple), do: tuple
```

Tests:

- `report_query_test.exs` `@select_and_join` and `recent_logs_test.exs` `@select`: `"log"."event_value" AS event_value` becomes the wrapped expression. Build it with `ReportUtils.single_line_sql(~s("log"."event_value"))` interpolated into the pinned string, so the expected SQL does not repeat the patterns.
- `report_query_test.exs` extends its alias to `{ReportFilter, ReportQuery, ReportUtils}`, and `recent_logs_test.exs` adds `alias ReportServer.Reports.ReportUtils`.
- New in `report_query_test.exs`:

```elixir
  describe "get_log_cols/1" do
    test "puts event_value on one line and leaves every other column as it is" do
      cols = ReportQuery.get_log_cols()

      assert {ReportUtils.single_line_sql(~s("log"."event_value")), "event_value"} in cols

      for {expr, name} <- cols, name != "event_value" do
        assert expr == ~s("log"."#{name}"), "#{name} was changed"
      end
    end
  end
```

`get_log_cols()` with no options leaves `username` unhashed, so every other column is exactly `"log"."<name>"` and the loop's assertion is exact. The test sits in the `async: false` module, which already sets the `:athena` env other cases read.

---

### Put every post-processed cell on one line

**Summary**: Apply `ReportUtils.single_line/1` to each cell as the post-processing job writes its CSV, so the line breaks `merge_to_primary_user` and `glossary_data` add, and any in transcript text, become spaces. Independent of the two SQL steps.

**Files affected**:
- `lib/report_server/post_processing/job.ex`: one stream stage in `process_rows/5`
- `test/report_server/post_processing/job_test.exs`: one new test, two expectations updated

**Estimated diff size**: ~20 lines, plus the two long expected strings

In `process_rows/5`, between the `Stream.transform/3` that runs the steps and `CSV.encode/1` (`ReportUtils` is already aliased):

```elixir
        end)
        |> Stream.map(fn row -> Enum.map(row, &ReportUtils.single_line/1) end)
        |> CSV.encode()
```

This covers the header row and every data row from every step, present and future, and the test puts a line break in a header cell as well as in data cells. Cells the SQL already flattened pass through unchanged, and so do non-string cells such as `has_audio`'s booleans.

Test in `job_test.exs`, under `describe "run/4"`:

```elixir
    test "writes every cell on one line" do
      input = "\"header\n1\",header2\r\n\"line 1\n\n  line 2\",\"value \r\n\"\r\nvalue3,value4\r\n"
      {job, query_result, overrides, get_output} = job_fixture(input)

      Job.run(job, query_result, nil, overrides)
      assert get_output.() == "header 1,header2\r\nline 1 line 2,value\r\nvalue3,value4\r\n"
    end
```

It catches the stream stage being removed (verified: the raw cells come back). The two `merge_to_primary_user` tests change only in their expected merged cells: each `\n` between per-account values becomes a space, and a cell left with no comma or quote loses its quotes, e.g. `"266: 540\n267: 541\n279: 555"` becomes `266: 540 267: 541 279: 555`. Checked as throwaway code: re-encoding the old expectation with every cell flattened gave exactly the new output, and nothing else in the post-processing tests changed.

---

### Staging check

**Summary**: Not a commit. After the steps above are deployed to staging, and only on Doug's go, run the staging check in the requirements spec (Verification): an answers run, a student-actions run, and an answers run post-processed with `merge_to_primary_user` and `glossary_data`, each opened in Excel with one row per record. Runs made before the deploy keep their line breaks; use "Duplicate" to regenerate one.

## Open Questions

### RESOLVED: Judgment call: where the expression lives
**Context**: It could be a private function in each builder, a new module, or a public function in `ReportUtils`.
**Options considered**:
- A) `ReportUtils.single_line_sql/1`.
- B) A private function in `SharedQueries`, called from `ReportQuery` through a public wrapper.
- C) A new module.

**Decision**: A. Both builders already alias `ReportUtils` for their SQL-literal helpers, so it is the one place both can reach without a new dependency between the builders.

### RESOLVED: Judgment call: test the patterns by running them, not by pinning their text
**Context**: A test could assert the exact SQL string, or read the patterns back out and run them.
**Options considered**:
- A) Read back and run with `Regex`, as `blanked?/1` does.
- B) Pin the emitted string.

**Decision**: A. A pinned string passes with any wrong pattern that matches it; running the patterns is what catches a rule or escaping mistake. Call-site tests compare against `single_line_sql/1` itself, so the patterns are written once.

### RESOLVED: Judgment call: wrap at the call sites, not in `select_from_column/1`
**Context**: Wrapping in `select_from_column/1` keyed by column name would be one change instead of four.
**Options considered**:
- A) Wrap each column's `value` where `get_columns_for_question/6` builds it.
- B) Wrap in `select_from_column/1` for names ending in `_text` or `_choice`.

**Decision**: A. The column maps are what the tests and consumers pin, so the change shows up there, and B would also wrap the metadata columns `select_from_column/1` renders and would key behavior on a name suffix.

## Self-Review

Roles: commit reviewer, test writer, senior engineer, operator.

### Test writer

#### RESOLVED: No test caught a lost `\r` in the edge pattern
Dropping `\r` from the edge pattern's class left every planned test green, because `\s*` before `[\n]` still swallowed the `\r` in `\r\n` cases. A value that starts and ends with a lone `\r` came out with a space on each side. Added `single_line("\rx\r") == "x"` to the edge test; it fails under that mutation and passes otherwise.

### Senior Engineer

#### RESOLVED: End the edge pattern with `\z`, as `open_response_text/1` does
The edge pattern ended in `$`, which in Java syntax and PCRE also matches before a final line terminator. The greedy `\s*` makes the results the same here, but REPORT-162 settled on `\z` for this module's Athena patterns for exactly that reason, and an end anchor with one meaning is easier to reason about. Changed to `\z`; Trino gave the same results on every case, and the 100,000-space case stayed linear.

### Commit reviewer

No finding. Each step compiled and passed on its own when built: the helper is unused after the first step, the second touches only `SharedQueries` and its test, and the third only `ReportQuery` and the two log tests.

### Operator

No finding. The change affects only runs made after deploy; a rollback is a redeploy of the previous image, and a run made in between keeps its flattened file. The staging check in the requirements is the gate before production.

---

Second pass roles: Performance Engineer, Spec reader (the next engineer), Commit reviewer.

### Performance Engineer

#### RESOLVED: The edge pattern was quadratic on a long run of line breaks between words
In `(?<!\s)\s*[\r\n]\s*\z` the first `\s*` backtracked to every line break in a run, so `"a" + 100,000 line breaks + "b"` took 84 seconds on Trino (4 seconds in PCRE), and the plan left out the CLASSDASH-129 case that tests it. Added the lookahead `(?=\s*\z)` to the end alternative (1.1 seconds on Trino including startup, 3 ms in PCRE, same results on every rule case) and the test "stays fast on a long run of line breaks between words", which fails without the lookahead.

### Spec reader (the next engineer)

#### RESOLVED: The Verification section and two notes recorded how the plan was built
The Verification section reported a throwaway build with a test count that did not match the plan as written, a note warned about OTP 28 though `lib/` already keeps ten compiled regexes in module attributes, and the one-million-cell timing appeared in both specs. Deleted the section and the OTP note, and kept the timing only in the requirements' Technical Notes.

### Commit reviewer

#### RESOLVED: The plan's introduction counted three commits
Line 9 said "Three commits ... the shared expression, the answers report, the log columns", written before the post-processing writer became a fourth code step. Fixed in place to "Four commits", naming the writer.

---

Third pass roles: Implementer working from the spec alone (applied all four steps as written and ran the full suite: 1591 tests, the only failures the two `merge_to_primary_user` expectations the plan says to update), Test writer (mutation margins), Post-processing reviewer, Product Manager (scope drift).

### Test writer

#### RESOLVED: The long-spaces timing test passed its own mutation on a faster machine
With 20,000 spaces, removing the anywhere pattern's lookbehind took about 1.5 seconds against the 1-second bound, so a faster machine left the mutation green. Raised the test to 50,000 spaces (3 ms planned, about 10 seconds mutated), corrected its comment to what was measured on Trino, corrected which tests the mutation list credits for each lookbehind, and corrected the PCRE figure in the requirements.

### Implementer

#### RESOLVED: Two test files used `ReportUtils` without an alias
`report_query_test.exs` and `recent_logs_test.exs` build the expected SQL with `ReportUtils.single_line_sql/1` but did not alias it, so the log step did not compile as written. Added both aliases to the step's Tests list.

### Post-processing reviewer

No finding. The writer stage runs after every step, so no step sees a flattened cell; `merge_to_primary_user` compares values during preprocessing, on Athena's CSV; and nothing else writes the job's output.

### Product Manager

No finding. Every Jira column family is covered, and nothing beyond Jira and the recorded decisions is added.
