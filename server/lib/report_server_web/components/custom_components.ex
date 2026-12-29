defmodule ReportServerWeb.CustomComponents do
  use Phoenix.Component

  import ReportServerWeb.CoreComponents

  alias ReportServer.Reports.AthenaFailure
  alias ReportServer.Reports.ReportFilter

  def portal_stats(assigns) do
    ~H"""
    <div>
      <div class="text-1xl font-semibold text-gray-800 mb-1">
        Current Stats for <a href={"https://#{@server}"} target="_blank"><%= @server %></a>
        <span class="text-gray-500 text-xs">(auto updates every minute)</span>
      </div>

      <div class="flex gap-4 flex-wrap">
        <.portal_stats_card label="Students" value={@stats.num_students} />
        <.portal_stats_card label="Teachers" value={@stats.num_teachers} />
        <.portal_stats_card label="Classes" value={@stats.num_classes} />
        <.portal_stats_card label="Activities" value={@stats.num_activities} />
        <.portal_stats_card label="Assignments" value={@stats.num_offerings} />
      </div>
    </div>
    """
  end

  def portal_stats_card(assigns) do
    ~H"""
    <div class="bg-white shadow-lg hover:shadow-xl transition-shadow duration-300 rounded-lg p-6 w-40 h-40 flex flex-col justify-center items-center">
      <h2 class="text-[#0592af] text-lg font-semibold"><%= @label %></h2>
      <div class="text-2xl font-bold text-[#fdc32d] mt-2">
        <.formatted_value value={@value} />
      </div>
    </div>
    """
  end

  # formats numbers with commas every three value places
  def formatted_value(assigns) do
    ~H"""
    <%= @value
      |> Integer.to_string()
      |> String.graphemes()
      |> Enum.reverse()
      |> Enum.chunk_every(3)
      |> Enum.join(",")
      |> String.reverse()
    %>
    """
  end

  @doc """
  Renders a navigation link in a square.

  ## Examples

      <.square_link navigate={~p"/reports"}>Reports</.back>
  """
  attr :navigate, :any, required: true
  attr :class, :string, default: nil
  slot :inner_block, required: true

  def square_link(assigns) do
    ~H"""
    <.link
      navigate={@navigate}
      class={["text-center rounded p-6 text-white text-xl w-40 h-40 bg-orange hover:bg-light-orange hover:text-orange hover:border hover:border-orange flex flex-col justify-center items-center font-bold hover:bg-blue-700", @class]}>
      <%= render_slot(@inner_block) %>
    </.link>
    """
  end

  @doc """
  Renders a square link with a description next to it.
  attr :navigate, :any, required: true
  attr :description, :string, required: true
  attr :inner_block, :any, required: true
  """
  def described_link(assigns) do
    ~H"""
    <div class="flex items-center my-4">
      <.square_link navigate={@navigate} class="flex-shrink-0">
        <%= render_slot(@inner_block) %>
      </.square_link>
      <div class="ml-4">
        <%= @description %>
      </div>
    </div>
    """
  end

  attr :filetype, :string, required: true
  attr :downloading, :string, default: nil

  def download_button(assigns) do
    ~H"""
      <button id={"report-download-button-#{@filetype}"} class="my-2 p-2 bg-rose-50 rounded text-sm disabled:opacity-50 disabled:cursor-not-allowed"
              phx-hook="ReportDownloadButton" phx-click="download_report" phx-value-filetype={@filetype}
              disabled={@downloading != nil}>
        <%= if @downloading == @filetype do %>
          <.icon name="hero-arrow-path" class="animate-spin" />
          Downloading as <%= String.upcase(@filetype) %>...
        <% else %>
          <.icon name="hero-arrow-down-tray" />
          Download as <%= String.upcase(@filetype) %>
        <% end %>
      </button>
    """
  end

  def sort_col_button(assigns) do
    icon = if assigns.column == assigns.primary_sort do
      if assigns.sort_direction == :asc do
        "hero-arrow-down"
      else
        "hero-arrow-up"
      end
    else
      "hero-arrows-up-down"
    end
    assigns = assign(assigns, :icon, icon)
    ~H"""
    <button type="button" phx-click="sort_column" phx-value-column={@column}>
      <.icon name={@icon} class="inline-block w-4 h-4 ml-1 cursor-pointer" />
    </button>
    """
  end

  @doc """
  Renders the report results header
  """
  attr :report, :any, required: true
  attr :report_run, :any, required: true
  attr :row_count, :integer, required: true
  attr :row_limit, :integer, required: true
  attr :downloading, :string, default: nil
  def report_header(assigns) do
    if assigns.report.type == :athena do
      if assigns.report_run.athena_query_state == "succeeded" do
        ~H"""
        <div class="flex justify-between items-center">
          <div>
          <strong>Note:</strong> Only CSV download is available for this report type.
          </div>
          <div>
            <.download_button filetype="csv" downloading={@downloading}/>
          </div>
        </div>
        """
      else
        ~H"""
        <div>
          Report status: <span class="font-bold capitalize"><%= @report_run.athena_query_state || "gathering information..." %></span>
        </div>
        <div role="status" class="mt-2">
          <div :if={@report_run.athena_query_error}>
            <div :if={guidance = AthenaFailure.guidance_for(@report, @report_run.athena_query_error)} class="font-bold">
              <%= guidance %>
            </div>
            <div class="mt-1 font-mono text-sm break-words"><%= @report_run.athena_query_error %></div>
            <div :if={@report_run.athena_query_id} class="mt-1 text-xs text-gray-600">
              Athena query id: <%= @report_run.athena_query_id %>
            </div>
          </div>
        </div>
        """
      end
    else
      ~H"""
      <div class="flex justify-between items-center">
        <strong>
          <.async_result :let={count} assign={@row_count}>
            <:loading>Counting records...</:loading>
            <:failed>There was an error in counting the records</:failed>
            <span>Total: <%= count %> rows.</span>
            <span :if={count > @row_limit}>Showing the first <%= @row_limit %>.</span>
          </.async_result>
        </strong>
        <span>
          <.download_button filetype="csv" downloading={@downloading}/>
          <.download_button filetype="json" downloading={@downloading}/>
        </span>
      </div>
      """
    end
  end

  @doc """
  Renders the report results
  """
  attr :report, :any, required: true
  attr :results, :any, required: true
  attr :primary_sort, :string, default: nil
  attr :sort_direction, :string, default: nil
  def report_results(assigns) do
    if assigns.report.type == :athena do
      ~H"""
      """
    else
      ~H"""
      <div class="bg-white text-sm">
        <table class="w-full border-collapse bg-white">
          <thead class="bg-gray-100 text-left leading-6 text-zinc-500">
            <tr>
              <th :for={col <- @results.columns} class={["p-2 whitespace-nowrap border-b capitalize", (if col == @primary_sort, do: "font-bold", else: "font-normal")]}>
                <%= String.replace(col, "_", " ") %>
                <.sort_col_button column={col} primary_sort={@primary_sort} sort_direction={@sort_direction} />
              </th>
            </tr>
          </thead>
          <tbody>
            <tr :for={row <- @results.rows} class="group hover:bg-zinc-200 even:bg-gray-50">
              <td :for={col <- row} class="p-2 font-normal border-b">
                <%= col %>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      """
    end
  end

  attr :report, :any, required: true
  def report_breadcrumbs(assigns) do
    ~H"""
    <span :for={{_slug, title, path} <- @report.parents}>
      <.link navigate={path} class="hover:underline"><%= title %></.link>
      <span>›</span>
    </span>
    <%= @report.title %>
    """
  end

  attr :previous, :any, required: true
  attr :current, :string, required: true
  def breadcrumbs(assigns) do
    ~H"""
    <span :for={{title, path} <- @previous}>
      <.link navigate={path} class="hover:underline"><%= title %></.link>
      <span>›</span>
    </span>
    <%= @current %>
    """
  end

  attr :filter, :string, required: true
  def report_filter_label(assigns) do
    label = case assigns.filter do
      "class" -> "Classes"
      "country" -> "Countries"
      "subject_area" -> "Subject Areas"
      _ -> "#{String.capitalize(assigns.filter)}s"
    end
    assigns = assign(assigns, :label, label)
    ~H"""
    <%= @label %>
    """
  end

  attr :report_run, :any, required: true
  # a programmatically created run (API/console) can have a nil report_filter;
  # render it as the empty filter instead of crashing the runs tables
  def report_filter_values(assigns) do
    assigns = assign(assigns, :report_filter, assigns.report_run.report_filter || %ReportFilter{})
    ~H"""
    <div class="table">
      <div class="table-row" :for={filter <- Enum.reverse(@report_filter.filters)}>
        <div class="table-cell capitalize font-bold"><.report_filter_label filter={filter} /></div>
        <div class="table-cell pl-3"><%= Enum.join(Map.values(@report_run.report_filter_values[filter] || %{}), ", ") %></div>
      </div>
      <div class="table-row" :if={String.length(@report_filter.start_date || "") > 0}>
        <div class="table-cell capitalize font-bold">Start Date</div>
        <div class="table-cell pl-3"><%= @report_filter.start_date %></div>
      </div>
      <div class="table-row" :if={String.length(@report_filter.end_date || "") > 0}>
        <div class="table-cell capitalize font-bold">End Date</div>
        <div class="table-cell pl-3"><%= @report_filter.end_date %></div>
      </div>
      <div class="table-row" :if={ReportFilter.app_list(@report_filter.app) != []}>
        <div class="table-cell capitalize font-bold">Application</div>
        <div class="table-cell pl-3"><%= Enum.join(ReportFilter.app_list(@report_filter.app), ", ") %></div>
      </div>
      <div class="table-row" :if={@report_filter.exclude_internal}>
        <div class="table-cell capitalize font-bold">Exclude CC users</div>
        <div class="table-cell pl-3">True</div>
      </div>
      <div class="table-row" :if={@report_filter.hide_names}>
        <div class="table-cell capitalize font-bold">Hide Names</div>
        <div class="table-cell pl-3">True</div>
      </div>
      <div class="table-row" :if={@report_filter.remove_open_response_urls}>
        <div class="table-cell capitalize font-bold">Remove Open Response Links</div>
        <div class="table-cell pl-3">True</div>
      </div>
      <div class="table-row" :if={@report_filter.include_teacher_learners}>
        <div class="table-cell capitalize font-bold">Include Learner Mode Accounts</div>
        <div class="table-cell pl-3">True</div>
      </div>
    </div>
    """
  end

  attr :timestamp, :string, required: true
  def relative_time(assigns) do
    now = DateTime.utc_now() |> DateTime.to_unix()
    diff = now - DateTime.to_unix(assigns.timestamp)

    relative_time_result = cond do
      diff < 60 ->
        "Just now"

      diff < 3600 ->
        minutes = div(diff, 60)
        "#{minutes} #{pluralize(minutes, "minute")} ago"

      diff < 86_400 ->
        hours = div(diff, 3600)
        "#{hours} #{pluralize(hours, "hour")} ago"

      true ->
        days = div(diff, 86_400)
        "#{days} #{pluralize(days, "day")} ago"
    end

    assigns = assign(assigns, :relative_time_result, relative_time_result)

    ~H"<%= @relative_time_result %>"
  end

  attr :report_runs, :any, required: true
  attr :include_report_titles, :boolean, default: false
  attr :include_user, :boolean, default: false
  def report_runs(assigns) do
    report_titles = Enum.reduce(assigns.report_runs, %{}, fn %{report_slug: report_slug}, acc ->
      report = ReportServer.Reports.Tree.find_report(report_slug)
      title = if report, do: report.title, else: "Unknown report: #{report_slug}"
      Map.put(acc, report_slug, title)
    end)
    assigns = assign(assigns, :report_titles, report_titles)

    ~H"""
      <table class="w-full border-collapse bg-white text-sm">
        <thead class="bg-gray-100 text-left leading-6 text-zinc-500">
          <tr>
            <th class="p-2 font-normal border-b">Run</th>
            <th class="p-2 font-normal border-b" :if={@include_user}>User</th>
            <th class="p-2 font-normal border-b" :if={@include_report_titles}>Report</th>
            <th class="p-2 font-normal border-b">Filters</th>
            <th class="p-2 font-normal border-b">Ran</th>
            <th class="p-2 font-normal border-b"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          <tr :for={report_run <- @report_runs} class="group hover:bg-zinc-200 even:bg-gray-50">
            <td class="p-2 font-normal border-b align-top"><.link class="underline" href={"/reports/runs/#{report_run.id}"}><%= report_run.id %></.link></td>
            <td class="p-2 font-normal border-b align-top" :if={@include_user}><%= report_run.user.portal_first_name %> <%= report_run.user.portal_last_name %></td>
            <td class="p-2 font-normal border-b align-top" :if={@include_report_titles}><%= @report_titles[report_run.report_slug] %></td>
            <td class="p-2 font-normal border-b align-top"><.report_filter_values report_run={report_run} /></td>
            <td class="p-2 font-normal border-b align-top"><.relative_time timestamp={report_run.inserted_at} /></td>
            <td class="p-2 font-normal border-b align-top"><.duplicate_run_button report_run={report_run} /></td>
          </tr>
        </tbody>
      </table>
    """
  end

  attr :report_run, :any, required: true
  def duplicate_run_button(assigns) do
    ~H"""
      <button
        type="button"
        class="whitespace-nowrap rounded bg-zinc-100 px-2 py-1 hover:bg-zinc-300"
        phx-click="duplicate"
        phx-value-id={@report_run.id}
        aria-label={"Duplicate run #{@report_run.id}"}
      >
        Duplicate
      </button>
    """
  end

  attr :user, :any, required: true
  def user_info(assigns) do
    ~H"""
      <div><%= @user.portal_first_name %> <%= @user.portal_last_name %></div>
      <div class="text-xs">
        <%= @user.portal_server %>
        <span :if={@user.portal_is_admin}>(admin)</span>
        <span :if={!@user.portal_is_admin && @user.portal_is_project_admin}>(project admin)</span>
        <span :if={!@user.portal_is_admin && !@user.portal_is_project_admin && @user.portal_is_project_researcher }>(researcher)</span>
      </div>
    """
  end

  defp pluralize(count, word) do
    if count == 1, do: word, else: word <> "s"
  end

  attr :page, :integer, required: true
  attr :total_pages, :integer, required: true
  attr :path_fun, :any, required: true, doc: "fn page -> patch path; must return the no-param path for page 1"
  attr :label, :string, default: "pagination", doc: "accessible name; make it unique when more than one pager is on a page"

  def pager(assigns) do
    assigns = assign(assigns, :items, pager_items(assigns.page, assigns.total_pages))

    ~H"""
    <nav :if={@total_pages > 1} aria-label={@label} class="flex items-center gap-1 my-4 text-sm">
      <.link :if={@page > 1} patch={@path_fun.(@page - 1)} aria-label="Previous page" class="px-2 py-1 border border-zinc-500 rounded bg-white text-zinc-800 hover:bg-zinc-200">Previous</.link>
      <span :if={@page == 1} class="px-2 py-1 border border-zinc-300 rounded bg-white text-zinc-500">Previous</span>
      <%= for item <- @items do %>
        <span :if={item == :ellipsis} aria-hidden="true" class="px-1">&#8230;</span>
        <.link
          :if={is_integer(item)}
          patch={@path_fun.(item)}
          aria-label={"Page #{item}"}
          aria-current={if item == @page, do: "page"}
          class={["px-2 py-1 border rounded", item == @page && "bg-dark-orange text-white border-dark-orange", item != @page && "border-zinc-500 bg-white text-zinc-800 hover:bg-zinc-200"]}
        >
          <%= item %>
        </.link>
      <% end %>
      <.link :if={@page < @total_pages} patch={@path_fun.(@page + 1)} aria-label="Next page" class="px-2 py-1 border border-zinc-500 rounded bg-white text-zinc-800 hover:bg-zinc-200">Next</.link>
      <span :if={@page == @total_pages} class="px-2 py-1 border border-zinc-300 rounded bg-white text-zinc-500">Next</span>
    </nav>
    """
  end

  defp pager_items(page, total_pages) do
    [1, page - 1, page, page + 1, total_pages]
    |> Enum.filter(&(&1 >= 1 and &1 <= total_pages))
    |> Enum.uniq()
    |> Enum.sort()
    |> Enum.chunk_every(2, 1, :discard)
    |> Enum.reduce([1], fn [a, b], acc ->
      acc ++ if b - a > 1, do: [:ellipsis, b], else: [b]
    end)
  end

  attr :tokens, :list, required: true
  attr :caption, :string, required: true, doc: "accessible table name (rendered sr-only)"
  attr :include_user, :boolean, default: false, doc: "admin view prepends a User column"

  def token_table(assigns) do
    ~H"""
    <table class="w-full border-collapse bg-white text-sm">
      <caption class="sr-only"><%= @caption %></caption>
      <thead class="bg-gray-100 text-left leading-6 text-zinc-600">
        <tr>
          <th :if={@include_user} scope="col" class="p-2 font-normal border-b">User</th>
          <th scope="col" class="p-2 font-normal border-b">Label</th>
          <th scope="col" class="p-2 font-normal border-b">Created</th>
          <%!-- "Last used" is a freshness marker, not an exact last-request time: touch_api_token/1
                is thresholded at 60s to avoid a row UPDATE per request, so this can lag the true
                last use by up to a minute. Keep the display minute-granular; don't add seconds. --%>
          <th scope="col" class="p-2 font-normal border-b">Last used</th>
          <th scope="col" class="p-2 font-normal border-b"><span class="sr-only">Revoke</span></th>
        </tr>
      </thead>
      <tbody>
        <tr :for={token <- @tokens} class="group hover:bg-zinc-200 even:bg-gray-50">
          <td :if={@include_user} class="p-2 font-normal border-b align-top">
            <%= token.user.portal_first_name %> <%= token.user.portal_last_name %> (<%= token.user.portal_email %>)
          </td>
          <td class="p-2 font-normal border-b align-top"><%= token.label || "—" %></td>
          <td class="p-2 font-normal border-b align-top">
            <time datetime={DateTime.to_iso8601(token.inserted_at)}>
              <%= Calendar.strftime(token.inserted_at, "%Y-%m-%d %H:%M UTC") %>
            </time>
          </td>
          <td class="p-2 font-normal border-b align-top">
            <%= if token.last_used_at do %>
              <time datetime={DateTime.to_iso8601(token.last_used_at)}>
                <%= Calendar.strftime(token.last_used_at, "%Y-%m-%d %H:%M UTC") %>
              </time>
            <% else %>
              Never used
            <% end %>
          </td>
          <td class="p-2 font-normal border-b align-top">
            <button
              type="button"
              phx-click="revoke"
              phx-value-id={token.id}
              data-confirm={"Revoke #{token_descriptor(token)}? The machine using it will need a new token."}
              aria-label={"Revoke #{token_descriptor(token)}"}
              class="rounded px-2 py-1 border border-rose-600 text-rose-700 text-sm hover:bg-rose-600 hover:text-white"
            >
              Revoke
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    """
  end

  defp token_descriptor(token) do
    label_part = if token.label, do: "the token labeled '#{token.label}'", else: "the unlabeled token"
    created = Calendar.strftime(token.inserted_at, "%Y-%m-%d %H:%M UTC")

    used =
      if token.last_used_at do
        "last used " <> Calendar.strftime(token.last_used_at, "%Y-%m-%d %H:%M UTC")
      else
        "never used"
      end

    "#{label_part} (created #{created}, #{used}, ##{token.id})"
  end

end
