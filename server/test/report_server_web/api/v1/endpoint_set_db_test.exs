defmodule ReportServerWeb.Api.V1.EndpointSetDbTest do
  use ExUnit.Case, async: false

  @moduletag :portal_db

  alias ReportServer.Accounts.User
  alias ReportServer.PortalFixture
  alias ReportServer.Reports.{ReportFilter, ReportRun}
  alias ReportServerWeb.Api.V1.EndpointSet

  defp admin, do: %User{portal_server: PortalFixture.server(), portal_is_admin: true}

  defp learner_ids(report_filter) do
    run = %ReportRun{report_slug: "student-answers", report_filter: report_filter}
    assert {:ok, learners} = EndpointSet.fetch_learners(admin(), run)
    learners |> Enum.map(& &1.learner_id) |> Enum.sort()
  end

  test "a stored run's run-keyed exports leave teacher learners out unless the run includes them" do
    filter = %ReportFilter{filters: [:class], class: [602]}

    assert learner_ids(filter) == [904]
    assert learner_ids(%{filter | include_teacher_learners: true}) == [903, 904]
  end
end
