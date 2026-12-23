import { inventory } from "../../../server/inventory";

/** 库存现值：按 sku 升序回显。 */
export async function GET() {
  const items = inventory.list();
  return Response.json({ items, total: items.length });
}
