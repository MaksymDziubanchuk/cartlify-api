import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inCommittedTx, inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { paidOrderOf } from '../../helpers/dbOrders.js';
import { itemIdsOf, shopCancelOf } from '../../helpers/dbMoney.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';
import {
  inOwnerTx,
  inReadonlyTx,
  inSuperuserTx,
  type OwnerSession,
} from '../../helpers/ownerDb.js';
import { stepOf, stepsIn } from '../../helpers/returnLog.js';

// The journal of the statements of return (return_log): only the functions of the database write
// it, a line names who started the step (the buyer, also of the public form, an admin, root, or
// nobody for the system), its address and browser are the buyer's only, a line is never changed but
// by the terms of the privacy policy and goes only with the term of the journal. Who the system
// works for is a record of the transaction, never a right. What each step writes is in
// returnSteps.test.ts

let buyer: TestUser;
let admin: TestUser;
let root: TestUser;
let plain: TestProduct;
// a committed statement, for the sessions of other roles (other connections)
let committed: number;

beforeAll(async () => {
  buyer = await createUser();
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  plain = await createProduct({ price: 10, stock: 60 });
  committed = await inCommittedTx(async (db) => {
    const { orderId, itemId } = await orderOf(db);
    await db.as(asAdmin());
    return statement(db, orderId, itemId, 'admin');
  });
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

const fromRequest = (db: DbSession) =>
  db.rows(
    `select set_config('cartlify.request_ip', '10.9.8.7', true),
            set_config('cartlify.request_user_agent', 'jest-buyer', true)`,
  );

// who the system works for, the way the app says it (src/db/returnLog.helper.ts)
const worksFor = (db: DbSession, userId: number | string, asItsBuyer = false) =>
  db.rows(
    `select set_config('cartlify.works_for', $1, true),
            set_config('cartlify.works_for_buyer', $2, true)`,
    String(userId),
    asItsBuyer ? 'true' : '',
  );

async function orderOf(db: DbSession) {
  const orderId = await paidOrderOf(db, buyer.id, admin.id, [[plain.variantId, 1]]);
  const [itemId] = await itemIdsOf(db, admin.id, orderId);
  return { orderId, itemId: itemId! };
}

async function statement(
  db: DbSession,
  orderId: number,
  itemId: number,
  source: string,
): Promise<number> {
  const [row] = await db.rows<{ id: number }>(
    `select cartlify.create_return(
       $1::int, $2::jsonb, $3::cartlify."ReturnSource", 'withdrawal'::cartlify."ReturnBasis",
       $4::cartlify."ReturnReason", null, 'Anna Koval', 'anna@example.com', null, null, 4,
       'Europe/Madrid'
     ) as id`,
    orderId,
    JSON.stringify([{ orderItemId: itemId, quantity: 1 }]),
    source,
    source === 'admin' ? 'other' : null,
  );
  return row!.id;
}

// the system starts the transfer of a cancelled order, in a transaction that says who it works for
const systemRefund = (whose: (db: DbSession) => Promise<unknown>) =>
  inRolledBackTx(async (db) => {
    const { orderId } = await orderOf(db);
    const returnId = await shopCancelOf(db, admin.id, orderId);
    await db.as(asSystem());
    await fromRequest(db);
    await whose(db);
    await db.rows('select cartlify.begin_return_refund($1::int, null, null) as started', returnId);
    return stepOf(await stepsIn(db, returnId), 'return.refund');
  });

describe('who a line names', () => {
  it.each([
    ['the account', 'account', asBuyer],
    ['the public form', 'form_code', asSystem],
  ])('names the buyer in a statement from %s, with the address', async (_from, source, actor) => {
    const steps = await inRolledBackTx(async (db) => {
      const { orderId, itemId } = await orderOf(db);
      await db.as(actor());
      if (source === 'form_code') await worksFor(db, buyer.id, true);
      await fromRequest(db);
      return stepsIn(db, await statement(db, orderId, itemId, source));
    });

    expect(steps.length).toBeGreaterThan(1);
    for (const step of steps) {
      expect(step).toMatchObject({
        actorId: buyer.id,
        actorRole: 'USER',
        ip: '10.9.8.7',
        userAgent: 'jest-buyer',
      });
    }
  });

  it.each([
    ['an admin', asAdmin, () => admin.id, 'ADMIN'],
    ['root', asRoot, () => root.id, 'ROOT'],
  ])('names %s, without an address: the admin log has it', async (_who, actor, id, role) => {
    const steps = await inRolledBackTx(async (db) => {
      const { orderId, itemId } = await orderOf(db);
      await db.as(actor());
      await fromRequest(db);
      // a signed-in actor is the author, whoever the transaction says it works for
      await worksFor(db, buyer.id, true);
      return stepsIn(db, await statement(db, orderId, itemId, 'admin'));
    });

    expect(stepOf(steps, 'return.create')).toMatchObject({
      actorId: id(),
      actorRole: role,
      ip: null,
      userAgent: null,
    });
  });

  it.each([
    ['the admin it works for, with the role of the account', () => admin.id, false, 'ADMIN'],
    ['root it works for', () => root.id, false, 'ROOT'],
    ['the buyer of the statement', () => buyer.id, true, 'USER'],
    ['an admin who is the buyer of the order, as the buyer', () => admin.id, true, 'USER'],
  ])('names %s in a step of the system', async (_who, id, buyerOfIt, role) => {
    const step = await systemRefund((db) => worksFor(db, id(), buyerOfIt));

    expect(step).toMatchObject({
      actorId: id(),
      actorRole: role,
      ip: role === 'USER' ? '10.9.8.7' : null,
      userAgent: role === 'USER' ? 'jest-buyer' : null,
    });
  });

  it.each([
    ['works for nobody', ''],
    ['works for an account that is not there', '2147483646'],
    ['says a number no id can be', '99999999999999999999'],
    ['says no id', 'root'],
  ])('names nobody when the system %s', async (_case, value) => {
    const step = await systemRefund((db) => worksFor(db, value));

    expect(step).toMatchObject({ actorId: null, actorRole: null, ip: null, userAgent: null });
  });

  it('forgets who the system worked for with the next context, and gives no right with it', async () => {
    const { refused, left } = await inRolledBackTx(async (db) => {
      const { orderId, itemId } = await orderOf(db);
      await db.as(asSystem());
      const returnId = await statement(db, orderId, itemId, 'form_manual');
      await worksFor(db, root.id);
      const refused = await db.attempt(
        `select cartlify.close_return_without_refund($1::int, null, 'goods_not_returned', 'x') as done`,
        returnId,
      );
      await db.as(asSystem());
      const [left] = await db.rows(
        `select current_setting('cartlify.works_for', true) as who,
                current_setting('cartlify.works_for_buyer', true) as buyer`,
      );
      return { refused, left };
    });

    expect(refused).toMatchObject({ ok: false, message: 'RETURN_FORBIDDEN' });
    expect(left).toEqual({ who: '', buyer: '' });
  });
});

describe('the lines of the transaction', () => {
  // the app names them in the line of the action (returnLogIds), then empties the list
  it('keeps the id, the statement and the event of each line written, in their order', async () => {
    const { steps, kept } = await inRolledBackTx(async (db) => {
      const { orderId } = await orderOf(db);
      const returnId = await shopCancelOf(db, admin.id, orderId);
      const [row] = await db.rows<{ kept: string }>(
        `select current_setting('cartlify.return_steps', true) as kept`,
      );
      return { steps: await stepsIn(db, returnId), kept: JSON.parse(row!.kept) as unknown };
    });

    expect(steps.length).toBeGreaterThan(1);
    expect(kept).toEqual(steps.map(({ id, returnId, event }) => ({ id, returnId, event })));
  });

  it('goes with the step when the step is undone', async () => {
    const { before, after } = await inRolledBackTx(async (db) => {
      const { orderId } = await orderOf(db);
      const returnId = await shopCancelOf(db, admin.id, orderId);
      const before = await stepsIn(db, returnId);
      // the step, then a failure after it in the same transaction
      await db.attempt(
        `select cartlify.begin_return_refund($1::int, null, null) as started, 1 / (length($2) - 1) as fails`,
        returnId,
        'x',
      );
      return { before, after: await stepsIn(db, returnId) };
    });

    expect(after).toEqual(before);
  });
});

describe('the rights on the journal', () => {
  it.each([
    ['a buyer', asBuyer],
    ['an admin', asAdmin],
    ['root', asRoot],
    ['the system', asSystem],
  ])('lets %s neither write, change, remove nor call the writer', async (_who, actor) => {
    const outcomes = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return [
        await db.attempt(
          `insert into cartlify.return_log ("returnId", event, meta)
           values ($1, 'return.accept', '[]'::jsonb)`,
          committed,
        ),
        await db.attempt(
          `select cartlify.log_return_step($1::int, 'return.accept', '[]'::jsonb) as id`,
          committed,
        ),
        await db.attempt(
          `update cartlify.return_log set ip = null where "returnId" = $1 returning id`,
          committed,
        ),
        await db.attempt(
          `delete from cartlify.return_log where "returnId" = $1 returning id`,
          committed,
        ),
      ];
    });

    expect(outcomes.slice(0, 2)).toMatchObject([{ code: '42501' }, { code: '42501' }]);
    for (const outcome of outcomes.slice(2)) {
      expect(outcome.ok ? outcome.rows : []).toEqual([]);
    }
  });

  it('is read by admins and root, not by a buyer nor by hand without an actor', async () => {
    const READ = 'select id from cartlify.return_log where "returnId" = $1';
    const seen = await inRolledBackTx(async (db) => {
      const result = [];
      for (const actor of [asBuyer(), asAdmin(), asRoot()]) {
        await db.as(actor);
        result.push((await db.rows(READ, committed)).length > 0);
      }
      return result;
    });
    const byHand = await inReadonlyTx((db) => db.attempt(READ, committed));

    expect(seen).toEqual([false, true, true]);
    expect(byHand.ok ? byHand.rows : []).toEqual([]);
  });

  // the functions write as the owner: the policy holds it to the context
  it.each([
    ['an admin in the name of root', asAdmin, () => [root.id, 'ROOT']],
    ['an admin in the name of the system', asAdmin, () => [null, null]],
    ['a buyer in the name of an admin', asBuyer, () => [admin.id, 'ADMIN']],
    ['a buyer with the role of an admin', asBuyer, () => [buyer.id, 'ADMIN']],
  ])('refuses even the owner a line by %s', async (_case, actor, author) => {
    const outcome = await inOwnerTx(async (db) => {
      await db.as(actor());
      const [actorId, actorRole] = author();
      return db.attempt(
        `insert into cartlify.return_log ("returnId", "actorId", "actorRole", event, meta)
         values ($1, $2::int, $3::cartlify."Role", 'return.accept', '[]'::jsonb)`,
        committed,
        actorId,
        actorRole,
      );
    });

    expect(outcome).toMatchObject({ ok: false, code: '42501' });
  });

  it('refuses the owner every change but the emptying of the address and of the words', async () => {
    const outcomes = await inOwnerTx(async (db) => {
      await db.as(asSystem());
      const change = (set: string) =>
        db.attempt(
          `update cartlify.return_log set ${set} where "returnId" = $1 returning id`,
          committed,
        );
      return [
        await change(`event = 'return.close'`),
        await change(`"actorId" = null, "actorRole" = null`),
        await change(`meta = '[]'::jsonb`),
        await change(`ip = '10.0.0.1'`),
        await change(`ip = null, "userAgent" = null`),
        await change(`meta = cartlify.audit_meta_anonymized(meta)`),
      ];
    });

    expect(outcomes.map((one) => (one.ok ? 'changed' : one.message))).toEqual([
      'RETURN_LOG_APPEND_ONLY',
      'RETURN_LOG_APPEND_ONLY',
      'RETURN_LOG_APPEND_ONLY',
      'RETURN_LOG_APPEND_ONLY',
      'changed',
      'changed',
    ]);
  });
});

describe('the checks of the table', () => {
  const insert = (db: OwnerSession, columns: string, values: string) =>
    db.attempt(`insert into cartlify.return_log (${columns}) values (${values})`);

  it.each([
    [
      'an actor without a role',
      '"actorId", event, meta',
      () => `${admin.id}, 'return.accept', '[]'`,
      'return_log_actor_chk',
    ],
    [
      'an address of an admin',
      '"actorId", "actorRole", ip, event, meta',
      () => `${admin.id}, 'ADMIN', '::1', 'return.accept', '[]'`,
      'return_log_address_chk',
    ],
    [
      'a browser of nobody',
      '"userAgent", event, meta',
      () => `'jest', 'return.accept', '[]'`,
      'return_log_address_chk',
    ],
    [
      'changes that are no list',
      'event, meta',
      () => `'return.accept', '{}'`,
      'return_log_meta_chk',
    ],
    ['an event of another form', 'event, meta', () => `'accept', '[]'`, 'return_log_event_chk'],
  ])('refuse %s', async (_case, columns, values, constraint) => {
    const outcome = await inSuperuserTx((db) =>
      insert(db, `"returnId", ${columns}`, `${committed}, ${values()}`),
    );

    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining(constraint) });
  });

  it('are met by the code of the writer for changes that are no list', async () => {
    const outcome = await inOwnerTx(async (db) => {
      await db.as(asSystem());
      return db.attempt(
        `select cartlify.log_return_step($1::int, 'return.accept', '{}'::jsonb)`,
        committed,
      );
    });

    expect(outcome).toMatchObject({ ok: false, message: 'RETURN_LOG_CHANGES_NOT_ARRAY' });
  });
});

describe('cartlify.cleanup_return_log', () => {
  it('removes the lines older than the term only, the statement stays', async () => {
    const { left, statements } = await inSuperuserTx(async (db) => {
      await db.rows('delete from cartlify.return_log where "returnId" = $1', committed);
      await db.rows(
        `insert into cartlify.return_log ("returnId", event, meta, "createdAt") values
           ($1, 'return.accept', '[]', (now() at time zone 'UTC') - interval '10 days'),
           ($1, 'return.finish', '[]', (now() at time zone 'UTC') - interval '2 days')`,
        committed,
      );
      await db.as(asSystem());
      await db.rows('select cartlify.cleanup_return_log(5) as removed');
      return {
        left: await db.rows(
          'select event from cartlify.return_log where "returnId" = $1',
          committed,
        ),
        statements: await db.rows('select id from cartlify.returns where id = $1', committed),
      };
    });

    expect(left).toEqual([{ event: 'return.finish' }]);
    expect(statements).toHaveLength(1);
  });
});
