import type { Prisma, PrismaClient } from '@prisma/client';

type DbClient = Prisma.TransactionClient | PrismaClient;

// the cost of a unit in the latest delivery of a supplier of each variant: what an admin sets a
// price or a sale against. A surplus an inventory found or goods a buyer brought back are no
// purchase. The batches are read by admin and root only (product_batches_select), so the
// transaction carries the context of one; a variant no supplier delivered is left out of the map
export async function lastUnitCostsOf(
  db: DbClient,
  variantIds: readonly number[],
): Promise<Map<number, Prisma.Decimal>> {
  const ids = [...new Set(variantIds)];
  if (!ids.length) return new Map();

  const rows = await db.$queryRaw<{ variantId: number; unitCost: Prisma.Decimal }[]>`
    select distinct on (b."variantId") b."variantId", b."unitCost"
    from cartlify.product_batches b
    where b."variantId" = any(${ids}::int[]) and b.source = 'supplier'::cartlify."StockSource"
    order by b."variantId", b."createdAt" desc, b.id desc
  `;

  return new Map(rows.map((row) => [row.variantId, row.unitCost]));
}
