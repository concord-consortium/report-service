# Teacher Status and Summary Metrics by Assignment run here against the fixture. Detailed Metrics by
# School, Summary Metrics by Subject Area and Detailed Metrics by Assignment have SQL tests only: the
# first two need grade, city and country-code tables and columns the fixture lacks, and the fixture
# MySQL's ONLY_FULL_GROUP_BY mode refuses the third.
defmodule ReportServer.Reports.Portal.AggregateTeacherLearnersDbTest do
  use ExUnit.Case, async: false

  @moduletag :portal_db

  alias ReportServer.{PortalDbs, PortalFixture}
  alias ReportServer.Accounts.User
  alias ReportServer.Reports.{ReportFilter, ReportQuery}
  alias ReportServer.Reports.Portal.{ResourceMetricsSummaryReport, TeacherStatusReport}

  @server PortalFixture.server()

  # teacher 38's class 606 holds ordinary student 81 (one run, 2026-04-10) and teacher learner 82
  # (two runs, 2026-04-12 and 2026-04-14)
  @filter %ReportFilter{filters: [:teacher], teacher: [38]}

  defp admin, do: %User{portal_server: @server, portal_is_admin: true}
  defp including_teacher_learners(filter), do: %{filter | include_teacher_learners: true}

  defp run(report, filter) do
    {:ok, query} = report.get_query(filter, admin())
    {:ok, sql} = ReportQuery.get_sql(query)
    {:ok, result} = PortalDbs.query(@server, sql)
    PortalDbs.map_columns_on_rows(result)
  end

  defp counts(row), do: Map.take(row, [:num_students_in_class, :num_students_started, :number_of_runs, :first_run, :last_run])

  test "Teacher Status counts no teacher learner by default" do
    assert [row] = run(TeacherStatusReport, @filter)

    assert counts(row) == %{
             num_students_in_class: 1,
             num_students_started: 1,
             number_of_runs: 1,
             first_run: ~D[2026-04-10],
             last_run: ~D[2026-04-10]
           }

    assert [row] = run(TeacherStatusReport, including_teacher_learners(@filter))

    assert counts(row) == %{
             num_students_in_class: 2,
             num_students_started: 2,
             number_of_runs: 3,
             first_run: ~D[2026-04-10],
             last_run: ~D[2026-04-14]
           }
  end

  test "a date range holding only a teacher learner's runs gives no row by default" do
    filter = %{@filter | start_date: "2026-04-11"}

    assert run(TeacherStatusReport, filter) == []

    assert [row] = run(TeacherStatusReport, including_teacher_learners(filter))
    assert {row.num_students_started, row.number_of_runs} == {1, 2}
  end

  test "Summary Metrics by Assignment counts no teacher learner by default" do
    assert [%{number_of_students: 1}] = run(ResourceMetricsSummaryReport, @filter)
    assert [%{number_of_students: 2}] = run(ResourceMetricsSummaryReport, including_teacher_learners(@filter))
  end
end
