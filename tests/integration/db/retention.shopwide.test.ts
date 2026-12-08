import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { answerOf } from '../../helpers/dbMoney.js';
import {
  cartOf,
  deliverIn,
  paidOrderOf,
  PICKUP,
  shipIn,
  waitingOrderOf,
  type DeliveryData,
  type Items,
} from '../../helpers/dbOrders.js';
import {
  closeSessions,
  createProduct,
  createUser,
  removeProducts,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';
import { stepsIn } from '../../helpers/returnLog.js';
import { cancelAndRefundIn, publishContractIn, refundReturnIn } from '../../helpers/returns.js';
import { invoicedOrderOf, invoiceShopOf, receiptMomentOf } from '../../helpers/dbTaxDocuments.js';
import { asDbSession, inSuperuserTx } from '../../helpers/ownerDb.js';

// how long the shop keeps what it needs no longer: the address and the browser of old logins, the
// favorites and chats of guests who stopped coming, the chats of accounts deleted long ago, the
// address and the browser of closed statements of return, their personal data, the recipient of
// the orders of deleted accounts, the copy of the buyer in the tax documents, and what the
// newsletters leave (the requests that were not
// confirmed, the proof of the consent of an ended subscription, the mails of a campaign; their
// cases are in newsletterRetention.shopwide.test.ts). The days are in the privacy policy of the shop, one
// column for each kind; a function takes none. A row is kept for the shorter of the term of the version in force when
// the data was collected and the term of the version in force now, and is cleaned a day before the
// term ends. Each function is the work of the system; the periodic tasks of Railway run them.
//
// Everything runs in transactions that roll back, so the version of the policy a test publishes is
// seen by that test only. A published version cannot be dated back, and the data a test makes is
// some days older than any version in the database, so only the version of the test counts for it
// (the data collected before the first version follows the newest one). A cleanup works on every
// row of the database, not only on the rows of the test: the counts say "at least", the rows of the
// test are checked one by one. *.shopwide: until a case rolls back, its cleanup holds the rows of
// every other file it went over, so the file runs alone.

let user: TestUser;
let admin: TestUser;
let root: TestUser;
// the buyer of the statements of return and the owner of the guests' favorites
let buyer: TestUser;
// the accounts that get deleted in a test (the deletion rolls back with the test), and one that lives
let leaver: TestUser;
let leaver2: TestUser;
let living: TestUser;
let product: TestProduct;
// the three items of the order a statement of return is made of
let parts: TestProduct[];

beforeAll(async () => {
  user = await createUser();
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  buyer = await createUser({ name: 'Anna Koval' });
  leaver = await createUser();
  leaver2 = await createUser();
  living = await createUser();
  product = await createProduct({ price: 10, stock: 80 });
  parts = [
    await createProduct({ price: 10, stock: 10 }),
    await createProduct({ price: 10, stock: 10 }),
    await createProduct({ price: 10, stock: 10 }),
  ];
});

afterAll(async () => {
  try {
    await removeProducts([product, ...parts]);
    await closeSessions([user.id, admin.id, root.id, buyer.id, leaver.id, leaver2.id, living.id]);
  } finally {
    await prisma.$disconnect();
  }
});

// the system acts as an admin without an id
const asSystem = (): Actor => ({ role: 'ADMIN' });
const adminActor = (): Actor => ({ role: 'ADMIN', userId: admin.id });
const rootActor = (): Actor => ({ role: 'ROOT', userId: root.id });
const buyerActor = (): Actor => ({ role: 'USER', userId: buyer.id });

// a moment some days (and minutes) before the transaction, utc the way the columns keep it. A cleanup
// counts from the same moment, so a row at the edge of a term is put a minute to either side of it
const daysAgo = (days: number, minutes = 0) =>
  `((now() at time zone 'UTC') - make_interval(days => ${days}, mins => ${minutes}))`;

const NOW = `(now() at time zone 'UTC')`;

// the rows a transaction makes are dated by its start (now()), a version of the policy by the clock,
// and both columns keep milliseconds: a version published within the first millisecond of the
// transaction takes the date of its rows and counts as the version in force when they were made.
// A test with two versions waits past that millisecond before the first one
const pastFirstMillisecond = (db: DbSession) => db.rows('select 1 from pg_sleep(0.002)');

type Terms = {
  loginAddresses: number;
  guestData: number;
  deletedChats: number;
  returnAddresses: number;
  returnPersonal: number;
  recipient: number;
  newsletterConsent: number;
  newsletterRecipients: number;
  taxDocuments: number;
  unverifiedAccounts: number;
  blockedEmails: number;
};

const TERMS: Terms = {
  loginAddresses: 90,
  guestData: 90,
  deletedChats: 30,
  returnAddresses: 30,
  returnPersonal: 30,
  recipient: 30,
  newsletterConsent: 3650,
  newsletterRecipients: 365,
  taxDocuments: 3650,
  unverifiedAccounts: 30,
  blockedEmails: 1825,
};

// root publishes a version of the privacy policy with the terms given (the rest as in TERMS); the
// database dates it when it is written, later than the moment the transaction began
async function publishPolicy(db: DbSession, terms: Partial<Terms> = {}) {
  const t = { ...TERMS, ...terms };
  await db.as(rootActor());
  const [row] = await db.rows<{ id: number; version: number; createdAt: string }>(
    `insert into cartlify.legal_documents
       (kind, title, content, "publishedById", "retentionLoginAddressesDays",
        "retentionGuestDataDays", "retentionDeletedChatsDays", "retentionReturnAddressesDays",
        "retentionReturnPersonalDays", "retentionRecipientDays",
        "retentionNewsletterConsentDays", "retentionNewsletterRecipientsDays",
        "retentionTaxDocumentsDays", "retentionUnverifiedAccountsDays",
        "retentionBlockedEmailsDays")
     values ('privacy'::cartlify."LegalDocumentKind", jsonb_build_object('en', 'The privacy policy'::text),
             jsonb_build_object('en', 'The text of the privacy policy.'::text), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     returning id, version, "createdAt"::text as "createdAt"`,
    root.id,
    t.loginAddresses,
    t.guestData,
    t.deletedChats,
    t.returnAddresses,
    t.returnPersonal,
    t.recipient,
    t.newsletterConsent,
    t.newsletterRecipients,
    t.taxDocuments,
    t.unverifiedAccounts,
    t.blockedEmails,
  );
  return row!;
}

const call = (db: DbSession, fn: string) =>
  db.attempt<Record<string, unknown>>(`select * from cartlify.${fn}()`);

// the system runs a cleanup; the row it gives back
// a line of the admin log about an order, the way an admin writes one, and its changes later
const auditLineOf = async (db: DbSession, orderId: number, changes: unknown[]) => {
  await db.as(adminActor());
  await db.rows(
    `select 1 as done from cartlify.log_admin_action($1::int, 'ADMIN'::cartlify."Role", 'order'::cartlify."AuditEntityType", $2::int, 'OTHER'::cartlify."AuditAction", 'other.retention_test', $3::jsonb)`,
    admin.id,
    orderId,
    JSON.stringify(changes),
  );
};

const auditMetaOf = async (db: DbSession, orderId: number) => {
  await db.as(rootActor());
  return (
    await db.rows<{ meta: unknown }>(
      `select meta from cartlify.admin_audit_log where event = 'other.retention_test' and "entityId" = $1 order by id`,
      orderId,
    )
  ).map((row) => row.meta);
};

async function cleanup(db: DbSession, fn: string) {
  await db.as(asSystem());
  const outcome = await call(db, fn);
  if (!outcome.ok) throw new Error(`${fn} refused: ${outcome.message}`);
  return outcome.rows[0]!;
}

// a cleanup that gives a count: how many rows it cleaned
const cleaned = async (db: DbSession, fn: string) => Number((await cleanup(db, fn))[fn]);

// A statement is closed at the moment of the transaction, which the column keeps to the millisecond,
// rounded. A moment that rounds up is a hair after the moment the cleanup counts from (the
// microsecond of the same transaction), so the statement is not due even with a term of one day. The
// test starts again in a transaction whose moment rounds down; nothing is done in the one it leaves
async function inRoundedTx<T>(fn: (db: DbSession) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const done = await inRolledBackTx(async (db) => {
      const [row] = await db.rows<{ rounds: boolean }>(
        `select ${NOW}::timestamp(3) <= ${NOW} as rounds`,
      );
      return row!.rounds ? { result: await fn(db) } : null;
    });
    if (done) return done.result;
  }
  throw new Error('no transaction began at a moment that rounds down');
}

describe.each([
  ['cleanup_account_log_addresses'],
  ['cleanup_guest_data'],
  ['cleanup_deleted_accounts_chats'],
  ['cleanup_return_addresses'],
  ['cleanup_return_personal'],
  ['cleanup_deleted_accounts_recipients'],
  ['cleanup_tax_document_buyers'],
  ['cleanup_newsletter_pending'],
  ['cleanup_newsletter_consent'],
  ['cleanup_newsletter_recipients'],
])('cartlify.%s', (fn) => {
  it.each([
    ['a signed-in admin', () => adminActor()],
    ['root', () => rootActor()],
    ['a user', () => ({ role: 'USER', userId: user.id }) as Actor],
    ['a guest', () => ({ role: 'GUEST', guestId: randomUUID() }) as Actor],
    ['nobody', () => null],
  ])('is the work of the system, %s gets a refusal', async (_who, actor) => {
    const outcome = await inRolledBackTx(async (db) => {
      await publishPolicy(db);
      await db.as(actor());
      return call(db, fn);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'RETENTION_CLEANUP_FORBIDDEN' });
  });

  it('is not left in the old form, with the days to keep as an argument', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      return db.attempt(`select * from cartlify.${fn}(30)`);
    });

    expect(outcome.ok).toBe(false);
  });
});

describe('cartlify.cleanup_account_log_addresses', () => {
  // only the functions of the database write the account log, with the time of now: a login of some
  // days ago is put in by the superuser of the test container, the rest of the test runs in the same
  // transaction (the clean-up is a function of the owner, its policies and guards apply as ever)
  const inLoginsTx = <T>(fn: (db: DbSession) => Promise<T>) =>
    inSuperuserTx((owner) => fn(asDbSession(owner)));

  // a login line of the user, the way a login writes it, some days ago
  const loginOf = async (db: DbSession, days: number, minutes = 0) => {
    const [row] = await db.rows<{ id: number }>(
      `insert into cartlify.account_log ("userId", email, role, "ipAddress", "userAgent", event, "createdAt")
       values ($1, $2, 'USER', '203.0.113.7', 'Test browser', 'login.password', ${daysAgo(days, minutes)})
       returning id`,
      user.id,
      user.email,
    );
    return row!.id;
  };

  type Line = {
    id: number;
    userId: number;
    email: string;
    role: string;
    event: string;
    ipAddress: string | null;
    userAgent: string | null;
    createdAt: string;
  };

  const linesOf = async (db: DbSession, ids: number[]) => {
    await db.as(rootActor());
    return db.rows<Line>(
      `select id, "userId", email, role::text as role, event::text as event, "ipAddress", "userAgent",
              "createdAt"::text as "createdAt"
       from cartlify.account_log where id = any($1::int[]) order by id`,
      ids,
    );
  };

  const addressesOf = async (db: DbSession, ids: number[]) =>
    (await linesOf(db, ids)).map((line) => [line.ipAddress, line.userAgent]);

  const EMPTY = [null, null];
  const KEPT = ['203.0.113.7', 'Test browser'];

  it('forgets the address and the browser of the logins older than the term, the rest stays', async () => {
    const { lines, before } = await inLoginsTx(async (db) => {
      await publishPolicy(db, { loginAddresses: 90 });
      const old = await loginOf(db, 100);
      const recent = await loginOf(db, 80);
      const before = await linesOf(db, [old, recent]);

      await cleanup(db, 'cleanup_account_log_addresses');
      return { lines: await linesOf(db, [old, recent]), before };
    });

    expect(before.map((line) => [line.ipAddress, line.userAgent])).toEqual([KEPT, KEPT]);
    expect(lines.map((line) => [line.ipAddress, line.userAgent])).toEqual([EMPTY, KEPT]);
  });

  // the line is history: who logged in, when, with which role stay, only the two fields are emptied
  it('keeps the line itself: who, when and with which role', async () => {
    const { before, after } = await inLoginsTx(async (db) => {
      await publishPolicy(db, { loginAddresses: 90 });
      const old = await loginOf(db, 100);
      const before = await linesOf(db, [old]);

      await cleanup(db, 'cleanup_account_log_addresses');
      return { before, after: await linesOf(db, [old]) };
    });

    expect(after).toEqual(before.map((line) => ({ ...line, ipAddress: null, userAgent: null })));
  });

  // cleaned a day before the term ends: a task that runs once a day never cleans late
  it('cleans a day before the term ends, a minute short of that it waits', async () => {
    const addresses = await inLoginsTx(async (db) => {
      await publishPolicy(db, { loginAddresses: 90 });
      const due = await loginOf(db, 89, 1);
      const notYet = await loginOf(db, 89, -1);

      await cleanup(db, 'cleanup_account_log_addresses');
      return addressesOf(db, [due, notYet]);
    });

    expect(addresses).toEqual([EMPTY, KEPT]);
  });

  it('cleans at once with a term of one day', async () => {
    const addresses = await inLoginsTx(async (db) => {
      await publishPolicy(db, { loginAddresses: 1 });
      const today = await loginOf(db, 0, 1);

      await cleanup(db, 'cleanup_account_log_addresses');
      return addressesOf(db, [today]);
    });

    expect(addresses).toEqual([EMPTY]);
  });

  it('keeps a login of today with a term of two days, and cleans one of yesterday', async () => {
    const addresses = await inLoginsTx(async (db) => {
      await publishPolicy(db, { loginAddresses: 2 });
      const today = await loginOf(db, 0, 1);
      const yesterday = await loginOf(db, 1, 1);

      await cleanup(db, 'cleanup_account_log_addresses');
      return addressesOf(db, [today, yesterday]);
    });

    expect(addresses).toEqual([KEPT, EMPTY]);
  });

  // a login from before the first version follows the newest one: a later version with a longer term
  // keeps what an earlier one would have cleaned, a shorter one cleans what an earlier one kept
  it.each([
    ['a longer', 30, 1000, KEPT],
    ['a shorter', 1000, 30, EMPTY],
  ])(
    'follows the newest version for a login from before the first one, %s term there',
    async (_case, first, newest, expected) => {
      const addresses = await inLoginsTx(async (db) => {
        await publishPolicy(db, { loginAddresses: first });
        await publishPolicy(db, { loginAddresses: newest });
        const old = await loginOf(db, 100);

        await cleanup(db, 'cleanup_account_log_addresses');
        return addressesOf(db, [old]);
      });

      expect(addresses).toEqual([expected]);
    },
  );

  it('says how many lines it emptied, and has none to empty the second time', async () => {
    const counts = await inLoginsTx(async (db) => {
      await publishPolicy(db, { loginAddresses: 90 });
      await loginOf(db, 100);
      await loginOf(db, 120);
      await loginOf(db, 10);

      const first = await cleaned(db, 'cleanup_account_log_addresses');
      return { first, second: await cleaned(db, 'cleanup_account_log_addresses') };
    });

    expect(counts.first).toBeGreaterThanOrEqual(2);
    expect(counts.second).toBe(0);
  });

  // the log stays history: the cleanup is the one way to empty these two fields, nothing else
  it('gives no role of the app a way to change a login line itself', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as({ role: 'USER', userId: user.id });
      await db.rows(
        `select 1 as done from cartlify.log_account_event($1::int, 'login.password', null, '203.0.113.7', 'Test browser')`,
        user.id,
      );
      const [{ id }] = await db.rows<{ id: number }>(
        'select id from cartlify.account_log where "userId" = $1 order by id desc limit 1',
        user.id,
      );
      await db.as(asSystem());
      return db.attempt(
        'update cartlify.account_log set "ipAddress" = null where id = $1 returning id',
        id,
      );
    });

    expect(outcome.ok && outcome.rows.length > 0).toBe(false);
  });
});

describe('cartlify.cleanup_guest_data', () => {
  // a guest with a favorite and a chat with a message, some days ago (a negative number of
  // minutes puts the moment later)
  const guestWith = async (
    db: DbSession,
    when: { favorite: [days: number, minutes?: number]; chat: [days: number, minutes?: number] },
  ) => {
    const guestId = randomUUID();
    const threadId = randomUUID();
    const favorite = daysAgo(...when.favorite);
    const chat = daysAgo(...when.chat);
    await db.as({ role: 'GUEST', guestId });
    await db.rows(
      `insert into cartlify.favorites ("guestId", "productId", "variantId", "createdAt")
       values ($1::uuid, $2, $3, ${favorite})`,
      guestId,
      product.id,
      product.variantId,
    );
    await db.rows(
      `insert into cartlify.chat_threads (id, "guestId", type, status, "lastMessageAt", "createdAt", "updatedAt")
       values ($1::uuid, $2::uuid, 'bot', 'open', ${chat}, ${chat}, ${chat})`,
      threadId,
      guestId,
    );
    await db.rows(
      `insert into cartlify.chat_messages ("threadId", "senderType", content, "createdAt")
       values ($1::uuid, 'guest', 'My address is Main street 1', ${chat})`,
      threadId,
    );
    return { guestId, threadId };
  };

  const leftOf = async (db: DbSession, guest: { guestId: string; threadId: string }) => {
    await db.as(asSystem());
    const [row] = await db.rows<{ favorites: number; threads: number; messages: number }>(
      `select
         (select count(*)::int from cartlify.favorites where "guestId" = $1::uuid) as favorites,
         (select count(*)::int from cartlify.chat_threads where id = $2::uuid) as threads,
         (select count(*)::int from cartlify.chat_messages where "threadId" = $2::uuid) as messages`,
      guest.guestId,
      guest.threadId,
    );
    return row!;
  };

  const GONE = { favorites: 0, threads: 0, messages: 0 };
  const WHOLE = { favorites: 1, threads: 1, messages: 1 };

  it('removes the favorites and the chats of a guest who has not come for longer than the term, with the messages', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 90 });
      const guest = await guestWith(db, { favorite: [100], chat: [95] });

      await cleanup(db, 'cleanup_guest_data');
      return leftOf(db, guest);
    });

    expect(left).toEqual(GONE);
  });

  // a chat handed over to a statement still open is part of the work on it, as root's erasure keeps
  // it (item 2 after the last round of the logic): the term does not take it while the statement is
  // open, the favorites of the guest go
  it('keeps a chat handed over to a statement still open, whatever the term', async () => {
    const left = await inSuperuserTx(async (su) => {
      const db = asDbSession(su);
      await publishPolicy(db, { guestData: 90 });
      const guest = await guestWith(db, { favorite: [100], chat: [95] });
      await handOver(db, guest.threadId, await openStatement(db));

      await cleanup(db, 'cleanup_guest_data');
      return leftOf(db, guest);
    });

    expect(left).toEqual({ favorites: 0, threads: 1, messages: 1 });
  });

  // the guest wrote yesterday: the favorite of last year is still theirs
  it('keeps all of a guest who came within the term, old favorites too', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 90 });
      const guest = await guestWith(db, { favorite: [300], chat: [1] });

      await cleanup(db, 'cleanup_guest_data');
      return leftOf(db, guest);
    });

    expect(left).toEqual(WHOLE);
  });

  it('counts from the newest of the favorites and the chat: a favorite added lately keeps an old chat', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 90 });
      const guest = await guestWith(db, { favorite: [2], chat: [300] });

      await cleanup(db, 'cleanup_guest_data');
      return leftOf(db, guest);
    });

    expect(left).toEqual(WHOLE);
  });

  it('cleans a day before the term ends, a minute short of that it waits', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 90 });
      const due = await guestWith(db, { favorite: [89, 1], chat: [89, 1] });
      const notYet = await guestWith(db, { favorite: [89, -1], chat: [89, -1] });

      await cleanup(db, 'cleanup_guest_data');
      return [await leftOf(db, due), await leftOf(db, notYet)];
    });

    expect(left).toEqual([GONE, WHOLE]);
  });

  it('cleans at once with a term of one day, and keeps a guest of today with a term of two', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 1 });
      const guest = await guestWith(db, { favorite: [0, 1], chat: [0, 1] });
      await cleanup(db, 'cleanup_guest_data');
      const once = await leftOf(db, guest);

      await publishPolicy(db, { guestData: 2 });
      const other = await guestWith(db, { favorite: [0, 1], chat: [0, 1] });
      await cleanup(db, 'cleanup_guest_data');
      return [once, await leftOf(db, other)];
    });

    expect(left).toEqual([GONE, WHOLE]);
  });

  it('says how many favorites and chats went, and has none the second time', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 90 });
      await guestWith(db, { favorite: [100], chat: [95] });

      const first = await cleanup(db, 'cleanup_guest_data');
      return { first, second: await cleanup(db, 'cleanup_guest_data') };
    });

    expect(Number(result.first.removed_favorites)).toBeGreaterThanOrEqual(1);
    expect(Number(result.first.removed_chats)).toBeGreaterThanOrEqual(1);
    expect(result.second).toEqual({ removed_favorites: 0, removed_chats: 0 });
  });

  it('leaves the favorites and the chats of users alone', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { guestData: 90 });
      const threadId = randomUUID();
      await db.as({ role: 'USER', userId: user.id });
      await db.rows(
        `insert into cartlify.favorites ("userId", "productId", "variantId", "createdAt")
         values ($1, $2, $3, ${daysAgo(500)})`,
        user.id,
        product.id,
        product.variantId,
      );
      await db.rows(
        `insert into cartlify.chat_threads (id, "userId", type, status, "lastMessageAt", "createdAt", "updatedAt")
         values ($1::uuid, $2, 'bot', 'closed', ${daysAgo(500)}, ${daysAgo(500)}, ${daysAgo(500)})`,
        threadId,
        user.id,
      );

      await cleanup(db, 'cleanup_guest_data');
      await db.as(rootActor());
      return db.rows<{ favorites: number; threads: number }>(
        `select
           (select count(*)::int from cartlify.favorites
            where "userId" = $1 and "productId" = $2) as favorites,
           (select count(*)::int from cartlify.chat_threads where id = $3::uuid) as threads`,
        user.id,
        product.id,
        threadId,
      );
    });

    expect(left).toEqual([{ favorites: 1, threads: 1 }]);
  });
});

// an account registered and never confirmed keeps an email someone wrote (maybe of another person),
// a name and a password: after the term of the policy it is made anonymous the way a deletion makes
// it (the email on the domain of the site, the name Guest, no password, deletedAt), its sessions go.
// One with an order is left to its owner
describe('cartlify.cleanup_unverified_accounts', () => {
  const RUN = `select * from cartlify.cleanup_unverified_accounts('example.com')`;

  // an account dated back to the day given (a row the database dates itself: the superuser, in a
  // transaction that commits nothing)
  const unverifiedIn = async (db: DbSession, createdAt: string) => {
    const who = await createUser({ isVerified: false });
    await db.rows(`update cartlify.users set "createdAt" = ${createdAt} where id = $1`, who.id);
    return who;
  };

  const rowOf = async (db: DbSession, id: number) => {
    const [row] = await db.rows<Record<string, unknown>>(
      `select email, name, "passwordHash", "deletedAt", phone,
         (select count(*)::int from cartlify.user_tokens where "userId" = $1) as tokens
       from cartlify.users where id = $1`,
      id,
    );
    return row!;
  };

  it('makes anonymous an account never confirmed for longer than the term, and ends its sessions', async () => {
    const result = await inSuperuserTx(async (su) => {
      const db = asDbSession(su);
      const old = await unverifiedIn(db, daysAgo(40));
      await publishPolicy(db, { unverifiedAccounts: 30 });
      await db.as(asSystem());
      const [ran] = await db.rows<{ removed_accounts: number }>(RUN);
      return { id: old.id, ran, row: await rowOf(db, old.id) };
    });

    expect(result.ran!.removed_accounts).toBeGreaterThanOrEqual(1);
    expect(result.row).toMatchObject({
      email: `deleted+${result.id}@example.com`,
      name: 'Guest',
      passwordHash: null,
      phone: null,
      tokens: 0,
    });
    expect(result.row.deletedAt).not.toBeNull();
  });

  it('keeps a confirmed account, one younger than the term and one with an order', async () => {
    const result = await inSuperuserTx(async (su) => {
      const db = asDbSession(su);
      const young = await unverifiedIn(db, daysAgo(10));
      const ordered = await unverifiedIn(db, daysAgo(40));
      await db.rows(`insert into cartlify.orders ("userId", total) values ($1, 0)`, ordered.id);
      await publishPolicy(db, { unverifiedAccounts: 30 });
      await db.as(asSystem());
      await db.rows(RUN);
      return [await rowOf(db, young.id), await rowOf(db, ordered.id), await rowOf(db, living.id)];
    });

    for (const row of result) expect(row.deletedAt).toBeNull();
  });

  // decision 5 (2) of the third check: a blocked account goes the way a deletion takes it, its
  // address stays closed by the keyed hash the block wrote, for the term of that hash
  it('makes a blocked account anonymous too, keeping the block and the hash of its address', async () => {
    const hash = 'b'.repeat(64);
    const result = await inSuperuserTx(async (su) => {
      const db = asDbSession(su);
      const blocked = await unverifiedIn(db, daysAgo(40));
      await db.rows(
        `update cartlify.users set "blockedAt" = ${NOW}, "blockReason" = 'payment_fraud',
           "blockNote" = 'Stolen cards.', "blockedEmailHash" = $2 where id = $1`,
        blocked.id,
        hash,
      );
      await publishPolicy(db, { unverifiedAccounts: 30 });
      await db.as(asSystem());
      await db.rows(RUN);
      const [block] = await db.rows<Record<string, unknown>>(
        `select "blockedAt" is not null as blocked, "blockReason", "blockNote", "blockedEmailHash"
         from cartlify.users where id = $1`,
        blocked.id,
      );
      return { id: blocked.id, row: await rowOf(db, blocked.id), block };
    });

    expect(result.row).toMatchObject({ email: `deleted+${result.id}@example.com`, name: 'Guest' });
    expect(result.row.deletedAt).not.toBeNull();
    expect(result.block).toEqual({
      blocked: true,
      blockReason: 'payment_fraud',
      blockNote: null,
      blockedEmailHash: hash,
    });
  });

  it('is the work of the system', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await publishPolicy(db);
      await db.as({ role: 'ROOT', userId: root.id });
      return db.attempt(RUN);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'RETENTION_CLEANUP_FORBIDDEN' });
  });
});

// decision 4 of the second check: a blocked account that was deleted keeps the keyed hash of its
// address for the term of the privacy policy, counted from the deletion
describe('cartlify.cleanup_blocked_emails', () => {
  const RUN = 'select cartlify.cleanup_blocked_emails() as emptied';
  const HASH = 'a'.repeat(64);

  // a blocked account deleted the days ago given, with the hash of its address
  const blockedDeleted = async (db: DbSession, deletedAt: string) => {
    const who = await createUser();
    await db.rows(
      `update cartlify.users
       set "blockedAt" = ${deletedAt}, "blockReason" = 'payment_fraud', "deletedAt" = ${deletedAt},
           "blockedEmailHash" = $2
       where id = $1`,
      who.id,
      HASH,
    );
    return who;
  };

  const hashOf = async (db: DbSession, id: number) =>
    (
      await db.rows<{ hash: string | null }>(
        'select "blockedEmailHash" as hash from cartlify.users where id = $1',
        id,
      )
    )[0]!.hash;

  it('empties the hash of an account deleted longer ago than the term, and keeps a younger one', async () => {
    const result = await inSuperuserTx(async (su) => {
      const db = asDbSession(su);
      const old = await blockedDeleted(db, daysAgo(40));
      const young = await blockedDeleted(db, daysAgo(10));
      await publishPolicy(db, { blockedEmails: 30 });
      await db.as(asSystem());
      await db.rows(RUN);
      return { old: await hashOf(db, old.id), young: await hashOf(db, young.id) };
    });

    expect(result).toEqual({ old: null, young: HASH });
  });

  it('is the work of the system', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await publishPolicy(db);
      await db.as({ role: 'ROOT', userId: root.id });
      return db.attempt(RUN);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'RETENTION_CLEANUP_FORBIDDEN' });
  });
});

describe('cartlify.cleanup_deleted_accounts_chats', () => {
  // the account is marked deleted some days ago by root
  const markDeleted = async (db: DbSession, who: TestUser, at: string) => {
    await db.as(rootActor());
    await db.rows(`update cartlify.users set "deletedAt" = ${at} where id = $1`, who.id);
  };

  // a chat of the user with a message of theirs, written by the user and closed by root; the
  // thread is dated as asked (SQL of a timestamp), the moment of the transaction without it
  const chatOf = async (db: DbSession, who: TestUser, createdAt: string | null = null) => {
    const threadId = randomUUID();
    await db.as({ role: 'USER', userId: who.id });
    await db.rows(
      `insert into cartlify.chat_threads (id, "userId", type, status, "createdAt")
       values ($1::uuid, $2, 'bot', 'open', coalesce(${createdAt ?? 'null::timestamp'}, ${NOW}))`,
      threadId,
      who.id,
    );
    await db.rows(
      `insert into cartlify.chat_messages ("threadId", "senderId", "senderType", content)
       values ($1::uuid, $2, 'user', 'My phone is +380501234567')`,
      threadId,
      who.id,
    );
    await db.as(rootActor());
    await db.rows(
      `update cartlify.chat_threads set status = 'closed', "closedAt" = ${NOW} where id = $1::uuid`,
      threadId,
    );
    return threadId;
  };

  const chatLeft = async (db: DbSession, threadId: string) => {
    await db.as(asSystem());
    const [row] = await db.rows<{ threads: number; messages: number }>(
      `select
         (select count(*)::int from cartlify.chat_threads where id = $1::uuid) as threads,
         (select count(*)::int from cartlify.chat_messages where "threadId" = $1::uuid) as messages`,
      threadId,
    );
    return row!;
  };

  const GONE = { threads: 0, messages: 0 };
  const WHOLE = { threads: 1, messages: 1 };

  it('removes the chats of the accounts deleted longer ago than the term, with their messages', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { deletedChats: 30 });
      const gone = await chatOf(db, leaver);
      await markDeleted(db, leaver, daysAgo(40));

      await cleanup(db, 'cleanup_deleted_accounts_chats');
      return chatLeft(db, gone);
    });

    expect(left).toEqual(GONE);
  });

  it('keeps a chat handed over to a statement still open, whatever the term', async () => {
    const left = await inSuperuserTx(async (su) => {
      const db = asDbSession(su);
      await publishPolicy(db, { deletedChats: 30 });
      const threadId = randomUUID();
      await db.rows(
        `insert into cartlify.chat_threads (id, "userId", type, status, "createdAt")
         values ($1::uuid, $2, 'bot', 'open', ${daysAgo(50)})`,
        threadId,
        leaver.id,
      );
      await db.rows(
        `insert into cartlify.chat_messages ("threadId", "senderId", "senderType", content)
         values ($1::uuid, $2, 'user', 'My phone is +380501234567')`,
        threadId,
        leaver.id,
      );
      await handOver(db, threadId, await openStatement(db));
      await markDeleted(db, leaver, daysAgo(40));

      await cleanup(db, 'cleanup_deleted_accounts_chats');
      return chatLeft(db, threadId);
    });

    expect(left).toEqual(WHOLE);
  });

  it('keeps the chats of an account deleted lately and of an account that lives', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { deletedChats: 30 });
      const lately = await chatOf(db, leaver);
      const alive = await chatOf(db, living);
      await markDeleted(db, leaver, daysAgo(10));

      await cleanup(db, 'cleanup_deleted_accounts_chats');
      return [await chatLeft(db, lately), await chatLeft(db, alive)];
    });

    expect(left).toEqual([WHOLE, WHOLE]);
  });

  it('cleans a day before the term ends, a minute short of that it waits', async () => {
    const left = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { deletedChats: 30 });
      const due = await chatOf(db, leaver);
      const notYet = await chatOf(db, leaver2);
      await markDeleted(db, leaver, daysAgo(29, 1));
      await markDeleted(db, leaver2, daysAgo(29, -1));

      await cleanup(db, 'cleanup_deleted_accounts_chats');
      return [await chatLeft(db, due), await chatLeft(db, notYet)];
    });

    expect(left).toEqual([GONE, WHOLE]);
  });

  it('cleans at once with a term of one day, and keeps the chats of an account deleted today with a term of two', async () => {
    const left = await inRolledBackTx(async (db) => {
      await pastFirstMillisecond(db);
      await publishPolicy(db, { deletedChats: 1 });
      const once = await chatOf(db, leaver);
      await markDeleted(db, leaver, daysAgo(0, 1));
      await cleanup(db, 'cleanup_deleted_accounts_chats');
      const first = await chatLeft(db, once);

      await publishPolicy(db, { deletedChats: 2 });
      const kept = await chatOf(db, leaver2);
      await markDeleted(db, leaver2, daysAgo(0, 1));
      await cleanup(db, 'cleanup_deleted_accounts_chats');
      return [first, await chatLeft(db, kept)];
    });

    expect(left).toEqual([GONE, WHOLE]);
  });

  // The shorter of the term of the version in force when the chat began and of the newest version.
  // The transaction began before it published the versions, so a chat dated after the first version
  // is "from the future" of the transaction: only a term that counts from the deletion, which is a
  // day old, can be due. The term counts from the deletion, the version is looked up by the day the
  // chat began; the two are independent, which is what lets a test see the rule
  it.each([
    ['the first version shorter', 1, 30, GONE],
    ['the newest version shorter', 30, 1, GONE],
    ['both as long', 30, 30, WHOLE],
  ])(
    'keeps a chat for the shorter of the two terms: %s',
    async (_case, first, newest, expected) => {
      const left = await inRolledBackTx(async (db) => {
        const v1 = await publishPolicy(db, { deletedChats: first });
        await db.rows('select 1 as done from pg_sleep(0.01)');
        await publishPolicy(db, { deletedChats: newest });
        // began a millisecond after the first version, so that version was in force then
        const chat = await chatOf(
          db,
          leaver,
          `('${v1.createdAt}'::timestamp + interval '1 millisecond')`,
        );
        await markDeleted(db, leaver, daysAgo(1));

        await cleanup(db, 'cleanup_deleted_accounts_chats');
        return chatLeft(db, chat);
      });

      expect(left).toEqual(expected);
    },
  );

  it('says how many chats went, and has none the second time', async () => {
    const counts = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { deletedChats: 30 });
      await chatOf(db, leaver);
      await markDeleted(db, leaver, daysAgo(40));

      const first = await cleaned(db, 'cleanup_deleted_accounts_chats');
      return { first, second: await cleaned(db, 'cleanup_deleted_accounts_chats') };
    });

    expect(counts.first).toBeGreaterThanOrEqual(1);
    expect(counts.second).toBe(0);
  });
});

// The statements of return. A statement is closed by the database in the transaction that sets the
// last result of its rows, at the moment of that transaction: it cannot be dated back by a test. A
// term of one day is due at once (the statement was closed a moment ago, now is the same moment), a
// term of two is not, a term of a year is far from it. The terms of the versions committed by the
// other files (a year and more) are longer than the terms used here, so they do not change the
// results

const REQUEST_IP = '203.0.113.7';
const REQUEST_AGENT = 'Test browser';

type OrderItem = { id: number; quantity: number };

const itemsOf = async (db: DbSession, orderId: number) => {
  await db.as(rootActor());
  return db.rows<OrderItem>(
    `select id, quantity from cartlify.order_items where "orderId" = $1 order by id`,
    orderId,
  );
};

type StatementOpts = {
  actor?: Actor;
  source?: 'admin' | 'account';
  basis?: 'withdrawal' | 'other';
  reason?: string | null;
  description?: string | null;
};

// the statement for every unit of the order, with the address and the browser of the request
async function statementOf(db: DbSession, orderId: number, opts: StatementOpts = {}) {
  const items = await itemsOf(db, orderId);
  await db.as(opts.actor ?? adminActor());
  await db.rows(
    `select set_config('cartlify.request_ip', $1, true), set_config('cartlify.request_user_agent', $2, true)`,
    REQUEST_IP,
    REQUEST_AGENT,
  );
  const [row] = await db.rows<{ id: number }>(
    `select cartlify.create_return(
       $1::int, $2::jsonb, $3::cartlify."ReturnSource", $4::cartlify."ReturnBasis",
       $5::cartlify."ReturnReason", $6::text, 'Anna Koval', 'anna@example.com', null, null, 4,
       'Europe/Madrid'
     ) as id`,
    orderId,
    JSON.stringify(items.map((item) => ({ orderItemId: item.id, quantity: item.quantity }))),
    opts.source ?? 'admin',
    opts.basis ?? 'other',
    opts.reason === undefined ? 'defect' : opts.reason,
    opts.description === undefined
      ? 'The box came open, call me on +380501234567.'
      : opts.description,
  );
  return row!.id;
}

const rowsOf = async (db: DbSession, returnId: number) => {
  await db.as(rootActor());
  return db.rows<OrderItem>(
    `select id, quantity from cartlify.return_items where "returnId" = $1 order by id`,
    returnId,
  );
};

const receive = async (
  db: DbSession,
  returnId: number,
  results: Array<{ itemId: number; quantity: number; goods: string }>,
) => {
  await db.as(adminActor());
  await db.rows(
    `select 1 as done from cartlify.receive_return_items($1::int, $2::jsonb, '{"buyerPaid": 0}'::jsonb)`,
    returnId,
    JSON.stringify(results),
  );
};

// a statement closed the simplest way: the goods are back on the shelf and the money went back
async function closedStatementOn(db: DbSession, orderId: number) {
  const returnId = await statementOf(db, orderId);
  const rows = await rowsOf(db, returnId);
  await receive(
    db,
    returnId,
    rows.map((row) => ({ itemId: row.id, quantity: row.quantity, goods: 'to_stock' })),
  );
  await refundReturnIn(db, admin.id, returnId);
  return returnId;
}

// the order is sent; the admin does it the way the app does
async function ship(db: DbSession, orderId: number, status: 'shipped' | 'delivered' = 'shipped') {
  await db.as(adminActor());
  await shipIn(db, orderId);
  if (status === 'delivered') {
    await deliverIn(db, orderId);
  }
}

const paidFor = (db: DbSession, who: TestUser, delivery: Partial<DeliveryData> = {}) =>
  paidOrderOf(db, who.id, admin.id, [[product.variantId, 1]], {}, delivery);

// a sent order of one unit: the goods of a statement of it are with the buyer and wait to come back
const sentFor = async (db: DbSession, who: TestUser) => {
  const orderId = await paidFor(db, who);
  await ship(db, orderId);
  return orderId;
};

type Json = Record<string, unknown>;

type Statement = {
  head: Json & {
    contactName: string;
    contactEmail: string;
    description: string | null;
    ip: string | null;
    userAgent: string | null;
    closedAt: string | null;
    closeNote: string | null;
  };
  // the parcel the goods go back to the shop in, as the buyer told it; none when nobody told one
  parcel:
    | (Json & {
        carrier: string | null;
        trackingNumber: string | null;
        trackingUrl: string | null;
      })
    | null;
  rows: Array<Json & { amountNote: string | null }>;
  // the lines of the money journal of the statement: its transfers, their failures, the money sent
  // outside the app, the way back paid back, the parcels
  lines: Array<
    Json & {
      event: string;
      actorRole: string | null;
      note: string | null;
      failure: string | null;
      failureText: string | null;
      ip: string | null;
      userAgent: string | null;
    }
  >;
};

// the whole statement as it is kept, without the moment it was last touched
async function snapshotOf(db: DbSession, returnId: number): Promise<Statement> {
  await db.as(rootActor());
  const [head] = await db.rows<{ j: Statement['head'] }>(
    `select to_jsonb(r) - 'updatedAt' as j from cartlify.returns as r where r.id = $1`,
    returnId,
  );
  const [parcel] = await db.rows<{ j: NonNullable<Statement['parcel']> }>(
    `select to_jsonb(p) - 'updatedAt' as j from cartlify.order_shipments as p
     where p."returnId" = $1 and p.direction = 'to_shop'`,
    returnId,
  );
  const rows = await db.rows<{ j: Statement['rows'][number] }>(
    `select to_jsonb(i) - 'updatedAt' as j from cartlify.return_items as i
     where i."returnId" = $1 order by i.id`,
    returnId,
  );
  const lines = await db.rows<{ j: Statement['lines'][number] }>(
    `select to_jsonb(l) as j from cartlify.money_log as l where l."returnId" = $1 order by l.id`,
    returnId,
  );
  return {
    head: head!.j,
    parcel: parcel?.j ?? null,
    rows: rows.map((row) => row.j),
    lines: lines.map((line) => line.j),
  };
}

// a line the buyer or the system wrote in the request of the buyer, not an admin or root
const ofRequest = (line: Statement['lines'][number]) =>
  line.actorRole !== 'ADMIN' && line.actorRole !== 'ROOT';

// A sent order of three items that the buyer took back from their account, and the whole story of
// it: the buyer wrote the words of the request, the carrier and the number of the parcel; the admin
// took two items in; root lowered the sum of the first with the reason, and it went back through the
// provider; the transfer of the second failed with the words of the provider and root sent the
// money outside the app; root paid back the way back the buyer paid the carrier (the contract says
// the shop pays it); the third never came and root closed it with a note. The statement is closed,
// every note is set
async function fullStatement(db: DbSession) {
  // the contract in force says the shop pays the way back (the database of the tests may hold a
  // contract of another file that says the buyer does)
  await publishContractIn(db, root.id, 'shop');
  const orderId = await paidOrderOf(
    db,
    buyer.id,
    admin.id,
    parts.map((part) => [part.variantId, 1]) as Items,
  );
  await ship(db, orderId);

  const returnId = await statementOf(db, orderId, {
    actor: buyerActor(),
    source: 'account',
    basis: 'withdrawal',
    reason: null,
    description: 'I changed my mind, my address is Main street 1.',
  });
  await db.as(buyerActor());
  await db.rows(
    `select 1 as done from cartlify.provide_return_proof(
       $1::int, 'DHL', 'JD0146000123', 'https://track.example.com/JD0146000123'
     )`,
    returnId,
  );

  const [first, second, third] = await rowsOf(db, returnId);
  // the receipt of the parcel says the buyer paid the carrier 4.50: the shop pays the way back
  await db.as(adminActor());
  await db.rows(
    `select 1 as done from cartlify.receive_return_items($1::int, $2::jsonb, '{"buyerPaid": 4.5}'::jsonb)`,
    returnId,
    JSON.stringify([
      { itemId: first!.id, quantity: 1, goods: 'to_stock' },
      { itemId: second!.id, quantity: 1, goods: 'to_stock' },
    ]),
  );

  // the first: lowered by root, sent back through the provider
  await db.as(rootActor());
  const [lowered] = await db.rows<{ done: { key: string } }>(
    `select cartlify.begin_return_refund($1::int, $2::int[], $3::jsonb) as done`,
    returnId,
    [first!.id],
    JSON.stringify([{ itemId: first!.id, amount: 5, note: 'Opened and used.' }]),
  );
  await db.rows(
    `select cartlify.settle_money_refund($1::text, 're_test_1', 'succeeded', null, null) as done`,
    lowered!.done.key,
  );

  // the second: the transfer fails with the words of the provider, root sends the money outside,
  // with the way back the shop owes
  const [failing] = await db.rows<{ done: { key: string } }>(
    `select cartlify.begin_return_refund($1::int, $2::int[], null::jsonb) as done`,
    returnId,
    [second!.id],
  );
  await db.rows(
    `select cartlify.settle_money_refund(
       $1::text, null, 'failed', 'card_unavailable'::cartlify."RefundFailure", 'The card is closed.'
     ) as done`,
    failing!.done.key,
  );
  const [order] = await db.rows<{ paidAt: string }>(
    `select "paidAt"::text as "paidAt" from cartlify.orders where id = $1`,
    orderId,
  );
  await db.rows(
    `select cartlify.mark_return_refunded_outside(
       $1::int, $2::int[], 'bank_transfer'::cartlify."OutsideMethod",
       'Sent to the account of the buyer.', $3::timestamp
     ) as done`,
    returnId,
    [second!.id],
    order!.paidAt,
  );

  // the third: the goods never came
  await db.rows(
    `select cartlify.close_return_without_refund(
       $1::int, $2::int[], 'goods_not_returned'::cartlify."ReturnCloseCode", 'The goods never came.'
     ) as done`,
    returnId,
    [third!.id],
  );

  const statement = await snapshotOf(db, returnId);
  if (statement.head.closedAt === null) throw new Error('the statement is not closed');
  return returnId;
}

// a statement with nothing but what it needs: no parcel, no note, no lowered sum
async function bareStatement(db: DbSession) {
  const returnId = await closedStatementOn(db, await sentFor(db, buyer));
  const statement = await snapshotOf(db, returnId);
  if (statement.head.closedAt === null) throw new Error('the statement is not closed');
  return returnId;
}

// a statement that waits for its goods
// an admin closes a chat handing it over to a statement (written as the superuser of the test: the
// chat of the bot made an admin chat, closed with the outcome handed_over)
async function handOver(db: DbSession, threadId: string, returnId: number) {
  await db.rows(
    `update cartlify.chat_threads
     set type = 'admin', status = 'closed', "closedAt" = ${NOW}, "closeOutcome" = 'handed_over',
       "closeReturnId" = $2
     where id = $1::uuid`,
    threadId,
    returnId,
  );
}

async function openStatement(db: DbSession) {
  return statementOf(db, await sentFor(db, buyer));
}

describe('cartlify.cleanup_return_addresses', () => {
  const addressesOf = async (db: DbSession, returnId: number) => {
    const { head } = await snapshotOf(db, returnId);
    return [head.ip, head.userAgent];
  };

  const KEPT = [REQUEST_IP, REQUEST_AGENT];
  const EMPTY = [null, null];

  it('empties the address and the browser of the closed statements, the statement stays whole', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnAddresses: 1 });
      const full = await fullStatement(db);
      const bare = await bareStatement(db);
      const before = [await snapshotOf(db, full), await snapshotOf(db, bare)];

      await cleanup(db, 'cleanup_return_addresses');
      return { before, after: [await snapshotOf(db, full), await snapshotOf(db, bare)] };
    });

    expect(result.before.map((s) => [s.head.ip, s.head.userAgent])).toEqual([KEPT, KEPT]);
    // the money of these statements was moved by root and an admin: their lines keep the address
    expect(result.before.every((s) => s.lines.length > 0 && !s.lines.some(ofRequest))).toBe(true);
    expect(result.after).toEqual(
      result.before.map((s) => ({
        head: { ...s.head, ip: null, userAgent: null },
        parcel: s.parcel,
        rows: s.rows,
        lines: s.lines,
      })),
    );
  });

  // the journals are never cleaned as a whole: what they keep of the request of the buyer (or of
  // the form) for a statement goes with the address of the statement; the lines of the admins stay
  it('empties the address and the browser the journals keep of what the buyer did, the lines of the admins stay', async () => {
    const logLine = async (db: DbSession, orderId: number, returnId: number) => {
      await db.as(adminActor());
      await db.rows(
        `select set_config('cartlify.request_ip', $1, true), set_config('cartlify.request_user_agent', $2, true)`,
        REQUEST_IP,
        REQUEST_AGENT,
      );
      await db.rows(
        `select 1 as done from cartlify.log_admin_action(
           $1::int, 'ADMIN'::cartlify."Role", 'order'::cartlify."AuditEntityType", $2::int,
           'OTHER'::cartlify."AuditAction", 'return.create', $3::jsonb
         )`,
        admin.id,
        orderId,
        JSON.stringify([{ field: 'returnId', old: null, new: returnId }]),
      );
    };
    const journalsOf = async (db: DbSession, orderId: number) => {
      await db.as(rootActor());
      const lines = (table: string, where: string) =>
        db.rows<{ role: string | null; ip: string | null; userAgent: string | null }>(
          `select "actorRole"::text as role, ip, "userAgent" from cartlify.${table}
           where ${where} order by id`,
          orderId,
        );
      return {
        audit: await lines('admin_audit_log', `"entityType" = 'order' and "entityId" = $1`),
        steps: await lines(
          'return_log',
          `"returnId" in (select id from cartlify.returns where "orderId" = $1)
           and event in ('return.create', 'return.refund')`,
        ),
        stock: await lines('stock_log', `"orderId" = $1 and event = 'stock.return'`),
        money: await lines('money_log', `"orderId" = $1 and "returnId" is not null`),
      };
    };

    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnAddresses: 1 });
      // the buyer withdraws from a paid order: the goods come back at once in their name
      const orderId = await paidFor(db, buyer);
      const returnId = await statementOf(db, orderId, {
        actor: buyerActor(),
        source: 'account',
        basis: 'withdrawal',
        reason: null,
      });
      await logLine(db, orderId, returnId);
      // the money starts in the request of the buyer (the system, for the withdrawal) and fails;
      // an admin sends it again and it goes
      await db.as(asSystem());
      const [first] = await db.rows<{ done: { key: string } }>(
        `select cartlify.begin_return_refund($1::int, null::int[], null::jsonb) as done`,
        returnId,
      );
      await db.rows(
        `select cartlify.settle_money_refund(
           $1::text, null, 'failed', 'card_unavailable'::cartlify."RefundFailure", 'Closed.'
         ) as done`,
        first!.done.key,
      );
      await refundReturnIn(db, admin.id, returnId);
      const before = await journalsOf(db, orderId);

      await cleanup(db, 'cleanup_return_addresses');
      return { before, after: await journalsOf(db, orderId) };
    });

    const kept = { ip: REQUEST_IP, userAgent: REQUEST_AGENT };
    const emptied = { ip: null, userAgent: null };
    // the statement of the buyer, then the transfer of the system and the one of the admin
    const others = [
      { role: null, ...emptied },
      { role: 'ADMIN', ...emptied },
    ];
    expect(result.before).toEqual({
      audit: [{ role: 'ADMIN', ...kept }],
      steps: [{ role: 'USER', ...kept }, ...others],
      stock: [{ role: 'USER', ...kept }],
      // the transfer of the system and its failure, then the transfer of the admin
      money: [
        { role: null, ...kept },
        { role: null, ...kept },
        { role: 'ADMIN', ...kept },
      ],
    });
    expect(result.after).toEqual({
      audit: [{ role: 'ADMIN', ...kept }],
      steps: [{ role: 'USER', ...emptied }, ...others],
      stock: [{ role: 'USER', ...emptied }],
      money: [
        { role: null, ...emptied },
        { role: null, ...emptied },
        { role: 'ADMIN', ...kept },
      ],
    });
  });

  it('leaves a statement that is not closed, whatever the term', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnAddresses: 1 });
      const open = await openStatement(db);
      const before = await snapshotOf(db, open);

      await cleanup(db, 'cleanup_return_addresses');
      return { before, after: await snapshotOf(db, open) };
    });

    expect(result.before.head.closedAt).toBeNull();
    expect(result.after).toEqual(result.before);
  });

  it.each([
    ['two days', 2],
    ['a year', 365],
  ])('keeps the address of a statement closed today with a term of %s', async (_case, days) => {
    const addresses = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnAddresses: days });
      const bare = await bareStatement(db);

      await cleanup(db, 'cleanup_return_addresses');
      return addressesOf(db, bare);
    });

    expect(addresses).toEqual(KEPT);
  });

  it('empties the address of a statement closed today with a term of one day', async () => {
    const addresses = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnAddresses: 1 });
      const bare = await bareStatement(db);

      await cleanup(db, 'cleanup_return_addresses');
      return addressesOf(db, bare);
    });

    expect(addresses).toEqual(EMPTY);
  });

  it('says how many statements it emptied, and has none the second time', async () => {
    const counts = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnAddresses: 1 });
      await bareStatement(db);
      await bareStatement(db);
      await openStatement(db);

      const first = await cleaned(db, 'cleanup_return_addresses');
      return { first, second: await cleaned(db, 'cleanup_return_addresses') };
    });

    expect(counts.first).toBeGreaterThanOrEqual(2);
    expect(counts.second).toBe(0);
  });
});

// a payment the order could not take, whose refund failed, sent to the buyer another way by root
// with a note that names the account of the buyer; the line of the money sent
async function lateMoneySentOutside(db: DbSession, paymentId: string): Promise<number> {
  await db.as(asSystem());
  await db.rows(
    `select cartlify.record_late_payment('stripe'::cartlify."PaymentProvider", $1, 0, $2::int,
       25, 'eur', 'AMOUNT_MISMATCH') as result`,
    paymentId,
    buyer.id,
  );
  const [begun] = await db.rows<{ result: { id: number } }>(
    `select cartlify.begin_payment_refund($1, $2, 25, 'eur') as result`,
    paymentId,
    `refund:${paymentId}`,
  );
  await db.rows(
    `select cartlify.settle_money_refund($1, null, 'failed',
       'card_unavailable'::cartlify."RefundFailure", 'The card is closed.') as result`,
    `refund:${paymentId}`,
  );
  await db.as(rootActor());
  const [marked] = await db.rows<{ result: { id: number } }>(
    `select cartlify.mark_payment_refund_outside($1::int, 'bank_transfer'::cartlify."OutsideMethod",
       'Sent to the account ES91 2100 0418 4502 0005 1332.', ${NOW}::timestamp(3)) as result`,
    begun!.result.id,
  );
  return marked!.result.id;
}

// a compensation root gave the buyer of a paid order, whose refund failed, sent to the buyer another
// way by root with a note that names the account of the buyer; the line of the money sent
async function compensationSentOutside(db: DbSession): Promise<number> {
  const orderId = await paidOrderOf(db, buyer.id, admin.id, [[product.variantId, 1]]);
  const key = `compensation:${randomUUID()}`;
  const begun = await answerOf(
    db,
    rootActor(),
    `select cartlify.begin_compensation($1::int, $2, 5, 'eur') as result`,
    orderId,
    key,
  );
  await answerOf(
    db,
    asSystem(),
    `select cartlify.settle_money_refund($1, null, 'failed',
       'card_unavailable'::cartlify."RefundFailure", 'The card is closed.') as result`,
    key,
  );
  const marked = await answerOf(
    db,
    rootActor(),
    `select cartlify.mark_payment_refund_outside($1::int, 'bank_transfer'::cartlify."OutsideMethod",
       'Sent to the account ES91 2100 0418 4502 0005 1332.', ${NOW}::timestamp(3)) as result`,
    begun.id,
  );
  return marked.id as number;
}

// a line of the money journal as an admin reads it
async function moneyLineOf(db: DbSession, id: number) {
  await db.as(adminActor());
  const [line] = await db.rows<Record<string, unknown>>(
    `select id, event, purpose::text as purpose, amount::text as amount, method::text as method,
       note, "happenedAt", "coversId", "createdAt"
     from cartlify.money_log where id = $1`,
    id,
  );
  return line!;
}

describe('cartlify.cleanup_return_personal', () => {
  const anonymised = (statement: Statement, returnId: number): Statement => ({
    head: {
      ...statement.head,
      contactName: 'Recipient Customer',
      contactEmail: `return+${returnId}@example.com`,
      description: null,
      closeNote: statement.head.closeNote === null ? null : 'Cleared',
      // a bounce of the address before, told late, is no news (apply_buyer_mail_event)
      mailsReached: { '*': expect.any(String) },
    },
    parcel: statement.parcel && {
      ...statement.parcel,
      trackingNumber: statement.parcel.trackingNumber === null ? null : `R${returnId}`,
      trackingUrl: null,
    },
    rows: statement.rows.map((row) => ({
      ...row,
      amountNote: row.amountNote === null ? null : 'Lowered by the shop',
    })),
    // the lines keep the money; the notes are made up with the same meaning, the words of the
    // provider go
    lines: statement.lines.map((line) => ({
      ...line,
      note: line.note === null ? null : 'Sent outside the app',
      failureText: null,
    })),
  });

  const notesOf = (statement: Statement) =>
    statement.lines.filter((line) => line.note !== null).map((line) => [line.event, line.note]);

  const wordsOf = (statement: Statement) =>
    statement.lines.filter((line) => line.failure !== null).map((line) => line.failureText);

  it('makes the personal data of a closed statement anonymous, with every note it holds', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const returnId = await fullStatement(db);
      const before = await snapshotOf(db, returnId);

      await cleanup(db, 'cleanup_return_personal');
      return { returnId, before, after: await snapshotOf(db, returnId) };
    });

    // what the buyer and the admins wrote
    expect(result.before.head).toMatchObject({
      contactName: 'Anna Koval',
      contactEmail: 'anna@example.com',
      description: 'I changed my mind, my address is Main street 1.',
      closeNote: 'The goods never came.',
    });
    expect(result.before.parcel).toMatchObject({
      carrier: 'DHL',
      trackingNumber: 'JD0146000123',
      trackingUrl: 'https://track.example.com/JD0146000123',
    });
    expect(result.before.rows.map((row) => row.amountNote)).toEqual([
      'Opened and used.',
      null,
      null,
    ]);
    expect(notesOf(result.before)).toEqual([
      // the goods of the row and the way back, sent together
      ['money.outside', 'Sent to the account of the buyer.'],
      ['money.outside', 'Sent to the account of the buyer.'],
    ]);
    expect(wordsOf(result.before)).toEqual(['The card is closed.']);

    // what is left: made-up words, the notes with the same meaning in general words
    expect(result.after.head).toMatchObject({
      contactName: 'Recipient Customer',
      contactEmail: `return+${result.returnId}@example.com`,
      description: null,
      closeNote: 'Cleared',
    });
    expect(result.after.parcel).toMatchObject({
      carrier: 'DHL',
      trackingNumber: `R${result.returnId}`,
      trackingUrl: null,
    });
    expect(result.after.rows.map((row) => row.amountNote)).toEqual([
      'Lowered by the shop',
      null,
      null,
    ]);
    expect(notesOf(result.after)).toEqual([
      ['money.outside', 'Sent outside the app'],
      ['money.outside', 'Sent outside the app'],
    ]);
    expect(wordsOf(result.after)).toEqual([null]);

    // and nothing else moved: the money, the goods, the dates, the reasons, the parcel's carrier,
    // the address and the browser
    expect(result.after).toEqual(anonymised(result.before, result.returnId));
  });

  // the words of the statement in the admin log go with it, the lines of the other statements stay
  it('takes the words of the statement out of its lines in the admin log', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const returnId = await fullStatement(db);
      await db.as(rootActor());
      const [row] = await db.rows<{ orderId: number }>(
        'select "orderId" from cartlify.returns where id = $1',
        returnId,
      );
      await auditLineOf(db, row!.orderId, [
        { field: 'returnId', old: null, new: returnId },
        { field: 'description', old: null, new: 'My address is Main street 1.' },
      ]);
      await auditLineOf(db, row!.orderId, [
        { field: 'returnId', old: null, new: returnId + 100000 },
        { field: 'description', old: null, new: 'Another statement' },
      ]);

      await cleanup(db, 'cleanup_return_personal');
      return { returnId, meta: await auditMetaOf(db, row!.orderId) };
    });

    expect(result.meta).toEqual([
      [
        { field: 'returnId', old: null, new: result.returnId },
        { field: 'description', old: null, new: 'anonymized' },
      ],
      [
        { field: 'returnId', old: null, new: result.returnId + 100000 },
        { field: 'description', old: null, new: 'Another statement' },
      ],
    ]);
  });

  it('makes the notes in the journal of the statement anonymous, the steps and the other statements stay', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const full = await fullStatement(db);
      const open = await openStatement(db);
      const read = async () => ({ full: await stepsIn(db, full), open: await stepsIn(db, open) });
      const before = await read();

      await cleanup(db, 'cleanup_return_personal');
      return { before, after: await read() };
    });

    const noted = result.before.full.filter((step) => 'note' in step.said);
    expect(noted.map((step) => step.event)).toEqual(['return.amount_lower', 'return.close']);
    expect(result.after).toEqual({
      open: result.before.open,
      full: result.before.full.map((step) =>
        'note' in step.said ? { ...step, said: { ...step.said, note: 'anonymized' } } : step,
      ),
    });
  });

  it('makes up only the notes that are there: a parcel without a number and a statement without a note get none', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const returnId = await bareStatement(db);
      const before = await snapshotOf(db, returnId);

      await cleanup(db, 'cleanup_return_personal');
      return { returnId, before, after: await snapshotOf(db, returnId) };
    });

    expect(result.before.head).toMatchObject({
      description: 'The box came open, call me on +380501234567.',
      closeNote: null,
    });
    expect(result.before.parcel).toMatchObject({
      carrier: null,
      trackingNumber: null,
      trackingUrl: null,
    });
    expect(result.after.head).toMatchObject({
      contactName: 'Recipient Customer',
      contactEmail: `return+${result.returnId}@example.com`,
      description: null,
      closeNote: null,
    });
    expect(result.after.parcel).toMatchObject({
      carrier: null,
      trackingNumber: null,
      trackingUrl: null,
    });
    expect(result.after.rows.map((row) => row.amountNote)).toEqual([null]);
    expect(notesOf(result.after)).toEqual([]);
    expect(result.after).toEqual(anonymised(result.before, result.returnId));
  });

  it('leaves a statement that is not closed, whatever the term', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const open = await openStatement(db);
      const before = await snapshotOf(db, open);

      await cleanup(db, 'cleanup_return_personal');
      return { before, after: await snapshotOf(db, open) };
    });

    expect(result.before.head.closedAt).toBeNull();
    expect(result.after).toEqual(result.before);
  });

  it.each([
    ['two days', 2],
    ['a year', 365],
  ])('keeps a statement closed today with a term of %s', async (_case, days) => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: days });
      const returnId = await fullStatement(db);
      const before = await snapshotOf(db, returnId);

      await cleanup(db, 'cleanup_return_personal');
      return { before, after: await snapshotOf(db, returnId) };
    });

    expect(result.after).toEqual(result.before);
  });

  it('does not touch the address and the browser: that is the term of the other function', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1, returnAddresses: 365 });
      const returnId = await bareStatement(db);

      await cleanup(db, 'cleanup_return_personal');
      return (await snapshotOf(db, returnId)).head;
    });

    expect(result).toMatchObject({ ip: REQUEST_IP, userAgent: REQUEST_AGENT });
  });

  // root sent the money of a refund of a late payment (or of one made by hand) another way: the note
  // of its line is the same kind of note as the one of a statement, kept for the same term from the
  // moment the line was written; the money and the rest of the line stay
  it('makes up the note of the money of a late payment sent another way once the term has passed', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const line = await lateMoneySentOutside(db, `pi_ret_${randomUUID()}`);
      const before = await moneyLineOf(db, line);

      await cleanup(db, 'cleanup_return_personal');
      const after = await moneyLineOf(db, line);
      await cleanup(db, 'cleanup_return_personal');
      return { before, after, again: await moneyLineOf(db, line) };
    });

    expect(result.before.note).toBe('Sent to the account ES91 2100 0418 4502 0005 1332.');
    expect(result.after).toEqual({ ...result.before, note: 'Sent outside the app' });
    expect(result.again).toEqual(result.after);
  });

  // the notes of the money outside the app tied to no statement: a compensation sent another way
  it.each([['a compensation sent another way', compensationSentOutside, 'Sent outside the app']])(
    'makes up the note of %s once the term has passed',
    async (_case, made, madeUp) => {
      const result = await inRoundedTx(async (db) => {
        await publishPolicy(db, { returnPersonal: 1 });
        const line = await made(db);
        const before = await moneyLineOf(db, line);

        await cleanup(db, 'cleanup_return_personal');
        const after = await moneyLineOf(db, line);
        await cleanup(db, 'cleanup_return_personal');
        return { before, after, again: await moneyLineOf(db, line) };
      });

      expect(result.before.note).toMatch(/ES91 2100 0418 4502 0005 1332/);
      expect(result.after).toEqual({ ...result.before, note: madeUp });
      expect(result.again).toEqual(result.after);
    },
  );

  it.each([
    ['two days', 2],
    ['a year', 365],
  ])(
    'keeps the note of the money of a late payment sent another way today with a term of %s',
    async (_case, days) => {
      const result = await inRoundedTx(async (db) => {
        await publishPolicy(db, { returnPersonal: days });
        const line = await lateMoneySentOutside(db, `pi_ret_${randomUUID()}`);

        await cleanup(db, 'cleanup_return_personal');
        return moneyLineOf(db, line);
      });

      expect(result.note).toBe('Sent to the account ES91 2100 0418 4502 0005 1332.');
    },
  );

  it('says how many statements it made anonymous, and none the second time', async () => {
    const result = await inRoundedTx(async (db) => {
      await publishPolicy(db, { returnPersonal: 1 });
      const full = await fullStatement(db);
      const bare = await bareStatement(db);
      await openStatement(db);

      const first = await cleaned(db, 'cleanup_return_personal');
      const afterFirst = [await snapshotOf(db, full), await snapshotOf(db, bare)];
      const second = await cleaned(db, 'cleanup_return_personal');
      return {
        first,
        second,
        afterFirst,
        afterSecond: [await snapshotOf(db, full), await snapshotOf(db, bare)],
      };
    });

    expect(result.first).toBeGreaterThanOrEqual(2);
    expect(result.second).toBe(0);
    // the second look changes nothing of what the first made
    expect(result.afterSecond).toEqual(result.afterFirst);
  });
});

describe('cartlify.cleanup_deleted_accounts_recipients', () => {
  const MANUAL: Partial<DeliveryData> = { apartment: '12', note: 'Call before you come' };
  const PICKED_UP: Partial<DeliveryData> = { ...PICKUP, note: 'Leave it at the desk' };

  const markDeleted = async (db: DbSession, who: TestUser, at: string) => {
    await db.as(rootActor());
    await db.rows(`update cartlify.users set "deletedAt" = ${at} where id = $1`, who.id);
  };

  const sentOrder = async (db: DbSession, who: TestUser, status: 'shipped' | 'delivered') => {
    const orderId = await paidFor(db, who, MANUAL);
    await ship(db, orderId, status);
    return orderId;
  };

  // the orders of the user that are done with: not paid yet, a cart, and one cancelled by a
  // statement that is closed. The cart is the last: a user has one cart
  async function doneOrders(db: DbSession, who: TestUser) {
    const waiting = await waitingOrderOf(db, who.id, [[product.variantId, 1]], {}, MANUAL);
    const pickup = await waitingOrderOf(db, who.id, [[product.variantId, 1]], {}, PICKED_UP);
    const cancelled = await paidFor(db, who, MANUAL);
    await cancelAndRefundIn(db, admin.id, cancelled);
    const cart = await cartOf(db, who.id, [[product.variantId, 1]], { delivery: MANUAL });
    return { waiting, pickup, cancelled, cart };
  }

  // the orders that are being worked: paid, on their way, and one delivered with a statement of
  // return that is open
  async function workedOrders(db: DbSession, who: TestUser) {
    const paid = await paidFor(db, who, MANUAL);
    const shipped = await sentOrder(db, who, 'shipped');
    const returned = await sentOrder(db, who, 'delivered');
    await statementOf(db, returned);
    return { paid, shipped, returned };
  }

  const waitingFor = (db: DbSession, who: TestUser) =>
    waitingOrderOf(db, who.id, [[product.variantId, 1]], {}, MANUAL);

  const deliveryOf = async (db: DbSession, orderId: number) => {
    await db.as(rootActor());
    const [row] = await db.rows<{ j: Json }>(
      `select to_jsonb(d) - 'updatedAt' as j from cartlify.order_deliveries as d where d."orderId" = $1`,
      orderId,
    );
    return row!.j;
  };

  const deliveriesOf = (db: DbSession, orderIds: number[]) =>
    Promise.all(orderIds.map((id) => deliveryOf(db, id)));

  const statusesOf = async (db: DbSession, orderIds: number[]) => {
    await db.as(rootActor());
    return (
      await db.rows<{ status: string }>(
        `select status::text as status from cartlify.orders where id = any($1::int[]) order by array_position($1::int[], id)`,
        orderIds,
      )
    ).map((row) => row.status);
  };

  const anonymised = (row: Json): Json => ({
    ...row,
    recipientFirstName: 'Recipient',
    recipientLastName: 'Customer',
    recipientPhone: '+10000000000',
    postalCode: null,
    apartment: null,
    note: null,
    city: row.method === 'manual' ? 'City' : null,
    street: row.method === 'manual' ? 'Street' : null,
    house: row.method === 'manual' ? '0' : null,
  });

  it('makes the recipient of the orders of a deleted account anonymous, the country, the method and the price stay', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const orders = await doneOrders(db, leaver);
      const ids = Object.values(orders);
      const statuses = await statusesOf(db, ids);
      await markDeleted(db, leaver, daysAgo(40));
      const before = await deliveriesOf(db, ids);
      await auditLineOf(db, orders.waiting, [
        { field: 'recipientPhone', old: '+380501234567', new: '+380501234568' },
        { field: 'country', old: 'UA', new: 'UA' },
      ]);

      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return {
        ids,
        statuses,
        before,
        after: await deliveriesOf(db, ids),
        meta: await auditMetaOf(db, orders.waiting),
      };
    });

    // none of them is paid or on its way
    expect(result.statuses).toEqual(['waiting', 'waiting', 'cancelled', 'pending']);
    // the recipient corrected by an admin goes from the admin log with it
    expect(result.meta).toEqual([
      [
        { field: 'recipientPhone', old: 'anonymized', new: 'anonymized' },
        { field: 'country', old: 'UA', new: 'UA' },
      ],
    ]);
    // a recipient with a name, a phone and an address is there before
    expect(result.before.map((row) => [row.recipientFirstName, row.recipientPhone])).toEqual(
      result.before.map(() => ['Anna', '+380501234567']),
    );
    expect(result.before[0]).toMatchObject({ method: 'manual', city: 'Kyiv', apartment: '12' });
    expect(result.before[1]).toMatchObject({
      method: 'pickup',
      city: null,
      note: 'Leave it at the desk',
    });
    // and made up after, the pickup without an address as before
    expect(result.after).toEqual(result.before.map(anonymised));
    expect(result.after[0]).toMatchObject({
      recipientFirstName: 'Recipient',
      recipientLastName: 'Customer',
      recipientPhone: '+10000000000',
      postalCode: null,
      city: 'City',
      street: 'Street',
      house: '0',
      apartment: null,
      note: null,
    });
    expect(result.after[1]).toMatchObject({
      method: 'pickup',
      city: null,
      street: null,
      house: null,
    });
  });

  it('takes the label of a parcel and the labels and the numbers of its boxes away with the recipient, of no other order', async () => {
    const BY_CARRIER: Partial<DeliveryData> = {
      ...MANUAL,
      method: 'carrier',
      carrierName: 'MockExpress',
      carrierService: 'Express',
      carrierConnection: '7001',
    };
    const byCarrier = (db: DbSession) =>
      paidOrderOf(db, leaver.id, admin.id, [[product.variantId, 1]], { flat: 6.5 }, BY_CARRIER);
    // a parcel of the delivery provider with its label, and its box with a label and a number
    const labelled = async (db: DbSession, orderId: number) => {
      await db.as(rootActor());
      const [parcel] = await db.rows<{ id: number }>(
        `insert into cartlify.order_shipments
           ("orderId", carrier, "trackingNumber", "providerParcelId", "labelUrl", state,
            "shippedAt")
         values ($1, 'MockExpress', $2, $2, 'https://cdn.example.com/labels/parcel.pdf',
           'created'::cartlify."ParcelState", null)
         returning id`,
        orderId,
        `MX${orderId}`,
      );
      const [item] = await db.rows<{ id: number }>(
        'select id from cartlify.order_items where "orderId" = $1 order by id limit 1',
        orderId,
      );
      await db.rows(
        `insert into cartlify.shipment_boxes
           ("shipmentId", number, "weightGrams", "lengthMm", "widthMm", "heightMm", items,
            "labelUrl", "trackingNumber")
         values ($1, 1, 1200, 300, 200, 100, $2::jsonb, 'https://cdn.example.com/labels/box.pdf',
           $3)`,
        parcel!.id,
        JSON.stringify([{ orderItemId: item!.id, quantity: 1 }]),
        `MXB${orderId}`,
      );
      return parcel!.id;
    };
    const labelsOf = async (db: DbSession, parcelId: number) => {
      await db.as(rootActor());
      const [row] = await db.rows<Record<'label' | 'number' | 'boxLabel' | 'boxNumber', unknown>>(
        `select s."labelUrl" as label, s."trackingNumber" as number, b."labelUrl" as "boxLabel",
           b."trackingNumber" as "boxNumber"
         from cartlify.order_shipments as s
         join cartlify.shipment_boxes as b on b."shipmentId" = s.id
         where s.id = $1`,
        parcelId,
      );
      return row!;
    };

    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const gone = await byCarrier(db);
      const goneParcel = await labelled(db, gone);
      await cancelAndRefundIn(db, admin.id, gone);
      const kept = await byCarrier(db);
      const keptParcel = await labelled(db, kept);
      await markDeleted(db, leaver, daysAgo(40));

      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return {
        gone,
        kept,
        goneLabels: await labelsOf(db, goneParcel),
        keptLabels: await labelsOf(db, keptParcel),
      };
    });

    // the number of the parcel itself stays, as the one of a send by hand
    expect(result.goneLabels).toEqual({
      label: null,
      number: `MX${result.gone}`,
      boxLabel: null,
      boxNumber: null,
    });
    // an order that is still worked keeps its recipient, and so its labels
    expect(result.keptLabels).toEqual({
      label: 'https://cdn.example.com/labels/parcel.pdf',
      number: `MX${result.kept}`,
      boxLabel: 'https://cdn.example.com/labels/box.pdf',
      boxNumber: `MXB${result.kept}`,
    });
  });

  it('keeps the recipient of an order that is paid or on its way, and of one with an open statement of return', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const orders = await workedOrders(db, leaver);
      const ids = Object.values(orders);
      const statuses = await statusesOf(db, ids);
      await markDeleted(db, leaver, daysAgo(40));
      const before = await deliveriesOf(db, ids);

      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return { statuses, before, after: await deliveriesOf(db, ids) };
    });

    expect(result.statuses).toEqual(['paid', 'shipped', 'delivered']);
    expect(result.after).toEqual(result.before);
  });

  // the public form asks for the name of the recipient: the buyer of a deleted account withdraws
  // with it until the end of the period, the longest grace of the shop counted in. The end of a
  // period that is over cannot be reached here: the database stamps the delivery with its own time
  it('keeps the recipient of a delivered order while its period of withdrawal may run, whatever its statement', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const delivered = await sentOrder(db, leaver, 'delivered');
      const answered = await sentOrder(db, leaver, 'delivered');
      const returnId = await statementOf(db, answered);
      await markDeleted(db, leaver, daysAgo(40));
      const before = await deliveriesOf(db, [delivered, answered]);

      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      const open = await deliveriesOf(db, [delivered, answered]);

      // the statement gets its goods and its money, and is closed
      const rows = await rowsOf(db, returnId);
      await receive(
        db,
        returnId,
        rows.map((row) => ({ itemId: row.id, quantity: row.quantity, goods: 'to_stock' })),
      );
      await refundReturnIn(db, admin.id, returnId);
      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return { before, open, closed: await deliveriesOf(db, [delivered, answered]) };
    });

    expect(result.open).toEqual(result.before);
    expect(result.closed).toEqual(result.before);
  });

  it('keeps the recipient of the orders of an account that lives and of one deleted lately', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const alive = await waitingFor(db, living);
      const lately = await waitingFor(db, leaver);
      const gone = await waitingFor(db, leaver2);
      await markDeleted(db, leaver, daysAgo(10));
      await markDeleted(db, leaver2, daysAgo(40));
      const before = await deliveriesOf(db, [alive, lately, gone]);

      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return { before, after: await deliveriesOf(db, [alive, lately, gone]) };
    });

    expect(result.after).toEqual([
      result.before[0],
      result.before[1],
      anonymised(result.before[2]!),
    ]);
  });

  it('cleans a day before the term ends, a minute short of that it waits', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const due = await waitingFor(db, leaver);
      const notYet = await waitingFor(db, leaver2);
      await markDeleted(db, leaver, daysAgo(29, 1));
      await markDeleted(db, leaver2, daysAgo(29, -1));
      const before = await deliveriesOf(db, [due, notYet]);

      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return { before, after: await deliveriesOf(db, [due, notYet]) };
    });

    expect(result.after).toEqual([anonymised(result.before[0]!), result.before[1]]);
  });

  it('cleans at once with a term of one day, and keeps the orders of an account deleted today with a term of two', async () => {
    const result = await inRolledBackTx(async (db) => {
      await pastFirstMillisecond(db);
      await publishPolicy(db, { recipient: 1 });
      const once = await waitingFor(db, leaver);
      await markDeleted(db, leaver, daysAgo(0, 1));
      const beforeOnce = await deliveryOf(db, once);
      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      const afterOnce = await deliveryOf(db, once);

      await publishPolicy(db, { recipient: 2 });
      const kept = await waitingFor(db, leaver2);
      await markDeleted(db, leaver2, daysAgo(0, 1));
      const beforeKept = await deliveryOf(db, kept);
      await cleanup(db, 'cleanup_deleted_accounts_recipients');
      return { beforeOnce, afterOnce, beforeKept, afterKept: await deliveryOf(db, kept) };
    });

    expect(result.afterOnce).toEqual(anonymised(result.beforeOnce));
    expect(result.afterKept).toEqual(result.beforeKept);
  });

  it('says how many deliveries it made anonymous, and has none the second time', async () => {
    const result = await inRolledBackTx(async (db) => {
      await publishPolicy(db, { recipient: 30 });
      const orders = await doneOrders(db, leaver);
      await markDeleted(db, leaver, daysAgo(40));

      const first = await cleaned(db, 'cleanup_deleted_accounts_recipients');
      const afterFirst = await deliveriesOf(db, Object.values(orders));
      const second = await cleaned(db, 'cleanup_deleted_accounts_recipients');
      return {
        first,
        second,
        afterFirst,
        afterSecond: await deliveriesOf(db, Object.values(orders)),
      };
    });

    expect(result.first).toBeGreaterThanOrEqual(4);
    expect(result.second).toBe(0);
    expect(result.afterSecond).toEqual(result.afterFirst);
  });
});

describe('cartlify.cleanup_tax_document_buyers', () => {
  // The database dates a document itself, and keeps it as it was made: the superuser of the test
  // container dates the documents of a test back (inSuperuserTx), the rest is the session of a
  // role as the other cleanups have it. A paid order of a shop that makes an invoice of every
  // order and registers its receipt at the payment: the invoice and its receipt
  async function documentsOf(db: DbSession) {
    await invoiceShopOf(db, root.id, 'every_order');
    await receiptMomentOf(db, root.id, 'payment');
    const orderId = await invoicedOrderOf(db, {
      buyerId: buyer.id,
      adminId: admin.id,
      variantId: product.variantId,
    });
    return orderId;
  }

  const dateBack = async (db: DbSession, orderId: number, at: string) => {
    await db.as(asSystem());
    await db.rows(
      `update cartlify.tax_documents set "createdAt" = ${at} where "orderId" = $1`,
      orderId,
    );
  };

  const copiesOf = async (db: DbSession, orderId: number) => {
    await db.as(adminActor());
    return db.rows<{ kind: string; buyer: Json; seller: Json; lines: Json; gross: number }>(
      `select kind::text as kind, buyer, seller, lines, gross::float8 as gross
       from cartlify.tax_documents where "orderId" = $1 order by id`,
      orderId,
    );
  };

  it('empties the copy of the buyer of the documents older than the term, and keeps the rest of them', async () => {
    const result = await inSuperuserTx(async (owner) => {
      const db = asDbSession(owner);
      const old = await documentsOf(db);
      const recent = await documentsOf(db);
      await publishPolicy(db, { taxDocuments: 30 });
      await dateBack(db, old, daysAgo(30));
      await dateBack(db, recent, daysAgo(20));
      const before = await copiesOf(db, old);
      const count = await cleaned(db, 'cleanup_tax_document_buyers');
      return { before, old: await copiesOf(db, old), recent: await copiesOf(db, recent), count };
    });

    expect(result.before.map((d) => d.kind)).toEqual(['invoice', 'receipt']);
    expect(result.before[0]!.buyer).toMatchObject({ country: expect.any(String) });
    expect(result.old.map((d) => d.buyer)).toEqual([{}, {}]);
    // what the document says of the sale stays: the seller, the lines, the sums
    expect(result.old.map(({ buyer: _buyer, ...rest }) => rest)).toEqual(
      result.before.map(({ buyer: _buyer, ...rest }) => rest),
    );
    expect(result.recent.map((d) => d.buyer)).not.toContainEqual({});
    expect(result.count).toBeGreaterThanOrEqual(2);
  });

  it('cleans a day before the term ends, a minute short of that it waits', async () => {
    const result = await inSuperuserTx(async (owner) => {
      const db = asDbSession(owner);
      const due = await documentsOf(db);
      const early = await documentsOf(db);
      await publishPolicy(db, { taxDocuments: 30 });
      await dateBack(db, due, daysAgo(29, 1));
      await dateBack(db, early, daysAgo(29, -1));
      await cleanup(db, 'cleanup_tax_document_buyers');
      return { due: await copiesOf(db, due), early: await copiesOf(db, early) };
    });

    expect(result.due.map((d) => d.buyer)).toEqual([{}, {}]);
    expect(result.early.map((d) => d.buyer)).not.toContainEqual({});
  });

  it('says how many documents it emptied, and has none the second time', async () => {
    const counts = await inSuperuserTx(async (owner) => {
      const db = asDbSession(owner);
      const old = await documentsOf(db);
      await publishPolicy(db, { taxDocuments: 30 });
      await dateBack(db, old, daysAgo(31));
      const first = await cleaned(db, 'cleanup_tax_document_buyers');
      return { first, second: await cleaned(db, 'cleanup_tax_document_buyers') };
    });

    expect(counts.first).toBeGreaterThanOrEqual(2);
    expect(counts.second).toBe(0);
  });
});
