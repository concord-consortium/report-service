defmodule ReportServerWeb.Api.V1.ReportJSON do
  alias ReportServer.AthenaDB
  alias ReportServer.Reports.{AthenaFailure, Report, ReportFilter, ReportRun, Tree}
  alias ReportServerWeb.Api.V1.Params

  def index(report_runs, limit) do
    %{
      items: Enum.map(report_runs, &run_json/1),
      next_page_token: next_page_token(report_runs, limit)
    }
  end

  def show(report_run), do: run_json(report_run)

  def download(download_url, filename) do
    %{download_url: download_url, filename: filename, expires_in_seconds: AthenaDB.download_url_ttl_seconds()}
  end

  defp next_page_token(report_runs, limit) when length(report_runs) < limit, do: nil
  defp next_page_token(report_runs, _limit), do: Params.encode_page_token(List.last(report_runs).id)

  defp run_json(report_run = %ReportRun{}) do
    report = Tree.find_report(report_run.report_slug)

    %{
      id: report_run.id,
      report_slug: report_run.report_slug,
      report_type: report_type(report),
      execution: execution(report),
      report_filter: report_filter_json(report_run.report_filter),
      report_filter_values: report_run.report_filter_values || %{},
      athena_query_id: report_run.athena_query_id,
      athena_query_state: report_run.athena_query_state,
      athena_query_error: report_run.athena_query_error,
      athena_query_guidance: AthenaFailure.guidance_for(report, report_run.athena_query_error),
      inserted_at: DateTime.to_iso8601(report_run.inserted_at),
      updated_at: DateTime.to_iso8601(report_run.updated_at)
    }
  end

  def report_filter_json(nil), do: report_filter_json(%ReportFilter{})
  def report_filter_json(report_filter = %ReportFilter{}) do
    base = %{
      filters: Enum.map(report_filter.filters, &to_string/1),
      app: ReportFilter.app_list(report_filter.app),
      start_date: presence(report_filter.start_date),
      end_date: presence(report_filter.end_date),
      hide_names: !!report_filter.hide_names,
      exclude_internal: !!report_filter.exclude_internal,
      remove_open_response_urls: !!report_filter.remove_open_response_urls,
      include_teacher_learners: !!report_filter.include_teacher_learners
    }

    Enum.reduce(ReportFilter.dimensions(), base, fn dimension, acc ->
      Map.put(acc, dimension, Map.get(report_filter, dimension))
    end)
  end

  defp presence(""), do: nil
  defp presence(value), do: value

  # answers | usage | log, declared on Athena report modules. Portal reports declare none, so
  # report_type is null for Portal runs (a documented, expected value, not an error).
  defp report_type(%Report{api_report_type: api_report_type}) when api_report_type != nil,
    do: to_string(api_report_type)

  defp report_type(_report), do: nil

  # "async" for Athena runs (result fetched later via presigned URL), "sync" for Portal runs
  # (CSV computed and streamed on /download request). Sourced from the report module type.
  defp execution(%Report{type: :portal}), do: "sync"
  defp execution(_report), do: "async"
end
