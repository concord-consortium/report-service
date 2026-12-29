defmodule ReportServer.Reports.Portal.TeacherStatusReportTest do
  use ExUnit.Case, async: true

  alias ReportServer.Reports.{ReportFilter, ReportQuery}
  alias ReportServer.Reports.Portal.TeacherStatusReport
  alias ReportServer.Accounts.User

  defp sql_for(user) do
    filter = %ReportFilter{filters: [:teacher], teacher: [3], exclude_internal: false}
    {:ok, query} = TeacherStatusReport.get_query(filter, user)
    {:ok, sql} = ReportQuery.get_sql(query)
    sql
  end

  test "a super-admin applies no project scoping" do
    sql = sql_for(%User{portal_server: "portal.example.com", portal_is_admin: true})
    refute sql =~ "project_id IN"
    refute sql =~ "1 = 0"
  end

  test "a user with no allowed projects constrains to zero rows with valid SQL, not IN ()" do
    # all role flags false -> get_allowed_project_ids/1 returns :none with no portal-DB call
    sql = sql_for(%User{portal_server: "portal.example.com"})
    assert sql =~ "1 = 0"
    refute sql =~ "IN ()"
  end

  test "leaves teacher learners out of the class membership and the class count by default and keeps them when included" do
    user = %User{portal_server: "portal.example.com", portal_is_admin: true}
    filter = %ReportFilter{filters: [:teacher], teacher: [3], exclude_internal: false}

    {:ok, default_query} = TeacherStatusReport.get_query(filter, user)
    {:ok, default} = ReportQuery.get_sql(default_query)
    {:ok, included_query} = TeacherStatusReport.get_query(%{filter | include_teacher_learners: true}, user)
    {:ok, included} = ReportQuery.get_sql(included_query)

    assert default =~
             "left join portal_student_clazzes psc on (psc.clazz_id = pc.id and exists (select 1 from portal_students tl where tl.id = psc.student_id and tl.is_teacher_preview_student = 0))"
    assert default =~ "where psc2.clazz_id = pc.id and pst2.is_teacher_preview_student = 0)"
    assert included =~ "left join portal_student_clazzes psc on (psc.clazz_id = pc.id)"
    assert included =~ "where psc2.clazz_id = pc.id)"
    refute included =~ "is_teacher_preview_student"
  end
end
