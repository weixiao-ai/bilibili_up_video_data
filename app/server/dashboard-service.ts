import type { DashboardApiResponse } from "../dashboard-api";

export const LATEST_TTL_MS = 120_000;
export const HISTORY_TTL_MS = 30 * 60_000;
export const FAILURE_COOLDOWN_MS = 60_000;
export const MAX_CACHE_ENTRIES = 32;

type Loader = (date?: string) => Promise<DashboardApiResponse>;
type CacheEntry = { response: DashboardApiResponse; expiresAt: number; touchedAt: number };

export function beijingDateKey(timestamp: number) {
  return new Date(timestamp + 8 * 3_600_000).toISOString().slice(0, 10);
}

export function cacheTtlFor(date: string | undefined, timestamp: number) {
  return !date || date === beijingDateKey(timestamp) ? LATEST_TTL_MS : HISTORY_TTL_MS;
}

function staleResponse(response: DashboardApiResponse): DashboardApiResponse {
  return { ...response, meta: { ...response.meta, stale: true, warning: "数据刷新暂时失败，当前显示最近一次成功结果" } };
}

export function createDashboardService(loader: Loader, now = () => Date.now()) {
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<DashboardApiResponse>>();
  const retryAfter = new Map<string, number>();
  const keyOf = (date?: string) => date ?? "latest";
  const trim = () => {
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = [...cache.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt)[0]?.[0];
      if (!oldest) break;
      cache.delete(oldest);
      retryAfter.delete(oldest);
    }
  };
  async function get(date?: string) {
    const key = keyOf(date);
    const cached = cache.get(key);
    const timestamp = now();
    if (cached && cached.expiresAt > timestamp) { cached.touchedAt = timestamp; return cached.response; }
    if (cached && (retryAfter.get(key) ?? 0) > timestamp) { cached.touchedAt = timestamp; return staleResponse(cached.response); }
    const pending = inflight.get(key);
    if (pending) return pending;
    const request = loader(date).then((response) => {
      retryAfter.delete(key);
      cache.set(key, { response, expiresAt: timestamp + cacheTtlFor(date, timestamp), touchedAt: timestamp });
      trim();
      return response;
    }).catch((error) => {
      if (!cached) throw error;
      cached.touchedAt = timestamp;
      retryAfter.set(key, timestamp + FAILURE_COOLDOWN_MS);
      return staleResponse(cached.response);
    }).finally(() => inflight.delete(key));
    inflight.set(key, request);
    return request;
  }
  return { get, cacheSize: () => cache.size };
}

let singleton: ReturnType<typeof createDashboardService> | null = null;

export function dashboardService() {
  if (!singleton) singleton = createDashboardService(async (date) => {
    const [{ databasePool }, { loadDashboardWindow }] = await Promise.all([import("./db"), import("./dashboard-query")]);
    return loadDashboardWindow(databasePool(), date);
  });
  return singleton;
}
