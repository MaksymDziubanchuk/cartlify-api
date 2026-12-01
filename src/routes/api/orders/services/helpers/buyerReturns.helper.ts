import { returnCodeOf } from '@helpers/returns.js';
import { decimalToNumber } from '@helpers/safeNormalizer.js';
import { withdrawalRightOf, type WithdrawalRuleName } from '@helpers/withdrawal.js';
import {
  movementOf,
  lastLineOfRow,
  readReturnMoneyLines,
  sentAtOf,
  sumsOf,
  type ReturnMoneyLine,
} from '@routes/api/returns/services/helpers/returnMoneyLines.helper.js';

import { withdrawalOpenOf } from './withdrawal.helper.js';
import { unitsHeldOf } from './withdrawalItems.helper.js';

import type { Prisma, ReturnStatus } from '@prisma/client';
import type {
  BuyerReturnDto,
  BuyerReturnRefundDto,
  WithdrawableDto,
} from 'types/dto/returns.dto.js';

// the statements of return of the orders as their buyer sees them, with the money that went back

// the money a statement sent back, a movement at a time as the buyer sees it: a transfer to the
// way they paid (each a key, in its parts) and money root sent outside the app; what went back,
// what was kept for the way back, and where it stands. Money already sent another way that paid
// rows of the statement (a refund made by hand in the dashboard of the provider, what a bank gave:
// the part covered, no line of the journal) is a movement too, with the rest the movement sent; it
// did not reach the buyer when that money failed later; root sends it another way then, on the refund itself
// (money.outside of the refund made by hand, tied to the statement)
function buyerRefundsOf(lines: ReturnMoneyLine[]): BuyerReturnRefundDto[] {
  const failureOf = (lineId: number | null) =>
    lines.find((one) => one.event === 'money.refund_failed' && one.coversId === lineId);

  return lines
    .filter(
      (line) =>
        (line.purpose === 'return' &&
          (line.event === 'money.refund' || line.event === 'money.outside') &&
          (line.part === 'goods' ||
            // the way back the shop paid alone, outside the app
            (line.part === 'way_back' &&
              !movementOf(lines, line).some((one) => one.part === 'goods')) ||
            // money already with the buyer that paid all of the rows: the movement once
            (line.part === 'covered' &&
              !movementOf(lines, line).some((one) => one.part === 'goods') &&
              movementOf(lines, line).find((one) => one.part === 'covered') === line))) ||
        (line.event === 'money.outside' && line.purpose !== 'return'),
    )
    .map((goods) => {
      if (goods.purpose !== 'return') {
        // money root sent another way in place of a refund made by hand that failed: all of it
        // gives back what the refund gave
        const sent = -goods.amount;
        return {
          way: 'outside',
          method: goods.method,
          state: 'sent',
          goods: sent,
          delivery: 0,
          deduction: 0,
          wayBack: 0,
          amount: sent,
          at: sentAtOf(goods)!,
          bankReference: null,
        };
      }

      const movement = movementOf(lines, goods);
      const sums = sumsOf(movement);
      const failure =
        failureOf(goods.id) ??
        movement
          .filter((one) => one.part === 'covered')
          .map((one) => failureOf(one.coversId))
          .find((one) => one !== undefined);
      const outside = goods.event === 'money.outside';
      const state = failure ? 'failed' : outside ? 'sent' : (goods.state ?? 'in_transit');

      return {
        way: outside ? 'outside' : 'payment',
        method: goods.method,
        state,
        goods: sums.goods,
        delivery: sums.delivery,
        deduction: sums.deduction,
        wayBack: sums.wayBack,
        amount: sums.total,
        at: failure ? failure.createdAt.toISOString() : sentAtOf(goods)!,
        bankReference: outside ? null : goods.bankReference,
      };
    });
}

type OrderForReturns = {
  id: number;
  status: string;
  deliveredAt: Date | null;
  returnStatus: ReturnStatus;
  items: { id: number; quantity: number; withdrawal: WithdrawalRuleName }[];
};

// the statements of the orders as the buyer sees them, by the order
async function buyerStatementsOf(
  db: Prisma.TransactionClient,
  orderIds: number[],
): Promise<Map<number, BuyerReturnDto[]>> {
  const withdrawals = new Map<number, BuyerReturnDto[]>();
  if (!orderIds.length) return withdrawals;

  // the statements, then their rows: a query reads at most two relations side by side
  const statements = await db.orderReturn.findMany({
    where: { orderId: { in: orderIds } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      orderId: true,
      number: true,
      statedAt: true,
      source: true,
      basis: true,
      reason: true,
      closedAt: true,
      refundedTotal: true,
    },
  });
  // the parcels of the statements: the one the goods went back to the shop in, the ones the shop
  // sent the goods it did not accept back in
  const parcels = await db.orderShipment.findMany({
    where: { returnId: { in: statements.map((statement) => statement.id) } },
    orderBy: { id: 'asc' },
    select: {
      returnId: true,
      direction: true,
      carrier: true,
      trackingNumber: true,
      trackingUrl: true,
      shippedAt: true,
      confirmedAt: true,
      buyerPaid: true,
    },
  });
  const lines = await db.orderReturnItem.findMany({
    where: { returnId: { in: statements.map((statement) => statement.id) } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      returnId: true,
      orderItemId: true,
      quantity: true,
      amount: true,
      money: true,
      splitFromId: true,
      goods: true,
      notAcceptedReason: true,
    },
  });
  // what the money of the statements did: the lines of the money journal of the buyer
  const moneyLines = await readReturnMoneyLines(
    db,
    statements.map((statement) => statement.id),
  );

  for (const statement of statements) {
    const own = parcels.filter((parcel) => parcel.returnId === statement.id);
    const back = own.find((parcel) => parcel.direction === 'to_shop');
    const step: BuyerReturnDto['step'] = statement.closedAt
      ? 'closed'
      : back?.confirmedAt
        ? 'proof_confirmed'
        : back
          ? 'proof_provided'
          : 'received';

    const money = moneyLines.get(statement.id) ?? [];

    const dto: BuyerReturnDto = {
      id: statement.id,
      code: returnCodeOf(statement.basis, statement.orderId, statement.number),
      statedAt: statement.statedAt.toISOString(),
      source: statement.source,
      basis: statement.basis,
      reason: statement.reason,
      step,
      closedAt: statement.closedAt?.toISOString() ?? null,
      parcels: own.map((parcel) => ({
        direction: parcel.direction,
        carrier: parcel.carrier,
        trackingNumber: parcel.trackingNumber,
        trackingUrl: parcel.trackingUrl,
        // a parcel of a statement is sent from the start (order_shipments_state_chk)
        shippedAt: parcel.shippedAt!.toISOString(),
        confirmed: parcel.confirmedAt !== null,
        buyerPaid: parcel.buyerPaid === null ? null : decimalToNumber(parcel.buyerPaid),
      })),
      refundedTotal: decimalToNumber(statement.refundedTotal),
      refunds: buyerRefundsOf(money),
      items: lines
        .filter((line) => line.returnId === statement.id)
        .map((line) => ({
          id: line.id,
          orderItemId: line.orderItemId,
          quantity: line.quantity,
          amount: decimalToNumber(line.amount),
          money: line.money,
          refundedAt:
            line.money === 'refunded' ? sentAtOf(lastLineOfRow(money, lines, line)) : null,
          refusal:
            line.money !== 'refused'
              ? null
              : line.goods === 'not_arrived'
                ? 'not_arrived'
                : line.notAcceptedReason,
        })),
    };
    withdrawals.set(statement.orderId, [...(withdrawals.get(statement.orderId) ?? []), dto]);
  }

  return withdrawals;
}

// the units still free: the order can be withdrawn from (a paid or shipped one, a delivered one
// until the end of its period), and the item has the right; the units of an open statement of the
// form without the code are free to the buyer, their statement takes them over
async function withdrawableOf(
  db: Prisma.TransactionClient,
  rows: OrderForReturns[],
  withdrawalEnds: Map<number, Date>,
): Promise<Map<number, WithdrawableDto[]>> {
  const withdrawable = new Map<number, WithdrawableDto[]>();
  const open = rows.filter((row) =>
    withdrawalOpenOf(row.status, withdrawalEnds.get(row.id), Date.now()),
  );
  const items = open.flatMap((row) =>
    row.items.filter((item) => withdrawalRightOf(item.withdrawal) !== 'none'),
  );
  if (items.length) {
    const taken = await unitsHeldOf(
      db,
      items.map((item) => item.id),
      true,
    );

    for (const row of open) {
      const free = row.items
        .filter((item) => withdrawalRightOf(item.withdrawal) !== 'none')
        .map((item) => ({
          orderItemId: item.id,
          quantity: item.quantity - (taken.get(item.id) ?? 0),
        }))
        .filter((one) => one.quantity > 0);
      withdrawable.set(row.id, free);
    }
  }

  return withdrawable;
}

// the statements of the orders as their buyer sees them, and the units each order still lets them
// state: what an item bought less what the statements that were not refused hold, for the items
// that have the right of withdrawal, while the order can be withdrawn from
export async function buyerReturnsOf(
  db: Prisma.TransactionClient,
  rows: OrderForReturns[],
  withdrawalEnds: Map<number, Date>,
): Promise<{
  withdrawals: Map<number, BuyerReturnDto[]>;
  withdrawable: Map<number, WithdrawableDto[]>;
}> {
  const withdrawals = await buyerStatementsOf(
    db,
    rows.filter((row) => row.returnStatus !== 'none').map((row) => row.id),
  );
  const withdrawable = await withdrawableOf(db, rows, withdrawalEnds);

  return { withdrawals, withdrawable };
}
