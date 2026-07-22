import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";

async function render(url = "http://localhost/") {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}-${Math.random()}`);
  const { default: worker } = await import(workerUrl.href);
  const fetchHandler = typeof worker === "function" ? worker : worker.fetch.bind(worker);
  return fetchHandler(new Request(url, { headers: { accept: "text/html" } }), { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } }, { waitUntil() {}, passThroughOnException() {} });
}

async function fixture() { return JSON.parse(await readFile(new URL("./fixtures/p0-observable-fixture.json", import.meta.url), "utf8")); }

test("server renders the dark executive hourly dashboard", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  const html = await response.text();
  for (const text of ["Creator Pulse", "B站视频小时监控", "正在读取最新采集数据"]) assert.match(html, new RegExp(text));
  assert.doesNotMatch(html, /账号累计播放|本小时增长视频|本小时有新增播放|逐次采集明细|评论趋势|弹幕趋势/);
});

test("builds complete-hour KPIs, comparisons, rankings, trend contracts, and export scopes", async () => {
  const { buildBehaviorSeries, buildExecutiveContext, buildVideoExportRows } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const source = { dataKind: "fixture", database: "bilibili_test", tables: [], exportedAt: "2026-07-21T04:10:00+08:00", expectedVideoCount: 3 };
  const videos = [
    { bvid: "BVA", aid: 1, title: "数据分析A", publishedAt: "2026-07-10T10:00:00+08:00" },
    { bvid: "BVB", aid: 2, title: "数据分析B", publishedAt: "2026-07-11T10:00:00+08:00" },
    { bvid: "BVC", aid: 3, title: "旧视频C", publishedAt: "2026-05-01T10:00:00+08:00" },
  ];
  const run = (runId, collectedAt, values, coverage = 3) => videos.slice(0, coverage).map((video, index) => ({
    runId, collectedAt, bvid: video.bvid, viewCount: values[index], likeCount: index === 0 && runId === "p2" ? null : 10 + index, coinCount: 5 + index, favoriteCount: 8 + index, shareCount: 2 + index, replyCount: 3 + index, danmakuCount: 1 + index, totalOnlineCount: index + 1,
  }));
  const snapshots = [
    ...run("y0", "2026-07-20T01:00:00+08:00", [10, 20, 30]),
    ...run("y1", "2026-07-20T02:00:00+08:00", [11, 22, 30]),
    ...run("p0", "2026-07-21T00:00:00+08:00", [100, 200, 300]),
    ...run("p1", "2026-07-21T01:00:00+08:00", [110, 200, 305]),
    ...run("partial", "2026-07-21T01:30:00+08:00", [115, 201, 305], 2),
    ...run("p2", "2026-07-21T02:00:00+08:00", [130, 198, 306]),
    ...run("p3", "2026-07-21T04:00:00+08:00", [140, 205, 310]),
  ];
  const input = { source, videos, snapshots };
  const context = buildExecutiveContext(input, { mode: "date", date: "2026-07-21" }, "BVA");
  assert.equal(context.completeRuns.length, 6);
  assert.equal(context.validHours.length, 2);
  assert.equal(context.latestHour.minutes, 60);
  assert.equal(context.latestHourDelta, 21);
  assert.equal(context.latestGrowthVideoCount, 2);
  assert.equal(context.previousHour.accountViewDelta, 15);
  assert.equal(context.latestVsPreviousAbsolute, 6);
  assert.equal(context.latestVsPreviousPercent, .4);
  assert.equal(context.yesterdayHour.accountViewDelta, 3);
  assert.equal(context.latestVsYesterdayAbsolute, 18);
  assert.deepEqual(context.topLatest.map((row) => [row.bvid, row.value]), [["BVA", 20], ["BVC", 1]]);
  assert.deepEqual(context.latestGrowthRanking.map((row) => [row.bvid, row.value]), [["BVA", 20], ["BVC", 1]]);
  assert.ok(context.latestGrowthRanking.every((row) => row.value > 0));
  assert.equal(context.selectedRank, 1);
  assert.equal(context.selectedRankDenominator, 2);
  assert.equal(context.recent30Videos.length, 2);
  assert.ok(context.completeIntervals.some((interval) => interval.status === "abnormal_interval"));
  assert.equal(context.latestHour.videos.BVB.deltas.view, null);
  assert.deepEqual(context.latestHour.videos.BVB.correctedMetrics, ["view"]);
  assert.equal(context.latestHour.videos.BVA.deltas.like, null);
  const onlyLike = buildBehaviorSeries(context.rangePoints, { like: true, coin: false, favorite: false, share: false });
  assert.deepEqual(onlyLike.map((series) => series.key), ["like"]);
  assert.ok(onlyLike[0].values.some((value) => value === null));
  const multiple = buildBehaviorSeries(context.rangePoints, { like: true, coin: true, favorite: false, share: true });
  assert.deepEqual(multiple.map((series) => series.key), ["like", "coin", "share"]);
  assert.ok(multiple.flatMap((series) => series.values).some((value) => value === 0));
  assert.deepEqual(buildBehaviorSeries(context.rangePoints, { like: false, coin: false, favorite: false, share: false }), []);
  const currentRows = buildVideoExportRows(input, "BVA", { mode: "date", date: "2026-07-21" }, false);
  const historyRows = buildVideoExportRows(input, "BVA", { mode: "date", date: "2026-07-21" }, true);
  assert.equal(currentRows.length, 4);
  assert.equal(historyRows.length, 7);
  assert.equal(currentRows[0]["AID"], 1);
  assert.ok(Object.hasOwn(currentRows[0], "播放区间增量"));
  assert.ok(Object.hasOwn(currentRows[0], "瞬时在线"));
});

test("keeps empty, one-run, one-hour, no-previous, no-yesterday, and historical BV fallback states safe", async () => {
  const { buildExecutiveContext } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const source = { dataKind: "fixture", database: "test", tables: [], exportedAt: "2026-07-22T02:00:00+08:00", expectedVideoCount: 2 };
  const videos = [
    { bvid: "BVA", title: "A", publishedAt: "2026-07-20T00:00:00+08:00" },
    { bvid: "BVB", title: "B", publishedAt: "2026-07-22T00:30:00+08:00" },
  ];
  const snapshot = (runId, collectedAt, bvid, viewCount) => ({ runId, collectedAt, bvid, viewCount });
  const empty = buildExecutiveContext({ source, videos, snapshots: [] }, { mode: "date", date: "2026-07-21" }, "BVB");
  assert.equal(empty.latestHour, null);
  assert.equal(empty.latestVsPreviousAbsolute, null);
  assert.equal(empty.latestVsYesterdayAbsolute, null);
  assert.equal(empty.selectedBvid, "BVA");
  const oneRun = buildExecutiveContext({ source, videos, snapshots: [snapshot("r0", "2026-07-21T00:00:00+08:00", "BVA", 10)] }, { mode: "date", date: "2026-07-21" }, "BVA");
  assert.equal(oneRun.latestHour, null);
  const oneHour = buildExecutiveContext({ source, videos, snapshots: [snapshot("r0", "2026-07-21T00:00:00+08:00", "BVA", 10), snapshot("r1", "2026-07-21T01:00:00+08:00", "BVA", 15)] }, { mode: "date", date: "2026-07-21" }, "BVA");
  assert.equal(oneHour.latestHourDelta, 5);
  assert.equal(oneHour.previousHour, null);
  assert.equal(oneHour.yesterdayHour, null);
  assert.equal(oneHour.latestVsPreviousAbsolute, null);
  assert.equal(oneHour.latestVsYesterdayAbsolute, null);
  const later = buildExecutiveContext({ source, videos, snapshots: [snapshot("r2", "2026-07-22T01:00:00+08:00", "BVA", 20), snapshot("r2", "2026-07-22T01:00:00+08:00", "BVB", 5)] }, { mode: "date", date: "2026-07-22" }, "BVB");
  assert.equal(later.selectedBvid, "BVB");
});

test("accepts a run only when its BV set exactly matches every video published by its cutoff", async () => {
  const { buildExecutiveContext } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = [
    { bvid: "BVA", title: "A", publishedAt: "2026-07-20T00:00:00+08:00" },
    { bvid: "BVB", title: "B", publishedAt: "2026-07-20T00:00:00+08:00" },
    { bvid: "BVC", title: "C", publishedAt: "2026-07-22T00:00:00+08:00" },
  ];
  const row = (runId, collectedAt, bvid) => ({ runId, collectedAt, bvid, viewCount: 10 });
  const snapshots = [
    row("correct-two", "2026-07-21T00:00:00+08:00", "BVA"), row("correct-two", "2026-07-21T00:00:00+08:00", "BVB"),
    row("wrong-two", "2026-07-21T01:00:00+08:00", "BVA"), row("wrong-two", "2026-07-21T01:00:00+08:00", "BVC"),
    row("missing-after-publish", "2026-07-22T01:00:00+08:00", "BVA"), row("missing-after-publish", "2026-07-22T01:00:00+08:00", "BVB"),
    ...videos.map((video) => row("correct-three", "2026-07-22T02:00:00+08:00", video.bvid)),
  ];
  const context = buildExecutiveContext({ source: { dataKind: "fixture", database: "test", tables: [], exportedAt: "", expectedVideoCount: 3 }, videos, snapshots }, { mode: "date", date: "2026-07-22" }, "BVA");
  assert.deepEqual(context.completeRuns.map((run) => run.runId), ["correct-two", "correct-three"]);
});

test("does not jump across a missing interval to invent a previous complete hour", async () => {
  const { buildExecutiveContext } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = [{ bvid: "BVA", title: "A", publishedAt: "2026-07-20T00:00:00+08:00" }];
  const snapshots = [["r0", "2026-07-21T00:00:00+08:00", 0], ["r1", "2026-07-21T01:00:00+08:00", 5], ["r2", "2026-07-21T03:00:00+08:00", 20], ["r3", "2026-07-21T04:00:00+08:00", 30]].map(([runId, collectedAt, viewCount]) => ({ runId, collectedAt, bvid: "BVA", viewCount }));
  const context = buildExecutiveContext({ source: { dataKind: "fixture", database: "test", tables: [], exportedAt: "", expectedVideoCount: 1 }, videos, snapshots }, { mode: "date", date: "2026-07-21" }, "BVA");
  assert.equal(context.latestHour.endRunId, "r3");
  assert.equal(context.previousHour, null);
  assert.equal(context.latestVsPreviousAbsolute, null);
});

test("uses the nearest valid yesterday interval within 30 minutes for account and video series", async () => {
  const { buildExecutiveContext } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = [{ bvid: "BVA", title: "A", publishedAt: "2026-07-19T00:00:00+08:00" }];
  const source = { dataKind: "fixture", database: "test", tables: [], exportedAt: "", expectedVideoCount: 1 };
  const make = (runId, collectedAt, viewCount) => ({ runId, collectedAt, bvid: "BVA", viewCount });
  const snapshots = [make("y0", "2026-07-20T00:00:00+08:00", 0), make("ygood", "2026-07-20T00:50:00+08:00", 10), make("yraw", "2026-07-20T01:00:00+08:00", 110), make("p0", "2026-07-21T00:00:00+08:00", 200), make("p1", "2026-07-21T01:00:00+08:00", 220)];
  const context = buildExecutiveContext({ source, videos, snapshots }, { mode: "date", date: "2026-07-21" }, "BVA");
  assert.equal(context.yesterdayHour.endRunId, "ygood");
  assert.equal(context.latestVsYesterdayAbsolute, 10);
  assert.equal(context.yesterdaySeries.at(-1), 10);
  const outside = buildExecutiveContext({ source, videos, snapshots: [...snapshots.slice(0, 3), make("q0", "2026-07-21T00:21:00+08:00", 200), make("q1", "2026-07-21T01:21:00+08:00", 220)] }, { mode: "date", date: "2026-07-21" }, "BVA");
  assert.equal(outside.yesterdayHour, null);
  assert.equal(outside.yesterdaySeries.at(-1), null);
});

test("uses competition ranks for ties and rejects a 24-hour baseline farther than 30 minutes", async () => {
  const { buildExecutiveContext } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = ["A", "B", "C"].map((id) => ({ bvid: `BV${id}`, title: id, publishedAt: "2026-07-20T00:00:00+08:00" }));
  const source = { dataKind: "fixture", database: "test", tables: [], exportedAt: "", expectedVideoCount: 3 };
  const run = (runId, collectedAt, values) => videos.map((video, index) => ({ runId, collectedAt, bvid: video.bvid, viewCount: values[index] }));
  const exact = buildExecutiveContext({ source, videos, snapshots: [...run("base", "2026-07-21T01:00:00+08:00", [10, 10, 25]), ...run("p0", "2026-07-22T00:00:00+08:00", [100, 100, 100]), ...run("p1", "2026-07-22T01:00:00+08:00", [110, 110, 105])] }, { mode: "date", date: "2026-07-22" }, "BVC");
  assert.deepEqual(exact.topLatest.map((row) => [row.bvid, row.rank]), [["BVA", 1], ["BVB", 1], ["BVC", 3]]);
  assert.equal(exact.selectedRank, 3);
  assert.deepEqual(exact.top24.map((row) => [row.bvid, row.rank]), [["BVA", 1], ["BVB", 1], ["BVC", 3]]);
  const stale = buildExecutiveContext({ source, videos, snapshots: [...run("old", "2026-07-21T00:00:00+08:00", [10, 10, 25]), ...run("p0", "2026-07-22T00:00:00+08:00", [100, 100, 100]), ...run("p1", "2026-07-22T01:00:00+08:00", [110, 110, 105])] }, { mode: "date", date: "2026-07-22" }, "BVA");
  assert.equal(stale.last24Delta, null);
  assert.deepEqual(stale.top24, []);
});

test("builds all metric deltas from adjacent snapshots, keeps nulls, and isolates corrections", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const source = { dataKind: "fixture", database: "bilibili_test", tables: [], exportedAt: "2026-07-21T03:00:00+08:00", expectedVideoCount: 1 };
  const videos = [{ bvid: "BVM", title: "指标视频", publishedAt: "2026-07-20T10:00:00+08:00", coverUrl: "https://i.example/cover.jpg" }];
  const snapshots = [
    { runId: "r0", collectedAt: "2026-07-21T01:00:00+08:00", bvid: "BVM", viewCount: 100, likeCount: 10, coinCount: 5, favoriteCount: 8, shareCount: 3, replyCount: 4, danmakuCount: 6, totalOnlineCount: 2 },
    { runId: "r1", collectedAt: "2026-07-21T02:00:00+08:00", bvid: "BVM", viewCount: 120, likeCount: 9, coinCount: 6, favoriteCount: 10, shareCount: null, replyCount: 5, danmakuCount: 7, totalOnlineCount: 1 },
  ];
  const points = createDashboardModel({ source, videos, snapshots }).buildTimeContext({ mode: "date", date: "2026-07-21" }).videoHourlySeries.BVM;
  assert.equal(points[1].deltas.view, 20);
  assert.equal(points[1].deltas.like, null);
  assert.deepEqual(points[1].correctedMetrics, ["like"]);
  assert.equal(points[1].deltas.share, null);
  assert.equal(points[1].deltas.online, -1);
  assert.equal(points[1].minutes, 60);
});

test("keeps 42-minute and long intervals, while isolating rollback per video", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const model = createDashboardModel(await fixture());
  const context = model.buildTimeContext({ mode: "date", date: "2026-07-21" });
  const a = context.rows.find((row) => row.bvid === "BVA");
  const b = context.rows.find((row) => row.bvid === "BVB");
  assert.deepEqual(context.videoSeries.BVA.intervals.map((item) => [item.minutes, item.delta, item.status]), [[42, 13, "observable"], [121, 192, "long_interval"], [60, null, "rollback"]]);
  assert.equal(a.observableDelta, 205);
  assert.equal(a.validIntervalCount, 2);
  assert.equal(a.longIntervalCount, 1);
  assert.equal(a.rollbackCount, 1);
  assert.equal(b.observableDelta, 20);
  assert.equal(context.accountDelta, 225);
  assert.equal(context.longIntervalCount, 2);
  assert.equal(context.rollbackCount, 1);
  assert.equal(context.collectionRunCount, 4);
  assert.equal(context.snapshotCellCount, 7);
  assert.equal(context.expectedSnapshotCells, 12);
});

test("partial account batches never invalidate another video's own adjacent snapshots", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = Array.from({ length: 170 }, (_, index) => ({ bvid: `BV${String(index).padStart(4, "0")}`, title: `视频${index}`, publishedAt: "2026-07-20T10:00:00+08:00" }));
  const snapshots = [];
  for (const [runId, collectedAt, increment] of [["r0", "2026-07-21T01:19:00+08:00", 0], ["r1", "2026-07-21T02:01:00+08:00", 13], ["r2", "2026-07-21T02:43:00+08:00", 26]]) {
    videos.forEach((video, index) => { if (!(runId === "r1" && index === 1)) snapshots.push({ runId, collectedAt, bvid: video.bvid, viewCount: 1000 + index + increment }); });
  }
  const context = createDashboardModel({ source: { dataKind: "fixture", database: "bilibili_test", tables: [], exportedAt: "2026-07-21T03:00:00+08:00", expectedVideoCount: 170 }, videos, snapshots }).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(context.rows.find((row) => row.bvid === "BV0000").validIntervalCount, 2);
  assert.equal(context.rows.find((row) => row.bvid === "BV0001").validIntervalCount, 1);
  assert.equal(context.rows.find((row) => row.bvid === "BV0001").intervalMinutes, 84);
  assert.equal(context.observedVideoCount, 170);
  assert.equal(context.snapshotCellCount, 509);
  assert.equal(context.expectedSnapshotCells, 510);
  assert.equal(context.missingSnapshotCellCount, 1);
});

test("groups account trend by end runId when video snapshots in one run have different microseconds", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = Array.from({ length: 170 }, (_, index) => ({ bvid: `BVM${String(index).padStart(3, "0")}`, title: `微秒视频${index}`, publishedAt: "2026-07-20T10:00:00+08:00" }));
  const snapshots = videos.flatMap((video, index) => {
    const offset = String(index * 1000).padStart(6, "0");
    return [
      { runId: "micro-r0", collectedAt: `2026-07-21T01:00:00.${offset}+08:00`, bvid: video.bvid, viewCount: 1000 + index },
      { runId: "micro-r1", collectedAt: `2026-07-21T02:00:00.${offset}+08:00`, bvid: video.bvid, viewCount: 1001 + index },
    ];
  });
  const context = createDashboardModel({ source: { dataKind: "fixture", database: "bilibili_test", tables: [], exportedAt: "2026-07-21T03:00:00+08:00", expectedVideoCount: 170 }, videos, snapshots }).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(context.accountTrend.points.length, context.collectionRunCount);
  assert.equal(new Set(context.accountTrend.runIds).size, context.accountTrend.runIds.length);
  const secondRun = context.accountTrend.points.find((point) => point.runId === "micro-r1");
  assert.equal(secondRun.coveredVideos, 170);
  assert.equal(secondRun.value, 170);
  assert.equal(secondRun.collectedAt, "2026-07-21T02:00:00.169000+08:00");
  assert.equal(context.videoSeries.BVM000.intervals.length, 1);
});

test("reports observable and cumulative coverage without filling unknown videos with zero", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const context = createDashboardModel(await fixture()).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(context.accountDelta, 225);
  assert.equal(context.observedVideoCount, 2);
  assert.equal(context.expectedVideoCount, 3);
  assert.equal(context.rows.find((row) => row.bvid === "BVFUTURE").observableDelta, null);
  assert.equal(context.cumulativeCoverageCount, 2);
  assert.equal(context.accountTotal, 520);
  assert.ok(context.cumulativeEarliestAt);
  assert.ok(context.cumulativeLatestAt);
});

test("computes percentiles from the complete comparison set including true zero, and returns null without comparable videos", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = [0, 1, 2, 3].map((index) => ({ bvid: `BVP${index}`, title: `分位视频${index}`, publishedAt: "2026-07-20T10:00:00+08:00" }));
  const deltas = [0, 0, 100, 200];
  const snapshots = videos.flatMap((video, index) => [
    { runId: "r0", collectedAt: "2026-07-21T01:00:00+08:00", bvid: video.bvid, viewCount: 1000 },
    { runId: "r1", collectedAt: "2026-07-21T02:00:00+08:00", bvid: video.bvid, viewCount: 1000 + deltas[index] },
  ]);
  const source = { dataKind: "fixture", database: "bilibili_test", tables: [], exportedAt: "2026-07-21T03:00:00+08:00", expectedVideoCount: videos.length };
  const comparable = createDashboardModel({ source, videos, snapshots }).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(comparable.zeroDeltaCount, 2);
  assert.deepEqual(comparable.percentiles, { p50: 0, p75: 100, p90: 100, p95: 100 });
  const noComparison = createDashboardModel({ source, videos, snapshots: snapshots.filter((item) => item.runId === "r0") }).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.deepEqual(noComparison.percentiles, { p50: null, p75: null, p90: null, p95: null });
});

test("keeps account comparison independent from detail filters and paginates every row", async () => {
  const { createDashboardModel, filterVideoRows, paginateRows } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const base = await fixture();
  const context = createDashboardModel(base).buildTimeContext({ mode: "date", date: "2026-07-21" });
  const rankedBefore = context.ranked.map((row) => row.bvid);
  const filtered = filterVideoRows(context.rows, "视频B", false, "all", context.cutoff);
  assert.deepEqual(filtered.map((row) => row.bvid), ["BVB"]);
  assert.deepEqual(context.ranked.map((row) => row.bvid), rankedBefore);

  const rows = Array.from({ length: 170 }, (_, index) => ({ index }));
  const pages = Array.from({ length: 7 }, (_, index) => paginateRows(rows, index + 1, 25));
  assert.deepEqual(pages.map((item) => item.rows.length), [25, 25, 25, 25, 25, 25, 20]);
  assert.equal(new Set(pages.flatMap((item) => item.rows.map((row) => row.index))).size, 170);
  assert.equal(paginateRows(rows, 99, 25).currentPage, 7);
});

test("uses the range cutoff for latest video and rejects a future BV from historical selection", async () => {
  const { createDashboardModel, resolvePublishedBvid } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const context = createDashboardModel(await fixture()).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(context.latest.bvid, "BVB");
  const future = context.rows.find((row) => row.bvid === "BVFUTURE");
  assert.equal(future.isPublished, false);
  assert.equal(future.observableDelta, null);
  assert.equal(future.accountRank, null);
  assert.equal(future.dataStatus, "该时点尚未发布");
  assert.equal(resolvePublishedBvid("BVFUTURE", context.rows, context.latest.bvid), "BVB");
  assert.equal(resolvePublishedBvid("bva", context.rows, context.latest.bvid), "BVA");
});

test("keeps every broad search match selectable instead of truncating after twelve", async () => {
  const { resolvePublishedBvid, searchPublishedVideos } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const rows = Array.from({ length: 20 }, (_, index) => ({ bvid: `BV${String(index).padStart(2, "0")}`, title: `数据分析视频${index}`, publishedAt: `2026-07-${String(index + 1).padStart(2, "0")}T10:00:00+08:00`, isPublished: true }));
  const matches = searchPublishedVideos(rows, "数据分析");
  assert.equal(matches.length, 20);
  assert.equal(new Set(matches.map((item) => item.bvid)).size, 20);
  const last = matches.at(-1);
  assert.ok(last);
  assert.equal(resolvePublishedBvid(last.bvid, rows, rows[0].bvid), last.bvid);
});

test("returns distinct source, range, one-snapshot, no-comparable, and filter-empty reasons", async () => {
  const { buildFilteredList, createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const base = await fixture();
  const empty = createDashboardModel({ ...base, snapshots: [] }).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(empty.emptyReason, "source_empty");
  const rangeEmpty = createDashboardModel(base).buildTimeContext({ mode: "date", date: "2026-07-22" });
  assert.equal(rangeEmpty.emptyReason, "range_empty");
  assert.equal(rangeEmpty.hasData, false);
  const one = createDashboardModel({ ...base, snapshots: base.snapshots.slice(0, 2) }).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(one.emptyReason, "one_snapshot");
  assert.equal(one.accountTotal, 300);
  assert.ok(one.rows.filter((row) => row.totalAtHour !== null).every((row) => row.emptyReason === "one_snapshot"));
  const rollback = structuredClone(base);
  rollback.snapshots = [{ runId: "r0", collectedAt: "2026-07-21T01:00:00+08:00", bvid: "BVA", viewCount: 100 }, { runId: "r1", collectedAt: "2026-07-21T02:00:00+08:00", bvid: "BVA", viewCount: 90 }];
  const noComparable = createDashboardModel(rollback).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(noComparable.emptyReason, "no_comparable_interval");
  assert.equal(noComparable.rollbackCount, 1);
  assert.equal(noComparable.rows.find((row) => row.bvid === "BVA").emptyReason, "rollback_only");
  const filtered = buildFilteredList(createDashboardModel(base).buildTimeContext({ mode: "date", date: "2026-07-21" }).rows, "不存在", false, "all", new Date());
  assert.deepEqual(filtered.rows, []);
  assert.equal(filtered.emptyReason, "filter_empty");
});

test("keeps valid, long, rollback, waiting baseline, one snapshot, snapshot gap, and unpublished quality separate", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const base = await fixture();
  const context = createDashboardModel(base).buildTimeContext({ mode: "date", date: "2026-07-21" });
  const a = context.rows.find((row) => row.bvid === "BVA");
  const b = context.rows.find((row) => row.bvid === "BVB");
  const future = context.rows.find((row) => row.bvid === "BVFUTURE");
  assert.deepEqual(a.quality, { valid: 2, long: 1, rollback: 1, waitingBaseline: 0, oneSnapshot: 0, snapshotGap: 0, unpublished: 0, invalidSnapshot: 0, duplicateConflict: 0 });
  assert.equal(b.quality.valid, 2);
  assert.equal(b.quality.snapshotGap, 1);
  assert.equal(future.quality.unpublished, 1);
  assert.equal(future.quality.waitingBaseline, 0);
  assert.deepEqual(context.quality, { valid: 4, long: 2, rollback: 1, waitingBaseline: 0, oneSnapshot: 0, snapshotGap: 5, unpublished: 1, invalidSnapshot: 0, duplicateConflict: 0 });

  const partial = structuredClone(base);
  partial.snapshots = [base.snapshots[0]];
  const partialContext = createDashboardModel(partial).buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(partialContext.rows.find((row) => row.bvid === "BVA").quality.oneSnapshot, 1);
  assert.equal(partialContext.rows.find((row) => row.bvid === "BVB").quality.waitingBaseline, 1);
  assert.equal(partialContext.rows.find((row) => row.bvid === "BVFUTURE").emptyReason, "unpublished");
  assert.equal(partialContext.quality.oneSnapshot, 1);
  assert.equal(partialContext.quality.waitingBaseline, 1);
  assert.equal(partialContext.quality.snapshotGap, 2);
});

test("isolates invalid snapshots, keeps the final duplicate, and computes freshness", async () => {
  const { createDashboardModel, freshnessFromExport } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const base = await fixture();
  base.snapshots.push({ runId: "bad-time", collectedAt: "bad", bvid: "BVA", viewCount: 1 });
  base.snapshots.push({ runId: "bad-value", collectedAt: "2026-07-21T03:50:00+08:00", bvid: "BVA", viewCount: Number.NaN });
  base.snapshots.push({ runId: "replacement", collectedAt: "2026-07-21T00:42:00+08:00", bvid: "BVA", viewCount: 114 });
  const model = createDashboardModel(base);
  const context = model.buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(model.quality.invalidSnapshotCount, 2);
  assert.equal(model.quality.duplicateConflictCount, 1);
  assert.equal(context.quality.invalidSnapshot, 2);
  assert.equal(context.quality.duplicateConflict, 1);
  assert.equal(context.rows.find((row) => row.bvid === "BVA").quality.invalidSnapshot, 2);
  assert.equal(context.rows.find((row) => row.bvid === "BVA").quality.duplicateConflict, 1);
  assert.equal(context.videoSeries.BVA.intervals[0].delta, 14);
  assert.equal(freshnessFromExport("2026-07-22T18:05:00+08:00", null, new Date("2026-07-22T18:50:00+08:00")).status, "fresh");
  assert.equal(freshnessFromExport("2026-07-22T18:05:00+08:00", null, new Date("2026-07-22T20:00:00+08:00")).status, "delayed");
  assert.equal(freshnessFromExport("2026-07-22T18:05:00+08:00", null, new Date("2026-07-22T21:10:00+08:00")).status, "stale");
  assert.equal(freshnessFromExport("bad", null).status, "invalid");
});

test("restores dates, rejects bounds, and submits legal dates immediately", async () => {
  const { confirmDateSelection, needsCanonicalUrl, resolveDateSubmission, resolveTimeSelection, restoredDateDraft } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  assert.deepEqual(confirmDateSelection("2026-07-21", "2026-07-20", "2026-07-22"), { mode: "date", date: "2026-07-21" });
  assert.equal(confirmDateSelection("2099-01-01", "2026-07-20", "2026-07-22"), null);
  assert.deepEqual(resolveDateSubmission("", "2026-07-21", "2026-07-20", "2026-07-22"), { value: "", selection: null });
  const restored = resolveTimeSelection(new URLSearchParams("date=2026-07-21"), "2026-07-20", "2026-07-22").selection;
  assert.equal(restoredDateDraft(restored), "2026-07-21");
  assert.equal(restoredDateDraft({ mode: "24h" }), "");
  assert.equal(needsCanonicalUrl(true, null, "BVA"), true);
  assert.equal(needsCanonicalUrl(true, "bva", "BVA"), false);
  assert.equal(needsCanonicalUrl(false, "BVA", "BVA"), true);
});

test("fixture_contract reproduces 170 videos, 9162 snapshots, and 54 batches without dropping partial runs", async () => {
  const { createDashboardModel } = await import(new URL("../app/dashboard-data.ts", import.meta.url).href);
  const videos = Array.from({ length: 170 }, (_, index) => ({ bvid: index === 0 ? "BV11KKn6nEa7" : `BV${String(index).padStart(4, "0")}`, title: `视频${index}`, publishedAt: "2026-07-20T10:00:00+08:00" }));
  const fixture_contract = { videoCount: 170, snapshotCount: 9162, runCount: 54, sizes: [...Array(40).fill(170), ...Array(11).fill(169), ...Array(2).fill(168), 167] };
  const sizes = fixture_contract.sizes;
  const snapshots = sizes.flatMap((size, runIndex) => {
    const collectedAt = new Date(Date.parse("2026-07-21T00:00:00+08:00") + runIndex * 25 * 60_000).toISOString();
    return videos.slice(0, size).map((video, videoIndex) => ({ runId: `r${runIndex}`, collectedAt, bvid: video.bvid, viewCount: 1000 + videoIndex + runIndex }));
  });
  const model = createDashboardModel({ source: { dataKind: "fixture", database: "bilibili_test", tables: [], exportedAt: "2026-07-21T23:00:00+08:00", expectedVideoCount: 170 }, videos, snapshots });
  const day = model.buildTimeContext({ mode: "date", date: "2026-07-21" });
  assert.equal(videos.length, fixture_contract.videoCount);
  assert.equal(snapshots.length, fixture_contract.snapshotCount);
  assert.equal(day.collectionRunCount, fixture_contract.runCount);
  assert.equal(day.snapshotCellCount, fixture_contract.snapshotCount);
  assert.equal(day.expectedSnapshotCells, 9180);
  assert.equal(day.missingSnapshotCellCount, 18);
  assert.equal(day.videoSeries.BV11KKn6nEa7.validCount, 53);
  assert.equal(day.rows.find((row) => row.bvid === "BV11KKn6nEa7").observableDelta, 53);
  assert.notEqual(day.coverageKind, "半日覆盖");
});

test("keeps the executive demo interactive, exportable, responsive, and read-only", async () => {
  const [page, css, layout, packageJson] = await Promise.all([readFile(new URL("../app/page.tsx", import.meta.url), "utf8"), readFile(new URL("../app/globals.css", import.meta.url), "utf8"), readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"), readFile(new URL("../package.json", import.meta.url), "utf8")]);
  assert.match(page, /const changeDate = \(value: string\)/);
  assert.match(page, /onChange=\{\(event\) => changeDate\(event\.currentTarget\.value\)\}/);
  assert.match(page, /buildExecutiveContext\(currentData \?\? emptyDashboard, timeSelection, selectedBvid\)/);
  assert.match(page, /titleOptions\.map/);
  assert.match(page, /sort\(\(a, b\) => Date\.parse\(b\.publishedAt\) - Date\.parse\(a\.publishedAt\)\)/);
  assert.doesNotMatch(page, /search-panel|searchMatches|topMode|视频增长Top10/);
  assert.match(page, /const \[behaviors, setBehaviors\].*like: true, coin: false, favorite: false, share: false/);
  assert.match(page, /enabledBehaviorSeries = buildBehaviorSeries\(points, behaviors\)/);
  assert.match(page, /yAxisIndex: 1/);
  assert.match(page, /behaviorAxisVisible = enabledBehaviorSeries\.length > 0/);
  assert.match(page, /enabledBehaviorSeries\.length === 1 \? behaviorMeta\[enabledBehaviorSeries\[0\]\.key\]\.color : "#a1a1a6"/);
  assert.match(page, /behaviorAxisMax = Math\.max\(1, Math\.ceil\(\(behaviorValues\.length \? Math\.max\(\.\.\.behaviorValues\) : 0\) \* 1\.15\)\)/);
  assert.match(page, /behaviorBarWidth = enabledBehaviorSeries\.length <= 1 \? 8 : enabledBehaviorSeries\.length === 2 \? 6 : 4/);
  assert.match(page, /show: behaviorAxisVisible/);
  assert.match(page, /setBehaviors\(\(current\) => \(\{ \.\.\.current, \[key\]: !current\[key\] \}\)\)/);
  assert.match(page, /<ReactECharts key=\{`\$\{trendMode\}-\$\{enabledBehaviorSeries/);
  assert.match(page, /notMerge=\{true\}/);
  assert.doesNotMatch(page, /playbackCompare|setPlaybackCompare|movingAverage|3小时移动平均|近3小时移动平均|sub-controls/);
  assert.match(page, /const viewSeries = \{ name: "小时新增播放", type: "line", yAxisIndex: 0, data: currentViewValues, smooth: false, connectNulls: false, showSymbol: true, symbol: "circle", symbolSize: 6/);
  assert.match(page, /lineStyle: \{ width: 2\.5, color: "#0a84ff" \}/);
  assert.match(page, /legend: \{ data: \["小时新增播放", "昨日同时段"\]/);
  assert.match(page, /series: \[viewSeries, \{ name: "昨日同时段", type: "line", yAxisIndex: 0/);
  assert.match(page, /const behaviorViewSeries = \{ name: "小时新增播放", type: "line", yAxisIndex: 0, data: currentViewValues, smooth: false, connectNulls: false, showSymbol: false, lineStyle: \{ width: 2, color: "#0a84ff", opacity: \.7 \}/);
  assert.match(page, /series: \[behaviorViewSeries, \.\.\.enabledBehaviorSeries/);
  assert.match(page, /name: behaviorMeta\[key\]\.label, type: "bar", yAxisIndex: 1, data: values, barWidth: behaviorBarWidth, barMaxWidth: 10, barGap: "24%", barCategoryGap: "64%"/);
  assert.match(page, /opacity: \.72, borderRadius: \[3, 3, 0, 0\]/);
  assert.match(page, /emphasis: \{ itemStyle: \{ opacity: 1 \} \}/);
  assert.match(page, /series: \[viewSeries, \{ name: "瞬时在线"/);
  const behaviorOptionMarkup = page.slice(page.indexOf("const behaviorOption"), page.indexOf("const onlineOption"));
  assert.doesNotMatch(behaviorOptionMarkup, /stack:/);
  assert.match(page, /name: "昨日同时段", type: "line", yAxisIndex: 0/);
  assert.match(page, /connectNulls: false, showSymbol: true, symbol: "circle", symbolSize: 7/);
  assert.match(page, /lineStyle: \{ width: 2, type: "dashed", color: "#ff9f0a" \}/);
  assert.match(page, /borderColor: "#111113", borderWidth: 2/);
  const playbackOptionMarkup = page.slice(page.indexOf("const playbackOption"), page.indexOf("const enabledBehaviorSeries"));
  assert.match(playbackOptionMarkup, /yAxis: \[\{ type: "value", name: "小时新增播放", min: 0, max: sharedPlaybackAxisMax/);
  assert.doesNotMatch(playbackOptionMarkup, /yAxisIndex: 1|name: "昨日同时段", min:/, "playback has no residual right axis");
  assert.doesNotMatch(page, /currentViewMax|yesterdayMax/);
  assert.doesNotMatch(page, /真实间隔|有效完整小时|异常间隔|真实采集区间 · 缺失不补0|低透明度柱表示|平台校正技术说明/);
  assert.match(page, /setTitlePickerOpen\(true\)[\s\S]*切换视频/);
  assert.match(page, /aria-label="选择监控视频"/);
  assert.match(page, /title-options[\s\S]*titleOptions\.map/);
  const titlePickerMarkup = page.slice(page.indexOf("{titlePickerOpen ?"), page.indexOf("<footer>"));
  assert.doesNotMatch(titlePickerMarkup, /<Cover|published\(|近24小时新增|本小时新增/);
  assert.doesNotMatch(page, /picker-grid|pickerVideos|pickerCategory|pickerSort/);
  assert.match(page, /context\.latestGrowthRanking\.map/);
  assert.doesNotMatch(page, /latestGrowthRanking[\s\S]{0,80}slice\(/);
  assert.match(page, /loading="lazy"/);
  assert.match(page, /buildVideoExportRows\(currentData, context\.selectedVideo\.bvid, timeSelection, false\)/);
  assert.match(page, /json_to_sheet\(rows\)/);
  assert.match(page, /XLSX\.writeFile/);
  assert.match(page, /fetch\(dashboardApiUrl\(requestSelection\)/);
  assert.match(page, /activeController\?\.abort\(\)/);
  assert.match(page, /requestId === latestRequestId/);
  assert.match(page, /dashboardDataForSelection\(dashboardData, resolvedKey, timeSelection\)/);
  assert.match(page, /!currentData \? activeFatalError/);
  assert.match(page, /这次没有拿到可展示的数据/);
  assert.match(page, /setRetryToken/);
  assert.match(page, /writeDashboardUrl\(timeSelection, context\.selectedBvid, true\)/);
  assert.match(page, /document\.visibilityState === "visible"/);
  assert.match(page, /DASHBOARD_REFRESH_MS/);
  assert.doesNotMatch(page, /dashboard-real-data|逐次采集明细|history-table|axios|INSERT|UPDATE|DELETE/);
  assert.match(css, /--bg:#050506/);
  assert.match(css, /--card:#111113/);
  assert.match(css, /--blue:#0a84ff/);
  assert.match(css, /grid-template-columns:clamp\(292px,22vw,332px\) minmax\(0,1fr\)/);
  assert.match(css, /grid-template-rows:minmax\(124px,auto\) 104px 128px 500px/);
  assert.match(css, /\.metric-card \{ min-height:124px/);
  assert.match(css, /\.metric-comparisons \{ display:flex; flex-wrap:wrap/);
  assert.match(css, /\.growth-list::-webkit-scrollbar \{ width:6px/);
  assert.match(css, /\.growth-list::-webkit-scrollbar-track \{ background:transparent/);
  assert.match(css, /\.growth-list::-webkit-scrollbar-thumb \{ border-radius:999px; background:rgba\(110,110,115,.55\)/);
  assert.match(css, /\.growth-panel \{ grid-column:1; grid-row:2\/5/);
  assert.match(css, /\.recent-strip-panel \{ grid-column:2; grid-row:2/);
  assert.match(css, /\.video-summary \{ grid-column:2; grid-row:3/);
  assert.match(css, /\.trend-panel \{ grid-column:2; grid-row:4/);
  assert.match(css, /@media \(max-width:720px\)/);
  assert.match(css, /\.video-summary \{ order:1/);
  assert.match(css, /\.trend-panel \{ order:2/);
  assert.match(css, /\.recent-strip-panel \{ order:3/);
  assert.match(css, /\.account-grid \{ order:4/);
  assert.match(css, /\.growth-panel \{ order:5/);
  assert.doesNotMatch(css, /picker-grid|video-picker/);
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)/);
  assert.match(layout, /lang="zh-CN"/);
  assert.doesNotMatch(packageJson, /playwright|puppeteer/);
  await assert.rejects(access(new URL("../app/_sites-preview", import.meta.url)));
});

test("keeps chart helpers stable", async () => {
  const { animationEnabled, formatMinutes, logRailPosition, mergedPercentileLines, paddedPositiveAxisMax, playbackAxisMax, stableBvidJitter } = await import(new URL("../app/chart-utils.ts", import.meta.url).href);
  assert.equal(stableBvidJitter("BVA"), stableBvidJitter("BVA"));
  assert.notEqual(stableBvidJitter("BVA"), stableBvidJitter("BVB"));
  assert.deepEqual(mergedPercentileLines({ p50: 10, p75: 20, p90: 20, p95: 40 }), [{ value: 10, label: "P50" }, { value: 20, label: "P75 / P90" }, { value: 40, label: "P95" }]);
  assert.deepEqual(mergedPercentileLines({ p50: null, p75: 0, p90: 20, p95: 20 }), [{ value: 20, label: "P90 / P95" }]);
  assert.equal(formatMinutes(31.166666666666668), "31.2");
  assert.equal(formatMinutes(60), "60");
  assert.equal(formatMinutes(null), "—");
  assert.equal(logRailPosition(10, [10, 100]), 2);
  assert.equal(animationEnabled(true), false);
  assert.equal(paddedPositiveAxisMax([null, undefined]), 1);
  assert.equal(paddedPositiveAxisMax([1]), 2);
  assert.equal(paddedPositiveAxisMax([100]), 112);
  assert.ok(paddedPositiveAxisMax([100]) > paddedPositiveAxisMax([1]));
  const currentPlayback = [1, null];
  const yesterdayPlayback = [100, null];
  const sharedMax = playbackAxisMax(currentPlayback, yesterdayPlayback);
  assert.equal(sharedMax, 112, "current and yesterday playback share one padded scale");
  assert.ok(currentPlayback[0] / sharedMax < 0.01, "a current value of 1 stays visually near the bottom beside yesterday's 100");
  assert.deepEqual(currentPlayback, [1, null], "null gaps are not filled while deriving the shared scale");
  assert.deepEqual(yesterdayPlayback, [100, null], "yesterday null gaps remain null");
  assert.equal(playbackAxisMax([-5, Number.NaN, null], [undefined]), 1, "invalid and negative values do not influence the axis");
});

test("keeps basePath empty locally and supports the deployed bilibili subpath", async () => {
  const previous = process.env.NEXT_PUBLIC_BASE_PATH;
  try {
    delete process.env.NEXT_PUBLIC_BASE_PATH;
    const localConfig = (await import(new URL(`../next.config.ts?local=${Date.now()}`, import.meta.url).href)).default;
    assert.equal(localConfig.basePath, "");
    process.env.NEXT_PUBLIC_BASE_PATH = "/bilibili/";
    const deployedConfig = (await import(new URL(`../next.config.ts?deployed=${Date.now()}`, import.meta.url).href)).default;
    assert.equal(deployedConfig.basePath, "/bilibili");
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_BASE_PATH;
    else process.env.NEXT_PUBLIC_BASE_PATH = previous;
  }
});

test("builds a bounded, parameterized Beijing-time database response", async () => {
  const query = await import(new URL("../app/server/dashboard-query.ts", import.meta.url).href);
  assert.equal(query.validBeijingDate("2026-07-22"), true);
  assert.equal(query.validBeijingDate("2026-02-30"), false);
  assert.equal(query.databaseDateToIso("2026-07-22 08:09:10.123456"), "2026-07-22T08:09:10.123+08:00");
  assert.match(query.WINDOW_SNAPSHOTS_SQL, /snapshot_at >= \?/);
  assert.match(query.WINDOW_SNAPSHOTS_SQL, /snapshot_at < \?/);
  assert.doesNotMatch(query.WINDOW_SNAPSHOTS_SQL, /snapshot_at <= \?/);
  assert.doesNotMatch(query.WINDOW_SNAPSHOTS_SQL, /2026-07-22/);
  assert.ok(query.WINDOW_SNAPSHOTS_SQL.includes("FROM video_metric_snapshot"));

  const calls = [];
  const pool = { execute: async (options, params = []) => {
    calls.push({ sql: options.sql, params, timeout: options.timeout });
    if (calls.length === 1) return [[{ min_snapshot_at: "2026-07-20 18:43:45.897923", max_snapshot_at: "2026-07-22 22:01:35.003248" }], []];
    if (calls.length === 2) return [[{ bvid: "BV1", aid: "101", title: "测试视频", published_at: "2026-07-20 10:00:00", cover_url: "https://example.com/1.jpg" }], []];
    return [[{ run_id: "run-1", bvid: "BV1", snapshot_at: "2026-07-22 23:59:59.999999", view_count: "100", like_count: "8", coin_count: "2", favorite_count: "3", share_count: "1", reply_count: "4", danmaku_count: "5", total_online_count: "6" }], []];
  } };
  const response = await query.loadDashboardWindow(pool, "2026-07-22");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].params.length, 4);
  assert.equal(calls[2].params[2], "2026-07-23 00:00:00.000");
  assert.ok(calls.every((call) => call.timeout === query.QUERY_TIMEOUT_MS));
  assert.equal(response.data.videos[0].bvid, "BV1");
  assert.equal(response.data.snapshots[0].totalOnlineCount, 6);
  assert.match(response.meta.generated_at, /\+08:00$/);
  assert.match(response.meta.bounds.start, /2026-07-22T00:00:00\.000\+08:00/);
  assert.equal(response.data.snapshots[0].collectedAt, "2026-07-22T23:59:59.999+08:00");
  assert.match(response.meta.bounds.end, /2026-07-23T00:00:00\.000\+08:00/);
  const latestWindow = query.queryWindow("2026-07-22T22:01:35.003+08:00");
  assert.equal(query.beijingIso(latestWindow.queryEndExclusive), "2026-07-22T22:01:35.004+08:00");
});

test("deduplicates inflight loads, caches only success, and serves last-good on refresh failure", async () => {
  const { createDashboardService, FAILURE_COOLDOWN_MS, HISTORY_TTL_MS, LATEST_TTL_MS, MAX_CACHE_ENTRIES } = await import(new URL("../app/server/dashboard-service.ts", import.meta.url).href);
  let clock = Date.parse("2026-07-22T12:00:00+08:00");
  let calls = 0;
  let fail = false;
  const response = { data: { source: { dataKind: "fixture", database: "test", tables: [], exportedAt: "", expectedVideoCount: 0 }, videos: [], snapshots: [] }, meta: { latest_snapshot_at: null, generated_at: "2026-07-22T12:00:00.000+08:00", stale: false, warning: null, selection: { mode: "24h" }, bounds: { start: "", end: "" }, available_date_range: { min: null, max: null }, snapshot_count: 0 } };
  const service = createDashboardService(async () => { calls += 1; await Promise.resolve(); if (fail) throw new Error("database unavailable"); return structuredClone(response); }, () => clock);
  const [first, concurrent] = await Promise.all([service.get(), service.get()]);
  assert.equal(calls, 1);
  assert.equal(first.meta.stale, false);
  assert.equal(concurrent.meta.stale, false);
  assert.equal((await service.get()).meta.stale, false);
  assert.equal(calls, 1);
  clock += LATEST_TTL_MS + 1; fail = true;
  const stale = await service.get();
  assert.equal(calls, 2);
  assert.equal(stale.meta.stale, true);
  assert.ok(stale.meta.warning);
  clock += FAILURE_COOLDOWN_MS - 1;
  assert.equal((await service.get()).meta.stale, true);
  assert.equal(calls, 2);
  await assert.rejects(service.get("2026-07-21"), /database unavailable/);
  assert.equal(calls, 3);
  clock += 2;
  assert.equal((await service.get()).meta.stale, true);
  assert.equal(calls, 4);

  let liveClock = Date.parse("2026-07-22T12:00:00+08:00");
  let liveCalls = 0;
  const live = createDashboardService(async () => { liveCalls += 1; return structuredClone(response); }, () => liveClock);
  await live.get("2026-07-22");
  liveClock += LATEST_TTL_MS - 1;
  await live.get("2026-07-22");
  assert.equal(liveCalls, 1, "Beijing-today explicit dates use the live TTL");
  liveClock += 2;
  await live.get("2026-07-22");
  assert.equal(liveCalls, 2);

  let historyClock = Date.parse("2026-07-22T12:00:00+08:00");
  let historyCalls = 0;
  const history = createDashboardService(async () => { historyCalls += 1; return structuredClone(response); }, () => historyClock);
  await history.get("2026-07-21");
  historyClock += LATEST_TTL_MS + 1;
  await history.get("2026-07-21");
  assert.equal(historyCalls, 1, "past dates retain the historical TTL");
  historyClock += HISTORY_TTL_MS;
  await history.get("2026-07-21");
  assert.equal(historyCalls, 2);

  const alwaysFails = createDashboardService(async () => { throw new Error("no last good"); });
  await assert.rejects(alwaysFails.get(), /no last good/);
  const capped = createDashboardService(async (date) => ({ ...structuredClone(response), meta: { ...response.meta, selection: { mode: "date", date } } }));
  for (let day = 1; day <= MAX_CACHE_ENTRIES + 2; day += 1) await capped.get(`2026-06-${String(day).padStart(2, "0")}`);
  assert.equal(capped.cacheSize(), MAX_CACHE_ENTRIES);
});

test("rejects malformed dashboard dates before touching the database and builds API URLs", async () => {
  const { dashboardApiUrl, dashboardDataForSelection, dashboardSelectionKey, isCurrentDashboardRequest, DASHBOARD_REFRESH_MS } = await import(new URL("../app/dashboard-api.ts", import.meta.url).href);
  const route = await readFile(new URL("../app/api/dashboard/route.ts", import.meta.url), "utf8");
  assert.match(route, /date !== null && !validBeijingDate\(date\)/);
  assert.ok(route.indexOf("date !== null && !validBeijingDate(date)") < route.indexOf("dashboardService().get"));
  assert.deepEqual(dashboardApiUrl({ mode: "24h" }, ""), "/api/dashboard");
  assert.deepEqual(dashboardApiUrl({ mode: "date", date: "2026-07-22" }, "/bilibili/"), "/bilibili/api/dashboard?date=2026-07-22");
  assert.equal(DASHBOARD_REFRESH_MS, 5 * 60 * 1000);
  assert.equal(dashboardSelectionKey({ mode: "date", date: "2026-07-22" }), "date:2026-07-22");
  assert.equal(isCurrentDashboardRequest("date:2026-07-21", 1, "date:2026-07-22", 2), false, "a late old-date response cannot commit");
  assert.equal(isCurrentDashboardRequest("date:2026-07-22", 1, "date:2026-07-22", 2), false, "an older same-date refresh cannot commit");
  assert.equal(isCurrentDashboardRequest("date:2026-07-22", 2, "date:2026-07-22", 2), true);
  const oldPayload = { source: { dataKind: "fixture", database: "test", tables: [], exportedAt: "", expectedVideoCount: 0 }, videos: [], snapshots: [] };
  assert.equal(dashboardDataForSelection(oldPayload, "date:2026-07-21", { mode: "date", date: "2026-07-22" }), null, "a failed date switch cannot display the previous date payload");
  assert.equal(dashboardDataForSelection(oldPayload, "date:2026-07-22", { mode: "date", date: "2026-07-22" }), oldPayload);
});

test("keeps browser smoke tests dynamic and deployment boundaries strict", async () => {
  const [browserTest, sshForward, gitignore, readme, nginxSnippet, publishScript, rollbackScript, restoreScript] = await Promise.all([
    readFile(new URL("./browser_dynamic.py", import.meta.url), "utf8"),
    readFile(new URL("./ssh_forward.py", import.meta.url), "utf8"),
    readFile(new URL("../.gitignore", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
    readFile(new URL("../deploy/nginx-bilibili-location.conf", import.meta.url), "utf8"),
    readFile(new URL("../deploy/publish-static-assets.sh", import.meta.url), "utf8"),
    readFile(new URL("../deploy/rollback-static-assets.sh", import.meta.url), "utf8"),
    readFile(new URL("../deploy/restore-after-failure.sh", import.meta.url), "utf8"),
  ]);
  assert.match(browserTest, /expected_video_count = len\(api_response\.json\(\)\["data"\]\["videos"\]\)/);
  assert.match(browserTest, /options\.count\(\) == expected_video_count/);
  assert.doesNotMatch(browserTest, /170/);
  assert.match(sshForward, /load_system_host_keys\(\)/);
  assert.match(sshForward, /paramiko\.RejectPolicy\(\)/);
  assert.doesNotMatch(sshForward, /AutoAddPolicy/);
  assert.match(sshForward, /SSH_FORWARD_TIMEOUT_SECONDS/);
  assert.match(sshForward, /transport\.close\(\)/);
  assert.match(sshForward, /client\.close\(\)/);
  assert.match(gitignore, /!\.env\.example/);
  assert.match(readme, /install -m 600 -o root -g root/);
  assert.match(readme, /getent group bilibili-dashboard/);
  assert.match(readme, /useradd --system --gid bilibili-dashboard/);
  assert.match(readme, /--home-dir \/nonexistent --shell \/usr\/sbin\/nologin bilibili-dashboard/);
  assert.match(readme, /chown -R root:bilibili-dashboard \/opt\/bilibili-hourly-dashboard/);
  assert.match(readme, /chmod -R u=rwX,g=rX,o= \/opt\/bilibili-hourly-dashboard/);
  assert.match(readme, /```bash\nset -Eeuo pipefail/g);
  assert.equal((readme.match(/```bash\nset -Eeuo pipefail/g) ?? []).length, (readme.match(/```bash/g) ?? []).length, "every README bash block starts in strict mode");
  assert.match(readme, /sudo bash \/opt\/bilibili-hourly-dashboard\/deploy\/publish-static-assets\.sh/);
  assert.match(readme, /sudo bash \/opt\/bilibili-hourly-dashboard\/deploy\/restore-after-failure\.sh "\$BACKUP"/);
  assert.match(readme, /sudo nginx -t && \\\n+[\s\S]*sudo systemctl reload nginx/);
  assert.match(readme, /install -d -o bilibili-dashboard -g bilibili-dashboard -m 750/);
  assert.match(readme, /chown -R bilibili-dashboard:bilibili-dashboard \\\n  \/opt\/bilibili-hourly-dashboard\/\.wrangler/);
  assert.match(readme, /chmod -R u=rwX,g=rX,o= \\\n  \/opt\/bilibili-hourly-dashboard\/\.wrangler/);
  assert.match(readme, /EnvironmentFile由systemd管理器以root身份读取/);
  assert.match(readme, /systemctl daemon-reload/);
  assert.match(readme, /nginx -t/);
  assert.match(readme, /失败回滚/);
  assert.match(publishScript, /^#!\/usr\/bin\/env bash\nset -Eeuo pipefail/);
  assert.match(publishScript, /mktemp -d -p "\$releases_real" 'release-XXXXXXXX'/);
  assert.match(publishScript, /lock_path="\$static_root\/\.release\.lock"/);
  assert.match(publishScript, /flock -x -w 30 "\$release_lock_fd"/);
  assert.match(publishScript, /target=\$\(readlink -f -- "\$link"\)/);
  assert.match(publishScript, /case "\$target" in[\s\S]*"\$releases_real"\/release-\*/);
  assert.match(publishScript, /test "\$\(dirname -- "\$target"\)" = "\$releases_real"/);
  assert.match(publishScript, /cp -a "\$asset_source\/\." "\$release_real\/assets\/"/);
  assert.ok(publishScript.indexOf("cp -a") < publishScript.indexOf('mv -Tf -- "$current_tmp"'), "copy completes before current switches");
  assert.match(rollbackScript, /^#!\/usr\/bin\/env bash\nset -Eeuo pipefail/);
  assert.match(rollbackScript, /lock_path="\$static_root\/\.release\.lock"/);
  assert.match(rollbackScript, /flock -x -w 30 "\$release_lock_fd"/);
  assert.match(rollbackScript, /No previous static release; nothing to roll back/);
  assert.match(rollbackScript, /current_target=\$\(resolve_release_link "\$static_root\/current"\)/);
  assert.match(rollbackScript, /previous_target=\$\(resolve_release_link "\$static_root\/previous"\)/);
  assert.match(rollbackScript, /target=\$\(readlink -f -- "\$link"\)/);
  assert.match(rollbackScript, /case "\$target" in[\s\S]*"\$releases_real"\/release-\*/);
  assert.match(restoreScript, /^#!\/usr\/bin\/env bash\nset -Eeuo pipefail/);
  assert.ok(restoreScript.indexOf("record_event restore-site") < restoreScript.indexOf("record_event remove-snippet"));
  assert.ok(restoreScript.indexOf("record_event remove-snippet") < restoreScript.indexOf("record_event nginx-test"));
  assert.ok(restoreScript.indexOf("record_event nginx-test") < restoreScript.indexOf("record_event nginx-reload"));
  assert.ok(restoreScript.indexOf("record_event nginx-reload") < restoreScript.indexOf("record_event static-rollback"));
  assert.ok(restoreScript.indexOf("record_event static-rollback") < restoreScript.indexOf("record_event stop-service"));
  assert.match(nginxSnippet, /alias \/var\/www\/bilibili-hourly-dashboard\/current\/assets\//);
  assert.match(nginxSnippet, /alias \/var\/www\/bilibili-hourly-dashboard\/current\/favicon\.svg/);
  assert.doesNotMatch(nginxSnippet, /alias \/opt\//);
});
