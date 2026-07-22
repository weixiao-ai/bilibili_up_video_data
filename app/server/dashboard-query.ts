import type { Pool, RowDataPacket } from "mysql2/promise";
import type { DashboardApiResponse } from "../dashboard-api";
import type { DashboardExport, ExportedSnapshot, ExportedVideo, TimeSelection } from "../dashboard-data";

export const QUERY_TIMEOUT_MS = 15_000;
export const MAX_WINDOW_HOURS = 50;
export const PRIOR_RUN_COUNT = 3;

export const SOURCE_BOUNDS_SQL = `
SELECT MIN(snapshot_at) AS min_snapshot_at, MAX(snapshot_at) AS max_snapshot_at
FROM video_metric_snapshot`;

export const VIDEOS_SQL = `
SELECT bvid, aid, title, published_at, cover_url
FROM videos
ORDER BY published_at, bvid`;

export const WINDOW_SNAPSHOTS_SQL = `
WITH prior_run_ids AS (
  SELECT run_id
  FROM (
    SELECT run_id, MAX(snapshot_at) AS run_at
    FROM video_metric_snapshot
    WHERE snapshot_at < ?
    GROUP BY run_id
    ORDER BY run_at DESC
    LIMIT 3
  ) AS prior
), selected_rows AS (
  SELECT run_id, bvid, snapshot_at, view_count, like_count, coin_count,
         favorite_count, share_count, reply_count, danmaku_count, total_online_count
  FROM video_metric_snapshot
  WHERE snapshot_at >= ? AND snapshot_at < ?
  UNION ALL
  SELECT run_id, bvid, snapshot_at, view_count, like_count, coin_count,
         favorite_count, share_count, reply_count, danmaku_count, total_online_count
  FROM video_metric_snapshot
  WHERE snapshot_at < ? AND run_id IN (SELECT run_id FROM prior_run_ids)
)
SELECT run_id, bvid, snapshot_at, view_count, like_count, coin_count,
       favorite_count, share_count, reply_count, danmaku_count, total_online_count
FROM selected_rows
ORDER BY snapshot_at, run_id, bvid`;

type BoundsRow = RowDataPacket & { min_snapshot_at: string | null; max_snapshot_at: string | null };
type VideoRow = RowDataPacket & { bvid: string; aid: string | number; title: string | null; published_at: string | null; cover_url: string | null };
type SnapshotRow = RowDataPacket & {
  run_id: string; bvid: string; snapshot_at: string; view_count: string | number;
  like_count: string | number | null; coin_count: string | number | null; favorite_count: string | number | null;
  share_count: string | number | null; reply_count: string | number | null; danmaku_count: string | number | null;
  total_online_count: string | number | null;
};

function numberOrNull(value: string | number | null) { return value === null ? null : Number(value); }

export function validBeijingDate(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00+08:00`);
  return Number.isFinite(parsed.getTime()) && new Date(parsed.getTime() + 8 * 3_600_000).toISOString().slice(0, 10) === value;
}

export function databaseDateToIso(value: string | null) {
  if (!value) return null;
  const normalized = value.trim().replace(" ", "T");
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/.exec(normalized);
  if (!match) throw new Error("Unexpected database datetime");
  const milliseconds = (match[2] ?? "").slice(0, 3).padEnd(3, "0");
  return `${match[1]}.${milliseconds}+08:00`;
}

function sqlDate(value: Date) {
  const shifted = new Date(value.getTime() + 8 * 3_600_000);
  return shifted.toISOString().slice(0, 23).replace("T", " ");
}

export function beijingIso(value: Date) {
  const shifted = new Date(value.getTime() + 8 * 3_600_000);
  return `${shifted.toISOString().slice(0, 23)}+08:00`;
}

function dateKey(value: string) { return value.slice(0, 10); }

export function queryWindow(latestIso: string, date?: string) {
  const latest = new Date(latestIso);
  if (date) {
    const start = new Date(`${date}T00:00:00+08:00`);
    const endExclusive = new Date(start.getTime() + 24 * 3_600_000);
    return { selection: { mode: "date", date } as TimeSelection, rangeStart: start, rangeEnd: endExclusive, queryEndExclusive: endExclusive, queryStart: new Date(start.getTime() - 26 * 3_600_000) };
  }
  return { selection: { mode: "24h" } as TimeSelection, rangeStart: new Date(latest.getTime() - 24 * 3_600_000), rangeEnd: latest, queryEndExclusive: new Date(latest.getTime() + 1), queryStart: new Date(latest.getTime() - MAX_WINDOW_HOURS * 3_600_000) };
}

export async function loadDashboardWindow(pool: Pool, date?: string): Promise<DashboardApiResponse> {
  const [boundRows] = await pool.execute<BoundsRow[]>({ sql: SOURCE_BOUNDS_SQL, timeout: QUERY_TIMEOUT_MS });
  const minIso = databaseDateToIso(boundRows[0]?.min_snapshot_at ?? null);
  const latestIso = databaseDateToIso(boundRows[0]?.max_snapshot_at ?? null);
  if (!latestIso) throw new Error("Dashboard source is empty");
  if (date && !validBeijingDate(date)) throw new RangeError("Invalid date");
  const minDate = minIso ? dateKey(minIso) : null;
  const maxDate = dateKey(latestIso);
  if (date && (minDate && date < minDate || date > maxDate)) throw new RangeError("Date outside available range");
  const window = queryWindow(latestIso, date);
  const [videoRows] = await pool.execute<VideoRow[]>({ sql: VIDEOS_SQL, timeout: QUERY_TIMEOUT_MS });
  const startSql = sqlDate(window.queryStart);
  const endSql = sqlDate(window.queryEndExclusive);
  const [snapshotRows] = await pool.execute<SnapshotRow[]>({ sql: WINDOW_SNAPSHOTS_SQL, timeout: QUERY_TIMEOUT_MS }, [startSql, startSql, endSql, startSql]);
  const videos: ExportedVideo[] = videoRows.map((row) => ({ bvid: String(row.bvid), aid: Number(row.aid), title: row.title || "（无标题）", publishedAt: databaseDateToIso(row.published_at) ?? "", coverUrl: row.cover_url || "" }));
  const snapshots: ExportedSnapshot[] = snapshotRows.map((row) => ({
    runId: String(row.run_id), bvid: String(row.bvid), collectedAt: databaseDateToIso(row.snapshot_at)!, viewCount: Number(row.view_count),
    likeCount: numberOrNull(row.like_count), coinCount: numberOrNull(row.coin_count), favoriteCount: numberOrNull(row.favorite_count),
    shareCount: numberOrNull(row.share_count), replyCount: numberOrNull(row.reply_count), danmakuCount: numberOrNull(row.danmaku_count), totalOnlineCount: numberOrNull(row.total_online_count),
  }));
  const generated = new Date();
  const generatedAt = beijingIso(generated);
  const data: DashboardExport = { source: { dataKind: "database_export_v2", database: "bilibili_data_v2", tables: ["videos", "video_metric_snapshot"], exportedAt: generatedAt, expectedVideoCount: videos.length }, videos, snapshots };
  return { data, meta: { latest_snapshot_at: latestIso, generated_at: generatedAt, stale: false, warning: null, selection: window.selection, bounds: { start: beijingIso(window.rangeStart), end: beijingIso(window.rangeEnd) }, available_date_range: { min: minDate, max: maxDate }, snapshot_count: snapshots.length } };
}
