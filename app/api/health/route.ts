import { databasePool } from "../../server/db";
import { QUERY_TIMEOUT_MS } from "../../server/dashboard-query";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await databasePool().execute({ sql: "SELECT 1 AS ok", timeout: Math.min(QUERY_TIMEOUT_MS, 5_000) });
    return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ status: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
