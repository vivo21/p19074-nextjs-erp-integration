import { inventory } from "../../../server/inventory";

export const dynamic = "force-dynamic";

/** 最近事件台账：最新在前，最多回显 50 条（event_id 全局唯一，一行一个事件）。 */
export async function GET() {
  return Response.json({ events: await inventory.logList() });
}
