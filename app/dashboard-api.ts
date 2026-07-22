import type { DashboardExport, TimeSelection } from "./dashboard-data";

export const DASHBOARD_REFRESH_MS = 5 * 60 * 1000;

export type DashboardApiMeta = {
  latest_snapshot_at: string | null;
  generated_at: string;
  stale: boolean;
  warning: string | null;
  selection: TimeSelection;
  bounds: { start: string; end: string };
  available_date_range: { min: string | null; max: string | null };
  snapshot_count: number;
};

export type DashboardApiResponse = { data: DashboardExport; meta: DashboardApiMeta };

export function dashboardSelectionKey(selection: TimeSelection) {
  return selection.mode === "date" ? `date:${selection.date}` : "latest";
}

export function isCurrentDashboardRequest(responseKey: string, requestId: number, requestedKey: string, latestRequestId: number) {
  return responseKey === requestedKey && requestId === latestRequestId;
}

export function dashboardDataForSelection(data: DashboardExport | null, resolvedKey: string | null, selection: TimeSelection) {
  return data && resolvedKey === dashboardSelectionKey(selection) ? data : null;
}

export function dashboardApiUrl(selection: TimeSelection, basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? "") {
  const normalizedBase = basePath === "/" ? "" : basePath.replace(/\/$/, "");
  const query = selection.mode === "date" ? `?date=${encodeURIComponent(selection.date)}` : "";
  return `${normalizedBase}/api/dashboard${query}`;
}
