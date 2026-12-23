import { inventory } from "../../../server/inventory";

/** 最近事件日志：最新在前，最多回显 50 条。 */
export async function GET() {
  return Response.json({ events: inventory.logList().slice(0, 50) });
}
