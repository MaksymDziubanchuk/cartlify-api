import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { paidOrderOf, type DeliveryRule, type Items } from '../../helpers/dbOrders.js';
import {
  SYSTEM,
  begun,
  call,
  itemIdsOf,
  linesWhere,
  rowsOf,
  settledOf,
  statementOf,
} from '../../helpers/dbMoney.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';

// The money the shop got back outside the app: from the
// buyer for rows of a statement whose money they had (goods paid ahead that never came, more than the
// statement owed), and from a carrier for a parcel of the order. All in transactions that roll back.
//
// cartlify.record_money_received(p_return_id integer, p_items jsonb, p_method OutsideMethod,
//   p_note text, p_at timestamp)
//   Root or an admin with the right of the money, with an account (MONEY_RECEIVED_FORBIDDEN, the
//   system too). The statement is there (MONEY_RECEIVED_NOT_FOUND). p_items, a list of
//   { itemId, amount }: rows of the statement, each once, a sum to the cent above 0
//   (MONEY_RECEIVED_INVALID), rows whose money the buyer has (refunded: MONEY_RECEIVED_NOT_REFUNDED),
//   never more than a row cost less what came back for it already (MONEY_RECEIVED_EXCEEDS). The way
//   and a note of 1 to 500 (MONEY_RECEIVED_NOTE_REQUIRED); the day not before the statement and not
//   of the future (MONEY_RECEIVED_AT_INVALID). One line money.received of the purpose return, the part
//   goods, all of it above 0, the rows in meta ([{ returnItemId, variantId, amount }]), the way, the
//   note and the day, in the name of the actor: the statement has that much less back
//   (refundedTotal), its rows stay as they are. The answer is { id, returnId, orderId, amount }.
//
// cartlify.record_carrier_money(p_shipment_id integer, p_amount numeric, p_method OutsideMethod,
//   p_note text, p_at timestamp)
//   The same people (MONEY_RECEIVED_FORBIDDEN). A parcel of an order, its send or a parcel of a
//   statement (MONEY_RECEIVED_NOT_FOUND); the sum above 0 to the cent (MONEY_RECEIVED_INVALID); the
//   way, the note, the day as above, the day not before the parcel. One line money.received of the
//   purpose shipping, whole, above 0, naming the parcel (and the statement of a parcel back): money
//   of the shop, no statement counts it. The answer is { id, orderId, shipmentId, amount }.

let buyer: TestUser;
let admin: TestUser;
let root: TestUser;
let product: TestProduct;

beforeAll(async () => {
  buyer = await createUser();
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  product = await createProduct({ price: 10, stock: 400 });
});

afterAll(async () => {
  try {
    await closeSessions([buyer.id, admin.id, root.id]);
  } finally {
    await prisma.$disconnect();
  }
});

const refused = (code: string) => ({ ok: false, message: expect.stringContaining(code) });

const asRoot = (): Actor => ({ role: 'ROOT', userId: root.id });
const asAdmin = (db: DbSession) => db.as({ role: 'ADMIN', userId: admin.id });

// two units at 10 and a delivery of 5: an order of 25, sent
const DELIVERY: DeliveryRule = { flat: 5, freeFrom: null, expected: 5 };

async function sentOrder(db: DbSession) {
  const items: Items = [[product.variantId, 2]];
  const orderId = await paidOrderOf(db, buyer.id, admin.id, items, DELIVERY);
  await asAdmin(db);
  await db.rows(
    `update cartlify.orders set status = 'shipped' where id = $1 returning id`,
    orderId,
  );
  const [send] = await db.rows<{ id: number }>(
    `insert into cartlify.order_shipments ("orderId", carrier) values ($1::int, 'DHL') returning id`,
    orderId,
  );
  return { orderId, sendId: send!.id, itemIds: await itemIdsOf(db, admin.id, orderId) };
}

// a statement of an admin for both units, the goods in, its money sent: its row is refunded (20,
// with the delivery of 5)
async function refundedStatement(db: DbSession, orderId: number, itemId: number) {
  await asAdmin(db);
  const [made] = await db.rows<{ id: number }>(
    `select cartlify.create_return(
       $1::int, jsonb_build_array(jsonb_build_object('orderItemId', $2::int, 'quantity', 2)),
       'admin'::cartlify."ReturnSource", 'other'::cartlify."ReturnBasis",
       'defect'::cartlify."ReturnReason", null, 'Test Buyer', 'buyer@example.com', null, null, 4,
       'Europe/Madrid'
     ) as id`,
    orderId,
    itemId,
  );
  const [row] = await rowsOf(db, admin.id, made!.id);
  await asAdmin(db);
  await db.rows(
    `select 1 as done from cartlify.receive_return_items($1::int, $2::jsonb, '{"buyerPaid": 0}'::jsonb)`,
    made!.id,
    JSON.stringify([{ itemId: row!.id, quantity: 2, goods: 'to_stock' }]),
  );
  const transfer = await begun(db, admin.id, made!.id);
  await settledOf(db, transfer.key as string, `re_${made!.id}`, 'succeeded');
  return { returnId: made!.id, rowId: row!.id };
}

const RECEIVED = `select cartlify.record_money_received($1::int, $2::jsonb, $3::cartlify."OutsideMethod", $4, $5::timestamp) as result`;
const CARRIER = `select cartlify.record_carrier_money($1::int, $2::numeric, $3::cartlify."OutsideMethod", $4, $5::timestamp) as result`;
const NOW = `(now() at time zone 'UTC')::timestamp(3)`;
const NOTE = 'The buyer paid it back by bank transfer.';

const nowOf = async (db: DbSession) =>
  (await db.rows<{ now: string }>(`select ${NOW}::text as now`))[0]!.now;

const receivedAs = async (
  db: DbSession,
  actor: Actor,
  returnId: number,
  items: unknown,
  opts: { method?: string | null; note?: string | null; at?: string | null } = {},
) =>
  call<{ result: Record<string, unknown> }>(
    db,
    actor,
    RECEIVED,
    returnId,
    JSON.stringify(items),
    opts.method === undefined ? 'bank_transfer' : opts.method,
    opts.note === undefined ? NOTE : opts.note,
    opts.at === undefined ? await nowOf(db) : opts.at,
  );

const carrierAs = async (
  db: DbSession,
  actor: Actor,
  shipmentId: number,
  amount: unknown,
  at?: string,
) =>
  call<{ result: Record<string, unknown> }>(
    db,
    actor,
    CARRIER,
    shipmentId,
    amount,
    'bank_transfer',
    'The carrier paid for the parcel it lost.',
    at ?? (await nowOf(db)),
  );

// the same with the delivery and the way back that came back (the parameters after the day)
const RECEIVED_PARTS = `select cartlify.record_money_received($1::int, $2::jsonb,
  'bank_transfer'::cartlify."OutsideMethod", $3, (now() at time zone 'UTC')::timestamp(3),
  $4::numeric, $5::numeric) as result`;

const partsAs = (
  db: DbSession,
  returnId: number,
  items: unknown,
  delivery: number | null,
  wayBack: number | null,
) =>
  call<{ result: Record<string, unknown> }>(
    db,
    asRoot(),
    RECEIVED_PARTS,
    returnId,
    JSON.stringify(items),
    NOTE,
    delivery,
    wayBack,
  );

describe('record_money_received', () => {
  // the delivery and the way back that went to the buyer come back by their own parts (decision 5 of
  // the check of the logic): each at most what went by it less what came back by it before; the
  // state of the statement and what it owes stay as they are
  it('takes back the delivery that went with the statement, a line of its own part, as much as went', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      const before = await statementOf(db, admin.id, returnId);
      const over = await partsAs(db, returnId, [], 6, null);
      const noWayBack = await partsAs(db, returnId, [], null, 1);
      const nothing = await partsAs(db, returnId, [], null, null);
      const both = await partsAs(db, returnId, [{ itemId: rowId, amount: 2 }], 5, null);
      const again = await partsAs(db, returnId, [], 0.01, null);
      const [order] = await db.rows<{ returnStatus: string }>(
        `select "returnStatus"::text as "returnStatus" from cartlify.orders where id = $1`,
        orderId,
      );
      return {
        before,
        over,
        noWayBack,
        nothing,
        both,
        again,
        order,
        after: await statementOf(db, admin.id, returnId),
        lines: await linesWhere(
          db,
          admin.id,
          `"returnId" = $1 and event = 'money.received'`,
          returnId,
        ),
        sent: await linesWhere(
          db,
          admin.id,
          `"returnId" = $1 and event = 'money.refund' and part = 'delivery'`,
          returnId,
        ),
      };
    });

    expect(out.before).toMatchObject({ refundedTotal: '25.00', closed: true });
    expect(out.over).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    // the shop paid no way back: nothing went by it
    expect(out.noWayBack).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    expect(out.nothing).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.both.ok).toBe(true);
    expect(out.both.ok && out.both.rows[0]!.result).toMatchObject({ amount: '7.00' });
    expect(out.again).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    expect(out.lines.map((line) => [line.part, line.amount, line.coversId])).toEqual([
      ['goods', '2.00', null],
      ['delivery', '5.00', out.sent[0]!.id],
    ]);
    expect(out.after).toMatchObject({ refundedTotal: '18.00', closed: true });
    expect(out.order!.returnStatus).toBe('full');
  });

  it('writes the money the buyer gave back on the rows, and the statement has that much less back', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      const before = await statementOf(db, admin.id, returnId);
      const received = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 8 }]);
      return {
        returnId,
        rowId,
        before,
        received,
        after: await statementOf(db, admin.id, returnId),
        rows: await rowsOf(db, admin.id, returnId),
        lines: await linesWhere(
          db,
          admin.id,
          `"returnId" = $1 and event = 'money.received'`,
          returnId,
        ),
      };
    });

    // both units and the delivery that went back with them
    expect(out.before.refundedTotal).toBe('25.00');
    expect(out.received.ok).toBe(true);
    expect(out.received.ok && out.received.rows[0]!.result).toMatchObject({
      returnId: out.returnId,
      amount: '8.00',
    });
    expect(out.after.refundedTotal).toBe('17.00');
    expect(out.rows).toEqual([expect.objectContaining({ money: 'refunded' })]);
    expect(out.lines).toEqual([
      expect.objectContaining({
        purpose: 'return',
        part: 'goods',
        amount: '8.00',
        actorId: root.id,
        meta: [{ returnItemId: out.rowId, variantId: product.variantId, amount: 8 }],
      }),
    ]);
  });

  it('takes no more for a row than it cost, with what came back for it before', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      const over = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 20.01 }]);
      const part = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 15 }]);
      const more = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 5.01 }]);
      const rest = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 5 }]);
      return { over, part, more, rest };
    });

    expect(out.over).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    expect(out.part.ok).toBe(true);
    expect(out.more).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    expect(out.rest.ok).toBe(true);
  });

  it('refuses a row whose money the buyer does not have', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      await asAdmin(db);
      const [made] = await db.rows<{ id: number }>(
        `select cartlify.create_return(
           $1::int, jsonb_build_array(jsonb_build_object('orderItemId', $2::int, 'quantity', 1)),
           'admin'::cartlify."ReturnSource", 'other'::cartlify."ReturnBasis",
           'defect'::cartlify."ReturnReason", null, 'Test Buyer', 'buyer@example.com', null, null, 4,
           'Europe/Madrid'
         ) as id`,
        orderId,
        itemIds[0],
      );
      const [row] = await rowsOf(db, admin.id, made!.id);
      return receivedAs(db, asRoot(), made!.id, [{ itemId: row!.id, amount: 5 }]);
    });

    expect(out).toMatchObject(refused('MONEY_RECEIVED_NOT_REFUNDED'));
  });

  it.each([
    ['no rows', []],
    ['a row of another statement', [{ itemId: 2_147_483_000, amount: 5 }]],
    ['a sum of nothing', 'zero'],
    ['a sum below the cent', 'cents'],
    ['a row twice', 'twice'],
  ])('refuses %s', async (_name, shape) => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      const items =
        shape === 'zero'
          ? [{ itemId: rowId, amount: 0 }]
          : shape === 'cents'
            ? [{ itemId: rowId, amount: 1.234 }]
            : shape === 'twice'
              ? [
                  { itemId: rowId, amount: 1 },
                  { itemId: rowId, amount: 1 },
                ]
              : shape;
      return receivedAs(db, asRoot(), returnId, items);
    });

    expect(out).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
  });

  it('refuses no way or no note, a day of the future or before the statement, and a statement that is not there', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      const items = [{ itemId: rowId, amount: 5 }];
      return {
        noWay: await receivedAs(db, asRoot(), returnId, items, { method: null }),
        blank: await receivedAs(db, asRoot(), returnId, items, { note: '   ' }),
        future: await receivedAs(db, asRoot(), returnId, items, { at: '2999-01-01 00:00:00' }),
        before: await receivedAs(db, asRoot(), returnId, items, { at: '2000-01-01 00:00:00' }),
        none: await receivedAs(db, asRoot(), 2_147_483_000, items),
      };
    });

    expect(out.noWay).toMatchObject(refused('MONEY_RECEIVED_NOTE_REQUIRED'));
    expect(out.blank).toMatchObject(refused('MONEY_RECEIVED_NOTE_REQUIRED'));
    expect(out.future).toMatchObject(refused('MONEY_RECEIVED_AT_INVALID'));
    expect(out.before).toMatchObject(refused('MONEY_RECEIVED_AT_INVALID'));
    expect(out.none).toMatchObject(refused('MONEY_RECEIVED_NOT_FOUND'));
  });

  it('is for root and a money admin: an admin without the right and the system are refused', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      const items = [{ itemId: rowId, amount: 5 }];
      const byAdmin = await receivedAs(db, { role: 'ADMIN', userId: admin.id }, returnId, items);
      const bySystem = await receivedAs(db, SYSTEM, returnId, items);
      return { admin: byAdmin, system: bySystem };
    });

    expect(out.admin).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
    expect(out.system).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
  });
});

describe('record_carrier_money', () => {
  it('writes what a carrier paid for a parcel of the order as money of the shop', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, sendId } = await sentOrder(db);
      const paid = await carrierAs(db, asRoot(), sendId, 12.5);
      return {
        orderId,
        sendId,
        paid,
        lines: await linesWhere(db, admin.id, `"orderShipmentId" = $1`, sendId),
      };
    });

    expect(out.paid.ok && out.paid.rows[0]!.result).toMatchObject({
      orderId: out.orderId,
      shipmentId: out.sendId,
      amount: '12.50',
    });
    expect(out.lines).toEqual([
      expect.objectContaining({
        event: 'money.received',
        purpose: 'shipping',
        part: 'whole',
        amount: '12.50',
        returnId: null,
        actorId: root.id,
      }),
    ]);
  });

  it('refuses a parcel that is not there, a sum of nothing, a day of the future, and an admin without the right', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { sendId } = await sentOrder(db);
      return {
        none: await carrierAs(db, asRoot(), 2_147_483_000, 5),
        zero: await carrierAs(db, asRoot(), sendId, 0),
        cents: await carrierAs(db, asRoot(), sendId, 1.234),
        future: await carrierAs(db, asRoot(), sendId, 5, '2999-01-01 00:00:00'),
        admin: await carrierAs(db, { role: 'ADMIN', userId: admin.id }, sendId, 5),
      };
    });

    expect(out.none).toMatchObject(refused('MONEY_RECEIVED_NOT_FOUND'));
    expect(out.zero).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.cents).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.future).toMatchObject(refused('MONEY_RECEIVED_AT_INVALID'));
    expect(out.admin).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
  });
});

// a sum of money the shop got back outside the app written wrong (decision 18 of the check of the
// logic): the line stays, the difference is a line money.correction that names it
describe('correct_money_received', () => {
  const CORRECT =
    'select cartlify.correct_money_received($1::int, $2::jsonb, $3::numeric, $4) as result';
  const correctAs = (
    db: DbSession,
    actor: Actor,
    lineId: number,
    items: unknown,
    amount: number | null,
    note: string | null = 'The statement of the bank says otherwise.',
  ) =>
    call<{ result: Record<string, unknown> }>(
      db,
      actor,
      CORRECT,
      lineId,
      items === null ? null : JSON.stringify(items),
      amount,
      note,
    );
  const receivedLineOf = async (db: DbSession, returnId: number) =>
    (await linesWhere(db, admin.id, `"returnId" = $1 and event = 'money.received'`, returnId))[0]!;

  it('corrects the sum of a row written wrong with a line of the difference that names it', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 8 }]);
      const line = await receivedLineOf(db, returnId);
      const before = await statementOf(db, admin.id, returnId);
      const corrected = await correctAs(
        db,
        asRoot(),
        line.id,
        [{ itemId: rowId, amount: 5 }],
        null,
        'The statement says 5.',
      );
      return {
        line,
        before,
        corrected,
        after: await statementOf(db, admin.id, returnId),
        corrections: await linesWhere(db, admin.id, `"coversId" = $1`, line.id),
        still: await receivedLineOf(db, returnId),
      };
    });

    expect(out.before.refundedTotal).toBe('17.00');
    expect(out.corrected.ok).toBe(true);
    expect(out.corrected.ok && out.corrected.rows[0]!.result).toMatchObject({
      coversId: out.line.id,
      amount: '-3.00',
    });
    expect(out.after.refundedTotal).toBe('20.00');
    expect(out.corrections).toEqual([
      expect.objectContaining({
        event: 'money.correction',
        purpose: 'return',
        part: 'goods',
        amount: '-3.00',
      }),
    ]);
    expect(out.still.amount).toBe(out.line.amount);
  });

  // the delivery the buyer gave back, written wrong (decision 18 with decision 5): its own sum, at
  // most what went by the delivery less what the other lines brought back by it; the correction
  // counts in the limit of the next money received for the delivery
  it('corrects the delivery that came back by its sum, never past what went by it', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      await partsAs(db, returnId, [], 4, null);
      const [line] = await linesWhere(
        db,
        admin.id,
        `"returnId" = $1 and event = 'money.received' and part = 'delivery'`,
        returnId,
      );
      const over = await correctAs(db, asRoot(), line!.id, null, 6);
      const byRows = await correctAs(db, asRoot(), line!.id, [{ itemId: rowId, amount: 1 }], null);
      const corrected = await correctAs(db, asRoot(), line!.id, null, 2);
      // 2 of the 5 back now: 3 may still come, not 4
      const more = await partsAs(db, returnId, [], 4, null);
      const rest = await partsAs(db, returnId, [], 3, null);
      return { line: line!, over, byRows, corrected, more, rest };
    });

    expect(out.over).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    expect(out.byRows).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.corrected.ok && out.corrected.rows[0]!.result).toMatchObject({
      coversId: out.line.id,
      amount: '-2.00',
    });
    expect(out.more).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
    expect(out.rest.ok).toBe(true);
  });

  it('counts the correction in the limit of a row', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 8 }]);
      const line = await receivedLineOf(db, returnId);
      await correctAs(db, asRoot(), line.id, [{ itemId: rowId, amount: 5 }], null);
      const more = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 15 }]);
      const over = await correctAs(db, asRoot(), line.id, [{ itemId: rowId, amount: 6 }], null);
      return { more, over };
    });

    expect(out.more.ok).toBe(true);
    expect(out.over).toMatchObject(refused('MONEY_RECEIVED_EXCEEDS'));
  });

  it('refuses a row of another line, a sum below 0, the same sum, no note, a line of another kind', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 8 }]);
      const line = await receivedLineOf(db, returnId);
      const [refund] = await linesWhere(
        db,
        admin.id,
        `"returnId" = $1 and event = 'money.refund'`,
        returnId,
      );
      return {
        other: await correctAs(
          db,
          asRoot(),
          line.id,
          [{ itemId: rowId + 100000, amount: 5 }],
          null,
        ),
        below: await correctAs(db, asRoot(), line.id, [{ itemId: rowId, amount: -1 }], null),
        byAmount: await correctAs(db, asRoot(), line.id, null, 5),
        same: await correctAs(db, asRoot(), line.id, [{ itemId: rowId, amount: 8 }], null),
        blank: await correctAs(db, asRoot(), line.id, [{ itemId: rowId, amount: 5 }], null, '  '),
        notReceived: await correctAs(
          db,
          asRoot(),
          refund!.id,
          [{ itemId: rowId, amount: 5 }],
          null,
        ),
      };
    });

    expect(out.other).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.below).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.byAmount).toMatchObject(refused('MONEY_RECEIVED_INVALID'));
    expect(out.same).toMatchObject(refused('MONEY_RECEIVED_UNCHANGED'));
    expect(out.blank).toMatchObject(refused('MONEY_RECEIVED_NOTE_REQUIRED'));
    expect(out.notReceived).toMatchObject(refused('MONEY_RECEIVED_NOT_FOUND'));
  });

  it('is for root and a money admin only', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 8 }]);
      const line = await receivedLineOf(db, returnId);
      return {
        admin: await correctAs(
          db,
          { role: 'ADMIN', userId: admin.id },
          line.id,
          [{ itemId: rowId, amount: 5 }],
          null,
        ),
        system: await correctAs(
          db,
          { role: 'ADMIN' },
          line.id,
          [{ itemId: rowId, amount: 5 }],
          null,
        ),
      };
    });

    expect(out.admin).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
    expect(out.system).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
  });

  it('corrects what a carrier paid, and the cost of the send does not take it', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { sendId } = await sentOrder(db);
      await carrierAs(db, asRoot(), sendId, 12.5);
      const [line] = await linesWhere(
        db,
        admin.id,
        `"orderShipmentId" = $1 and event = 'money.received'`,
        sendId,
      );
      const corrected = await correctAs(db, asRoot(), line!.id, null, 10, 'Paid 10.');
      await asAdmin(db);
      const [cost] = await db.rows<{ result: Record<string, unknown> }>(
        'select cartlify.record_order_shipment_cost($1::int, 7::numeric) as result',
        sendId,
      );
      return {
        corrected,
        cost: cost!.result,
        corrections: await linesWhere(db, admin.id, `"coversId" = $1`, line!.id),
        costs: await linesWhere(
          db,
          admin.id,
          `"orderShipmentId" = $1 and event = 'money.shipping_cost'`,
          sendId,
        ),
      };
    });

    expect(out.corrected.ok).toBe(true);
    expect(out.corrections).toEqual([
      expect.objectContaining({ purpose: 'shipping', amount: '-2.50' }),
    ]);
    expect(out.cost).toMatchObject({ oldCost: null, changed: true });
    expect(out.costs.map((line) => line.amount)).toEqual(['-7.00']);
  });
});
