export type Scenario = "normal" | "collecting" | "failed" | "rollback" | "first_snapshot";
export type MetricFilter = "all" | "growth" | "zero" | "incomplete";
export type TimeSelection = { mode: "24h" } | { mode: "date"; date: string };
export type EmptyReason = "source_empty" | "range_empty" | "filter_empty" | "one_snapshot" | "waiting_baseline" | "unpublished" | "rollback_only" | "no_comparable_interval" | null;
export type FreshnessStatus = "fresh" | "delayed" | "stale" | "invalid";
export type ExportedVideo = { bvid: string; aid?: number | null; title: string; publishedAt: string; coverUrl?: string };
export type MetricKey = "view" | "like" | "coin" | "favorite" | "share" | "reply" | "danmaku" | "online";
export type MetricValues = Record<MetricKey, number | null>;
export type ExportedSnapshot = {
  runId: string;
  collectedAt: string;
  bvid: string;
  viewCount: number;
  likeCount?: number | null;
  coinCount?: number | null;
  favoriteCount?: number | null;
  shareCount?: number | null;
  replyCount?: number | null;
  danmakuCount?: number | null;
  totalOnlineCount?: number | null;
};
export type VideoHourlyPoint = {
  runId: string;
  collectedAt: string;
  previousAt: string | null;
  minutes: number | null;
  totals: MetricValues;
  deltas: MetricValues;
  correctedMetrics: MetricKey[];
};
export type DashboardExport = {
  source: { dataKind: "database_export" | "database_export_v2" | "fixture"; database: "bilibili_test" | "bilibili_data_v2"; tables: string[]; exportedAt: string; expectedVideoCount: number };
  videos: ExportedVideo[];
  snapshots: ExportedSnapshot[];
};

export type ObservableInterval = {
  bvid: string;
  endRunId: string;
  startAt: string;
  endAt: string;
  minutes: number;
  delta: number | null;
  status: "observable" | "long_interval" | "rollback";
};

export type VideoRecord = ExportedVideo;
export type VideoQuality = {
  valid: number;
  long: number;
  rollback: number;
  waitingBaseline: number;
  oneSnapshot: number;
  snapshotGap: number;
  unpublished: number;
  invalidSnapshot: number;
  duplicateConflict: number;
};
export type VideoSnapshotRow = VideoRecord & {
  ageHours: number;
  totalAtHour: number | null;
  hourlyDelta: number | null;
  observableDelta: number | null;
  intervalMinutes: number | null;
  contribution: number | null;
  accountRank: number | null;
  dataStatus: string;
  excluded: boolean;
  metadataIncomplete: boolean;
  isPublished: boolean;
  snapshotCount: number;
  validIntervalCount: number;
  longIntervalCount: number;
  rollbackCount: number;
  snapshotGapCount: number;
  waitingBaselineCount: number;
  oneSnapshotCount: number;
  lastSnapshotAt: string | null;
  emptyReason: EmptyReason;
  quality: VideoQuality;
};

type Run = { runId: string; collectedAt: string; snapshots: ExportedSnapshot[] };
type TrendPoint = { runId: string; label: string; value: number | null; collectedAt: string; coveredVideos: number; minMinutes: number | null; maxMinutes: number | null; longIntervalCount: number; reason: string | null };

export const launchWindowHours = 72;

export function dataSourceLabel(source: DashboardExport["source"]) {
  if (source.dataKind === "database_export_v2" && source.database === "bilibili_data_v2") return "新库 bilibili_data_v2 真实导出";
  if (source.dataKind === "database_export" && source.database === "bilibili_test") return "旧库 bilibili_test 真实导出";
  return "离线fixture样例";
}

export function ageHours(video: VideoRecord, cutoff: Date) {
  const publishedAt = Date.parse(video.publishedAt);
  if (!Number.isFinite(publishedAt) || !Number.isFinite(cutoff.getTime())) return Number.POSITIVE_INFINITY;
  return Math.max(Math.floor((cutoff.getTime() - publishedAt) / 3_600_000), 0);
}

export function coldStartLabel(video: VideoRecord, cutoff: Date) {
  const age = ageHours(video, cutoff);
  if (!Number.isFinite(age)) return "发布时间缺失";
  return age <= launchWindowHours ? `冷启动中 · 发布后${age}小时` : `冷启动已结束 · 发布后${age}小时`;
}

function percentile(sorted: number[], ratio: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(Math.floor((sorted.length - 1) * ratio), sorted.length - 1)];
}

export function filterVideoRows(rows: VideoSnapshotRow[], query: string, recentOnly: boolean, metricFilter: MetricFilter, cutoff: Date) {
  const term = query.trim().toLocaleLowerCase();
  return rows.filter((row) => {
    const matchesSearch = !term || row.title.toLocaleLowerCase().includes(term) || row.bvid.toLocaleLowerCase().includes(term);
    const matchesRecent = !recentOnly || ageHours(row, cutoff) <= launchWindowHours;
    const matchesMetric = metricFilter === "all"
      || metricFilter === "growth" && row.observableDelta !== null && row.observableDelta > 0
      || metricFilter === "zero" && row.observableDelta === 0
      || metricFilter === "incomplete" && row.dataStatus !== "";
    return matchesSearch && matchesRecent && matchesMetric;
  });
}

export function buildFilteredList(rows: VideoSnapshotRow[], query: string, recentOnly: boolean, metricFilter: MetricFilter, cutoff: Date) {
  const filteredRows = filterVideoRows(rows, query, recentOnly, metricFilter, cutoff);
  return { rows: filteredRows, emptyReason: filteredRows.length ? null : "filter_empty" as EmptyReason };
}

export function paginateRows<T>(rows: T[], page: number, pageSize = 25) {
  const pageCount = Math.max(Math.ceil(rows.length / pageSize), 1);
  const currentPage = Math.min(Math.max(page, 1), pageCount);
  return { rows: rows.slice((currentPage - 1) * pageSize, currentPage * pageSize), currentPage, pageCount, total: rows.length, pageSize };
}

export function resolveSelectedBvid(candidate: string | null, availableVideos: VideoRecord[], fallbackBvid: string) {
  if (!candidate) return fallbackBvid;
  return availableVideos.find((video) => video.bvid.toLocaleLowerCase() === candidate.toLocaleLowerCase())?.bvid ?? fallbackBvid;
}

export function resolvePublishedBvid(candidate: string | null, availableVideos: Array<{ bvid: string; isPublished: boolean }>, fallbackBvid: string) {
  if (!candidate) return fallbackBvid;
  return availableVideos.find((video) => video.isPublished && video.bvid.toLocaleLowerCase() === candidate.toLocaleLowerCase())?.bvid ?? fallbackBvid;
}

export function searchPublishedVideos<T extends { bvid: string; title: string; publishedAt: string; isPublished: boolean }>(availableVideos: T[], query: string) {
  const term = query.trim().toLocaleLowerCase();
  if (!term) return [];
  return availableVideos
    .filter((video) => video.isPublished && (video.title.toLocaleLowerCase().includes(term) || video.bvid.toLocaleLowerCase().includes(term)))
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
}

export function competitionRanks(values: number[]) {
  let previousValue: number | null = null;
  let previousRank = 0;
  return values.map((value, index) => {
    const rank = previousValue !== null && value === previousValue ? previousRank : index + 1;
    previousValue = value;
    previousRank = rank;
    return rank;
  });
}

export function closeSearchAfterSelection(query: string) { return { query, searchOpen: false }; }

export function beijingDateKey(value: string | Date) {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp + 8 * 3_600_000).toISOString().slice(0, 10);
}

export function beijingDayBounds(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const startMs = Date.parse(`${date}T00:00:00+08:00`);
  if (!Number.isFinite(startMs) || beijingDateKey(new Date(startMs)) !== date) return null;
  return { start: new Date(startMs), end: new Date(startMs + 24 * 3_600_000) };
}

export function resolveTimeSelection(params: URLSearchParams, minimumDate: string | null, maximumDate: string | null) {
  const requestedDate = params.get("date");
  if (requestedDate !== null) {
    const selection = confirmDateSelection(requestedDate, minimumDate, maximumDate);
    return selection ? { selection, invalidDate: null } : { selection: { mode: "24h" } as TimeSelection, invalidDate: requestedDate };
  }
  return { selection: { mode: "24h" } as TimeSelection, invalidDate: null };
}

export function confirmDateSelection(draft: string, minimumDate?: string | null, maximumDate?: string | null): TimeSelection | null {
  const withinMinimum = !minimumDate || draft >= minimumDate;
  const withinMaximum = !maximumDate || draft <= maximumDate;
  return beijingDayBounds(draft) && withinMinimum && withinMaximum ? { mode: "date", date: draft } : null;
}

export function restoredDateDraft(selection: TimeSelection) { return selection.mode === "date" ? selection.date : ""; }

export function needsCanonicalUrl(canonicalTime: boolean, requestedBvid: string | null, resolvedBvid: string) {
  return !canonicalTime || !requestedBvid || requestedBvid.toLocaleLowerCase() !== resolvedBvid.toLocaleLowerCase();
}

export function resolveDateSubmission(formValue: unknown, draft: string, minimumDate?: string | null, maximumDate?: string | null) {
  const value = typeof formValue === "string" ? formValue : draft;
  return { value, selection: confirmDateSelection(value, minimumDate, maximumDate) };
}

export function freshnessFromExport(exportedAt: string, lastCollectedAt: string | null, now = new Date()) {
  const exportedMs = Date.parse(exportedAt);
  const ageMinutes = Number.isFinite(exportedMs) ? Math.max(Math.floor((now.getTime() - exportedMs) / 60_000), 0) : null;
  const status: FreshnessStatus = ageMinutes === null ? "invalid" : ageMinutes <= 90 ? "fresh" : ageMinutes <= 180 ? "delayed" : "stale";
  return { status, ageMinutes, exportedAt: Number.isFinite(exportedMs) ? exportedAt : null, lastCollectedAt };
}

function finiteOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function metricTotals(snapshot: ExportedSnapshot): MetricValues {
  return {
    view: finiteOrNull(snapshot.viewCount),
    like: finiteOrNull(snapshot.likeCount),
    coin: finiteOrNull(snapshot.coinCount),
    favorite: finiteOrNull(snapshot.favoriteCount),
    share: finiteOrNull(snapshot.shareCount),
    reply: finiteOrNull(snapshot.replyCount),
    danmaku: finiteOrNull(snapshot.danmakuCount),
    online: finiteOrNull(snapshot.totalOnlineCount),
  };
}

function metricDeltas(current: MetricValues, previous: MetricValues | null) {
  const deltas = Object.fromEntries((Object.keys(current) as MetricKey[]).map((key) => [key, null])) as MetricValues;
  const correctedMetrics: MetricKey[] = [];
  if (!previous) return { deltas, correctedMetrics };
  for (const key of Object.keys(current) as MetricKey[]) {
    const currentValue = current[key];
    const previousValue = previous[key];
    if (currentValue === null || previousValue === null) continue;
    const delta = currentValue - previousValue;
    if (key === "online") deltas[key] = delta;
    else if (delta >= 0) deltas[key] = delta;
    else correctedMetrics.push(key);
  }
  return { deltas, correctedMetrics };
}

export type CompleteHourStatus = "valid_hour" | "abnormal_interval";
export type ExecutiveVideoInterval = {
  bvid: string;
  startAt: string;
  endAt: string;
  minutes: number;
  totals: MetricValues;
  deltas: MetricValues;
  correctedMetrics: MetricKey[];
  status: CompleteHourStatus;
};

export type CompleteHourInterval = {
  startRunId: string;
  endRunId: string;
  startAt: string;
  endAt: string;
  minutes: number;
  status: CompleteHourStatus;
  accountViewDelta: number | null;
  growthVideoCount: number | null;
  videos: Record<string, ExecutiveVideoInterval>;
};

type CompleteRun = { runId: string; collectedAt: string; snapshots: Map<string, ExportedSnapshot>; coverage: number };

function normalizedSource(input: DashboardExport) {
  const validVideos = (input.videos ?? []).filter((video) => video?.bvid && video?.title);
  const ids = new Set(validVideos.map((video) => video.bvid));
  const deduped = new Map<string, ExportedSnapshot>();
  for (const snapshot of input.snapshots ?? []) {
    if (!snapshot?.runId || !ids.has(snapshot.bvid) || !Number.isFinite(Date.parse(snapshot.collectedAt)) || finiteOrNull(snapshot.viewCount) === null) continue;
    deduped.set(`${snapshot.bvid}\u0000${snapshot.collectedAt}`, snapshot);
  }
  const snapshots = [...deduped.values()].sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
  const timelines = new Map<string, ExportedSnapshot[]>();
  for (const snapshot of snapshots) timelines.set(snapshot.bvid, [...(timelines.get(snapshot.bvid) ?? []), snapshot]);
  return { videos: validVideos, snapshots, timelines };
}

function completeRunsFor(videos: ExportedVideo[], snapshots: ExportedSnapshot[]) {
  const grouped = new Map<string, CompleteRun>();
  for (const snapshot of snapshots) {
    const run = grouped.get(snapshot.runId) ?? { runId: snapshot.runId, collectedAt: snapshot.collectedAt, snapshots: new Map<string, ExportedSnapshot>(), coverage: 0 };
    run.snapshots.set(snapshot.bvid, snapshot);
    run.coverage = run.snapshots.size;
    if (Date.parse(snapshot.collectedAt) > Date.parse(run.collectedAt)) run.collectedAt = snapshot.collectedAt;
    grouped.set(snapshot.runId, run);
  }
  return [...grouped.values()].filter((run) => {
    const cutoff = Date.parse(run.collectedAt);
    const expectedBvids = new Set(videos.filter((video) => {
      const published = Date.parse(video.publishedAt);
      return Number.isFinite(published) && published <= cutoff;
    }).map((video) => video.bvid));
    if (run.snapshots.size !== expectedBvids.size) return false;
    return [...run.snapshots.keys()].every((bvid) => expectedBvids.has(bvid));
  }).sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
}

function closestValidInterval(intervals: CompleteHourInterval[], target: number, toleranceMinutes = 30, bvid?: string) {
  const candidates = intervals.filter((interval) => interval.status === "valid_hour" && (!bvid || interval.videos[bvid]?.deltas.view !== null));
  const closest = candidates.reduce<CompleteHourInterval | null>((best, interval) => {
    if (!best) return interval;
    return Math.abs(Date.parse(interval.endAt) - target) < Math.abs(Date.parse(best.endAt) - target) ? interval : best;
  }, null);
  return closest && Math.abs(Date.parse(closest.endAt) - target) <= toleranceMinutes * 60_000 ? closest : null;
}

function rankRowsByCompetition<T>(rows: T[], valueOf: (row: T) => number) {
  let previousValue: number | null = null;
  let rank = 0;
  return rows.map((row, index) => {
    const value = valueOf(row);
    if (previousValue === null || value !== previousValue) rank = index + 1;
    previousValue = value;
    return { row, rank };
  });
}

function intervalBetween(start: CompleteRun, end: CompleteRun): CompleteHourInterval {
  const minutes = (Date.parse(end.collectedAt) - Date.parse(start.collectedAt)) / 60_000;
  const status: CompleteHourStatus = minutes >= 45 && minutes <= 75 ? "valid_hour" : "abnormal_interval";
  const videos: Record<string, ExecutiveVideoInterval> = {};
  let accountViewDelta = 0;
  let comparableViews = 0;
  let growthVideoCount = 0;
  for (const [bvid, current] of end.snapshots) {
    const previous = start.snapshots.get(bvid);
    if (!previous) continue;
    const totals = metricTotals(current);
    const { deltas, correctedMetrics } = metricDeltas(totals, metricTotals(previous));
    videos[bvid] = { bvid, startAt: previous.collectedAt, endAt: current.collectedAt, minutes, totals, deltas, correctedMetrics, status };
    if (deltas.view !== null) {
      accountViewDelta += deltas.view;
      comparableViews += 1;
      if (deltas.view > 0) growthVideoCount += 1;
    }
  }
  return {
    startRunId: start.runId,
    endRunId: end.runId,
    startAt: start.collectedAt,
    endAt: end.collectedAt,
    minutes,
    status,
    accountViewDelta: comparableViews ? accountViewDelta : null,
    growthVideoCount: comparableViews ? growthVideoCount : null,
    videos,
  };
}

function summedMetricDelta(start: CompleteRun | null, end: CompleteRun | null, bvid?: string) {
  if (!start || !end) return { value: null as number | null, byVideo: new Map<string, number | null>() };
  const byVideo = new Map<string, number | null>();
  let total = 0;
  let comparable = 0;
  for (const [id, current] of end.snapshots) {
    if (bvid && id !== bvid) continue;
    const previous = start.snapshots.get(id);
    if (!previous) { byVideo.set(id, null); continue; }
    const delta = current.viewCount - previous.viewCount;
    const usable = delta >= 0 ? delta : null;
    byVideo.set(id, usable);
    if (usable !== null) { total += usable; comparable += 1; }
  }
  return { value: comparable ? total : null, byVideo };
}

export function buildExecutiveContext(input: DashboardExport, selection: TimeSelection, selectedBvid?: string) {
  const normalized = normalizedSource(input);
  const latestAt = normalized.snapshots.at(-1)?.collectedAt ?? null;
  const bounds = selection.mode === "date"
    ? beijingDayBounds(selection.date) ?? { start: new Date(0), end: new Date(0) }
    : { start: new Date(Date.parse(latestAt ?? "1970-01-01") - 24 * 3_600_000), end: new Date(latestAt ?? 0) };
  const cutoff = bounds.end;
  const completeRuns = completeRunsFor(normalized.videos, normalized.snapshots).filter((run) => Date.parse(run.collectedAt) <= cutoff.getTime());
  const completeIntervals = completeRuns.slice(1).map((run, index) => intervalBetween(completeRuns[index], run));
  const validHours = completeIntervals.filter((interval) => interval.status === "valid_hour" && Date.parse(interval.endAt) > bounds.start.getTime() && Date.parse(interval.endAt) <= bounds.end.getTime());
  const latestHour = validHours.at(-1) ?? null;
  const latestIntervalIndex = latestHour ? completeIntervals.indexOf(latestHour) : -1;
  const previousCandidate = latestIntervalIndex > 0 ? completeIntervals[latestIntervalIndex - 1] : null;
  const previousHour = previousCandidate?.status === "valid_hour" ? previousCandidate : null;
  const yesterdayTarget = latestHour ? Date.parse(latestHour.endAt) - 24 * 3_600_000 : Number.NaN;
  const yesterdayComparable = Number.isFinite(yesterdayTarget) ? closestValidInterval(completeIntervals, yesterdayTarget, 30) : null;
  const latestRun = completeRuns.at(-1) ?? null;
  const target24 = latestRun ? Date.parse(latestRun.collectedAt) - 24 * 3_600_000 : Number.NaN;
  const baselineCandidate = Number.isFinite(target24) ? completeRuns.reduce<CompleteRun | null>((best, run) => {
    if (!best) return run;
    return Math.abs(Date.parse(run.collectedAt) - target24) < Math.abs(Date.parse(best.collectedAt) - target24) ? run : best;
  }, null) : null;
  const baseline24 = baselineCandidate && Math.abs(Date.parse(baselineCandidate.collectedAt) - target24) <= 30 * 60_000 ? baselineCandidate : null;
  const last24 = summedMetricDelta(baseline24, latestRun);
  const accountTotalRows = [...(latestRun?.snapshots.values() ?? [])].map((snapshot) => finiteOrNull(snapshot.viewCount)).filter((value): value is number => value !== null);
  const accountTotal = accountTotalRows.length ? accountTotalRows.reduce((sum, value) => sum + value, 0) : null;
  const latestRows = Object.entries(latestHour?.videos ?? {}).filter(([, value]) => value.deltas.view !== null).sort((a, b) => (b[1].deltas.view ?? 0) - (a[1].deltas.view ?? 0) || a[0].localeCompare(b[0]));
  const last24Rows = [...last24.byVideo.entries()].filter((entry): entry is [string, number] => entry[1] !== null).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rankedLatest = rankRowsByCompetition(latestRows, ([, value]) => value.deltas.view!);
  const ranked24 = rankRowsByCompetition(last24Rows, ([, value]) => value);
  const latestGrowthRanking = rankedLatest.filter(({ row: [, value] }) => (value.deltas.view ?? 0) > 0).map(({ row: [bvid, value], rank }) => ({ bvid, value: value.deltas.view!, rank, video: normalized.videos.find((item) => item.bvid === bvid)! }));
  const recent30Cutoff = cutoff.getTime() - 30 * 24 * 3_600_000;
  const recent30Videos = normalized.videos.filter((video) => {
    const time = Date.parse(video.publishedAt);
    return Number.isFinite(time) && time >= recent30Cutoff && time <= cutoff.getTime();
  }).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  const availableVideos = normalized.videos.filter((video) => Date.parse(video.publishedAt) <= cutoff.getTime());
  const fallback = availableVideos.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))[0]?.bvid ?? "";
  const chosenBvid = resolveSelectedBvid(selectedBvid ?? null, availableVideos, fallback);
  const selectedVideo = normalized.videos.find((video) => video.bvid === chosenBvid) ?? null;
  const selectedLatest = latestRun?.snapshots.get(chosenBvid) ?? null;
  const selectedLatestHour = latestHour?.videos[chosenBvid] ?? null;
  const selected24 = last24.byVideo.get(chosenBvid) ?? null;
  const selectedRank = rankedLatest.find(({ row: [bvid] }) => bvid === chosenBvid)?.rank ?? null;
  const rangePoints = (normalized.timelines.get(chosenBvid) ?? []).flatMap<ExecutiveVideoInterval>((snapshot, index, timeline) => {
    const currentMs = Date.parse(snapshot.collectedAt);
    if (!(currentMs > bounds.start.getTime() && currentMs <= bounds.end.getTime()) || index === 0) return [];
    const previous = timeline[index - 1];
    const minutes = (currentMs - Date.parse(previous.collectedAt)) / 60_000;
    const totals = metricTotals(snapshot);
    const { deltas, correctedMetrics } = metricDeltas(totals, metricTotals(previous));
    return [{ bvid: chosenBvid, startAt: previous.collectedAt, endAt: snapshot.collectedAt, minutes, totals, deltas, correctedMetrics, status: minutes >= 45 && minutes <= 75 ? "valid_hour" : "abnormal_interval" }];
  });
  const yesterdaySeries = rangePoints.map((point) => {
    const target = Date.parse(point.endAt) - 24 * 3_600_000;
    return closestValidInterval(completeIntervals, target, 30, chosenBvid)?.videos[chosenBvid]?.deltas.view ?? null;
  });
  const latestHourDelta = latestHour?.accountViewDelta ?? null;
  const previousHourDelta = previousHour?.accountViewDelta ?? null;
  const yesterdayHourDelta = yesterdayComparable?.accountViewDelta ?? null;
  return {
    selection, bounds, cutoff, completeRuns, completeIntervals, validHours, latestHour, previousHour, yesterdayHour: yesterdayComparable,
    accountTotal, last24Delta: last24.value, latestHourDelta, latestGrowthVideoCount: latestHour?.growthVideoCount ?? null,
    latestVsPreviousAbsolute: latestHourDelta !== null && previousHourDelta !== null ? latestHourDelta - previousHourDelta : null,
    latestVsPreviousPercent: latestHourDelta !== null && previousHourDelta !== null && previousHourDelta !== 0 ? (latestHourDelta - previousHourDelta) / previousHourDelta : null,
    latestVsYesterdayAbsolute: latestHourDelta !== null && yesterdayHourDelta !== null ? latestHourDelta - yesterdayHourDelta : null,
    latestGrowthRanking,
    topLatest: rankedLatest.slice(0, 10).map(({ row: [bvid, value], rank }) => ({ bvid, value: value.deltas.view, rank, video: normalized.videos.find((item) => item.bvid === bvid)! })),
    top24: ranked24.slice(0, 10).map(({ row: [bvid, value], rank }) => ({ bvid, value, rank, video: normalized.videos.find((item) => item.bvid === bvid)! })),
    recent30Videos, availableVideos, last24ByVideo: last24.byVideo, selectedBvid: chosenBvid, selectedVideo, selectedLatest, selectedLatestHour, selected24,
    selectedRank, selectedRankDenominator: latestRows.length,
    rangePoints, yesterdaySeries, latestAt,
  };
}

export function buildVideoExportRows(input: DashboardExport, bvid: string, selection: TimeSelection, allHistory = false) {
  const normalized = normalizedSource(input);
  const video = normalized.videos.find((item) => item.bvid === bvid);
  if (!video) return [];
  const timeline = normalized.timelines.get(bvid) ?? [];
  const latestAt = timeline.at(-1)?.collectedAt ?? null;
  const bounds = selection.mode === "date"
    ? beijingDayBounds(selection.date) ?? { start: new Date(0), end: new Date(0) }
    : { start: new Date(Date.parse(latestAt ?? "1970-01-01") - 24 * 3_600_000), end: new Date(latestAt ?? 0) };
  return timeline.flatMap((snapshot, index) => {
    const currentMs = Date.parse(snapshot.collectedAt);
    if (!allHistory && !(currentMs > bounds.start.getTime() && currentMs <= bounds.end.getTime())) return [];
    const previous = index > 0 ? timeline[index - 1] : null;
    const totals = metricTotals(snapshot);
    const result = metricDeltas(totals, previous ? metricTotals(previous) : null);
    const minutes = previous ? (currentMs - Date.parse(previous.collectedAt)) / 60_000 : null;
    const status = !previous ? "首条快照" : result.correctedMetrics.length ? `平台校正：${result.correctedMetrics.join(",")}` : minutes! >= 45 && minutes! <= 75 ? "有效小时" : "异常间隔";
    return [{
      "采集批次ID": snapshot.runId, "BV": bvid, "AID": video.aid ?? null, "标题": video.title, "发布时间": video.publishedAt,
      "采集时间": snapshot.collectedAt, "上一采集时间": previous?.collectedAt ?? null, "间隔分钟": minutes, "数据状态": status,
      "播放累计": totals.view, "播放区间增量": result.deltas.view, "点赞累计": totals.like, "点赞区间增量": result.deltas.like,
      "投币累计": totals.coin, "投币区间增量": result.deltas.coin, "收藏累计": totals.favorite, "收藏区间增量": result.deltas.favorite,
      "分享累计": totals.share, "分享区间增量": result.deltas.share, "评论累计": totals.reply, "评论区间增量": result.deltas.reply,
      "弹幕累计": totals.danmaku, "弹幕区间增量": result.deltas.danmaku, "瞬时在线": totals.online,
    }];
  });
}

export function buildBehaviorSeries(points: ExecutiveVideoInterval[], enabled: Record<"like" | "coin" | "favorite" | "share", boolean>) {
  return (Object.keys(enabled) as Array<"like" | "coin" | "favorite" | "share">)
    .filter((key) => enabled[key])
    .map((key) => ({ key, values: points.map((point) => point.deltas[key]) }));
}

export function createDashboardModel(input: DashboardExport) {
  const sourceData = input;
  let invalidSnapshotCount = 0;
  let duplicateConflictCount = 0;
  const invalidSnapshotsByBvid = new Map<string, number>();
  const duplicateConflictsByBvid = new Map<string, number>();
  const videos = (Array.isArray(input.videos) ? input.videos : []).filter((video): video is VideoRecord => typeof video?.bvid === "string" && video.bvid.length > 0 && typeof video.title === "string");
  const videoIds = new Set(videos.map((video) => video.bvid));
  const snapshotByKey = new Map<string, ExportedSnapshot>();
  for (const snapshot of Array.isArray(input.snapshots) ? input.snapshots : []) {
    const valid = typeof snapshot?.runId === "string" && snapshot.runId.length > 0
      && typeof snapshot.bvid === "string" && videoIds.has(snapshot.bvid)
      && typeof snapshot.collectedAt === "string" && Number.isFinite(Date.parse(snapshot.collectedAt))
      && typeof snapshot.viewCount === "number" && Number.isFinite(snapshot.viewCount) && snapshot.viewCount >= 0;
    if (!valid) {
      invalidSnapshotCount += 1;
      if (typeof snapshot?.bvid === "string" && videoIds.has(snapshot.bvid)) invalidSnapshotsByBvid.set(snapshot.bvid, (invalidSnapshotsByBvid.get(snapshot.bvid) ?? 0) + 1);
      continue;
    }
    const key = `${snapshot.bvid}\u0000${snapshot.collectedAt}`;
    const previous = snapshotByKey.get(key);
    if (previous && (previous.viewCount !== snapshot.viewCount || previous.runId !== snapshot.runId)) {
      duplicateConflictCount += 1;
      duplicateConflictsByBvid.set(snapshot.bvid, (duplicateConflictsByBvid.get(snapshot.bvid) ?? 0) + 1);
    }
    snapshotByKey.set(key, snapshot);
  }
  const validSnapshots = [...snapshotByKey.values()].sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt) || a.bvid.localeCompare(b.bvid));
  const snapshotsByBvid = new Map<string, ExportedSnapshot[]>();
  for (const snapshot of validSnapshots) snapshotsByBvid.set(snapshot.bvid, [...(snapshotsByBvid.get(snapshot.bvid) ?? []), snapshot]);
  const runs = [...validSnapshots.reduce((map, snapshot) => {
    const run = map.get(snapshot.runId) ?? { runId: snapshot.runId, collectedAt: snapshot.collectedAt, snapshots: [] };
    run.snapshots.push(snapshot);
    if (Date.parse(snapshot.collectedAt) > Date.parse(run.collectedAt)) run.collectedAt = snapshot.collectedAt;
    map.set(snapshot.runId, run);
    return map;
  }, new Map<string, Run>()).values()].sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
  const expectedVideoCount = input.source?.expectedVideoCount || videos.length;
  const runOptions = runs.map((run) => ({ runId: run.runId, collectedAt: run.collectedAt, label: run.collectedAt.slice(5, 16).replace("T", " "), coverage: new Set(run.snapshots.map((item) => item.bvid)).size }));
  const latestCollectedAt = validSnapshots.at(-1)?.collectedAt ?? null;
  const availableDateRange = { min: runs[0] ? beijingDateKey(runs[0].collectedAt) : null, max: runs.at(-1) ? beijingDateKey(runs.at(-1)!.collectedAt) : null };
  const latestVideo = videos.filter((video) => Number.isFinite(Date.parse(video.publishedAt))).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.bvid.localeCompare(b.bvid))[0] ?? null;
  const defaultSelectedBvid = latestVideo?.bvid ?? "";
  const dashboardDate = availableDateRange.max ?? "";

  function recentLaunchVideos(cutoff: Date) { return videos.filter((video) => ageHours(video, cutoff) <= launchWindowHours); }
  function cutoffAt(runId: string) { return new Date(runs.find((run) => run.runId === runId)?.collectedAt ?? latestCollectedAt ?? 0); }

  function boundsFor(selection: TimeSelection) {
    if (selection.mode === "date") return beijingDayBounds(selection.date) ?? { start: new Date(0), end: new Date(0) };
    const end = new Date(latestCollectedAt ?? 0);
    return { start: new Date(end.getTime() - 24 * 3_600_000), end };
  }

  function intervalsFor(bvid: string, start: Date, end: Date, includeStart: boolean) {
    const snapshots = snapshotsByBvid.get(bvid) ?? [];
    const intervals: ObservableInterval[] = [];
    for (let index = 1; index < snapshots.length; index += 1) {
      const previous = snapshots[index - 1];
      const current = snapshots[index];
      const currentMs = Date.parse(current.collectedAt);
      if (!((includeStart ? currentMs >= start.getTime() : currentMs > start.getTime()) && (includeStart ? currentMs < end.getTime() : currentMs <= end.getTime()))) continue;
      const minutes = (currentMs - Date.parse(previous.collectedAt)) / 60_000;
      if (!(minutes > 0)) continue;
      const rawDelta = current.viewCount - previous.viewCount;
      intervals.push({ bvid, endRunId: current.runId, startAt: previous.collectedAt, endAt: current.collectedAt, minutes, delta: rawDelta >= 0 ? rawDelta : null, status: rawDelta < 0 ? "rollback" : minutes > 90 ? "long_interval" : "observable" });
    }
    return intervals;
  }

  function buildTimeContext(selection: TimeSelection) {
    const { start, end } = boundsFor(selection);
    const inRange = (value: string) => { const time = Date.parse(value); return selection.mode === "date" ? time >= start.getTime() && time < end.getTime() : time > start.getTime() && time <= end.getTime(); };
    const rangeSnapshots = validSnapshots.filter((snapshot) => inRange(snapshot.collectedAt));
    const rangeRuns = runs.filter((run) => inRange(run.collectedAt));
    const actualStart = rangeSnapshots.length ? new Date(rangeSnapshots[0].collectedAt) : null;
    const actualEnd = rangeSnapshots.length ? new Date(rangeSnapshots.at(-1)!.collectedAt) : null;
    const cutoff = actualEnd ?? end;
    const latestPublishedVideo = videos.filter((video) => Number.isFinite(Date.parse(video.publishedAt)) && Date.parse(video.publishedAt) <= cutoff.getTime()).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || a.bvid.localeCompare(b.bvid))[0] ?? null;
    const allIntervals = videos.flatMap((video) => intervalsFor(video.bvid, start, end, selection.mode === "date"));
    const observableIntervals = allIntervals.filter((interval) => interval.delta !== null);
    const rollbackIntervals = allIntervals.filter((interval) => interval.status === "rollback");
    const longIntervals = observableIntervals.filter((interval) => interval.status === "long_interval");
    const sourceIsEmpty = videos.length === 0 || validSnapshots.length === 0;
    const rows = videos.map<VideoSnapshotRow>((video) => {
      const timeline = snapshotsByBvid.get(video.bvid) ?? [];
      const snapshotsInRange = timeline.filter((snapshot) => inRange(snapshot.collectedAt));
      const latestSnapshot = timeline.filter((snapshot) => Date.parse(snapshot.collectedAt) <= cutoff.getTime()).at(-1) ?? null;
      const intervals = allIntervals.filter((interval) => interval.bvid === video.bvid);
      const validIntervals = intervals.filter((interval) => interval.delta !== null);
      const rollbackCount = intervals.filter((interval) => interval.status === "rollback").length;
      const longForVideo = validIntervals.filter((interval) => interval.status === "long_interval");
      const observableDelta = validIntervals.length ? validIntervals.reduce((sum, interval) => sum + (interval.delta ?? 0), 0) : null;
      const publishedMs = Date.parse(video.publishedAt);
      const metadataIncomplete = !Number.isFinite(publishedMs);
      const isPublished = metadataIncomplete || publishedMs <= cutoff.getTime();
      const hasPriorBaseline = Boolean(timeline.find((snapshot) => Date.parse(snapshot.collectedAt) < start.getTime()));
      const videoRunCells = new Set(snapshotsInRange.map((snapshot) => snapshot.runId));
      const snapshotGapCount = Math.max(rangeRuns.length - videoRunCells.size, 0);
      const waitingBaselineCount = isPublished && !metadataIncomplete && snapshotsInRange.length === 0 && !hasPriorBaseline ? 1 : 0;
      const oneSnapshotCount = isPublished && snapshotsInRange.length === 1 && !hasPriorBaseline ? 1 : 0;
      const quality: VideoQuality = {
        valid: validIntervals.length,
        long: longForVideo.length,
        rollback: rollbackCount,
        waitingBaseline: waitingBaselineCount,
        oneSnapshot: oneSnapshotCount,
        snapshotGap: snapshotGapCount,
        unpublished: isPublished ? 0 : 1,
        invalidSnapshot: invalidSnapshotsByBvid.get(video.bvid) ?? 0,
        duplicateConflict: duplicateConflictsByBvid.get(video.bvid) ?? 0,
      };
      let dataStatus = "";
      if (!isPublished && !metadataIncomplete) dataStatus = "该时点尚未发布";
      else if (metadataIncomplete) dataStatus = "发布时间不可用";
      else if (rollbackCount && !validIntervals.length) dataStatus = `累计回退${rollbackCount}段`;
      else if (!snapshotsInRange.length) dataStatus = "所选范围没有采集快照";
      else if (oneSnapshotCount) dataStatus = "只有一次快照，等待下一条快照";
      else if (!validIntervals.length) dataStatus = "累计可用，新增不可计算";
      else {
        const details = [longForVideo.length ? `长间隔${Math.round(Math.max(...longForVideo.map((item) => item.minutes)))}分钟` : "", rollbackCount ? `累计回退${rollbackCount}段` : "", snapshotGapCount ? `缺失快照${snapshotGapCount}个采集单元` : ""].filter(Boolean);
        dataStatus = details.join("；");
      }
      const emptyReason: EmptyReason = validIntervals.length ? null
        : !isPublished && !metadataIncomplete ? "unpublished"
          : rollbackCount ? "rollback_only"
            : !snapshotsInRange.length ? "waiting_baseline"
              : oneSnapshotCount ? "one_snapshot"
                : "no_comparable_interval";
      return {
        ...video,
        ageHours: ageHours(video, cutoff), totalAtHour: latestSnapshot?.viewCount ?? null, hourlyDelta: isPublished ? observableDelta : null, observableDelta: isPublished ? observableDelta : null,
        intervalMinutes: validIntervals.at(-1)?.minutes ?? null, contribution: null, accountRank: null, dataStatus, excluded: !isPublished,
        metadataIncomplete, isPublished, snapshotCount: snapshotsInRange.length, validIntervalCount: validIntervals.length, longIntervalCount: longForVideo.length,
        rollbackCount, snapshotGapCount, waitingBaselineCount, oneSnapshotCount, lastSnapshotAt: latestSnapshot?.collectedAt ?? null, emptyReason, quality,
      };
    });
    const ranked = rows.filter((row) => row.observableDelta !== null && row.isPublished).sort((a, b) => (b.observableDelta ?? 0) - (a.observableDelta ?? 0) || a.bvid.localeCompare(b.bvid));
    const ranks = competitionRanks(ranked.map((row) => row.observableDelta ?? 0));
    const accountDelta = ranked.length ? ranked.reduce((sum, row) => sum + (row.observableDelta ?? 0), 0) : null;
    ranked.forEach((row, index) => { row.accountRank = ranks[index]; row.contribution = accountDelta !== null && accountDelta > 0 ? (row.observableDelta ?? 0) / accountDelta : null; });
    const cumulativeRows = rows.filter((row) => row.totalAtHour !== null);
    const cumulativeTimes = cumulativeRows.map((row) => row.lastSnapshotAt!).sort((a, b) => Date.parse(a) - Date.parse(b));
    const accountTotal = cumulativeRows.length ? cumulativeRows.reduce((sum, row) => sum + (row.totalAtHour ?? 0), 0) : null;
    const runBvidCells = new Set(rangeSnapshots.map((snapshot) => `${snapshot.runId}\u0000${snapshot.bvid}`));
    const expectedSnapshotCells = rangeRuns.length * expectedVideoCount;
    const intervalsByRun = new Map<string, Map<string, ObservableInterval>>();
    for (const interval of observableIntervals) {
      const byVideo = intervalsByRun.get(interval.endRunId) ?? new Map<string, ObservableInterval>();
      byVideo.set(interval.bvid, interval);
      intervalsByRun.set(interval.endRunId, byVideo);
    }
    const trendPoints = rangeRuns.map<TrendPoint>((run) => {
      const grouped = [...(intervalsByRun.get(run.runId)?.values() ?? [])];
      return {
        runId: run.runId,
        label: run.collectedAt.slice(5, 16).replace("T", " "),
        value: grouped.length ? grouped.reduce((sum, interval) => sum + (interval.delta ?? 0), 0) : null,
        collectedAt: run.collectedAt,
        coveredVideos: grouped.length,
        minMinutes: grouped.length ? Math.min(...grouped.map((interval) => interval.minutes)) : null,
        maxMinutes: grouped.length ? Math.max(...grouped.map((interval) => interval.minutes)) : null,
        longIntervalCount: grouped.filter((interval) => interval.status === "long_interval").length,
        reason: grouped.length ? null : "没有可比增量区间",
      };
    });
    const rowsByBvid = new Map(rows.map((row) => [row.bvid, row]));
    const videoSeries = Object.fromEntries(videos.map((video) => {
      const intervals = allIntervals.filter((interval) => interval.bvid === video.bvid);
      const row = rowsByBvid.get(video.bvid)!;
      return [video.bvid, { labels: intervals.map((item) => item.endAt.slice(5, 16).replace("T", " ")), values: intervals.map((item) => item.delta), collectedAts: intervals.map((item) => item.endAt), intervals, validCount: row.quality.valid, snapshotGapCount: row.quality.snapshotGap, waitingBaselineCount: row.quality.waitingBaseline, oneSnapshotCount: row.quality.oneSnapshot, longIntervalCount: row.quality.long, rollbackCount: row.quality.rollback, quality: row.quality }];
    }));
    const videoHourlySeries = Object.fromEntries(videos.map((video) => {
      const timeline = snapshotsByBvid.get(video.bvid) ?? [];
      const points = timeline.flatMap<VideoHourlyPoint>((snapshot, index) => {
        if (!inRange(snapshot.collectedAt)) return [];
        const previous = index > 0 ? timeline[index - 1] : null;
        const totals = metricTotals(snapshot);
        const previousTotals = previous ? metricTotals(previous) : null;
        const { deltas, correctedMetrics } = metricDeltas(totals, previousTotals);
        const minutes = previous ? (Date.parse(snapshot.collectedAt) - Date.parse(previous.collectedAt)) / 60_000 : null;
        return [{
          runId: snapshot.runId,
          collectedAt: snapshot.collectedAt,
          previousAt: previous?.collectedAt ?? null,
          minutes: minutes !== null && minutes > 0 ? minutes : null,
          totals,
          deltas,
          correctedMetrics,
        }];
      });
      return [video.bvid, points];
    }));
    const comparisonValues = ranked.map((row) => row.observableDelta ?? 0).sort((a, b) => a - b);
    const missingSnapshotCellCount = Math.max(expectedSnapshotCells - runBvidCells.size, 0);
    const accountQuality = {
      valid: observableIntervals.length,
      long: longIntervals.length,
      rollback: rollbackIntervals.length,
      waitingBaseline: rows.reduce((sum, row) => sum + row.quality.waitingBaseline, 0),
      oneSnapshot: rows.reduce((sum, row) => sum + row.quality.oneSnapshot, 0),
      snapshotGap: missingSnapshotCellCount,
      unpublished: rows.reduce((sum, row) => sum + row.quality.unpublished, 0),
      invalidSnapshot: invalidSnapshotCount,
      duplicateConflict: duplicateConflictCount,
    };
    const rangeEmptyReason: EmptyReason = sourceIsEmpty ? "source_empty"
      : !rangeSnapshots.length ? "range_empty"
        : observableIntervals.length ? null
          : rangeRuns.length <= 1 ? "one_snapshot"
            : "no_comparable_interval";
    return {
      selection, start, end, hasData: rangeSnapshots.length > 0, canAggregate: observableIntervals.length > 0, emptyReason: rangeEmptyReason,
      actualStart, actualEnd, cutoff, rows, ranked, latest: latestPublishedVideo ? rows.find((row) => row.bvid === latestPublishedVideo.bvid) ?? null : null,
      latestPublishedVideo, accountTotal, accountDelta, zeroDeltaCount: ranked.filter((row) => row.observableDelta === 0).length,
      percentiles: { p50: percentile(comparisonValues, .5), p75: percentile(comparisonValues, .75), p90: percentile(comparisonValues, .9), p95: percentile(comparisonValues, .95) },
      accountTrend: { points: trendPoints, runIds: trendPoints.map((point) => point.runId), labels: trendPoints.map((point) => point.label), values: trendPoints.map((point) => point.value), collectedAts: trendPoints.map((point) => point.collectedAt) }, videoSeries, videoHourlySeries,
      collectionRunCount: rangeRuns.length, fullRunCount: rangeRuns.length, snapshotCellCount: runBvidCells.size, expectedSnapshotCells,
      snapshotCoverage: expectedSnapshotCells ? runBvidCells.size / expectedSnapshotCells : null, observedVideoCount: ranked.length, expectedVideoCount,
      cumulativeCoverageCount: cumulativeRows.length, cumulativeEarliestAt: cumulativeTimes[0] ?? null, cumulativeLatestAt: cumulativeTimes.at(-1) ?? null,
      validIntervalCount: accountQuality.valid, longIntervalCount: accountQuality.long, rollbackCount: accountQuality.rollback,
      waitingBaselineCount: accountQuality.waitingBaseline, oneSnapshotCount: accountQuality.oneSnapshot,
      invalidSnapshotCount, duplicateConflictCount, missingSnapshotCellCount, quality: accountQuality,
      coverageKind: rangeSnapshots.length ? "有采集数据" : "无数据",
      freshness: freshnessFromExport(input.source?.exportedAt, latestCollectedAt),
    };
  }

  function buildDashboardSnapshot() {
    const context = buildTimeContext({ mode: "24h" });
    return { fact: { label: "真实快照", fact: "按视频自身相邻快照计算", usable: context.canAggregate, cumulativeUsable: context.accountTotal !== null, coverage: `${context.observedVideoCount}/${context.expectedVideoCount}`, status: context.emptyReason }, cutoff: context.cutoff, updatedAt: new Date(input.source?.exportedAt ?? 0), rows: context.rows, ranked: context.ranked, accountDelta: context.accountDelta, zeroDeltaCount: context.zeroDeltaCount, percentiles: context.percentiles, accountTotal: context.accountTotal, latest: context.latest };
  }
  function buildTrend() { const trend = buildTimeContext({ mode: "24h" }).accountTrend; return { runIds: trend.runIds, collectedAts: trend.collectedAts, labels: trend.labels, values: trend.values, median: trend.values.map(() => null as number | null) }; }
  function buildVideoTrend(bvid: string) { return buildTimeContext({ mode: "24h" }).videoSeries[bvid] ?? { values: [], labels: [], collectedAts: [], intervals: [], validCount: 0, snapshotGapCount: 0, waitingBaselineCount: 0, oneSnapshotCount: 0, longIntervalCount: 0, rollbackCount: 0, quality: { valid: 0, long: 0, rollback: 0, waitingBaseline: 0, oneSnapshot: 0, snapshotGap: 0, unpublished: 0, invalidSnapshot: 0, duplicateConflict: 0 } }; }
  function buildLaunchTrajectory(video: VideoRecord, cutoff: Date) { const labels = Array.from({ length: launchWindowHours + 1 }, (_, index) => index); const current = labels.map(() => null as number | null); for (const snapshot of snapshotsByBvid.get(video.bvid) ?? []) { if (Date.parse(snapshot.collectedAt) > cutoff.getTime()) continue; const hour = ageHours(video, new Date(snapshot.collectedAt)); if (hour <= launchWindowHours) current[hour] = snapshot.viewCount; } return { labels, median: labels.map(() => null as number | null), p25: labels.map(() => null as number | null), p75: labels.map(() => null as number | null), current, sampleSufficient: false }; }

  return { sourceData, videos, latestVideo, defaultSelectedBvid, expectedVideoCount, runOptions, dashboardDate, availableDateRange, cutoffAt, recentLaunchVideos, buildDashboardSnapshot, buildTrend, buildVideoTrend, buildTimeContext, buildLaunchTrajectory, quality: { invalidSnapshotCount, duplicateConflictCount }, latestCollectedAt };
}
