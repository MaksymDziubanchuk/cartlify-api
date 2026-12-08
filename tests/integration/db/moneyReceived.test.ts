import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { paidOrderOf, type DeliveryRule, type Items } from '../../helpers/dbOrders.js';
import { asDbSession, inSuperuserTx } from '../../helpers/ownerDb.js';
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
// an admin without the right to handle the money (the helpers of the statements give it to admin)
let clerk: TestUser;
let product: TestProduct;

beforeAll(async () => {
  buyer = await createUser();
  admin = await createUser({ role: 'ADMIN', money: false });
  root = await createUser({ role: 'ROOT' });
  clerk = await createUser({ role: 'ADMIN', money: false });
  product = await createProduct({ price: 10, stock: 400 });
});

afterAll(async () => {
  try {
    await closeSessions([buyer.id, admin.id, root.id, clerk.id]);
  } finally {
    await prisma.$disconnect();
  }
});

const refused = (code: string) => ({ ok: false, message: expect.stringContaining(code) });

const asRoot = (): Actor => ({ role: 'ROOT', userId: root.id });
const asAdmin = (db: DbSession) => db.as({ role: 'ADMIN', userId: admin.id });

// two units at 10 and a delivery of 5: an order of 25, sent
const DELIVERY: DeliveryRule = { flat: 5, freeFrom: null, expected: 5 };

async function sentOrder(db: DbSession, units = 2) {
  const items: Items = [[product.variantId, units]];
  const orderId = await paidOrderOf(db, buyer.id, admin.id, items, DELIVERY);
  // the admin records the send: the paid order follows it to shipped (follow_order_parcels)
  await asAdmin(db);
  const [send] = await db.rows<{ id: number }>(
    `insert into cartlify.order_shipments ("orderId", carrier) values ($1::int, 'DHL') returning id`,
    orderId,
  );
  // the route sends the mail of the move the send made (orderMoveMails.helper.ts)
  await db.rows(
    `update cartlify.orders set "statusMails" = '[]'::jsonb
     where id = $1 and "statusMails" <> '[]'::jsonb returning id`,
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

// a statement of an admin for both units of a sent order whose money went ahead of the goods (the
// proof of the parcel confirmed), and the goods never came: the row is not arrived with its money
// back (20, with the delivery of 5), and the order is cancelled, all of it went back
// (units and a row lowered to a sum of its own, when given: the transfer sends that much)
async function paidAheadNeverCame(
  db: DbSession,
  orderId: number,
  itemId: number,
  { units = 2, lowered = null }: { units?: number; lowered?: number | null } = {},
) {
  await asAdmin(db);
  const [made] = await db.rows<{ id: number }>(
    `select cartlify.create_return(
       $1::int, jsonb_build_array(jsonb_build_object('orderItemId', $2::int, 'quantity', $3::int)),
       'admin'::cartlify."ReturnSource", 'other'::cartlify."ReturnBasis",
       'defect'::cartlify."ReturnReason", null, 'Test Buyer', 'buyer@example.com', null, null, 4,
       'Europe/Madrid'
     ) as id`,
    orderId,
    itemId,
    units,
  );
  await asAdmin(db);
  await db.rows(
    'select 1 as done from cartlify.confirm_return_proof($1::int, 0::numeric)',
    made!.id,
  );
  const [row] = await rowsOf(db, admin.id, made!.id);
  let key: string;
  if (lowered === null) {
    key = (await begun(db, admin.id, made!.id)).key as string;
  } else {
    // a sum of its own is money of the shop: root lowers it
    const out = await call<{ result: Record<string, unknown> }>(
      db,
      asRoot(),
      'select cartlify.begin_return_refund($1::int, null::int[], $2::jsonb) as result',
      made!.id,
      JSON.stringify([{ itemId: row!.id, amount: lowered, note: 'A part of the price off.' }]),
    );
    if (!out.ok) throw new Error(`begin_return_refund refused: ${out.message}`);
    key = out.rows[0]!.result.key as string;
  }
  await settledOf(db, key, `re_ahead_${made!.id}`, 'succeeded');
  await asAdmin(db);
  await db.rows(
    `select 1 as done from cartlify.receive_return_items($1::int, $2::jsonb, '{"buyerPaid": 0}'::jsonb)`,
    made!.id,
    JSON.stringify([{ itemId: row!.id, quantity: units, goods: 'not_arrived' }]),
  );
  return { returnId: made!.id, rowId: row!.id, key };
}

// where the order stands, as an admin reads it
async function orderStateOf(db: DbSession, orderId: number) {
  await asAdmin(db);
  const [row] = await db.rows<{ status: string; returnStatus: string; cancelled: boolean }>(
    `select status::text as status, "returnStatus"::text as "returnStatus",
            "cancelledAt" is not null as cancelled
     from cartlify.orders where id = $1`,
    orderId,
  );
  return row!;
}

// the mails the moves of the order owe its buyer (orders.statusMails), as an admin reads them
async function moveMailsOf(db: DbSession, orderId: number) {
  await asAdmin(db);
  const [row] = await db.rows<{ mails: unknown }>(
    'select "statusMails" as mails from cartlify.orders where id = $1',
    orderId,
  );
  return row!.mails;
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
    // what the buyer gave back is no return any more: the delivery is not back with the units
    expect(out.order!.returnStatus).toBe('partial');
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
      const byAdmin = await receivedAs(db, { role: 'ADMIN', userId: clerk.id }, returnId, items);
      const bySystem = await receivedAs(db, SYSTEM, returnId, items);
      return { admin: byAdmin, system: bySystem };
    });

    expect(out.admin).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
    expect(out.system).toMatchObject(refused('MONEY_RECEIVED_FORBIDDEN'));
  });
});

// decision 7 of the final check of the logic: what the buyer gave back outside the app is no return
// any more. The state of the order is counted again: an order whose returns no longer give all of it
// back is not cancelled, it stands by its parcels (follow_order_parcels); the statement stays over
describe('the state of the order after money the buyer gave back', () => {
  it('takes a cancelled order back to its parcels once the buyer gave back all of it', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await paidAheadNeverCame(db, orderId, itemIds[0]!);
      const before = await orderStateOf(db, orderId);
      const received = await partsAs(db, returnId, [{ itemId: rowId, amount: 20 }], 5, null);
      await asAdmin(db);
      const steps = await db.rows<{ meta: unknown }>(
        `select meta from cartlify.return_log
         where "returnId" = $1 and event = 'return.order_status' order by id`,
        returnId,
      );
      return {
        before,
        received,
        after: await orderStateOf(db, orderId),
        mails: await moveMailsOf(db, orderId),
        statement: await statementOf(db, admin.id, returnId),
        steps,
      };
    });

    expect(out.before).toEqual({ status: 'cancelled', returnStatus: 'full', cancelled: true });
    expect(out.received.ok).toBe(true);
    expect(out.after).toEqual({ status: 'shipped', returnStatus: 'declined', cancelled: false });
    // the goods are with the buyer, who gave the money back: the move owes the buyer no mail
    expect(out.mails).toEqual([]);
    expect(out.statement).toMatchObject({ refundedTotal: '0.00', closed: true });
    expect(out.steps.at(-1)!.meta).toEqual([{ field: 'status', old: 'cancelled', new: 'shipped' }]);
  });

  // the units are back with the buyer and some of the money too: the order is no full return
  it('takes a cancelled order back when the buyer gave back only the money of the goods', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await paidAheadNeverCame(db, orderId, itemIds[0]!);
      await partsAs(db, returnId, [{ itemId: rowId, amount: 20 }], null, null);
      return orderStateOf(db, orderId);
    });

    expect(out).toEqual({ status: 'shipped', returnStatus: 'partial', cancelled: false });
  });

  // a part of the money of the row: the units still count as given back with their money
  it('leaves the order cancelled while the buyer gave back only a part of a row', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await paidAheadNeverCame(db, orderId, itemIds[0]!);
      await partsAs(db, returnId, [{ itemId: rowId, amount: 5 }], null, null);
      return orderStateOf(db, orderId);
    });

    expect(out).toEqual({ status: 'cancelled', returnStatus: 'full', cancelled: true });
  });

  // the goods are back on the shelf: the order stays cancelled whatever money came back
  it('leaves cancelled an order whose units are all back with the shop', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await refundedStatement(db, orderId, itemIds[0]!);
      await partsAs(db, returnId, [{ itemId: rowId, amount: 20 }], 5, null);
      return orderStateOf(db, orderId);
    });

    expect(out).toEqual({ status: 'cancelled', returnStatus: 'declined', cancelled: true });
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

  // a parcel of the delivery provider the carrier never had (made, waiting for its void, voided)
  // carried nothing it could lose or damage. Only the functions of the provider make such a
  // parcel: the superuser puts it in by hand, the step itself runs as the owner it always runs as
  it.each(['created', 'void_pending', 'voided'])(
    'refuses a parcel the carrier never had (%s)',
    async (state) => {
      const out = await inSuperuserTx(async (owner) => {
        const db = asDbSession(owner);
        const { orderId } = await sentOrder(db);
        const [parcel] = await db.rows<{ id: number }>(
          `insert into cartlify.order_shipments ("orderId", carrier, "providerParcelId", state, "shippedAt")
           values ($1::int, 'DHL', $2, $3::cartlify."ParcelState", null) returning id`,
          orderId,
          `pp_${state}_${orderId}`,
          state,
        );
        return carrierAs(db, asRoot(), parcel!.id, 5);
      });

      expect(out).toMatchObject(refused('MONEY_RECEIVED_NOT_SENT'));
    },
  );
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

  // the sum written too low kept the order cancelled; its correction gives the row back whole, and
  // the order stands by its parcel again, with no mail of the move: the goods are with the buyer
  it('takes a cancelled order back to its parcel by a correction, owing the buyer no mail', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await paidAheadNeverCame(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 5 }]);
      const before = await orderStateOf(db, orderId);
      const line = await receivedLineOf(db, returnId);
      const corrected = await correctAs(
        db,
        asRoot(),
        line.id,
        [{ itemId: rowId, amount: 20 }],
        null,
        'The statement of the bank says 20.',
      );
      return {
        before,
        corrected,
        after: await orderStateOf(db, orderId),
        mails: await moveMailsOf(db, orderId),
      };
    });

    expect(out.before).toEqual({ status: 'cancelled', returnStatus: 'full', cancelled: true });
    expect(out.corrected.ok).toBe(true);
    expect(out.after).toMatchObject({ status: 'shipped', cancelled: false });
    expect(out.mails).toEqual([]);
  });

  // what the buyer gave back is no return any more (item 2 of the last round of the logic): the
  // units of a row whose goods never came are free for a new statement as far as the money given
  // back covers them; a correction that lowers it holds the units it no longer covers again (the
  // unit the money still covers is the buyer's: the order is no full return, it stands by its
  // parcel; item 1 after the last round of the logic)
  it('frees the units of a row for a new statement as far as the money the buyer gave back covers them', async () => {
    const CREATE = `select cartlify.create_return(
        $1::int, jsonb_build_array(jsonb_build_object('orderItemId', $2::int, 'quantity', $3::int)),
        'admin'::cartlify."ReturnSource", 'other'::cartlify."ReturnBasis",
        'defect'::cartlify."ReturnReason", null, 'Test Buyer', 'buyer@example.com', null, null, 4,
        'Europe/Madrid'
      ) as id`;
    const statement = (db: DbSession, orderId: number, itemId: number, quantity: number) =>
      call(db, { role: 'ADMIN', userId: admin.id }, CREATE, orderId, itemId, quantity);
    const setUp = async (db: DbSession) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId } = await paidAheadNeverCame(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 20 }]);
      return { orderId, itemId: itemIds[0]!, returnId, rowId };
    };

    const heldOf = async (db: DbSession, itemId: number) => {
      await asAdmin(db);
      return (
        await db.rows<{ held: number }>('select cartlify.item_units_stated($1) as held', itemId)
      )[0]!.held;
    };
    const whole = await inRolledBackTx(async (db) => {
      const { orderId, itemId } = await setUp(db);
      const held = await heldOf(db, itemId);
      return { held, made: await statement(db, orderId, itemId, 2) };
    });
    const lowered = await inRolledBackTx(async (db) => {
      const { orderId, itemId, returnId, rowId } = await setUp(db);
      const corrected = await correctAs(
        db,
        asRoot(),
        (await receivedLineOf(db, returnId)).id,
        [{ itemId: rowId, amount: 10 }],
        null,
        'The statement of the bank says 10.',
      );
      return { corrected, held: await heldOf(db, itemId), order: await orderStateOf(db, orderId) };
    });

    // the units a later statement took are not held twice: the lower sum is refused (the review of
    // the last round of the logic)
    const taken = await inRolledBackTx(async (db) => {
      const { orderId, itemId, returnId, rowId } = await setUp(db);
      const made = await statement(db, orderId, itemId, 2);
      const corrected = await correctAs(
        db,
        asRoot(),
        (await receivedLineOf(db, returnId)).id,
        [{ itemId: rowId, amount: 10 }],
        null,
        'The statement of the bank says 10.',
      );
      return { made, corrected, held: await heldOf(db, itemId) };
    });

    expect(whole).toMatchObject({ held: 0, made: { ok: true } });
    expect(taken.made.ok).toBe(true);
    expect(taken.corrected).toMatchObject(refused('MONEY_RECEIVED_UNITS_TAKEN'));
    expect(taken.held).toBe(2);
    expect(lowered.corrected.ok).toBe(true);
    expect(lowered.held).toBe(1);
    expect(lowered.order).toMatchObject({ status: 'shipped', cancelled: false });
  });

  // the units money covers go by the shares of the units the rows of the statements take
  // (return_row_shares_of): 10.00 for three units is 3.33, 3.33 and 3.34, so 6.66 pays two of them
  // (item 1 after the last round of the logic)
  it('frees as many units as the money given back pays by the shares of the units', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db, 3);
      const { returnId, rowId } = await paidAheadNeverCame(db, orderId, itemIds[0]!, {
        units: 3,
        lowered: 10,
      });
      const held: number[] = [];
      for (const amount of [3.32, 0.01, 3.33, 3.34]) {
        const got = await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount }]);
        if (!got.ok) throw new Error(String(got.message));
        await asAdmin(db);
        held.push(
          (
            await db.rows<{ held: number }>(
              'select cartlify.item_units_stated($1) as held',
              itemIds[0]!,
            )
          )[0]!.held,
        );
      }
      return held;
    });

    // 3.32, 3.33, 6.66, 10.00 given back
    expect(out).toEqual([3, 2, 1, 0]);
  });

  // a refund that failed after the buyer gave its money back and a later statement took the units
  // freed: goods that never came with money that never left are refused (settle_money_refund), so
  // the row holds none of its units and the later statement keeps its own; a correction of the line
  // still goes, it refuses only an excess it makes larger (item 4 after the last round of the logic)
  it('corrects a line whose refund failed after a later statement took its units', async () => {
    const out = await inRolledBackTx(async (db) => {
      const { orderId, itemIds } = await sentOrder(db);
      const { returnId, rowId, key } = await paidAheadNeverCame(db, orderId, itemIds[0]!);
      await receivedAs(db, asRoot(), returnId, [{ itemId: rowId, amount: 20 }]);
      await asAdmin(db);
      const made = await call(
        db,
        { role: 'ADMIN', userId: admin.id },
        `select cartlify.create_return(
          $1::int, jsonb_build_array(jsonb_build_object('orderItemId', $2::int, 'quantity', 2)),
          'admin'::cartlify."ReturnSource", 'other'::cartlify."ReturnBasis",
          'defect'::cartlify."ReturnReason", null, 'Test Buyer', 'buyer@example.com', null, null, 4,
          'Europe/Madrid'
        ) as id`,
        orderId,
        itemIds[0]!,
      );
      await settledOf(db, key, `re_ahead_${returnId}`, 'failed');
      await asAdmin(db);
      const [over] = await db.rows<{ held: number }>(
        'select cartlify.item_units_stated($1) as held',
        itemIds[0]!,
      );
      const [row] = await rowsOf(db, admin.id, returnId);
      const corrected = await correctAs(
        db,
        asRoot(),
        (await receivedLineOf(db, returnId)).id,
        [{ itemId: rowId, amount: 15 }],
        null,
        'The statement of the bank says 15.',
      );
      return { made, held: over!.held, money: row!.money, corrected };
    });

    expect(out.made.ok).toBe(true);
    expect(out.money).toBe('refused');
    expect(out.held).toBe(2);
    expect(out.corrected.ok).toBe(true);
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
          { role: 'ADMIN', userId: clerk.id },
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
