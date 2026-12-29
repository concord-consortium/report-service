defmodule ReportServer.Reports.Portal.ResourceMetricsDetailsReportTest do
  use ExUnit.Case, async: true

  alias ReportServer.Accounts.User
  alias ReportServer.Reports.{ReportFilter, ReportQuery}
  alias ReportServer.Reports.Portal.ResourceMetricsDetailsReport

  defp normalized_sql({:ok, query = %ReportQuery{}}) do
    {:ok, sql} = ReportQuery.get_sql(query)
    sql |> String.replace(~r/\s+/, " ") |> String.trim()
  end

  defp test_user, do: %User{portal_server: "portal.example.com", portal_is_admin: true}

  test "leaves teacher learners out of the class membership by default and keeps them when included" do
    filter = %ReportFilter{filters: [:teacher], teacher: [3]}
    default = normalized_sql(ResourceMetricsDetailsReport.get_query(filter, test_user()))
    included = normalized_sql(ResourceMetricsDetailsReport.get_query(%{filter | include_teacher_learners: true}, test_user()))

    assert String.contains?(default,
             "left join portal_student_clazzes psc on (psc.clazz_id = pc.id and exists (select 1 from portal_students tl where tl.id = psc.student_id and tl.is_teacher_preview_student = 0))")
    assert String.contains?(included, "left join portal_student_clazzes psc on (psc.clazz_id = pc.id)")
    refute String.contains?(included, "is_teacher_preview_student")
  end
end
