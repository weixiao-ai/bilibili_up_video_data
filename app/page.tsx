"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildExecutiveContext,
  buildBehaviorSeries,
  buildVideoExportRows,
  confirmDateSelection,
  resolveTimeSelection,
  restoredDateDraft,
  type DashboardExport,
  type TimeSelection,
} from "./dashboard-data";
import { DASHBOARD_REFRESH_MS, dashboardApiUrl, dashboardDataForSelection, dashboardSelectionKey, isCurrentDashboardRequest, type DashboardApiMeta, type DashboardApiResponse } from "./dashboard-api";
import { animationEnabled, playbackAxisMax } from "./chart-utils";

const ReactECharts = dynamic(() => import("echarts-for-react"), { ssr: false });
type TrendMode = "playback" | "behavior" | "online";
type BehaviorKey = "like" | "coin" | "favorite" | "share";

const behaviorMeta: Record<BehaviorKey, { label: string; color: string }> = {
  like: { label: "点赞", color: "#ff453a" },
  coin: { label: "投币", color: "#ffd60a" },
  favorite: { label: "收藏", color: "#bf5af2" },
  share: { label: "分享", color: "#30d158" },
};

const emptyDashboard: DashboardExport = {
  source: { dataKind: "database_export_v2", database: "bilibili_data_v2", tables: ["videos", "video_metric_snapshot"], exportedAt: "", expectedVideoCount: 0 },
  videos: [], snapshots: [],
};

function number(value: number | null, signed = false) {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${signed && value > 0 ? "+" : ""}${new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(value)}`;
}

function percent(value: number | null) {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
}

function beijing(value: string | Date | null, withDate = true) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", ...(withDate ? { month: "2-digit", day: "2-digit" } : {}), hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

function published(value: string) {
  if (!Number.isFinite(Date.parse(value))) return "发布时间未知";
  return new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}

function safeCover(value?: string) { return value?.replace(/^http:/, "https:") || ""; }
function safeFileName(value: string) { return value.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").slice(0, 64); }

function writeDashboardUrl(selection: TimeSelection, bvid: string, replace = false) {
  const url = new URL(window.location.href); url.search = "";
  if (selection.mode === "date") url.searchParams.set("date", selection.date); else url.searchParams.set("range", "24h");
  if (bvid) url.searchParams.set("bvid", bvid);
  window.history[replace ? "replaceState" : "pushState"]({}, "", url);
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update(); media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function Cover({ src, className = "" }: { src?: string; className?: string }) {
  const cover = safeCover(src);
  return <div className={`cover ${className}`}>{cover ? <img src={cover} alt="" referrerPolicy="no-referrer" loading="lazy" /* eslint-disable-line @next/next/no-img-element -- B站封面必须直连并禁用Referer */ /> : <span>B</span>}</div>;
}

function MetricCard({ label, value, note, detail, accent = false }: { label: string; value: string; note: string; detail?: React.ReactNode; accent?: boolean }) {
  return <article className={`metric-card ${accent ? "accent" : ""}`}><span>{label}</span><strong>{value}</strong><p>{note}</p>{detail ? <div className="metric-comparisons">{detail}</div> : null}</article>;
}

export default function Home() {
  const [dashboardData, setDashboardData] = useState<DashboardExport | null>(null);
  const [resolvedKey, setResolvedKey] = useState<string | null>(null);
  const [apiMeta, setApiMeta] = useState<DashboardApiMeta | null>(null);
  const [dataWarning, setDataWarning] = useState<string | null>(null);
  const [fatalError, setFatalError] = useState<{ key: string; message: string } | null>(null);
  const [dataLoading, setDataLoading] = useState(true);
  const [retryToken, setRetryToken] = useState(0);
  const [restored, setRestored] = useState(false);
  const [timeSelection, setTimeSelection] = useState<TimeSelection>({ mode: "24h" });
  const [dateDraft, setDateDraft] = useState("");
  const [selectedBvid, setSelectedBvid] = useState("");
  const [trendMode, setTrendMode] = useState<TrendMode>("playback");
  const [behaviors, setBehaviors] = useState<Record<BehaviorKey, boolean>>({ like: true, coin: false, favorite: false, share: false });
  const [toast, setToast] = useState<string | null>(null);
  const [titlePickerOpen, setTitlePickerOpen] = useState(false);
  const [titleQuery, setTitleQuery] = useState("");
  const reducedMotion = useMedia("(prefers-reduced-motion: reduce)");
  const mobile = useMedia("(max-width: 720px)");
  const requestedKey = dashboardSelectionKey(timeSelection);
  const currentData = dashboardDataForSelection(dashboardData, resolvedKey, timeSelection);
  const dashboardDataRef = useRef(dashboardData);
  const resolvedKeyRef = useRef(resolvedKey);
  const context = useMemo(() => buildExecutiveContext(currentData ?? emptyDashboard, timeSelection, selectedBvid), [currentData, timeSelection, selectedBvid]);
  const availableRange = apiMeta?.available_date_range ?? { min: null, max: null };

  useEffect(() => { dashboardDataRef.current = dashboardData; resolvedKeyRef.current = resolvedKey; }, [dashboardData, resolvedKey]);

  useEffect(() => {
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      const resolvedSelection = resolveTimeSelection(params, null, null).selection;
      const requestedBvid = params.get("bvid") ?? "";
      setTimeSelection(resolvedSelection); setDateDraft(restoredDateDraft(resolvedSelection)); setSelectedBvid(requestedBvid); setRestored(true);
      writeDashboardUrl(resolvedSelection, requestedBvid, true);
    };
    restore(); window.addEventListener("popstate", restore); return () => window.removeEventListener("popstate", restore);
  }, []);

  useEffect(() => {
    if (!restored) return;
    let disposed = false;
    let activeController: AbortController | null = null;
    let latestRequestId = 0;
    const requestSelection: TimeSelection = requestedKey === "latest" ? { mode: "24h" } : { mode: "date", date: requestedKey.slice(5) };
    const refresh = async (silent: boolean) => {
      activeController?.abort();
      const controller = new AbortController(); activeController = controller;
      const requestId = ++latestRequestId;
      if (!silent) setDataLoading(true);
      setFatalError((current) => current?.key === requestedKey ? null : current);
      try {
        const response = await fetch(dashboardApiUrl(requestSelection), { signal: controller.signal, cache: "no-store", headers: { accept: "application/json" } });
        const payload = await response.json() as DashboardApiResponse | { error?: string };
        if (!response.ok || !("data" in payload)) throw new Error("error" in payload && payload.error ? payload.error : "数据服务暂时不可用");
        if (isCurrentDashboardRequest(requestedKey, requestId, requestedKey, latestRequestId) && !disposed) {
          setDashboardData(payload.data); setResolvedKey(requestedKey); setApiMeta(payload.meta); setDataWarning(payload.meta.warning); setFatalError(null);
        }
      } catch (error) {
        if (!disposed && requestId === latestRequestId && !(error instanceof DOMException && error.name === "AbortError")) {
          const message = error instanceof Error ? error.message : "数据刷新暂时失败";
          if (dashboardDataRef.current && resolvedKeyRef.current === requestedKey) setDataWarning(message);
          else { setDataWarning(null); setFatalError({ key: requestedKey, message }); }
        }
      } finally {
        if (activeController === controller) activeController = null;
        if (!disposed && requestId === latestRequestId) setDataLoading(false);
      }
    };
    void refresh(false);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(true); }, DASHBOARD_REFRESH_MS);
    const visibleRefresh = () => { if (document.visibilityState === "visible") void refresh(true); };
    document.addEventListener("visibilitychange", visibleRefresh);
    return () => { disposed = true; latestRequestId += 1; activeController?.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", visibleRefresh); };
  }, [requestedKey, restored, retryToken]);

  useEffect(() => {
    if (!currentData || !context.selectedBvid || selectedBvid === context.selectedBvid) return;
    const reconcile = () => { setSelectedBvid(context.selectedBvid); writeDashboardUrl(timeSelection, context.selectedBvid, true); };
    reconcile();
  }, [context.selectedBvid, currentData, selectedBvid, timeSelection]);

  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(null), 3600); return () => window.clearTimeout(timer); }, [toast]);
  useEffect(() => {
    if (!titlePickerOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setTitlePickerOpen(false); };
    document.addEventListener("keydown", closeOnEscape);
    return () => { document.body.style.overflow = previousOverflow; document.removeEventListener("keydown", closeOnEscape); };
  }, [titlePickerOpen]);

  const selectVideo = (bvid: string) => { setSelectedBvid(bvid); setTitlePickerOpen(false); setTitleQuery(""); writeDashboardUrl(timeSelection, bvid); };
  const selectTime = (selection: TimeSelection) => {
    setTimeSelection(selection); setDateDraft(restoredDateDraft(selection)); writeDashboardUrl(selection, selectedBvid);
  };
  const changeDate = (value: string) => {
    setDateDraft(value); if (!value) return;
    const selection = confirmDateSelection(value, availableRange.min, availableRange.max);
    if (!selection) { setToast(`可用采集日期为${availableRange.min ?? "—"}至${availableRange.max ?? "—"}`); return; }
    selectTime(selection);
  };

  const titleOptions = useMemo(() => {
    const term = titleQuery.trim().toLocaleLowerCase();
    return context.availableVideos.filter((video) => !term || video.title.toLocaleLowerCase().includes(term)).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  }, [context.availableVideos, titleQuery]);
  const points = context.rangePoints;
  const labels = points.map((point) => beijing(point.endAt));
  const currentViewValues = points.map((point) => point.deltas.view);
  const sharedPlaybackAxisMax = playbackAxisMax(currentViewValues, context.yesterdaySeries);
  const common = {
    animation: animationEnabled(reducedMotion),
    backgroundColor: "transparent",
    grid: { left: mobile ? 46 : 60, right: mobile ? 48 : 72, top: 54, bottom: 44, containLabel: true },
    tooltip: { trigger: "axis", confine: true, backgroundColor: "rgba(28,28,30,.96)", borderColor: "#38383a", textStyle: { color: "#f5f5f7" }, formatter: (items: Array<{ dataIndex: number; seriesName: string; value: number | { value?: number } | null }>) => {
      const point = points[items[0]?.dataIndex]; if (!point) return "";
      const values = items.map((item) => { const raw = typeof item.value === "object" && item.value ? item.value.value : item.value; return `${item.seriesName}　${number(typeof raw === "number" ? raw : null, item.seriesName !== "瞬时在线")}`; }).join("<br/>");
      return `${beijing(point.startAt)}—${beijing(point.endAt)}<br/>${values}`;
    } },
    xAxis: { type: "category", data: labels, axisTick: { show: false }, axisLine: { lineStyle: { color: "#38383a" } }, axisLabel: { color: "#8e8e93", hideOverlap: true } },
  };
  const viewSeries = { name: "小时新增播放", type: "line", yAxisIndex: 0, data: currentViewValues, smooth: false, connectNulls: false, showSymbol: true, symbol: "circle", symbolSize: 6, lineStyle: { width: 2.5, color: "#0a84ff" }, itemStyle: { color: "#0a84ff", borderColor: "#111113", borderWidth: 1.5 }, emphasis: { focus: "series", scale: 1.35 } };
  const playbackOption = {
    ...common,
    legend: { data: ["小时新增播放", "昨日同时段"], textStyle: { color: "#a1a1a6" }, right: 8, top: 4 },
    yAxis: [{ type: "value", name: "小时新增播放", min: 0, max: sharedPlaybackAxisMax, nameTextStyle: { color: "#a1a1a6" }, axisLabel: { color: "#a1a1a6" }, axisLine: { lineStyle: { color: "#636366" } }, splitLine: { lineStyle: { color: "rgba(255,255,255,.06)" } } }],
    series: [viewSeries, { name: "昨日同时段", type: "line", yAxisIndex: 0, smooth: false, connectNulls: false, showSymbol: true, symbol: "circle", symbolSize: 7, data: context.yesterdaySeries, lineStyle: { width: 2, type: "dashed", color: "#ff9f0a" }, itemStyle: { color: "#ff9f0a", borderColor: "#111113", borderWidth: 2 } }],
  };
  const enabledBehaviorSeries = buildBehaviorSeries(points, behaviors);
  const behaviorAxisVisible = enabledBehaviorSeries.length > 0;
  const behaviorAxisColor = enabledBehaviorSeries.length === 1 ? behaviorMeta[enabledBehaviorSeries[0].key].color : "#a1a1a6";
  const behaviorValues = enabledBehaviorSeries.flatMap(({ values }) => values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0));
  const behaviorAxisMax = Math.max(1, Math.ceil((behaviorValues.length ? Math.max(...behaviorValues) : 0) * 1.15));
  const behaviorBarWidth = enabledBehaviorSeries.length <= 1 ? 8 : enabledBehaviorSeries.length === 2 ? 6 : 4;
  const behaviorViewSeries = { name: "小时新增播放", type: "line", yAxisIndex: 0, data: currentViewValues, smooth: false, connectNulls: false, showSymbol: false, lineStyle: { width: 2, color: "#0a84ff", opacity: .7 }, emphasis: { focus: "series" } };
  const behaviorOption = {
    ...common,
    legend: { show: false },
    yAxis: [
      { type: "value", name: "新增播放", min: 0, nameTextStyle: { color: "#0a84ff" }, axisLabel: { color: "#0a84ff" }, splitLine: { lineStyle: { color: "rgba(255,255,255,.06)" } } },
      { type: "value", show: behaviorAxisVisible, name: behaviorAxisVisible ? "行为新增" : "", min: 0, max: behaviorAxisMax, nameTextStyle: { color: behaviorAxisColor }, axisLine: { show: behaviorAxisVisible, lineStyle: { color: behaviorAxisColor } }, axisTick: { show: behaviorAxisVisible }, axisLabel: { show: behaviorAxisVisible, color: behaviorAxisColor }, splitLine: { show: false } },
    ],
    series: [behaviorViewSeries, ...enabledBehaviorSeries.map(({ key, values }) => ({ name: behaviorMeta[key].label, type: "bar", yAxisIndex: 1, data: values, barWidth: behaviorBarWidth, barMaxWidth: 10, barGap: "24%", barCategoryGap: "64%", itemStyle: { color: behaviorMeta[key].color, opacity: .72, borderRadius: [3, 3, 0, 0] }, emphasis: { itemStyle: { opacity: 1 } } }))],
  };
  const onlineOption = {
    ...common,
    legend: { data: ["小时新增播放", "瞬时在线"], textStyle: { color: "#a1a1a6" }, right: 8, top: 4 },
    yAxis: [
      { type: "value", name: "新增播放", min: 0, nameTextStyle: { color: "#0a84ff" }, axisLabel: { color: "#0a84ff" }, splitLine: { lineStyle: { color: "rgba(255,255,255,.06)" } } },
      { type: "value", name: "瞬时在线", min: 0, nameTextStyle: { color: "#64d2ff" }, axisLabel: { color: "#64d2ff" }, splitLine: { show: false } },
    ],
    series: [viewSeries, { name: "瞬时在线", type: "line", yAxisIndex: 1, connectNulls: false, smooth: .2, data: points.map((point) => point.totals.online), lineStyle: { width: 2.5, color: "#64d2ff" }, itemStyle: { color: "#64d2ff" } }],
  };
  const chartOption = trendMode === "playback" ? playbackOption : trendMode === "behavior" ? behaviorOption : onlineOption;

  async function exportXlsx() {
    if (!context.selectedVideo || !currentData) return;
    const rows = buildVideoExportRows(currentData, context.selectedVideo.bvid, timeSelection, false);
    if (!rows.length) { setToast("当前范围没有可导出的快照"); return; }
    const XLSX = await import("xlsx");
    const sheet = XLSX.utils.json_to_sheet(rows);
    sheet["!cols"] = Object.keys(rows[0]).map((key) => ({ wch: Math.min(Math.max(key.length + 4, 14), key === "标题" ? 48 : 28) }));
    const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, sheet, "视频小时数据");
    const stamp = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date()).replace(/\D/g, "");
    const range = timeSelection.mode === "date" ? timeSelection.date : "近24小时";
    XLSX.writeFile(book, `${safeFileName(context.selectedVideo.title)}_${context.selectedVideo.bvid}_${range}_${stamp}.xlsx`);
    setToast(`已导出${rows.length}条快照`);
  }

  const hourRange = context.latestHour ? `${beijing(context.latestHour.startAt)}—${beijing(context.latestHour.endAt)}` : "没有45—75分钟完整区间";
  const activeFatalError = !currentData && fatalError?.key === requestedKey ? fatalError.message : null;
  return <main className="dashboard-shell">
    {toast ? <div className="toast" role="status">{toast}</div> : null}
    <header className="topbar"><div className="brand"><i>▶</i><div><h1>Creator Pulse</h1><p>B站视频小时监控</p></div></div><div className="time-control"><button className={timeSelection.mode === "24h" ? "active" : ""} onClick={() => selectTime({ mode: "24h" })}>近24小时</button><label className={timeSelection.mode === "date" ? "active" : ""}><span>采集日期</span><input type="date" min={availableRange.min ?? undefined} max={availableRange.max ?? undefined} value={dateDraft} onChange={(event) => changeDate(event.currentTarget.value)} /></label></div></header>
    {!currentData ? activeFatalError ? <section className="data-unavailable" role="alert"><span>数据暂不可用</span><h2>这次没有拿到可展示的数据</h2><p>{activeFatalError}</p><button onClick={() => setRetryToken((value) => value + 1)}>重新加载</button></section> : <div className="data-notice" role="status">{dataLoading ? "正在读取最新采集数据…" : "正在切换采集范围…"}</div> : <>
    {dataWarning || apiMeta?.stale ? <div className="data-notice warning" role="status">{dataWarning ?? "当前显示最近一次成功结果"}</div> : null}
    <section className="video-workspace">
      <section className="account-grid">
        <MetricCard label="账号累计播放" value={number(context.accountTotal)} note={`截至${beijing(context.latestAt)}`} />
        <MetricCard label="最近完整小时新增" value={number(context.latestHourDelta, true)} note={hourRange} detail={<><span>环比 {number(context.latestVsPreviousAbsolute, true)} · {percent(context.latestVsPreviousPercent)}</span><span>较昨日 {number(context.latestVsYesterdayAbsolute, true)}</span></>} accent />
        <MetricCard label="近24小时新增" value={number(context.last24Delta, true)} note="账号整体" />
        <MetricCard label="本小时增长视频" value={number(context.latestGrowthRanking.length)} note={`共监控 ${context.availableVideos.length} 个视频`} />
      </section>

      <aside className="panel growth-panel"><div className="growth-heading"><span>最近完整小时</span><h2>本小时有新增播放</h2><p>{hourRange} · {context.latestGrowthRanking.length}个视频</p></div><div className="growth-list">{context.latestGrowthRanking.map((row) => <button key={row.bvid} className={row.bvid === context.selectedBvid ? "selected" : ""} onClick={() => selectVideo(row.bvid)}><b>{String(row.rank).padStart(2, "0")}</b><strong>{row.video.title}</strong><em>{number(row.value, true)}</em></button>)}</div></aside>

      <section className="panel recent-strip-panel"><div className="strip-heading"><h2>近30天新视频</h2><span>{context.recent30Videos.length}条</span></div><div className="recent-strip">{context.recent30Videos.map((video, index) => <button key={video.bvid} className={video.bvid === context.selectedBvid ? "selected" : ""} onClick={() => selectVideo(video.bvid)}><Cover src={video.coverUrl} /><strong>{video.title}</strong>{index === 0 ? <i>最新</i> : video.bvid === context.selectedBvid ? <i>选中</i> : null}</button>)}</div></section>

      {context.selectedVideo ? <section className="video-summary"><Cover src={context.selectedVideo.coverUrl} className="summary-cover" /><div className="summary-identity"><span>正在监控</span><h2>{context.selectedVideo.title}</h2><p>{context.selectedVideo.bvid} · 发布{published(context.selectedVideo.publishedAt)} · 最后采集{beijing(context.selectedLatest?.collectedAt ?? null)}</p><button className="choose-video" onClick={() => setTitlePickerOpen(true)}>切换视频</button></div><div className="summary-metrics"><div><span>累计播放</span><strong>{number(context.selectedLatest?.viewCount ?? null)}</strong></div><div><span>本小时新增</span><strong>{number(context.selectedLatestHour?.deltas.view ?? null, true)}</strong></div><div><span>近24h新增</span><strong>{number(context.selected24, true)}</strong></div><div><span>瞬时在线</span><strong>{number(context.selectedLatest?.totalOnlineCount ?? null)}</strong></div></div></section> : null}

      {context.selectedVideo ? <section className="panel trend-panel"><div className="trend-head"><div><h2>视频小时趋势</h2></div><div className="trend-actions"><div className="segmented modes"><button className={trendMode === "playback" ? "active" : ""} onClick={() => setTrendMode("playback")}>播放对比</button><button className={trendMode === "behavior" ? "active" : ""} onClick={() => setTrendMode("behavior")}>行为联动</button><button className={trendMode === "online" ? "active" : ""} onClick={() => setTrendMode("online")}>在线趋势</button></div><details className="export-menu"><summary>导出⌄</summary><div><button onClick={() => exportXlsx()}>导出当前加载范围</button></div></details></div></div>
        {trendMode === "behavior" ? <div className="behavior-switches" aria-label="行为指标开关"><span><i />左轴：新增播放</span>{(Object.keys(behaviorMeta) as BehaviorKey[]).map((key) => <button key={key} className={behaviors[key] ? "active" : ""} style={{ "--metric-color": behaviorMeta[key].color } as React.CSSProperties} aria-pressed={behaviors[key]} onClick={() => setBehaviors((current) => ({ ...current, [key]: !current[key] }))}>{behaviorMeta[key].label}</button>)}<small>右轴：行为新增</small></div> : null}
        {points.length ? <ReactECharts key={`${trendMode}-${enabledBehaviorSeries.map((series) => series.key).join("-")}`} option={chartOption} notMerge={true} style={{ height: mobile ? 330 : 390 }} /> : <div className="empty"><strong>当前范围没有可比较快照</strong></div>}
      </section> : null}
    </section>

    {titlePickerOpen ? <div className="title-picker-backdrop" onMouseDown={(event) => { if (event.currentTarget === event.target) setTitlePickerOpen(false); }}><section className="title-picker" role="dialog" aria-modal="true" aria-label="选择监控视频"><header><div><span>{context.availableVideos.length}个视频</span><h2>选择监控视频</h2></div><button aria-label="关闭选择视频" onClick={() => setTitlePickerOpen(false)}>×</button></header><input autoFocus aria-label="搜索视频标题" placeholder="输入标题关键词" value={titleQuery} onChange={(event) => setTitleQuery(event.currentTarget.value)} /><div className="title-options">{titleOptions.map((video) => <button key={video.bvid} className={video.bvid === context.selectedBvid ? "selected" : ""} aria-current={video.bvid === context.selectedBvid ? "true" : undefined} onClick={() => selectVideo(video.bvid)}><strong>{video.title}</strong></button>)}</div></section></div> : null}
    <footer>数据来自bilibili_data_v2 · 北京时间 · 只读动态看板</footer>
    </>}
  </main>;
}
