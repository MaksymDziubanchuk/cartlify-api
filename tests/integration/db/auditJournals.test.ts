import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { changedRows } from '../../helpers/dbOrders.js';
import { inOwnerTx, inSuperuserTx } from '../../helpers/ownerDb.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';

// The journals of the audit: the account log is written only by its functions (the account itself,
// a guest in the steps of a login, the system), the system log only by the system, the access log
// only by the functions of a signed-in admin or root, and each line only grows the way its guard
// lets it. The terms of the journals remove lines only through their functions, for the system

let user: TestUser;
let other: TestUser;
let admin: TestUser;
let root: TestUser;

beforeAll(async () => {
  user = await createUser();
  other = await createUser();
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
});

afterAll(async () => {
  try {
    await closeSessions([user.id, other.id, admin.id, root.id]);
  } finally {
    await prisma.$disconnect();
  }
});

const asUser = (): Actor => ({ role: 'USER', userId: user.id });
const asAdmin = (): Actor => ({ role: 'ADMIN', userId: admin.id });
const asRoot = (): Actor => ({ role: 'ROOT', userId: root.id });
const asSystem = (): Actor => ({ role: 'ADMIN' });
const asGuest = (): Actor => ({ role: 'GUEST', guestId: randomUUID() });

const accountEvent = (db: DbSession, userId: number, event: string, meta: unknown = null) =>
  db.attempt(
    'select 1 as done from cartlify.log_account_event($1::int, $2, $3::jsonb, $4, $5)',
    userId,
    event,
    meta === null ? null : JSON.stringify(meta),
    '10.0.0.1',
    'jest',
  );

const linesOf = async (db: DbSession, userId: number) => {
  await db.as(asSystem());
  return db.rows<{ event: string; email: string; role: string; ipAddress: string | null }>(
    'select event, email, role, "ipAddress" from cartlify.account_log where "userId" = $1 order by id',
    userId,
  );
};

describe('cartlify.log_account_event', () => {
  it.each([
    ['the account itself', asUser],
    ['a guest (a step of a login)', asGuest],
    ['the system', asSystem],
  ])('lets %s write a line with the email and the role the account has', async (_who, actor) => {
    const { outcome, lines } = await inRolledBackTx(async (db) => {
      await db.as(actor());
      const outcome = await accountEvent(db, user.id, 'auth.logout');
      return { outcome, lines: await linesOf(db, user.id) };
    });

    expect(outcome.ok).toBe(true);
    expect(lines.at(-1)).toEqual({
      event: 'auth.logout',
      email: user.email,
      role: 'USER',
      ipAddress: '10.0.0.1',
    });
  });

  it.each([
    ['another account', (): Actor => ({ role: 'USER', userId: other.id })],
    ['a signed-in admin', asAdmin],
    ['root', asRoot],
  ])('refuses %s writing the line of an account', async (_who, actor) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return accountEvent(db, user.id, 'auth.logout');
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('ACCOUNT_LOG_FORBIDDEN'),
    });
  });

  it('refuses changes that are no list', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser());
      return accountEvent(db, user.id, 'two_factor.enable', { field: 'twoFactor' });
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('ACCOUNT_LOG_META_NOT_ARRAY'),
    });
  });

  it('lets no role of the app write a line by a plain insert', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser());
      return db.attempt(
        `insert into cartlify.account_log ("userId", email, role, event) values ($1, $2, 'USER', 'login.password') returning id`,
        user.id,
        user.email,
      );
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('sets the last login of the account with a login, not with a failed one', async () => {
    const seen = await inRolledBackTx(async (db) => {
      const lastLogin = async () => {
        await db.as(asSystem());
        const [row] = await db.rows<{ lastLoginAt: Date | null }>(
          'select "lastLoginAt" from cartlify.users where id = $1',
          other.id,
        );
        return row!.lastLoginAt;
      };
      await db.as(asGuest());
      await accountEvent(db, other.id, 'login.failed_password');
      const afterFailed = await lastLogin();
      await db.as(asGuest());
      await accountEvent(db, other.id, 'login.password');
      return { afterFailed, afterLogin: await lastLogin() };
    });

    expect(seen.afterFailed).toBeNull();
    expect(seen.afterLogin).toBeInstanceOf(Date);
  });
});

describe('cartlify.log_failed_login_unknown', () => {
  const unknownLines = async (db: DbSession) => {
    await db.as(asSystem());
    return db.rows<{ count: number; email: string | null; ipAddress: string | null }>(
      `select count, email, "ipAddress" from cartlify.account_log
       where event = 'login.failed_unknown' and "userId" is null
         and date_trunc('hour', "createdAt") = date_trunc('hour', now() at time zone 'UTC')`,
    );
  };

  // the first count locks the line of the hour: the failed logins of other files wait for the end of
  // this transaction, so the next two are the only ones between the two reads
  it('counts the failed logins of an hour on one line without the email or the address', async () => {
    const { first, after } = await inRolledBackTx(async (db) => {
      const count = async () => {
        await db.as(asGuest());
        await db.rows('select 1 as done from cartlify.log_failed_login_unknown()');
      };
      await count();
      const first = (await unknownLines(db))[0]!.count;
      await count();
      await count();
      return { first, after: await unknownLines(db) };
    });

    expect(after).toEqual([{ count: first + 2, email: null, ipAddress: null }]);
  });

  it.each([
    ['a user', asUser],
    ['a signed-in admin', asAdmin],
  ])('refuses %s', async (_who, actor) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return db.attempt('select 1 as done from cartlify.log_failed_login_unknown()');
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('ACCOUNT_LOG_FORBIDDEN'),
    });
  });

  it('lets even the owner change no more than the count of the line of this hour', async () => {
    const outcome = await inOwnerTx(async (db) => {
      await db.as(asSystem());
      await db.rows('select cartlify.log_failed_login_unknown()');
      return db.attempt(
        `update cartlify.account_log set "ipAddress" = '10.0.0.9'
         where event = 'login.failed_unknown' and "userId" is null returning id`,
      );
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('ACCOUNT_LOG_UPDATE_FORBIDDEN'),
    });
  });
});

describe('the system log', () => {
  const systemAction = (db: DbSession, outcome = 'done', code: string | null = null) =>
    db.attempt(
      `select 1 as done from cartlify.log_system_action(
         'worker.order_timeout', 'order', $1::int, 'ORDER_STATUS_CHANGE', 'order.reservation_expired',
         '[]'::jsonb, $2::cartlify."SystemOutcome", $3)`,
      user.id,
      outcome,
      code,
    );

  it('takes a line of the system and shows it to an admin, not to a user', async () => {
    const seen = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      const written = await systemAction(db);
      const read = async (actor: Actor) => {
        await db.as(actor);
        return db.rows(
          `select id from cartlify.system_log where source = 'worker.order_timeout' and "entityId" = $1`,
          user.id,
        );
      };
      return { written, admin: await read(asAdmin()), user: await read(asUser()) };
    });

    expect(seen.written.ok).toBe(true);
    expect(seen.admin).toHaveLength(1);
    expect(seen.user).toHaveLength(0);
  });

  it.each([
    ['a signed-in admin', asAdmin],
    ['root', asRoot],
    ['a user', asUser],
  ])('takes no line from %s', async (_who, actor) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return systemAction(db);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('keeps a failed action with its code and refuses one done with a code', async () => {
    const outcomes = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      return [
        await systemAction(db, 'failed', 'PROVIDER_DOWN'),
        await systemAction(db, 'done', 'X'),
      ];
    });

    expect(outcomes.map((one) => one.ok)).toEqual([true, false]);
  });

  it('refuses a refused request through the line of an action', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      return systemAction(db, 'rejected', 'SIGNATURE_INVALID');
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('SYSTEM_LOG_OUTCOME_INVALID'),
    });
  });

  it('counts the refused requests of an hour on one line', async () => {
    const source = `test.rejected_${Date.now()}`.slice(0, 40);
    const lines = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      for (let i = 0; i < 3; i++) {
        await db.rows(
          `select 1 as done from cartlify.log_system_rejection($1, 'other', 'webhook.signature', 'SIGNATURE_INVALID')`,
          source,
        );
      }
      return db.rows<{ count: number; outcome: string }>(
        'select count, outcome from cartlify.system_log where source = $1',
        source,
      );
    });

    expect(lines).toEqual([{ count: 3, outcome: 'rejected' }]);
  });

  it.each([
    ['root', asRoot],
    ['the system', asSystem],
  ])('lets %s change or delete no line', async (_who, actor) => {
    const outcomes = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      await systemAction(db);
      await db.as(actor());
      return [
        await db.attempt(
          `update cartlify.system_log set event = 'order.other' where "entityId" = $1 returning id`,
          user.id,
        ),
        await db.attempt(
          'delete from cartlify.system_log where "entityId" = $1 returning id',
          user.id,
        ),
      ];
    });

    expect(outcomes.map(changedRows)).toEqual([false, false]);
  });
});

describe('the access log', () => {
  const card = (db: DbSession, place: string, itemId: number | null) =>
    db.attempt(
      'select 1 as done from cartlify.log_person_access_card($1::int, $2, $3::int)',
      user.id,
      place,
      itemId,
    );
  const list = (db: DbSession, ids: number[], search: string | null = null) =>
    db.attempt(
      `select 1 as done from cartlify.log_person_access_list('users', '{"role":"USER"}'::jsonb, $1, 'key-1', $2::int[])`,
      search,
      ids,
    );
  const linesOfActor = async (db: DbSession) => {
    await db.as(asRoot());
    return db.rows<{
      kind: string;
      personId: number | null;
      items: { place: string; id: number | null }[];
      personIds: number[];
      search: string | null;
    }>(
      'select kind, "personId", items, "personIds", search from cartlify.person_access_log where "actorId" = $1 order by id',
      admin.id,
    );
  };

  it('keeps one line a day for an admin and a person, each thing seen once', async () => {
    const lines = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      await card(db, 'profile', null);
      await card(db, 'order', 7);
      await card(db, 'order', 7);
      await card(db, 'profile', null);
      return linesOfActor(db);
    });

    const cards = lines.filter((line) => line.personId === user.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: 'card', personId: user.id });
    expect(cards[0]!.items.map((one) => [one.place, one.id])).toEqual([
      ['profile', null],
      ['order', 7],
    ]);
  });

  it('keeps one line a day for a list and its filter, the people of each page once', async () => {
    const lines = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      await list(db, [user.id, other.id]);
      await list(db, [other.id, root.id, root.id]);
      return linesOfActor(db);
    });

    expect(lines.filter((line) => line.kind === 'list')).toEqual([
      expect.objectContaining({ kind: 'list', personIds: [user.id, other.id, root.id] }),
    ]);
  });

  it.each([
    ['a user', asUser],
    ['the system', asSystem],
    ['a guest', asGuest],
  ])('takes no line from %s', async (_who, actor) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return card(db, 'profile', null);
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('PERSON_ACCESS_LOG_FORBIDDEN'),
    });
  });

  it('shows the lines to root only', async () => {
    const seen = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      await card(db, 'profile', null);
      const read = async (actor: Actor) => {
        await db.as(actor);
        return db.rows('select id from cartlify.person_access_log where "actorId" = $1', admin.id);
      };
      return {
        admin: await read(asAdmin()),
        system: await read(asSystem()),
        root: await read(asRoot()),
      };
    });

    expect([seen.admin.length, seen.system.length, seen.root.length]).toEqual([0, 0, 1]);
  });

  it('lets even the owner take nothing away from a line, nor change one of an earlier day', async () => {
    const outcomes = await inOwnerTx(async (db) => {
      await db.as(asAdmin());
      await db.rows(
        'select cartlify.log_person_access_card($1::int, $2, $3::int)',
        user.id,
        'order',
        1,
      );
      await db.rows(
        'select cartlify.log_person_access_card($1::int, $2, $3::int)',
        user.id,
        'order',
        2,
      );
      const shrink = await db.attempt(
        `update cartlify.person_access_log set items = items - 0 where "actorId" = $1 returning id`,
        admin.id,
      );
      const moved = await db.attempt(
        `update cartlify.person_access_log set day = day - 1 where "actorId" = $1 returning id`,
        admin.id,
      );
      return [shrink, moved];
    });

    expect(outcomes).toEqual([
      expect.objectContaining({
        ok: false,
        message: expect.stringContaining('PERSON_ACCESS_LOG_APPEND_ONLY'),
      }),
      expect.objectContaining({
        ok: false,
        message: expect.stringContaining('PERSON_ACCESS_LOG_APPEND_ONLY'),
      }),
    ]);
  });

  it('lets a line of an earlier day grow no more', async () => {
    const outcome = await (async () => {
      // a line of yesterday, the way the function wrote it then
      await inOwnerTx(
        (owner) =>
          owner.rows(
            `insert into cartlify.person_access_log ("actorId", "actorRole", kind, day, "personId", items)
             values ($1, 'ADMIN', 'card', (now() at time zone 'UTC')::date - 1, $2, '[]'::jsonb)`,
            admin.id,
            other.id,
          ),
        { commit: true },
      );
      return inOwnerTx(async (owner) =>
        owner.attempt(
          `update cartlify.person_access_log set items = items || '[{"place":"profile"}]'::jsonb
           where "actorId" = $1 and "personId" = $2 returning id`,
          admin.id,
          other.id,
        ),
      );
    })();

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('PERSON_ACCESS_LOG_APPEND_ONLY'),
    });
  });

  it('empties the text searched when an account it found is deleted, and keeps the people', async () => {
    const lines = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      await list(db, [other.id], 'someone@shop.example.com');
      await db.as(asRoot());
      await db.rows(
        `update cartlify.users set "deletedAt" = now(), email = $2 where id = $1 returning id`,
        other.id,
        `deleted+${other.id}@shop.example.com`,
      );
      await db.rows('select cartlify.anonymize_person_access_search($1::int) as changed', other.id);
      return linesOfActor(db);
    });

    expect(lines.filter((line) => line.kind === 'list')).toEqual([
      expect.objectContaining({ personIds: [other.id], search: null }),
    ]);
  });
});

// the data of a deleted account in the admin log goes with the account: its avatar and what root
// changed of it, the words of its reviews taken down, the notes of the staff on its chats; who did
// what, when and to which thing stays
describe('cartlify.anonymize_admin_audit_person', () => {
  const line = (
    db: Pick<DbSession, 'rows'>,
    entityType: string,
    entityId: number | null,
    changes: unknown[],
  ) =>
    db.rows<{ done: number }>(
      `select 1 as done from cartlify.log_admin_action($1::int, 'ADMIN'::cartlify."Role", $2::cartlify."AuditEntityType", $3::int, 'OTHER'::cartlify."AuditAction", 'other.audit_test', $4::jsonb)`,
      admin.id,
      entityType,
      entityId,
      JSON.stringify(changes),
    );

  const metaOf = async (db: DbSession, entityType: string) => {
    await db.as(asSystem());
    return (
      await db.rows<{ meta: unknown }>(
        `select meta from cartlify.admin_audit_log where event = 'other.audit_test' and "entityType" = $1::cartlify."AuditEntityType" and "actorId" = $2 order by id`,
        entityType,
        admin.id,
      )
    ).map((row) => row.meta);
  };

  const deleteOther = async (db: DbSession) => {
    await db.as(asRoot());
    await db.rows(
      `update cartlify.users set "deletedAt" = now(), email = $2 where id = $1 returning id`,
      other.id,
      `deleted+${other.id}@shop.example.com`,
    );
  };

  it('takes the avatar, the words of a review and the note on a chat of the account, the rest stays', async () => {
    const lines = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      await line(db, 'user', other.id, [
        { field: 'avatar', old: 'cartlify/avatars/a1', new: null },
      ]);
      await line(db, 'review', 4242, [
        { field: 'userId', old: other.id, new: null },
        { field: 'rating', old: 2, new: null },
        { field: 'comment', old: 'Call me on +380501234567', new: null },
      ]);
      await line(db, 'chat', null, [
        { field: 'customerId', old: null, new: other.id },
        { field: 'outcome', old: null, new: 'spam' },
        { field: 'note', old: null, new: 'Kept writing about a stranger' },
      ]);
      // a line of another account stays as it is
      await line(db, 'user', user.id, [{ field: 'avatar', old: 'cartlify/avatars/u1', new: null }]);
      await deleteOther(db);
      await db.rows('select cartlify.anonymize_admin_audit_person($1::int) as changed', other.id);
      return {
        user: await metaOf(db, 'user'),
        review: await metaOf(db, 'review'),
        chat: await metaOf(db, 'chat'),
      };
    });

    expect(lines.user).toEqual([
      [{ field: 'avatar', old: 'anonymized', new: null }],
      [{ field: 'avatar', old: 'cartlify/avatars/u1', new: null }],
    ]);
    expect(lines.review).toEqual([
      [
        { field: 'userId', old: other.id, new: null },
        { field: 'rating', old: 2, new: null },
        { field: 'comment', old: 'anonymized', new: null },
      ],
    ]);
    expect(lines.chat).toEqual([
      [
        { field: 'customerId', old: null, new: other.id },
        { field: 'outcome', old: null, new: 'spam' },
        { field: 'note', old: null, new: 'anonymized' },
      ],
    ]);
  });

  it.each([
    ['an admin', asAdmin, 'ADMIN_AUDIT_ANONYMIZE_FORBIDDEN'],
    ['root, for an account that is not deleted', asRoot, 'USER_NOT_DELETED'],
  ])('refuses %s', async (_who, actor, code) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return db.attempt(
        'select cartlify.anonymize_admin_audit_person($1::int) as changed',
        user.id,
      );
    });

    expect(outcome).toMatchObject({ ok: false, message: code });
  });

  it('lets even the owner change the changes of a line no other way', async () => {
    const outcome = await inOwnerTx(async (db) => {
      await db.as(asAdmin());
      await line(db, 'user', other.id, [{ field: 'role', old: 'USER', new: 'ADMIN' }]);
      return db.attempt(
        `update cartlify.admin_audit_log set meta = '[]'::jsonb
         where event = 'other.audit_test' and "actorId" = $1 returning id`,
        admin.id,
      );
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('ADMIN_AUDIT_LOG_APPEND_ONLY'),
    });
  });
});

describe('the terms of the journals', () => {
  const CLEANUPS = [
    'cleanup_admin_audit_log',
    'cleanup_account_log',
    'cleanup_system_log',
    'cleanup_person_access_log',
    'cleanup_price_change_log',
    'cleanup_return_log',
  ];

  it.each(CLEANUPS)('cartlify.%s runs for the system only', async (fn) => {
    const outcomes = await inRolledBackTx(async (db) => {
      const result = [];
      for (const actor of [asRoot(), asAdmin(), asUser()]) {
        await db.as(actor);
        result.push(await db.attempt(`select cartlify.${fn}(365) as removed`));
      }
      await db.as(asSystem());
      result.push(await db.attempt(`select cartlify.${fn}(0) as removed`));
      return result;
    });

    expect(outcomes.map((one) => (one.ok ? 'ok' : one.message))).toEqual([
      expect.stringContaining('JOURNAL_CLEANUP_FORBIDDEN'),
      expect.stringContaining('JOURNAL_CLEANUP_FORBIDDEN'),
      expect.stringContaining('JOURNAL_CLEANUP_FORBIDDEN'),
      expect.stringContaining('JOURNAL_KEEP_DAYS_INVALID'),
    ]);
  });

  it('removes the lines older than the term and keeps the newer ones', async () => {
    const left = await inRolledBackTx(async (db) => {
      await inOwnerTx(
        (owner) =>
          owner.rows(
            `insert into cartlify.account_log ("userId", email, role, event, "createdAt")
             values ($1, $2, 'USER', 'auth.logout', (now() at time zone 'UTC') - interval '10 days'),
                    ($1, $2, 'USER', 'session.close', (now() at time zone 'UTC') - interval '2 days')`,
            other.id,
            other.email,
          ),
        { commit: true },
      );
      await db.as(asSystem());
      await db.rows('select cartlify.cleanup_account_log(5) as removed');
      return db.rows<{ event: string }>(
        `select event from cartlify.account_log where "userId" = $1 and event in ('auth.logout', 'session.close')`,
        other.id,
      );
    });

    expect(left).toEqual([{ event: 'session.close' }]);
  });
});

// the term of the log of prices keeps what the lowest price of the 30 days before a sale (Omnibus)
// is read from (lowestPriorPrice, productSaleSteps.helper.ts): for each variant the lines of the
// last 30 days, and every line from the one a day of them may start from (the last change before
// them, the start of a sale written before them that still lasted) on, whatever the term
describe('cartlify.cleanup_price_change_log', () => {
  // a line of the log of prices: days ago, the price before and after, its event, and the end of the
  // sale it starts in days from now
  type PriceLine = { daysAgo: number; from: number; to: number; event: string; endsIn?: number };

  // the prices the lines older than a day of each variant end at, oldest first, once the term ran
  // as the system; everything rolls back
  const pricesLeftAfter = (keepDays: number, variants: Array<[TestProduct, PriceLine[]]>) =>
    inSuperuserTx(async (db) => {
      for (const [product, lines] of variants) {
        for (const line of lines) {
          await db.rows(
            `insert into cartlify.product_price_change_logs
               ("productId", "variantId", "actorId", "oldPrice", "newPrice", mode, value, "endsAt",
                event, "createdAt")
             values ($1, $2, $3, $4::numeric, $5::numeric, 'fixed', $5::numeric - $4::numeric,
                     (now() at time zone 'UTC') + make_interval(days => $6::int), $7,
                     (now() at time zone 'UTC') - make_interval(days => $8::int))`,
            product.id,
            product.variantId,
            admin.id,
            line.from,
            line.to,
            line.endsIn ?? null,
            line.event,
            line.daysAgo,
          );
        }
      }
      await db.as(asSystem());
      await db.rows('select cartlify.cleanup_price_change_log($1::int) as removed', keepDays);
      const left: number[][] = [];
      for (const [product] of variants) {
        const rows = await db.rows<{ price: number }>(
          `select "newPrice"::float8 as price from cartlify.product_price_change_logs
           where "variantId" = $1 and "createdAt" < (now() at time zone 'UTC') - interval '1 day'
           order by "createdAt", id`,
          product.variantId,
        );
        left.push(rows.map((row) => row.price));
      }
      return left;
    });

  it('keeps the lines the lowest price of the 30 days needs, whatever the term', async () => {
    const changed = await createProduct({ price: 90 });
    const onSale = await createProduct({ price: 105 });
    const recent = await createProduct({ price: 90 });

    const left = await pricesLeftAfter(7, [
      // a sale that ended before the 30 days, then two changes: the one before them tells the price
      // they began with
      [
        changed,
        [
          { daysAgo: 60, from: 100, to: 80, event: 'price.sale_start', endsIn: -45 },
          { daysAgo: 45, from: 80, to: 100, event: 'price.sale_end' },
          { daysAgo: 35, from: 100, to: 120, event: 'price.set' },
          { daysAgo: 10, from: 120, to: 90, event: 'price.set' },
        ],
      ],
      // a sale that began before the 30 days and still lasts: its start tells the price they began
      // with, though the price changed after it
      [
        onSale,
        [
          { daysAgo: 70, from: 110, to: 100, event: 'price.set' },
          { daysAgo: 50, from: 100, to: 60, event: 'price.sale_start', endsIn: 5 },
          { daysAgo: 40, from: 100, to: 105, event: 'price.set' },
        ],
      ],
      // only lines of the 30 days, all older than the term
      [
        recent,
        [
          { daysAgo: 20, from: 100, to: 80, event: 'price.set' },
          { daysAgo: 10, from: 80, to: 90, event: 'price.set' },
        ],
      ],
    ]);

    expect(left).toEqual([
      [120, 90],
      [60, 105],
      [80, 90],
    ]);
  });
});
