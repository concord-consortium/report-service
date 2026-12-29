defmodule ReportServer.Reports.ReportQuery do

  alias ReportServer.Reports.ReportQuery
  alias ReportServer.Reports.Athena.AthenaConfig
  alias ReportServer.Reports.ReportFilter
  alias ReportServer.Reports.ReportUtils

  defstruct cols: [], from: "", join: [], where: [], group_by: "", order_by: [], raw_sql: nil

  @unknown_app_prefix "Unknown application filter: "

  def no_filters_error, do: "Cannot run query with no filters"
  def no_learners_error, do: "No learners found to match the requested filter(s)."
  def unknown_app_error(app), do: @unknown_app_prefix <> inspect(app)
  def unknown_app_error?(message), do: String.starts_with?(message, @unknown_app_prefix)

  def get_sql(%ReportQuery{raw_sql: raw_sql}) when not is_nil(raw_sql) do
    {:ok, raw_sql}
  end

  def get_sql(%ReportQuery{cols: cols, from: from, join: join, where: where, group_by: group_by, order_by: order_by}, limit \\ nil) do
    select_sql = cols |> Enum.map(fn {col, alias} -> "#{col} AS #{alias}" end) |> Enum.join(", ")
    # NOTE: the reverse is before flatten to keep any sublists in order
    join_sql = join |> Enum.reverse() |> List.flatten() |> Enum.uniq() |> Enum.join(" ")
    where_sql = where |> Enum.reverse() |> List.flatten() |> Enum.map(&("(#{&1})")) |> Enum.join(" AND ")
    where_sql = if String.length(where_sql) != 0, do: "WHERE #{where_sql}", else: ""
    group_by_sql = if String.length(group_by) != 0, do: "GROUP BY #{group_by}", else: ""
    order_by_sql = if !Enum.empty?(order_by) do
       "ORDER BY " <> (order_by |> Enum.map(fn {col, dir} -> "#{col} #{Atom.to_string(dir)}" end) |> Enum.join(", "))
    else
      ""
    end
    limit_sql = if limit != nil, do: "LIMIT #{limit}", else: ""

    {:ok, "SELECT #{select_sql} FROM #{from} #{join_sql} #{where_sql} #{group_by_sql} #{order_by_sql} #{limit_sql}"}
  end

  def get_count_sql(%ReportQuery{from: from, join: join, where: where, group_by: group_by}) do
    query_without_cols_or_order = %ReportQuery{cols: [{"1", "qrow"}], from: from, join: join, where: where, group_by: group_by}
    {:ok, subquery} = get_sql(query_without_cols_or_order)

    {:ok, "SELECT COUNT(*) AS count FROM (#{subquery}) AS subquery"}
  end

  def update_query(report_query = %ReportQuery{}, opts) do
    join = Keyword.get(opts, :join, [])
    where = Keyword.get(opts, :where, [])

    # Must have some filters in order to be valid
    if Enum.empty?(join) && Enum.empty?(where) do
      {:error, no_filters_error()}
    else
      {:ok, %{report_query | join: [ join | report_query.join ], where: [ where | report_query.where ]}}
    end
  end

  # Order_by is a list of tuples, where the first element is the column name and the second is the direction.
  # This removes any duplicate columns from the list, maintaining the order of the first occurrence.
  def uniq_order_by(order_by) do
    order_by |> Enum.uniq_by(fn {col, _dir} -> col end)
  end

  # Prepend the given column indexes to the list of order_by columns.
  # Previous sorts are maintained in order, but duplicates are removed.
  def add_sort_columns(report_query = %ReportQuery{order_by: order_by}, cols) do
    new_order_by = cols ++ order_by |> uniq_order_by()
    %{report_query | order_by: new_order_by}
  end

  def get_log_cols(opts \\ []) do
    hide_names = Keyword.get(opts, :hide_names, false)
    remove_username = Keyword.get(opts, :remove_username, false)

    ["id", "session", "username", "application", "activity", "event", "event_value", "time", "parameters", "extras", "run_remote_endpoint", "timestamp"]
      |> Enum.map(&(to_tuple("log", &1)))
      |> Enum.filter(&(!(is_username?(&1) && remove_username)))
      |> Enum.map(&(hash_username(&1, hide_names)))
      |> Enum.map(&single_line_event_value/1)
  end

  def get_learner_cols(opts \\ []) do
    format_as_learner_col_list(opts,
      ["learner_id", "class_id", "runnable_url", "student_id", "class", "school", "user_id", "primary_user_id", "student_user_type", "offering_id", "permission_forms", "username", "student_name", "teachers", "last_run"])
  end

  def get_minimal_learner_cols(opts \\ []) do
    format_as_learner_col_list(opts,
      ["user_id", "primary_user_id", "student_user_type"])
  end

  defp format_as_learner_col_list(opts, column_names) do
    hide_names = Keyword.get(opts, :hide_names, false)
    column_names
      |> Enum.map(&(to_tuple("learner", &1)))
      |> Enum.map(&(hash_username(&1, hide_names)))
      |> Enum.map(&(hide_learner_student_name(&1, hide_names)))
  end

  def get_athena_query(report_filter = %ReportFilter{start_date: start_date, end_date: end_date, app: app}, learner_data, learner_cols) do
    query_ids = learner_data |> Enum.map(&(&1.query_id))

    cond do
      # checked before the data-dependent outcome so a bad value is not reported as no learners
      !valid_app?(app) ->
        {:error, unknown_app_error(app)}

      Enum.empty?(query_ids) ->
        {:error, no_learners_error()}

      true ->
        hide_names = report_filter.hide_names

        log_cols = ReportQuery.get_log_cols(hide_names: hide_names, remove_username: true)
        cols = List.flatten([log_cols | learner_cols])

        from = "\"#{ReportQuery.get_log_db_name()}\".\"logs_by_app_and_secure_key\" log"

        secure_keys = learner_data
          |> Enum.flat_map(fn %{learners: learners} -> learners end)
          |> Enum.map(& &1.run_remote_endpoint)
          |> Enum.uniq()
          |> Enum.map(&List.last(String.split(&1, "/")))

        join = [
          """
          INNER JOIN "report-service"."learners" learner
          ON
            (
              learner.query_id IN #{ReportUtils.string_list_to_single_quoted_in(query_ids)}
              AND
              learner.run_remote_endpoint = log.run_remote_endpoint
            )
          """
        ]

        where = [
          "log.secure_key IN #{ReportUtils.string_list_to_single_quoted_in(secure_keys)}"
        ]

        where = where
          |> apply_app(app)
          |> apply_date_range(start_date, end_date)

        {:ok, %ReportQuery{cols: cols, from: from, join: join, where: where }}
    end
  end

  def get_log_db_name() do
    Application.get_env(:report_server, :athena) |> Keyword.get(:log_db_name, "log_ingester_production")
  end

  def to_tuple(table, col), do: {"\"#{table}\".\"#{col}\"", col}

  defp is_username?({_, "username"}), do: true
  defp is_username?({_, _}), do: false

  # When the second parameter is true this hides the username to prevent PII from being exposed by hashing it concated with a secret salt.
  # (note: the || operator is used to concat strings by Athena)
  defp hash_username({table_and_col, col = "username"}, true) do
    hide_username_hash_salt = AthenaConfig.get_hide_username_hash_salt()
    {"TO_HEX(SHA1(CAST(('#{hide_username_hash_salt}' || #{table_and_col}) AS VARBINARY)))", col}
  end
  defp hash_username(tuple, _), do: tuple

  # Logging clients send event_value as free text, so it can hold line breaks.
  defp single_line_event_value({table_and_col, col = "event_value"}), do: {ReportUtils.single_line_sql(table_and_col), col}
  defp single_line_event_value(tuple), do: tuple

  # when the second parameter is true this hides the student name to prevent PII from being exposed by replacing it with the student_id while keeping the column name as student_name.
  defp hide_learner_student_name({_, "student_name"}, true) do
    {"\"learner\".\"student_id\"", "student_name"}
  end
  defp hide_learner_student_name(tuple, _), do: tuple

  defp valid_app?(app) do
    ReportFilter.app_list(app) |> Enum.all?(&(&1 in AthenaConfig.get_log_apps()))
  end

  defp apply_app(where, app) do
    case ReportFilter.app_list(app) do
      [] -> where
      apps -> where ++ ["log.app IN #{ReportUtils.string_list_to_single_quoted_in(apps)}"]
    end
  end

  # Partitions are the raw folder's UTC day, which can trail `timestamp` by minutes or lead it by under a second, so widen a day each side.
  defp apply_date_range(where, start_date, end_date) do
    start_clauses =
      case partition_date(start_date, :start) do
        {:ok, month} -> ["(log.year > #{month.year} OR (log.year = #{month.year} AND log.month >= #{month.month}))"]
        _ -> []
      end

    end_clauses =
      case partition_date(end_date, :end) do
        {:ok, month} -> ["(log.year < #{month.year} OR (log.year = #{month.year} AND log.month <= #{month.month}))"]
        _ -> []
      end

    (where ++ start_clauses ++ end_clauses)
    |> ReportUtils.apply_log_start_date(start_date)
    |> ReportUtils.apply_log_end_date(end_date)
  end

  @doc """
  The day whose month bounds a range's partitions: a day before the start, or a day after the end.

  Public so PartitionEstimate counts exactly the months apply_date_range/3 prunes to.
  """
  def partition_date(date_str, :start), do: shift_date(normalize_date(date_str), -1)
  def partition_date(date_str, :end), do: shift_date(normalize_date(date_str), 1)

  defp shift_date({:ok, date}, days), do: {:ok, Date.add(date, days)}
  defp shift_date(other, _days), do: other

  defp normalize_date(nil), do: nil
  defp normalize_date(""), do: nil
  defp normalize_date(date_str), do: Date.from_iso8601(date_str)
end
