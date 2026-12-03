import { Prisma } from '@prisma/client';

import { bankMoneyPendingOf } from '@routes/api/payments/services/helpers/moneyHeld.helper.js';

import { rowPaidOf, type ReturnMoneyLine } from './returnMoneyLines.helper.js';

type Db = Prisma.TransactionClient;

// what the money of the payment of the order waits for now, nothing without a payment
export async function readPaymentWaits(db: Db, paymentId: string | null) {
  // a dispute of the payment open at the bank, and a refund of it made by hand that root has not
  // said what it was for yet: begin_return_refund refuses a transfer while either is there (db/05)
  const disputeOpen = paymentId
    ? (await db.paymentDispute.count({
        where: {
          paymentId,
          status: { notIn: ['won', 'lost', 'prevented', 'warning_closed'] },
        },
      })) > 0
    : false;
  const handRefundPending = paymentId
    ? (
        await db.$queryRaw<{ pending: boolean }[]>(Prisma.sql`
          select exists (
            select 1 from cartlify.money_log as l
            where l."paymentId" = ${paymentId}
              and l.purpose = 'hand'::cartlify."MoneyPurpose"
              and (
                l.event = 'money.refund'
                -- the money sent another way for a refund made by hand that failed undecided
                or (l.event = 'money.outside' and exists (
                  select 1 from cartlify.money_log as r where r.id = l."coversId" and r."moneyUse" is null
                ))
              )
              and l."moneyUse" is null
              and not exists (
                select 1 from cartlify.money_log as f
                where f.event = 'money.refund_failed' and f."coversId" = l.id
              )
          ) as pending
        `)
      )[0]!.pending
    : false;

  // what the bank took for a dispute lost on an order sent waits for root to say what it was for
  const bankMoneyPending = paymentId
    ? (
        await db.$queryRaw<{ pending: boolean }[]>(Prisma.sql`
          select ${bankMoneyPendingOf(Prisma.sql`${paymentId}`)} as pending
        `)
      )[0]!.pending
    : false;

  return { disputeOpen, handRefundPending, bankMoneyPending };
}

// what the statement still owes the buyer, what money already with the buyer covers of what is due
// and what the provider can still take (return_money_left, db/05)
export async function readMoneyLeft(db: Db, returnId: number) {
  const [owed] = await db.$queryRaw<{ left: Record<string, string | boolean> }[]>(Prisma.sql`
    select cartlify.return_money_left(${returnId}::int) as left
  `);

  return {
    rows: Number(owed!.left.rows),
    delivery: Number(owed!.left.delivery),
    wayBack: Number(owed!.left.wayBack),
    total: Number(owed!.left.total),
    due: Number(owed!.left.due),
    covered: Number(owed!.left.covered),
    paymentLeft: Number(owed!.left.paymentLeft),
    short: owed!.left.short === true,
  };
}

// the units of the items of the rows money already with the buyer may still pay (a decision on a
// refund made by hand or on what a bank took, db/05: money_item_units_left): what the admin marks
// as the goods come in, a hint while the money goes ahead of them
export async function readUnitsLeft(db: Db, orderId: number, orderItemIds: number[]) {
  const unitsLeft = new Map<number, number>();
  for (const orderItemId of [...new Set(orderItemIds)]) {
    const [left] = await db.$queryRaw<{ units: number }[]>(Prisma.sql`
      select cartlify.money_item_units_left(${orderId}::int, ${orderItemId}::int) as units
    `);
    unitsLeft.set(orderItemId, Number(left?.units ?? 0));
  }

  return unitsLeft;
}

// what a row had of its money: refunded, all of it; a row the lines name, what they paid of it;
// a row that came of a row a transfer pays (its units with a result of their own) goes with it
export function paidOfRowBy(lines: ReturnMoneyLine[]) {
  const paidOf = rowPaidOf(lines);

  return (id: number, money: string, amount: number): number => {
    if (money === 'refunded') return amount;
    const named = paidOf.get(id);
    if (named !== undefined) return Math.min(Math.max(named, 0), amount);
    return money === 'pending' ? amount : 0;
  };
}
