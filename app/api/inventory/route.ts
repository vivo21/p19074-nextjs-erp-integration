import { inventory } from "../../../server/inventory";

export const dynamic = "force-dynamic";

/** 库存现值：按 sku 升序回显。 */
export async function GET() {
  const items = await inventory.list();
  return Response.json({ items, total: items.length });
}
