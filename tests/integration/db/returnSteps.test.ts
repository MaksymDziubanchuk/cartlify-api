import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';
import { RETURN_LOG_EVENTS } from '@config/journalEvents.js';

import { inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { begun, DECIDE_USE, handRefundOf, itemIdsOf, settledOf } from '../../helpers/dbMoney.js';
import { paidOrderOf, shipIn, type DeliveryRule } from '../../helpers/dbOrders.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';
import { inOwnerTx } from '../../helpers/ownerDb.js';
import { eventsOf, stepOf, stepsIn } from '../../helpers/returnLog.js';
import { giveMoneyRight } from '../../helpers/moneyManager.js';

// What each step of a statement of return writes into its journal (return_log): one line of the
// step for each statement it touches, the step first and what follows of it after, the movements of
// money named by their lines and the goods that moved by their row, nothing of them copied, and no
// line for a call that changed nothing. The last test finds every function of the database that
// changes a statement and holds it to a list that says who writes its line

let buyer: TestUser;
let admin: TestUser;
let root: TestUser;
let plain: TestProduct;

beforeAll(async () => {
  buyer = await createUser({ name: 'Anna Koval' });
  admin = await createUser({ role: 'ADMIN' });
  // the money of rows whose goods wait is for root and an admin with the right (decision 10)
  await giveMoneyRight((await createUser({ role: 'ROOT' })).id, admin.id);
  root = await createUser({ role: 'ROOT' });
  plain = await createProduct({ price: 10, stock: 200 });
});

afterAll(async () => {
  try {
    await closeSessions([buyer.id, admin.id, root.id]);
  } finally {
    await prisma.$disconnect();
  }
});

const asBuyer = (): Actor => ({ role: 'USER', userId: buyer.id });
const asAdmin = (): Actor => ({ role: 'ADMIN', userId: admin.id });
const asRoot = (): Actor => ({ role: 'ROOT', userId: root.id });
const asSystem = (): Actor => ({ role: 'ADMIN' });

// a function of the database called by an actor, and it has to work; its answer
async function run<T = unknown>(
  db: DbSession,
  actor: Actor,
  call: string,
  ...values: unknown[]
): Promise<T> {
  await db.as(actor);
  // a function that gives nothing back is called from a from: prisma cannot read its type
  const [row] = await db.rows<{ done: T }>(`select cartlify.${call} as done`, ...values);
  return row!.done;
}
const runVoid = async (db: DbSession, actor: Actor, call: string, ...values: unknown[]) => {
  await db.as(actor);
  await db.rows(`select 1 as done from cartlify.${call}`, ...values);
};

// an order of units at 10 the buyer paid, sent unless the goods are still on the shelf
async function orderOf(
  db: DbSession,
  units: number,
  opts: { onShelf?: boolean; delivery?: DeliveryRule } = {},
) {
  const orderId = await paidOrderOf(
    db,
    buyer.id,
    admin.id,
    [[plain.variantId, units]],
    opts.delivery,
  );
  const [itemId] = await itemIdsOf(db, admin.id, orderId);
  if (!opts.onShelf) await shipIn(db, orderId);
  const [order] = await db.rows<{ paymentId: string }>(
    `select "paymentId" from cartlify.orders where id = $1`,
    orderId,
  );
  return { orderId, itemId: itemId!, paymentId: order!.paymentId };
}

type Made = { source?: string; text?: string | null; extendsId?: number; actor?: Actor };

// a statement for units of an item: of an admin for a defect, or a withdrawal from another source
const state = (
  db: DbSession,
  { orderId, itemId }: { orderId: number; itemId: number },
  units: number,
  { source = 'admin', text = null, extendsId, actor = asAdmin() }: Made = {},
) =>
  run<number>(
    db,
    actor,
    `create_return($1::int, $2::jsonb, $3::cartlify."ReturnSource", $4::cartlify."ReturnBasis",
       $5::cartlify."ReturnReason", $6, 'Anna Koval', 'anna@example.com', null, $7::int, 4,
       'Europe/Madrid')`,
    orderId,
    JSON.stringify([{ orderItemId: itemId, quantity: units }]),
    source,
    source === 'admin' ? 'other' : 'withdrawal',
    source === 'admin' ? 'defect' : null,
    text,
    extendsId ?? null,
  );

const rowsOf = async (db: DbSession, returnId: number) => {
  await db.as(asAdmin());
  return db.rows<{ id: number; quantity: number; goods: string; money: string }>(
    `select id, quantity, goods::text as goods, money::text as money
     from cartlify.return_items where "returnId" = $1 order by id`,
    returnId,
  );
};

const moneyOf = async (db: DbSession, where: string, ...values: unknown[]) => {
  await db.as(asAdmin());
  return (
    await db.rows<{ id: number }>(
      `select id from cartlify.money_log where ${where} order by id`,
      ...values,
    )
  ).map((line) => line.id);
};

const receive = (
  db: DbSession,
  returnId: number,
  results: unknown[],
  parcel: unknown = { buyerPaid: 0 },
) =>
  runVoid(
    db,
    asAdmin(),
    'receive_return_items($1::int, $2::jsonb, $3::jsonb)',
    returnId,
    JSON.stringify(results),
    JSON.stringify(parcel),
  );

// a statement of an admin for units of a sent order whose goods came back to the shelf
async function cameBack(db: DbSession, sold: { orderId: number; itemId: number }, units: number) {
  const returnId = await state(db, sold, units);
  const [row] = await rowsOf(db, returnId);
  await receive(db, returnId, [{ itemId: row!.id, quantity: units, goods: 'to_stock' }]);
  return { returnId, rowId: row!.id };
}

const decide = (
  db: DbSession,
  line: number,
  itemId: number,
  quantity: number,
  amount: number,
  delivery = 0,
) =>
  (async () => {
    await db.as(asRoot());
    await db.rows(
      DECIDE_USE,
      line,
      JSON.stringify([{ orderItemId: itemId, quantity, amount }]),
      delivery,
      'For the units.',
    );
  })();

const REFUND = 'begin_return_refund($1::int, $2::int[], $3::jsonb)';
const OUTSIDE = `mark_return_refunded_outside($1::int, null, 'bank_transfer', 'To the account.',
  (now() at time zone 'UTC')::timestamp(3))`;

describe('a statement made', () => {
  it('says what it is made of, and only that there are words', async () => {
    const { first, rows, steps, plainSteps } = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 3);
      const first = await state(db, sold, 1);
      const second = await state(db, sold, 2, { text: 'It came broken.', extendsId: first });
      return {
        first,
        rows: await rowsOf(db, second),
        steps: await stepsIn(db, second),
        plainSteps: await stepsIn(db, first),
      };
    });

    expect(eventsOf(steps)).toEqual(['return.create']);
    expect(steps[0]!.said).toEqual({
      source: 'admin',
      basis: 'other',
      reason: 'defect',
      extendsId: first,
      items: [{ itemId: rows[0]!.id, orderItemId: expect.any(Number), quantity: 2 }],
      described: true,
    });
    expect(Object.keys(plainSteps[0]!.said)).toEqual(['source', 'basis', 'reason', 'items']);
  });

  it('says the goods came back at once and the order it cancelled, the units left to the stock journal', async () => {
    const { steps, rows } = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 2, { onShelf: true });
      const returnId = await state(db, sold, 2, { source: 'account', actor: asBuyer() });
      return { steps: await stepsIn(db, returnId), rows: await rowsOf(db, returnId) };
    });

    expect(eventsOf(steps)).toEqual(['return.create', 'return.receive', 'return.order_status']);
    expect(stepOf(steps, 'return.receive').said).toEqual({
      results: [{ itemId: rows[0]!.id, goods: 'to_stock' }],
    });
    expect(stepOf(steps, 'return.order_status').said).toEqual({ status: ['paid', 'cancelled'] });
    expect(steps.every((step) => step.actorId === buyer.id)).toBe(true);
  });

  // a form without the code gives up what the buyer states again: both statements say it
  it.each([
    ['a part of its units', 2, 1, ['return.create', 'return.units_taken']],
    [
      'all of its units, and is over',
      1,
      1,
      ['return.create', 'return.units_taken', 'return.finish'],
    ],
  ])('tells both statements of %s that moved', async (_case, held, taken, formEvents) => {
    const out = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, held);
      const form = await state(db, sold, held, { source: 'form_manual', actor: asSystem() });
      const mine = await state(db, sold, taken, { source: 'account', actor: asBuyer() });
      return {
        sold,
        form,
        mine,
        rows: await rowsOf(db, form),
        formSteps: await stepsIn(db, form),
        mySteps: await stepsIn(db, mine),
      };
    });

    expect(eventsOf(out.formSteps)).toEqual(formEvents);
    expect(eventsOf(out.mySteps)).toEqual(['return.create', 'return.units_added']);
    const gone = out.rows.find((row) => row.goods === 'not_arrived')!;
    expect(stepOf(out.formSteps, 'return.units_taken').said).toEqual({
      items: [{ itemId: gone.id, orderItemId: out.sold.itemId, quantity: taken }],
      toReturnId: out.mine,
    });
    expect(stepOf(out.mySteps, 'return.units_added').said).toEqual({
      items: [{ orderItemId: out.sold.itemId, quantity: taken, fromReturnId: out.form }],
    });
    // the new statement and the units first, what follows of them after
    const order = [...out.formSteps.slice(1), ...out.mySteps]
      .sort((a, b) => a.id - b.id)
      .map((step) => step.event);
    expect(order).toEqual([
      'return.create',
      'return.units_taken',
      'return.units_added',
      ...formEvents.slice(2),
    ]);
  });

  it('is accepted, a form without the code', async () => {
    const steps = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 1);
      const form = await state(db, sold, 1, { source: 'form_manual', actor: asSystem() });
      await runVoid(db, asAdmin(), 'accept_return($1::int)', form);
      return stepsIn(db, form);
    });

    expect(eventsOf(steps)).toEqual(['return.create', 'return.accept']);
    expect(steps[1]).toMatchObject({ actorId: admin.id, said: {} });
  });

  it('is followed by the order it sent on, only by the admin who made it in the same transaction', async () => {
    const MOVED = 'log_return_order_moved($1::int, $2::cartlify."OrderStatus")';
    const { steps, refusals } = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 2);
      const returnId = await state(db, sold, 1);
      const refusals: unknown[] = [];
      const attempt = async (actor: Actor, status: string) => {
        await db.as(actor);
        const outcome = await db.attempt(
          `select 1 as done from cartlify.${MOVED}`,
          returnId,
          status,
        );
        refusals.push(outcome.ok ? 'written' : outcome.message);
      };
      // the order did not move, or not on
      await attempt(asAdmin(), 'shipped');
      await attempt(asAdmin(), 'delivered');
      // another admin, the system
      await attempt(asRoot(), 'paid');
      await attempt(asSystem(), 'paid');
      await runVoid(db, asAdmin(), MOVED, returnId, 'paid');
      return { steps: await stepsIn(db, returnId), refusals };
    });

    expect(refusals).toEqual(Array(4).fill('RETURN_FORBIDDEN'));
    expect(stepOf(steps, 'return.order_status').said).toEqual({ status: ['paid', 'shipped'] });
  });
});

describe('the parcels of a statement', () => {
  const PROVIDE = `provide_return_proof($1::int, 'Correos', 'R7788', 'https://track.example.com/R7788', null, $2::jsonb)`;

  it('keep the carrier and the parcel the buyer told of, and both statements of the units split off', async () => {
    const out = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 3);
      const returnId = await state(db, sold, 3, { source: 'account', actor: asBuyer() });
      const [row] = await rowsOf(db, returnId);
      await runVoid(
        db,
        asBuyer(),
        PROVIDE,
        returnId,
        JSON.stringify([{ itemId: row!.id, quantity: 1 }]),
      );
      await db.as(asAdmin());
      const [made] = await db.rows<{ id: number }>(
        'select id from cartlify.returns where "splitFromId" = $1',
        returnId,
      );
      return {
        returnId,
        made: made!.id,
        row: row!,
        newRows: await rowsOf(db, made!.id),
        steps: await stepsIn(db, returnId),
        newSteps: await stepsIn(db, made!.id),
      };
    });

    expect(eventsOf(out.steps)).toEqual(['return.create', 'return.proof_provide', 'return.split']);
    expect(out.steps[1]!.said).toEqual({ shipmentId: expect.any(Number), carrier: 'Correos' });
    expect(out.steps[2]!.said).toEqual({
      items: [{ itemId: out.row.id, quantity: 2 }],
      toReturnId: out.made,
    });
    expect(eventsOf(out.newSteps)).toEqual(['return.split_from']);
    expect(out.newSteps[0]).toMatchObject({
      actorId: buyer.id,
      said: {
        items: [{ itemId: out.newRows[0]!.id, quantity: 2 }],
        fromReturnId: out.returnId,
      },
    });
  });

  it('keep the same parcel when the buyer corrects it', async () => {
    const steps = await inRolledBackTx(async (db) => {
      const returnId = await state(db, await orderOf(db, 1), 1, {
        source: 'account',
        actor: asBuyer(),
      });
      await runVoid(db, asBuyer(), PROVIDE, returnId, null);
      await runVoid(db, asBuyer(), PROVIDE, returnId, null);
      return stepsIn(db, returnId);
    });

    expect(steps).toHaveLength(3);
    expect(steps[1]!.said).toEqual(steps[2]!.said);
  });

  it.each([
    ['what the buyer paid', '4.5', null],
    ['the line of what the shop paid', null, '6'],
  ])('are confirmed in one line, with %s', async (_case, buyerPaid, cost) => {
    const { steps, lines } = await inRolledBackTx(async (db) => {
      const returnId = await state(db, await orderOf(db, 1), 1);
      await runVoid(
        db,
        asAdmin(),
        'confirm_return_proof($1::int, $2::numeric, $3::numeric)',
        returnId,
        buyerPaid,
        cost,
      );
      return {
        steps: await stepsIn(db, returnId),
        lines: await moneyOf(db, '"returnId" = $1', returnId),
      };
    });

    expect(eventsOf(steps)).toEqual(['return.create', 'return.proof_confirm']);
    expect(steps[1]!.said).toEqual({
      shipmentId: expect.any(Number),
      ...(buyerPaid ? { buyerPaid: 4.5 } : { moneyLogIds: lines }),
    });
    expect(lines).toHaveLength(cost ? 1 : 0);
  });

  it('are recorded with their direction, the rows they carry and the line of the cost', async () => {
    const out = await inRolledBackTx(async (db) => {
      const returnId = await state(db, await orderOf(db, 2), 2);
      const back = await run<number>(
        db,
        asAdmin(),
        `record_return_shipment($1::int, 'DHL', 'N1', null, 3, (now() at time zone 'UTC')::timestamp(3))`,
        returnId,
      );
      const [row] = await rowsOf(db, returnId);
      await receive(db, returnId, [
        { itemId: row!.id, quantity: 2, goods: 'not_accepted', notAcceptedReason: 'used' },
      ]);
      const toBuyer = await run<number>(
        db,
        asAdmin(),
        `send_return_goods_back($1::int, $2::jsonb, 'DHL', null, null, null, (now() at time zone 'UTC')::timestamp(3))`,
        returnId,
        JSON.stringify([{ itemId: row!.id, quantity: 1 }]),
      );
      return {
        back,
        toBuyer,
        rows: await rowsOf(db, returnId),
        cost: await moneyOf(db, '"orderShipmentId" = $1', back),
        steps: await stepsIn(db, returnId),
      };
    });

    const recorded = out.steps.filter((step) => step.event === 'return.shipment_record');
    expect(recorded.map((step) => step.said)).toEqual([
      { direction: 'to_shop', shipmentId: out.back, moneyLogIds: out.cost },
      {
        direction: 'to_buyer',
        shipmentId: out.toBuyer,
        items: [{ itemId: out.rows[1]!.id, quantity: 1 }],
      },
    ]);
    expect(out.cost).toHaveLength(1);
  });

  it('keep a cost and its correction by their lines of the money journal, and no line for the same cost', async () => {
    const COST = 'set_return_shipment_cost($1::int, $2::numeric)';
    const out = await inRolledBackTx(async (db) => {
      const returnId = await state(db, await orderOf(db, 1), 1);
      const parcel = await run<number>(
        db,
        asAdmin(),
        `record_return_shipment($1::int, 'DHL', null, null, null, (now() at time zone 'UTC')::timestamp(3))`,
        returnId,
      );
      for (const cost of [0, 5, 5, 4]) await run(db, asAdmin(), COST, parcel, cost);
      return {
        parcel,
        cost: await moneyOf(db, '"orderShipmentId" = $1', parcel),
        steps: await stepsIn(db, returnId),
      };
    });

    const costs = out.steps.filter((step) => step.event === 'return.shipment_cost');
    expect(out.cost).toHaveLength(2);
    expect(costs.map((step) => step.said)).toEqual(
      out.cost.map((id) => ({ shipmentId: out.parcel, moneyLogIds: [id] })),
    );
  });

  it('keep what the buyer paid as it was and is, once for a change, and open a statement that owes it', async () => {
    const PAID = 'set_return_parcel_buyer_paid($1::int, $2::numeric)';
    const steps = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 1);
      const { returnId } = await cameBack(db, sold, 1);
      const started = await begun(db, admin.id, returnId);
      await settledOf(db, started.key as string, 're_steps_1', 'succeeded');
      await db.as(asAdmin());
      const [parcel] = await db.rows<{ id: number }>(
        'select id from cartlify.order_shipments where "returnId" = $1',
        returnId,
      );
      for (const sum of [0, 2.5]) await run(db, asAdmin(), PAID, parcel!.id, sum);
      return stepsIn(db, returnId);
    });

    expect(eventsOf(steps).slice(-4)).toEqual([
      'return.finish',
      'return.order_status',
      'return.buyer_paid',
      'return.reopen',
    ]);
    expect(stepOf(steps, 'return.buyer_paid').said).toMatchObject({ buyerPaid: [0, 2.5] });
  });
});

describe('the goods of a statement', () => {
  it('keep the result of each row, the units only of the goods that moved no stock', async () => {
    const { steps, rows } = await inRolledBackTx(async (db) => {
      const returnId = await state(db, await orderOf(db, 5), 5);
      const [row] = await rowsOf(db, returnId);
      await receive(db, returnId, [
        { itemId: row!.id, quantity: 1, goods: 'to_stock' },
        { itemId: row!.id, quantity: 1, goods: 'written_off' },
        { itemId: row!.id, quantity: 2, goods: 'not_accepted', notAcceptedReason: 'damaged' },
        { itemId: row!.id, quantity: 1, goods: 'not_arrived' },
      ]);
      return { steps: await stepsIn(db, returnId), rows: await rowsOf(db, returnId) };
    });

    // the parcel confirmed with them first
    expect(eventsOf(steps)).toEqual(['return.create', 'return.proof_confirm', 'return.receive']);
    const of = (goods: string) => rows.find((row) => row.goods === goods)!.id;
    expect(steps[2]!.said).toEqual({
      results: [
        { itemId: of('to_stock'), goods: 'to_stock' },
        { itemId: of('written_off'), goods: 'written_off' },
        {
          itemId: of('not_accepted'),
          goods: 'not_accepted',
          quantity: 2,
          notAcceptedReason: 'damaged',
        },
        { itemId: of('not_arrived'), goods: 'not_arrived', quantity: 1 },
      ],
    });
  });

  it('are closed without money with the code, the rows and the note, and the statement is over', async () => {
    const { steps, rows } = await inRolledBackTx(async (db) => {
      const returnId = await state(db, await orderOf(db, 1), 1);
      await run(
        db,
        asRoot(),
        `close_return_without_refund($1::int, null, 'goods_not_returned', ' Never sent. ')`,
        returnId,
      );
      return { steps: await stepsIn(db, returnId), rows: await rowsOf(db, returnId) };
    });

    expect(eventsOf(steps)).toEqual(['return.create', 'return.close', 'return.finish']);
    expect(steps[1]).toMatchObject({
      actorRole: 'ROOT',
      said: { code: 'goods_not_returned', itemIds: [rows[0]!.id], note: 'Never sent.' },
    });
  });
});

describe('the money of a statement', () => {
  it('keeps the transfer and its end by their lines, once, and then what followed', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { returnId } = await cameBack(db, await orderOf(db, 1, { delivery: { flat: 5 } }), 1);
      const started = await begun(db, admin.id, returnId);
      const key = started.key as string;
      // told twice, the second and the wait change nothing
      const answers = [];
      for (const status of ['pending', 'succeeded', 'succeeded'] as const) {
        answers.push(await settledOf(db, key, 're_steps_2', status));
      }
      const sent = await moneyOf(db, `"transferKey" = $1 and event = 'money.refund'`, key);
      // the bank of the buyer sends it back later
      answers.push(await settledOf(db, key, 're_steps_2', 'failed'));
      answers.push(await settledOf(db, key, 're_steps_2', 'failed'));
      return {
        answers,
        sent,
        failed: await moneyOf(db, `"transferKey" = $1 and event = 'money.refund_failed'`, key),
        steps: await stepsIn(db, returnId),
      };
    });

    expect(out.sent).toHaveLength(2);
    expect(out.failed).toHaveLength(2);
    expect(out.steps.slice(3).map((step) => [step.event, step.said])).toEqual([
      ['return.refund', { moneyLogIds: out.sent }],
      ['return.refund_settled', { moneyLogIds: out.sent }],
      ['return.finish', {}],
      ['return.order_status', { status: ['shipped', 'cancelled'] }],
      ['return.refund_failed', { moneyLogIds: out.failed }],
      ['return.reopen', {}],
    ]);
    // the app names the same lines in the system log
    expect(out.answers.map((answer) => answer.moneyLogIds)).toEqual([
      [],
      out.sent,
      [],
      out.failed,
      [],
    ]);
  });

  it('tells no statement of the end of a refund that is none of its', async () => {
    const before = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 2);
      const returnId = await state(db, sold, 1);
      const hand = await handRefundOf(db, sold.paymentId, 5, 'pending');
      await settledOf(db, null, hand.refundId, 'succeeded');
      return stepsIn(db, returnId);
    });

    expect(eventsOf(before)).toEqual(['return.create']);
  });

  it('keeps a lowered sum of each row with its note before the transfer', async () => {
    const { steps, rowId, sent } = await inRolledBackTx(async (db) => {
      const { returnId, rowId } = await cameBack(db, await orderOf(db, 2), 2);
      const started = await run<{ key: string }>(
        db,
        asRoot(),
        REFUND,
        returnId,
        null,
        JSON.stringify([{ itemId: rowId, amount: 15, note: ' Worn. ' }]),
      );
      return {
        rowId,
        sent: await moneyOf(db, '"transferKey" = $1', started.key),
        steps: await stepsIn(db, returnId),
      };
    });

    expect(steps.slice(3).map((step) => [step.event, step.said])).toEqual([
      ['return.amount_lower', { itemId: rowId, amount: [20, 15], note: 'Worn.' }],
      ['return.refund', { moneyLogIds: sent }],
    ]);
  });

  it('keeps a way back sent alone as a transfer', async () => {
    const { steps, alone } = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 2);
      const returnId = await state(db, sold, 1);
      const [row] = await rowsOf(db, returnId);
      await receive(db, returnId, [{ itemId: row!.id, quantity: 1, goods: 'to_stock' }], {
        buyerPaid: 0,
      });
      const started = await begun(db, admin.id, returnId);
      await settledOf(db, started.key as string, 're_steps_3', 'succeeded');
      await db.as(asAdmin());
      const [parcel] = await db.rows<{ id: number }>(
        'select id from cartlify.order_shipments where "returnId" = $1',
        returnId,
      );
      await run(
        db,
        asAdmin(),
        'set_return_parcel_buyer_paid($1::int, $2::numeric)',
        parcel!.id,
        6.5,
      );
      const second = await begun(db, admin.id, returnId);
      return {
        alone: await moneyOf(db, '"transferKey" = $1', second.key),
        steps: await stepsIn(db, returnId),
      };
    });

    expect(alone).toHaveLength(1);
    expect(steps.at(-1)).toMatchObject({ event: 'return.refund', said: { moneyLogIds: alone } });
  });

  // a refund made by hand root decided on: no money moves for the rows it pays. An order whose
  // every unit went back is cancelled, each statement the decision paid is told of it; the delivery
  // the decision paid back too counts as gone back with them (paidDelivery)
  it.each([
    ['alone, with the order they cancelled', 0, ['return.order_status']],
    ['with the delivery, with the order they cancelled', 5, ['return.order_status']],
  ])(
    'keeps the rows money already with the buyer paid, %s, in one line of each statement',
    async (_case, delivery, after) => {
      const out = await inRolledBackTx(async (db) => {
        const sold = await orderOf(db, 3, { delivery: { flat: delivery } });
        const first = await cameBack(db, sold, 1);
        const second = await cameBack(db, sold, 2);
        const hand = await handRefundOf(db, sold.paymentId, 30 + delivery);
        const before = (await stepsIn(db, first.returnId)).length;
        await decide(db, hand.id, sold.itemId, 3, 30, delivery);
        return {
          first,
          second,
          firstSteps: (await stepsIn(db, first.returnId)).slice(before),
          secondSteps: (await stepsIn(db, second.returnId)).slice(before),
        };
      });

      const covered = [...out.firstSteps, ...out.secondSteps]
        .filter((step) => step.event === 'return.money_covered')
        .map((step) => step.said);
      expect(covered).toHaveLength(2);
      expect(covered).toEqual([
        expect.objectContaining({
          itemIds: [out.first.rowId],
          paidUnits: [{ itemId: out.first.rowId, units: 1 }],
        }),
        expect.objectContaining({
          itemIds: [out.second.rowId],
          paidUnits: [{ itemId: out.second.rowId, units: 2 }],
        }),
      ]);
      expect(covered.filter((said) => said.delivery === true)).toHaveLength(delivery ? 1 : 0);
      for (const steps of [out.firstSteps, out.secondSteps]) {
        expect(eventsOf(steps)).toEqual(['return.money_covered', 'return.finish', ...after]);
        expect(steps[0]!.actorRole).toBe('ROOT');
      }
    },
  );

  it('keeps the units marked of a row it pays a part of, and the transfer of the rest without them', async () => {
    const out = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 3);
      const { returnId, rowId } = await cameBack(db, sold, 2);
      const hand = await handRefundOf(db, sold.paymentId, 10);
      await decide(db, hand.id, sold.itemId, 1, 10);
      const started = await begun(db, admin.id, returnId);
      return {
        rowId,
        sent: await moneyOf(db, '"transferKey" = $1', started.key),
        steps: (await stepsIn(db, returnId)).slice(3),
      };
    });

    expect(out.steps.map((step) => [step.event, step.said])).toEqual([
      ['return.money_covered', { paidUnits: [{ itemId: out.rowId, units: 1 }] }],
      ['return.refund', { moneyLogIds: out.sent }],
    ]);
  });

  it('keeps the units the admin marked with the goods, then the rows they paid', async () => {
    const out = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 2);
      const hand = await handRefundOf(db, sold.paymentId, 10);
      await decide(db, hand.id, sold.itemId, 1, 10);
      const returnId = await state(db, sold, 1);
      const [row] = await rowsOf(db, returnId);
      await receive(db, returnId, [
        { itemId: row!.id, quantity: 1, goods: 'to_stock', paidUnits: 1 },
      ]);
      return { rowId: row!.id, steps: (await stepsIn(db, returnId)).slice(2) };
    });

    expect(out.steps.map((step) => [step.event, step.said])).toEqual([
      ['return.receive', { results: [{ itemId: out.rowId, goods: 'to_stock', paidUnits: 1 }] }],
      ['return.money_covered', { itemIds: [out.rowId] }],
      ['return.finish', {}],
    ]);
  });

  it.each([
    ['a transfer', REFUND, 'return.refund'],
    ['money outside the app', OUTSIDE, 'return.refund_outside'],
  ])(
    'keeps the delivery money already with the buyer paid apart from %s',
    async (_case, call, event) => {
      const out = await inRolledBackTx(async (db) => {
        const sold = await orderOf(db, 1, { delivery: { flat: 5 } });
        const { returnId } = await cameBack(db, sold, 1);
        const hand = await handRefundOf(db, sold.paymentId, 5);
        await db.as(asRoot());
        await db.rows(DECIDE_USE, hand.id, '[]', 5, 'For the delivery.');
        await run(db, asRoot(), call, returnId, ...(call === REFUND ? [null, null] : []));
        return {
          lines: await moneyOf(db, `"returnId" = $1 and purpose = 'return'`, returnId),
          steps: (await stepsIn(db, returnId)).slice(3),
        };
      });

      expect(out.lines).toHaveLength(1);
      expect(out.steps.slice(0, 2).map((step) => [step.event, step.said])).toEqual([
        ['return.money_covered', { delivery: true }],
        [event, { moneyLogIds: out.lines }],
      ]);
    },
  );

  it('keeps no transfer when a row is lowered down to what the buyer has', async () => {
    const out = await inRolledBackTx(async (db) => {
      const sold = await orderOf(db, 2);
      const { returnId, rowId } = await cameBack(db, sold, 1);
      const hand = await handRefundOf(db, sold.paymentId, 8);
      await decide(db, hand.id, sold.itemId, 1, 8);
      await run(
        db,
        asRoot(),
        REFUND,
        returnId,
        null,
        JSON.stringify([{ itemId: rowId, amount: 8, note: 'Worn.' }]),
      );
      return { rowId, steps: (await stepsIn(db, returnId)).slice(4) };
    });

    expect(out.steps.map((step) => [step.event, step.said])).toEqual([
      ['return.amount_lower', { itemId: out.rowId, amount: [10, 8], note: 'Worn.' }],
      ['return.money_covered', { itemIds: [out.rowId] }],
      ['return.finish', {}],
    ]);
  });

  it('keeps money sent outside the app and money the buyer gave back by their lines', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { returnId, rowId } = await cameBack(db, await orderOf(db, 2), 1);
      await run(db, asRoot(), OUTSIDE, returnId);
      const sent = await moneyOf(db, `"returnId" = $1 and event = 'money.outside'`, returnId);
      const received = await run<{ id: number }>(
        db,
        asRoot(),
        `record_money_received($1::int, $2::jsonb, 'cash', 'Brought back.',
           (now() at time zone 'UTC')::timestamp(3))`,
        returnId,
        JSON.stringify([{ itemId: rowId, amount: 2 }]),
      );
      return { sent, received, steps: (await stepsIn(db, returnId)).slice(3) };
    });

    expect(out.steps.map((step) => [step.event, step.said])).toEqual([
      ['return.refund_outside', { moneyLogIds: out.sent }],
      ['return.finish', {}],
      ['return.money_received', { moneyLogIds: [out.received.id] }],
    ]);
  });
});

// Every function of the database that writes a statement, its rows or a parcel, or opens or closes
// one, says here who writes its line. A new one fails the test until it is here: a step of a
// statement without a line of the journal is an error
describe('the functions that change a statement', () => {
  // it writes a line itself
  const WRITES = [
    'accept_return',
    'apply_return_results',
    'begin_return_refund',
    'close_return_without_refund',
    'confirm_return_parcel',
    'create_return',
    'mark_return_refunded_outside',
    'provide_return_proof',
    'record_return_shipment',
    'refresh_return_state',
    'return_settle_paid_rows',
    'send_return_goods_back',
    'set_return_parcel_buyer_paid',
    'settle_money_refund',
    'split_return_rows',
    'undo_return_result',
  ];
  // another function writes the line of its change
  const CALLER_WRITES: Record<string, string> = {
    take_back_manual_units: 'create_return, once the new statement is there',
    cover_open_statements: 'return_settle_paid_rows, with the units it marked',
    write_return_cover:
      'return_settle_paid_rows, begin_return_refund, mark_return_refunded_outside',
  };
  // it takes no step of a statement
  const NO_STEP: Record<string, string> = {
    money_log_count_return: 'counts the sum given back again',
    order_shipments_touch_return: 'the time of the last change',
    return_items_touch_return: 'the time of the last change',
    returns_follow_email: 'the contact follows the email of the account, no step of the statement',
    apply_buyer_mail_event: 'a mail of the statement that did not arrive, no step of it',
    clear_bounced_mails: 'an admin reached the buyer another way, no step of the statement',
    return_addresses_clear: 'the terms of the privacy policy, or root on the word of the person',
    return_personal_clear: 'the terms of the privacy policy, or root on the word of the person',
    cleanup_deleted_accounts_recipients:
      'the terms of the privacy policy, the parcels of the orders',
    void_statement_parcels: 'the parcels of the order, not of the statement',
    orders_after_cancel_void_parcels: 'the parcels of the order, not of the statement',
    void_order_parcel: 'the parcels of the order, not of the statement',
  };

  it('write its line, or say who does', async () => {
    const functions = await inOwnerTx((db) =>
      db.rows<{ name: string; source: string }>(
        `select p.proname as name, p.prosrc as source
         from pg_proc as p join pg_namespace as n on n.oid = p.pronamespace
         where n.nspname = 'cartlify'`,
      ),
    );
    const changes =
      /\b(insert\s+into|update|delete\s+from|merge\s+into)\s+(only\s+)?(cartlify\s*\.\s*)?"?(returns|return_items|order_shipments)"?\b/i;
    const uncommented = (source: string) => source.replace(/--.*$/gm, '');
    const found = functions
      .filter(({ source }) => changes.test(uncommented(source)))
      .map(({ name }) => name);

    expect([...new Set(found)].sort()).toEqual(
      [...WRITES, ...Object.keys(CALLER_WRITES), ...Object.keys(NO_STEP)].sort(),
    );

    const writers = functions
      .filter(({ source }) => /\blog_return_step\s*\(/.test(uncommented(source)))
      .map(({ name }) => name);
    // beside them, the steps that change no statement: a movement of money or the order alone
    expect([...new Set(writers)].sort()).toEqual(
      [
        ...WRITES,
        'correct_money_received',
        // what the buyer gave back moves the order: the step of the statement it came by
        'follow_money_received',
        'log_return_order_moved',
        // a statement that changes what the parcels wait for moves the order: a step of it
        'returns_follow_parcels',
        'record_money_received',
        'set_return_shipment_cost',
      ].sort(),
    );

    // and the events they write are the list of the app
    const written = functions.flatMap(({ source }) =>
      [...uncommented(source).matchAll(/'(return\.[a-z_]+)'/g)].map((match) => match[1]!),
    );
    expect([...new Set(written)].sort()).toEqual([...RETURN_LOG_EVENTS].sort());
  });
});
