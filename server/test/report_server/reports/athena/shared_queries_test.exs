defmodule ReportServer.Reports.Athena.SharedQueriesTest do
  @moduledoc """
  Pins the answer-column shape the CLUE and open response question types depend
  on.

  `clue_question` and `clue_tile` share one branch in
  `get_columns_for_question/6`, emitting the JSON cell verbatim plus a `_url`
  column lifted out of it. cc-data reads the `res_<n>_<key>_json` name and
  researchers read the `_url` one in a spreadsheet, so both are consumed
  contracts that an edit here would change silently. These tests are what turns
  that into a failure rather than a surprise.

  An open response emits its text and a link to the portal report's
  single-question view, unless the report filter's `remove_open_response_urls`
  drops the link. The default pair is pinned exactly, since a report made
  without the option must not change.

  The text is blanked when the stored answer is the report-state placeholder
  saved for an opened, unanswered question, or a cleared answer. The SQL only
  renders here, so those tests read the `regexp_like` pattern back out of it and
  run it on the answer bytes the writers store, which is what catches an
  escaping mistake.

  Text, choice and header cells are put on one line, because Excel ends a row
  at a line break even inside a quoted cell. JSON and URL cells are left as
  they are.
  """
  use ExUnit.Case, async: true

  alias ReportServer.Reports.Athena.SharedQueries
  alias ReportServer.Reports.ReportFilter
  alias ReportServer.Reports.ReportUtils

  @auth_domain "https://learn.concord.org"
  @key "q39487a59642d"

  ## The :athena config is only set for dev and for released environments, and
  ## the column builder reads a source key out of it. Set here rather than in the
  ## test config so no other test's behaviour depends on it.
  setup do
    previous = Application.get_env(:report_server, :athena)
    Application.put_env(:report_server, :athena, source_key: "authoring.concord.org")

    on_exit(fn ->
      if previous do
        Application.put_env(:report_server, :athena, previous)
      else
        Application.delete_env(:report_server, :athena)
      end
    end)
  end

  defp columns(type, question_id \\ @key, opts \\ []) do
    {required, column_opts} = Keyword.pop(opts, :required, false)
    denormalized = %{questions: %{}, choices: %{}, question_order: []}
    question = %{type: type, prompt: "a prompt", required: required}

    SharedQueries.get_columns_for_question(question_id, question, denormalized, @auth_domain, 1, column_opts)
  end

  describe "get_columns_for_question/6 for the CLUE question types" do
    for type <- ["clue_question", "clue_tile"] do
      test "#{type} emits the JSON cell verbatim, then a url column" do
        assert [json_column, url_column] = columns(unquote(type))

        assert json_column.name == "res_1_#{@key}_json"
        assert json_column.value == "learners_and_answers_1.kv1['#{@key}']"

        assert url_column.name == "res_1_#{@key}_url"
      end

      test "#{type} takes the url from the first entry, leaving the array untouched" do
        ## Entries built from one event share a link, so element 0 stands for the
        ## whole cell. The array itself is passed through unchanged, which is what
        ## keeps the multi-document case navigable.
        assert [json_column, url_column] = columns(unquote(type))

        assert url_column.value ==
                 "json_extract_scalar(learners_and_answers_1.kv1['#{@key}'], '$[0].link')"

        refute json_column.value =~ "json_extract"
      end

      test "#{type} takes both headers from the question's prompt" do
        assert [json_column, url_column] = columns(unquote(type))

        assert json_column.header == "activities_1.prompts['#{@key}']"
        assert url_column.header == "activities_1.prompts['#{@key}']"
      end

      test "#{type} emits no text sub-column" do
        ## The cell is a variable-length array, so unlike a single text answer
        ## there is no one text value to decompose it into.
        names = columns(unquote(type)) |> Enum.map(& &1.name)

        refute Enum.any?(names, &String.ends_with?(&1, "_text"))
      end
    end

    test "the free-standing text type keeps its legacy text and url pair" do
      names = columns("clue_text_tile") |> Enum.map(& &1.name)

      assert names == ["res_1_#{@key}_text", "res_1_#{@key}_url"]
    end

    test "a required question adds a submitted column, an optional one does not" do
      denormalized = %{questions: %{}, choices: %{}, question_order: []}

      optional =
        SharedQueries.get_columns_for_question(
          @key,
          %{type: "clue_question", prompt: "p", required: false},
          denormalized,
          @auth_domain,
          1
        )

      required =
        SharedQueries.get_columns_for_question(
          @key,
          %{type: "clue_question", prompt: "p", required: true},
          denormalized,
          @auth_domain,
          1
        )

      assert Enum.map(optional, & &1.name) == ["res_1_#{@key}_json", "res_1_#{@key}_url"]

      assert Enum.map(required, & &1.name) == [
               "res_1_#{@key}_json",
               "res_1_#{@key}_url",
               "res_1_#{@key}_submitted"
             ]
    end

    test "the column names use the key they are given, so a hex key stays alias-safe" do
      ## A raw questionId would emit res_1_9HzYd-_json here, which is a syntax
      ## error rather than a degraded value, since the alias is unquoted.
      assert [json_column, url_column] = columns("clue_question", "q6e62302d6433")

      assert json_column.name == "res_1_q6e62302d6433_json"
      assert url_column.name == "res_1_q6e62302d6433_url"

      for name <- [json_column.name, url_column.name] do
        assert name =~ ~r/^[a-z0-9_]+$/
      end
    end
  end

  describe "get_columns_for_question/6 for open_response" do
    test "by default emits the text and the single-question link" do
      answer = "learners_and_answers_1.kv1['#{@key}']"

      assert columns("open_response") == [
               %{
                 name: "res_1_#{@key}_text",
                 value:
                   ReportUtils.single_line_sql(
                     "CASE WHEN regexp_like(#{answer}, '" <>
                       ~S[^(?:"\{\\"mode\\":\\"report\\",\\"authoredState\\":|\{"mode":"report","authoredState":|"\{\\"version\\":1,\\"mode\\":\\"report\\",\\"authoredState\\":|\{"version":1,"mode":"report","authoredState":|""\z)] <>
                       "') THEN '' ELSE (#{answer}) END"
                   ),
                 header: "activities_1.prompts['#{@key}']"
               },
               %{
                 name: "res_1_#{@key}_url",
                 value: "CONCAT('https://portal-report.concord.org/branch/master/?auth-domain=https%3A%2F%2Flearn.concord.org&firebase-app=report-service-pro&sourceKey=authoring.concord.org&iframeQuestionId=#{@key}&class=https%3A%2F%2Flearn.concord.org%2Fapi%2Fv1%2Fclasses%2F', CAST(learners_and_answers_1.class_id AS VARCHAR), '&offering=https%3A%2F%2Flearn.concord.org%2Fapi%2Fv1%2Fofferings%2F', CAST(learners_and_answers_1.offering_id AS VARCHAR), '&studentId=', CAST(learners_and_answers_1.user_id AS VARCHAR), '&answersSourceKey=', COALESCE(learners_and_answers_1.source_key['#{@key}'], IF(COALESCE(url_extract_parameter(learners_and_answers_1.resource_url, 'answersSourceKey'), url_extract_host(learners_and_answers_1.resource_url)) = 'activity-player-offline.concord.org', 'activity-player.concord.org', COALESCE(url_extract_parameter(learners_and_answers_1.resource_url, 'answersSourceKey'), url_extract_host(learners_and_answers_1.resource_url)))))",
                 header: "activities_1.prompts['#{@key}']"
               }
             ]
    end

    test "emits only the text when the filter removes the link" do
      [text_column] = columns("open_response", @key, remove_open_response_urls: true)

      assert text_column == hd(columns("open_response"))
    end

    test "a required question keeps its submitted column when the link is removed" do
      names =
        columns("open_response", @key, required: true, remove_open_response_urls: true)
        |> Enum.map(& &1.name)

      assert names == ["res_1_#{@key}_text", "res_1_#{@key}_submitted"]
    end

    test "the other question types keep their url column when the open response link is removed" do
      for type <- ["iframe_interactive", "clue_text_tile", "clue_question", "clue_tile"] do
        names = columns(type, @key, remove_open_response_urls: true) |> Enum.map(& &1.name)

        assert "res_1_#{@key}_url" in names, "#{type} lost its url column"
      end
    end
  end

  describe "the open response text column with a stored report-state placeholder" do
    ## Stored bytes as the writers produce them: the activity player and LARA save
    ## the report state string as the answer, and the S3 sync JSON-encodes it.
    ## The unencoded forms are parquet files written before that encoding began.
    @activity_player ~S|"{\"mode\":\"report\",\"authoredState\":\"{\\\"version\\\":1,\\\"questionType\\\":\\\"open_response\\\",\\\"audioEnabled\\\":true}\",\"interactiveState\":\"{}\",\"interactive\":{\"id\":\"managed_interactive_360221\",\"name\":\"\"},\"version\":1}"|
    @lara ~S|"{\"version\":1,\"mode\":\"report\",\"authoredState\":\"{\\\"version\\\":1,\\\"questionType\\\":\\\"open_response\\\"}\",\"interactiveState\":\"{}\"}"|
    @activity_player_unencoded ~S|{"mode":"report","authoredState":"{\"version\":1}","interactiveState":"{}","version":1}|
    @lara_unencoded ~S|{"version":1,"mode":"report","authoredState":"{\"version\":1}","interactiveState":"{}"}|

    ## Evaluates the emitted CASE against a stored answer as Athena would: the
    ## regexp_like pattern is read back out of the SQL and run on the bytes.
    defp blanked?(stored) do
      answer = Regex.escape("learners_and_answers_1.kv1['#{@key}']")
      [text_column | _] = columns("open_response")

      [_, pattern] =
        Regex.run(
          ~r/CASE WHEN regexp_like\(#{answer}, '((?:[^']|'')*)'\) THEN '' ELSE \(#{answer}\) END/,
          text_column.value
        )

      pattern |> String.replace("''", "'") |> Regex.compile!() |> Regex.match?(stored)
    end

    test "blanks the activity player placeholder" do
      assert blanked?(@activity_player)
    end

    test "blanks the LARA placeholder, which puts version before mode" do
      assert blanked?(@lara)
    end

    test "blanks both placeholders when stored unencoded" do
      assert blanked?(@activity_player_unencoded)
      assert blanked?(@lara_unencoded)
    end

    test "blanks an answer the student typed and then cleared" do
      assert blanked?(~S|""|)
    end

    test "keeps an unencoded text answer that begins with two quotes" do
      refute blanked?(~S|"" is what I typed|)
      refute blanked?(~s|""\n|)
    end

    test "keeps a text answer" do
      refute blanked?(~S|"This is DougTest Two's text answer"|)
    end

    test "keeps a text answer that quotes a report state after other text" do
      refute blanked?(~S|"see \"{\"mode\":\"report\",\"authoredState\":\" in the log"|)
    end

    test "keeps a text answer that begins like a report state" do
      refute blanked?(~S|"{\"mode\":\"report\" is what I typed"|)
    end
  end

  describe "generate_resource_sql/4 with remove_open_response_urls" do
    @open_response "qopenresponse1"
    @interactive "qinteractive1"

    defp answers_sql(report_filter) do
      denormalized = %{
        questions: %{
          @open_response => %{type: "open_response", prompt: "p", required: false},
          @interactive => %{type: "iframe_interactive", prompt: "p", required: false}
        },
        choices: %{},
        question_order: [@open_response, @interactive]
      }

      resource_data = [
        %{
          runnable_url: "https://activity-player.concord.org/branch/master?activity=1",
          query_id: "q1",
          resource: nil,
          denormalized: denormalized
        }
      ]

      {:ok, query} = SharedQueries.generate_resource_sql(:answers, report_filter, resource_data, @auth_domain)
      query.raw_sql
    end

    defp alias_count(sql, name), do: length(Regex.scan(~r/ AS #{name}\b/, sql))

    test "the open response link is in the prompt, correct-answer and data rows by default" do
      sql = answers_sql(%ReportFilter{})

      assert alias_count(sql, "res_1_#{@open_response}_url") == 3
      assert alias_count(sql, "res_1_#{@interactive}_url") == 3
    end

    test "the open response link is in no row when the filter removes it" do
      sql = answers_sql(%ReportFilter{remove_open_response_urls: true})

      assert alias_count(sql, "res_1_#{@open_response}_url") == 0
      assert alias_count(sql, "res_1_#{@open_response}_text") == 3
      assert alias_count(sql, "res_1_#{@interactive}_url") == 3
    end

    test "every row carries the learner's student_user_type, after primary_user_id" do
      sql = answers_sql(%ReportFilter{})

      assert sql =~ "arbitrary(student_user_type) as student_user_type"
      assert alias_count(sql, "student_user_type") == 2
      assert sql =~ ~r/unique_user_class\.primary_user_id,\s+unique_user_class\.student_user_type,/
    end
  end

  describe "line breaks in text cells" do
    test "the text column of each text question type is put on one line" do
      ## Catches a type whose text column is left out.
      for type <- ["clue_text_tile", "image_question", "open_response"] do
        text = columns(type) |> Enum.find(&String.ends_with?(&1.name, "_text"))

        assert String.starts_with?(text.value, "regexp_replace(regexp_replace("), "#{type} text is not on one line"
      end
    end

    for type <- ["clue_text_tile", "image_question"] do
      test "the #{type} text is the decoded text, put on one line" do
        ## Catches wrapping the raw answer, or the wrong JSON field, instead of the extracted text.
        text = columns(unquote(type)) |> Enum.find(&String.ends_with?(&1.name, "_text"))

        assert text.value ==
                 ReportUtils.single_line_sql("json_extract_scalar(learners_and_answers_1.kv1['#{@key}'], '$.text')")
      end
    end

    test "JSON, answer and URL columns are left as they are" do
      ## Catches wrapping every column rather than the text ones.
      for type <- ["image_question", "clue_text_tile", "open_response", "iframe_interactive", "clue_question", "clue_tile", "unknown_type"],
          column <- columns(type),
          not String.ends_with?(column.name, "_text") do
        refute column.value =~ "regexp_replace(regexp_replace(", "#{type} #{column.name} was changed"
      end
    end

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
  end

  describe "generate_no_resource_sql/2" do
    test "carries the learner's student_user_type, after primary_user_id" do
      {:ok, query} = SharedQueries.generate_no_resource_sql(%ReportFilter{}, [%{query_id: "q1"}])

      assert query.raw_sql =~ "arbitrary(l.student_user_type) AS student_user_type"
      assert query.raw_sql =~ ~r/primary_user_id AS primary_user_id,\s+student_user_type AS student_user_type,/
    end
  end
end
