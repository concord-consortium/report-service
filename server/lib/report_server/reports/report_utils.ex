defmodule ReportServer.Reports.ReportUtils do
  alias ReportServer.Reports.AllowedProjects

  # these helpers take a boolean: ReportFilter imports this module, so its struct here deadlocks compilation
  @doc """
  The condition a report adds to its `portal_student_clazzes psc` join, so that every join built on
  the class membership (learners, students, runs) leaves teacher learners out unless the filter
  includes them. On the join, not in `WHERE`, so a class keeps its row when no other student is in
  it. Not on the later `portal_students` join either: runs hang off `portal_learners`, so there it
  would drop teacher learners from the student counts while their runs still counted and set run
  dates.
  """
  def teacher_learner_clazz_condition(true), do: ""
  def teacher_learner_clazz_condition(_include_teacher_learners),
    do: " and exists (select 1 from portal_students tl where tl.id = psc.student_id and tl.is_teacher_preview_student = 0)"

  @doc "The same choice as a condition on a `portal_students` table already joined under `table`."
  def teacher_learner_student_condition(true, _table), do: ""
  def teacher_learner_student_condition(_include_teacher_learners, table),
    do: " and #{table}.is_teacher_preview_student = 0"

  def list_to_in(nil), do: "()"
  def list_to_in(list) do
    "(#{list |> Enum.map(&Integer.to_string/1) |> Enum.join(",")})"
  end

  def numeric_string_list_to_in(nil), do: "()"
  def numeric_string_list_to_in(list) do
    "(#{list |> Enum.join(",")})"
  end

  def string_list_to_single_quoted_in(nil), do: "()"
  def string_list_to_single_quoted_in(list) do
    "(#{list |> Enum.map(&("'#{escape_single_quote(&1)}'")) |> Enum.join(",")})"
  end

  def mysql_string_list_to_in(nil), do: "()"
  def mysql_string_list_to_in(list) do
    "(#{list |> Enum.map(&("'#{escape_mysql_literal(&1)}'")) |> Enum.join(",")})"
  end

  def have_filter?(nil), do: false
  def have_filter?(filter_list), do: !Enum.empty?(filter_list)

  def exclude_internal_accounts(exclude, where, portal_server, teacher_table \\ "pt")
  def exclude_internal_accounts(false, where, _portal_server, _teacher_table), do: where
  def exclude_internal_accounts(true, where, portal_server, teacher_table) do
    internal_teacher_ids = get_internal_teacher_ids(portal_server)
    if length(internal_teacher_ids) == 0 do
      where
    else
      [ "#{teacher_table}.id NOT IN #{list_to_in(internal_teacher_ids)}" | where ]
    end
  end

  def apply_start_date(where, start_date, table_name \\ "run") do
    apply_run_date(where, start_date, ">=", table_name)
  end

  # MySQL compares a DATETIME with a date-only string at that day's midnight, so the end day is
  # included by bounding below the next day.
  def apply_end_date(where, end_date, table_name \\ "run") do
    apply_run_date(where, end_date && next_day(end_date), "<", table_name)
  end

  defp next_day(""), do: ""
  defp next_day(date), do: date |> iso_date!() |> Date.from_iso8601!() |> Date.add(1) |> Date.to_iso8601()

  # The bound is interpolated into the portal statement, and a run stored before its filter was
  # validated can carry anything, so the value is checked here rather than only where it arrives.
  # Raising rather than dropping the bound: a filter that cannot be honored must not silently
  # widen the report it was meant to narrow.
  defp apply_run_date(where, date, cmp, table_name) do
    if String.length(date || "") > 0 do
      ["#{table_name}.start_time #{cmp} '#{iso_date!(date)}'" | where]
    else
      where
    end
  end

  defp iso_date!(date) do
    case Date.from_iso8601(date) do
      {:ok, _} -> date
      _ -> raise ArgumentError, "report filter date must be an ISO 8601 date (YYYY-MM-DD), got: #{inspect(date)}"
    end
  end

  def apply_where_filter(where, filter, additional_where) do
    if have_filter?(filter) do
      [additional_where | where]
    else
      where
    end
  end

  def apply_log_start_date(where, start_date, table_name \\ "log") do
    apply_log_date(where, start_date, 0, ">=", table_name)
  end

  def apply_log_end_date(where, end_date, table_name \\ "log") do
    apply_log_date(where, end_date, 1, "<", table_name)
  end

  # Log dates are UTC days of server receipt: `timestamp` is epoch milliseconds, and the end day is
  # included by bounding below the next day's midnight.
  defp apply_log_date(where, date, shift_days, cmp, table_name) do
    if String.length(date || "") > 0 do
      ms =
        date
        |> iso_date!()
        |> Date.from_iso8601!()
        |> Date.add(shift_days)
        |> DateTime.new!(~T[00:00:00], "Etc/UTC")
        |> DateTime.to_unix(:millisecond)

      ["#{table_name}.timestamp #{cmp} #{ms}" | where]
    else
      where
    end
  end

  def escape_single_quote(str) do
    String.replace(str, "'", "''")
  end

  # MySQL treats a backslash inside a string literal as an escape character and Presto does not, so
  # only MySQL literals may double them. Presto callers must keep using escape_single_quote/1.
  def escape_mysql_literal(str) do
    str |> String.replace("\\", "\\\\") |> escape_single_quote()
  end

  def escape_url_for_filename(url) do
    String.replace(url, ~r/[^a-z0-9]/, "-")
  end

  # Runs of line breaks at the edges of a value (removed), then inner runs (one space). The lookarounds
  # start each match once per whitespace run, so a long run of spaces or line breaks stays linear. Athena
  # runs them with Java regex syntax and single_line/1 with PCRE, so they keep to syntax both accept.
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

  def ensure_not_empty(list, error_message) when is_list(list) do
    if Enum.empty?(list) do
      {:error, error_message}
    else
      {:ok, list}
    end
  end

  def ensure_not_empty(map, error_message) when is_map(map) do
    if map_size(map) == 0 do
      {:error, error_message}
    else
      {:ok, map}
    end
  end

  def apply_allowed_project_ids_filter(user, join, where, assignment_id_ref, teacher_id_ref) do
    ReportServer.PortalDbs.get_allowed_project_ids(user)
    |> scope_by_allowed_projects(join, where, assignment_id_ref, teacher_id_ref)
  end

  def scope_by_allowed_projects(allowed, join, where, assignment_id_ref, teacher_id_ref, student_id_ref \\ nil)

  # :all (super-admin) applies no scoping.
  def scope_by_allowed_projects(:all, join, where, _assignment_id_ref, _teacher_id_ref, _student_id_ref), do: {join, where}

  # A researcher project admits a learner only when `AllowedProjects.researcher_may_see_student/2`
  # allows its student; with no student ref every project takes the admin rule.
  def scope_by_allowed_projects(%AllowedProjects{} = allowed, join, where, assignment_id_ref, teacher_id_ref, student_id_ref) do
    allowed_project_ids = AllowedProjects.ids(allowed)
    consent = student_id_ref && AllowedProjects.researcher_may_see_student(student_id_ref, "ac_teacher_a.project_id")
    ## Suffix all table aliases with "_a" ("allowed") to avoid conflicts with the main query table aliases
    {
      [
        "join admin_cohort_items aci_teacher_a on (aci_teacher_a.item_type = 'Portal::Teacher' and aci_teacher_a.item_id = #{teacher_id_ref})",
        "join admin_cohorts ac_teacher_a ON (ac_teacher_a.id = aci_teacher_a.admin_cohort_id)",
        "left join admin_cohort_items aci_assignment_a on (aci_assignment_a.item_type = 'ExternalActivity' and aci_assignment_a.item_id = #{assignment_id_ref})",
        "left join admin_cohorts ac_assignment_a ON (ac_assignment_a.id = aci_assignment_a.admin_cohort_id)",
        "left join admin_project_materials apm_a ON (apm_a.material_type = 'ExternalActivity' AND apm_a.material_id = #{assignment_id_ref})"
        | join
      ],
      [
        AllowedProjects.predicate(allowed, "ac_teacher_a.project_id", consent),
        "(ac_assignment_a.project_id IN #{list_to_in(allowed_project_ids)}) or (apm_a.project_id IN #{list_to_in(allowed_project_ids)})"
        | where
      ]
    }
  end

  # A failed portal permission lookup is NOT "no projects": swallowing it into a zero-row report
  # would return an authoritative-looking empty result for a transient DB error (and regress
  # REPORT-76's controlled SERVER_ERROR on the bulk path). Raise so callers surface it visibly.
  def scope_by_allowed_projects({:error, reason}, _join, _where, _assignment_id_ref, _teacher_id_ref, _student_id_ref) do
    raise ReportServer.Reports.AllowedProjectsLookupError, message: "allowed-projects lookup failed: #{inspect(reason)}"
  end

  # No allowed projects: the user can see no project-scoped data, so constrain the report to zero rows.
  def scope_by_allowed_projects(:none, join, where, _assignment_id_ref, _teacher_id_ref, _student_id_ref) do
    {join, ["1 = 0" | where]}
  end

  # returns the portal_teacher ids for any teacher of a CC school
  def get_internal_teacher_ids(portal_server) do
    sql = """
      select member_id from portal_school_memberships psm where member_type = 'Portal::Teacher' and school_id in (
        select id from portal_schools ps where name like '%concord consortium%'
      )
    """
    case ReportServer.PortalDbs.query(portal_server, sql) do
      {:ok, result} ->
        result.rows |> Enum.map(&(List.first(&1)))
      {:error, _} -> []
    end
  end

end
