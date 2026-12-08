import { Prisma } from '@prisma/client';

// The pickups the system refuses by itself (pickups.service.ts, decision 14 of the check of the
// logic): the one place of the rule, a condition on an order t. The worker reminds and refuses with
// it, the alert pickup_refusal_soon counts with it and the list of orders shows with it (the filter
// pickups=refusal_due), so the count of the alert is the total of its list.

// no statement of the order is open: a buyer who withdrew, or a refusal already registered, is the
// statement's to follow
export const NO_OPEN_STATEMENT = Prisma.sql`not exists (
    select 1 from cartlify.returns as r where r."orderId" = t.id and r."closedAt" is null
  )`;

// nothing holds the hand-over (a dispute, a refund by hand root has not decided on, a warning of
// fraud: order_pickup_holds): the shop cannot give such a pickup out, so it neither reminds the
// buyer to collect it nor registers that they did not
export const NOT_HELD = Prisma.sql`cardinality(cartlify.order_pickup_holds(t.id)) = 0`;

// a pickup ready at the shop whose buyer was reminded to collect it: the system refuses it the days
// of the shop after the reminder, whatever the shop did with it (a pickup handed over and not marked
// collected goes back by itself, its money with it: fable-final-3, V1)
export const PICKUP_REFUSAL_DUE = Prisma.sql`t.status = 'shipped'::cartlify."OrderStatus"
  and t."pickupReadyAt" is not null and t."pickupRemindedAt" is not null
  and ${NO_OPEN_STATEMENT} and ${NOT_HELD}`;

// the ids of the pickups the system refuses soon, for the filter of the list (the database narrows
// them first)
export async function pickupsRefusedSoon(db: Prisma.TransactionClient): Promise<number[]> {
  const rows = await db.$queryRaw<{ id: number }[]>(
    Prisma.sql`select t.id from cartlify.orders as t where ${PICKUP_REFUSAL_DUE}`,
  );
  return rows.map((row) => row.id);
}
