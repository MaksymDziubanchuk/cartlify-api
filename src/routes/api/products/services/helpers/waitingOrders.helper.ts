import { Prisma } from '@prisma/client';

// the orders that wait for their payment with a variant or with any variant of a product: the answer
// of a removal names them, and an admin cancels the reserve of one (POST
// /api/orders/:orderId/reserve-cancel), the order being no sale any more
export async function waitingOrderIdsOf(
  tx: Prisma.TransactionClient,
  of: { variantId: number } | { productId: number },
): Promise<number[]> {
  const item =
    'variantId' in of
      ? Prisma.sql`oi."variantId" = ${of.variantId}::int`
      : Prisma.sql`oi."productId" = ${of.productId}::int`;
  const rows = await tx.$queryRaw<{ id: number }[]>`
    select distinct o.id
    from cartlify.orders as o
    join cartlify.order_items as oi on oi."orderId" = o.id
    where ${item} and o.status = 'waiting'::cartlify."OrderStatus"
    order by o.id
  `;
  return rows.map((row) => row.id);
}
