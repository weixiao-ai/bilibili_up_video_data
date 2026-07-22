import { dashboardService } from "../../server/dashboard-service";
import { validBeijingDate } from "../../server/dashboard-query";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const date = new URL(request.url).searchParams.get("date");
  if (date !== null && !validBeijingDate(date)) return Response.json({ error: "日期格式必须为YYYY-MM-DD" }, { status: 400 });
  try {
    const response = await dashboardService().get(date ?? undefined);
    return Response.json(response, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof RangeError) return Response.json({ error: "所选日期不在可用采集范围内" }, { status: 400 });
    return Response.json({ error: "数据服务暂时不可用" }, { status: 503 });
  }
}
