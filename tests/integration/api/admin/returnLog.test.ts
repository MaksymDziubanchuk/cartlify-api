import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { FastifyInstance } from 'fastify';

import { prisma } from '@db/client.js';
import { RETURN_LOG_EVENTS } from '@config/journalEvents.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { inCommittedTx, type Actor, type DbSession } from '../../../helpers/db.js';
import { itemIdsOf } from '../../../helpers/dbMoney.js';
import { paidOrderOf } from '../../../helpers/dbOrders.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';

// GET /api/admin/return-log and its groups: the steps of the statements of return. Four statements
// are made the way the app does it (the buyer, an admin, root, and the system alone), and the journal
// is read by its filters, sorts, columns, csv and groups. What each step writes is in
// tests/integration/db/returnSteps.test.ts; the engine every journal shares is in journals.test.ts.
// Other files write lines at the same time: a test narrows the journal to the orders of this one

let app: FastifyInstance;
let buyer: TestUser;
let admin: TestUser;
let root: TestUser;

type Made = { orderId: number; returnId: number };
let byBuyer: Made;
let byAdmin: Made;
let byRoot: Made;
let bySystem: Made;

const AGENT = 'Cartlify return log test browser';

type Line = {
  id: number;
  createdAt: string;
  actorId: number | null;
  actor: { id: number; name: string | null; email: string | null; role: string } | null;
  actorRole: string | null;
  returnId: number;
  code: string;
  orderId: number;
  event: string;
  ip: string | null;
  userAgent: string | null;
  changes: Array<{ field: string }>;
};

// a statement of a sent order made by the actor given, in a request with an address
async function statementBy(
  db: DbSession,
  variantId: number,
  actor: Actor,
  source: string,
): Promise<Made> {
  const orderId = await paidOrderOf(db, buyer.id, admin.id, [[variantId, 1]]);
  const [itemId] = await itemIdsOf(db, admin.id, orderId);
  await db.rows(
    `update cartlify.orders set status = 'shipped' where id = $1 returning id`,
    orderId,
  );
  await db.as(actor);
  await db.rows(
    `select set_config('cartlify.request_ip', '10.20.30.40', true),
            set_config('cartlify.request_user_agent', $1, true)`,
    AGENT,
  );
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
  return { orderId, returnId: row!.id };
}

beforeAll(async () => {
  app = await startApp();
  buyer = await createUser({ name: 'Return log buyer' });
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT', name: 'Return log root' });
  const product = await createProduct({ price: 10, stock: 20 });
  const make = (actor: Actor, source: string) =>
    inCommittedTx((db) => statementBy(db, product.variantId, actor, source));

  byBuyer = await make({ role: 'USER', userId: buyer.id }, 'account');
  byAdmin = await make({ role: 'ADMIN', userId: admin.id }, 'admin');
  byRoot = await make({ role: 'ROOT', userId: root.id }, 'admin');
  bySystem = await make({ role: 'ADMIN' }, 'form_code');
  // a second step of one statement
  await inCommittedTx(async (db) => {
    await db.as({ role: 'ADMIN', userId: admin.id });
    await db.rows(
      'select 1 as done from cartlify.confirm_return_proof($1::int, 0::numeric)',
      byAdmin.returnId,
    );
  });
});

afterAll(async () => {
  try {
    await stopApp();
    await closeSessions([buyer.id, admin.id, root.id]);
  } finally {
    await prisma.$disconnect();
  }
});

const get = (query: string, actor: TestUser | null = admin, path = 'return-log') =>
  app.inject({
    method: 'GET',
    url: `/api/admin/${path}?${query}`,
    headers: actor ? { cookie: accessCookie(actor) } : {},
  });

async function read(query: string, actor: TestUser = admin) {
  const res = await get(query, actor);
  expect(res.statusCode).toBe(200);
  return res.json() as { items: Line[]; total: number };
}

const ofAll = () => [byBuyer, byAdmin, byRoot, bySystem];

// the lines of this file that a query finds, whatever other files wrote
async function found(query: string, actor: TestUser = admin) {
  const own = new Set(ofAll().map((made) => made.returnId));
  const { items } = await read(`${query}&limit=100`, actor);
  return items.filter((line) => own.has(line.returnId));
}

describe('a line of the journal', () => {
  it('gives the statement with its code and order, the step, and the buyer with the address', async () => {
    const { items, total } = await read(`returnId=${byBuyer.returnId}`);

    expect(total).toBe(1);
    expect(items).toEqual([
      {
        id: expect.any(Number),
        createdAt: expect.any(String),
        actorId: buyer.id,
        actor: { id: buyer.id, name: 'Return log buyer', email: buyer.email, role: 'USER' },
        actorRole: 'USER',
        returnId: byBuyer.returnId,
        code: `W${byBuyer.orderId}-1`,
        orderId: byBuyer.orderId,
        event: 'return.create',
        ip: '10.20.30.40',
        userAgent: AGENT,
        changes: expect.arrayContaining([{ field: 'source', old: null, new: 'account' }]),
      },
    ]);
  });

  it('has no account, no role and no address for the system', async () => {
    const { items } = await read(`returnId=${bySystem.returnId}`);

    expect(items).toEqual([
      expect.objectContaining({
        actorId: null,
        actor: null,
        actorRole: null,
        ip: null,
        userAgent: null,
      }),
    ]);
  });
});

describe('the filters', () => {
  it.each([
    ['the order', () => `orderId=${byAdmin.orderId}`, () => [byAdmin, byAdmin]],
    ['the buyer who took the step', () => `actorId=${buyer.id}`, () => [byBuyer]],
    ['the role', () => `actorRole=USER&orderId=${byBuyer.orderId}`, () => [byBuyer]],
    ['the event', () => `events=return.proof_confirm&orderId=${byAdmin.orderId}`, () => [byAdmin]],
    ['the address', () => `ip=10.20.30.40&actorId=${buyer.id}`, () => [byBuyer]],
    ['a part of the browser', () => `userAgent=return%20LOG&actorId=${buyer.id}`, () => [byBuyer]],
    [
      'filters that cannot hold together',
      () => `orderId=${byAdmin.orderId}&actorId=${buyer.id}`,
      () => [],
    ],
  ])('keep the lines of %s', async (_case, query, expected) => {
    const lines = await found(query());

    expect(lines.map((line) => line.returnId)).toEqual(expected().map((made) => made.returnId));
  });

  it.each([
    ['events=return.unknown', 'LOG_EVENTS_INVALID'],
    ['columns=meta', 'LOG_COLUMNS_INVALID'],
    ['returnId=0', 'VALIDATION_ERROR'],
  ])('refuse %s', async (query, code) => {
    const res = await get(query);

    expect([res.statusCode, (res.json() as { errorCode: string }).errorCode]).toEqual([400, code]);
  });
});

describe('who reads the journal', () => {
  it.each([
    ['a customer', () => buyer, 403],
    ['a visitor', () => null, 403],
  ])('refuses %s', async (_who, actor, status) => {
    expect((await get('', actor())).statusCode).toBe(status);
    expect((await get('groupBy=event', actor(), 'return-log/groups')).statusCode).toBe(status);
  });

  it('hides who root is from an admin, who finds no line of root by its account or role', async () => {
    const [seen] = (await read(`returnId=${byRoot.returnId}`)).items;
    const [shown] = (await read(`returnId=${byRoot.returnId}`, root)).items;

    expect(seen).toMatchObject({ id: shown!.id, actorId: 0, actorRole: 'ROOT' });
    expect(JSON.stringify(seen)).not.toContain(root.email);
    expect(JSON.stringify(seen)).not.toContain('Return log root');
    expect(shown).toMatchObject({ actorId: root.id, actor: { email: root.email } });

    for (const query of [`actorId=${root.id}`, `actorRole=ROOT&orderId=${byRoot.orderId}`]) {
      expect(await found(query)).toEqual([]);
      expect(await found(query, root)).toHaveLength(1);
    }
  });

  // the buyer is found by the order: the line of an admin names nobody else
  it.each(['', '&format=csv'])(
    'keeps in the access log who saw the buyer of the order (%s)',
    async (format) => {
      const reader = await createUser({ role: 'ADMIN' });
      const res = await get(`returnId=${byAdmin.returnId}&columns=id,orderId${format}`, reader);
      expect(res.statusCode).toBe(200);

      const seen = await app.inject({
        method: 'GET',
        url: `/api/root/access-log?personId=${buyer.id}&actorId=${reader.id}`,
        headers: { cookie: accessCookie(root) },
      });
      await closeSessions([reader.id]);
      expect(seen.json().items).toMatchObject([
        { kind: 'list', place: 'return_log', personIds: [buyer.id] },
      ]);
    },
  );
});

describe('the csv file', () => {
  it('has every line of the filters with its columns', async () => {
    const res = await get(`orderId=${byAdmin.orderId}&format=csv&sortBy=id&sortOrder=asc`);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const [header, ...lines] = res.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split(/\r?\n/);
    expect(header!.replaceAll('"', '').split(/[,;]/)).toEqual([
      'id',
      'createdAt',
      'actorId',
      'actorName',
      'actorEmail',
      'actorRole',
      'returnId',
      'code',
      'orderId',
      'event',
      'ip',
      'userAgent',
      'changes',
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(`W${byAdmin.orderId}-1`);
    expect(lines[0]).toContain('return.create');
    expect(lines[1]).toContain('return.proof_confirm');
  });
});

describe('GET /api/admin/return-log/groups', () => {
  const groups = async (query: string, actor: TestUser = admin) => {
    const res = await get(query, actor, 'return-log/groups');
    expect(res.statusCode).toBe(200);
    return res.json() as { items: Record<string, unknown>[]; total: number };
  };

  it('takes the lines of the filters together by their keys', async () => {
    const { items } = await groups(
      `orderId=${byAdmin.orderId}&groupBy=returnId,event&sortBy=event&sortOrder=asc`,
    );

    expect(items).toEqual([
      { returnId: byAdmin.returnId, event: 'return.create', count: 1 },
      { returnId: byAdmin.returnId, event: 'return.proof_confirm', count: 1 },
    ]);
  });

  it('keeps root one group of the hidden id for an admin, and the system the one without an account', async () => {
    const of = async (made: Made, actor: TestUser) =>
      (await groups(`orderId=${made.orderId}&groupBy=actorId,actorRole`, actor)).items;

    expect(await of(byRoot, admin)).toEqual([{ actorId: 0, actorRole: 'ROOT', count: 1 }]);
    expect(await of(byRoot, root)).toEqual([{ actorId: root.id, actorRole: 'ROOT', count: 1 }]);
    expect(await of(bySystem, admin)).toEqual([{ actorId: null, actorRole: null, count: 1 }]);
  });

  it('gives every group as a csv file', async () => {
    const res = await get(
      `orderId=${byAdmin.orderId}&groupBy=event&format=csv`,
      admin,
      'return-log/groups',
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('return.proof_confirm');
  });

  it.each(['', 'groupBy=ip', 'groupBy=event&sortBy=amount'])('refuses "%s"', async (query) => {
    expect((await get(query, admin, 'return-log/groups')).statusCode).toBe(400);
  });
});

describe('GET /api/admin/log-events', () => {
  it('lists the steps of the statements, with none of a line from before the events', async () => {
    const res = await get('', admin, 'log-events');

    expect((res.json() as { returnLog: string[] }).returnLog).toEqual([...RETURN_LOG_EVENTS]);
    expect(RETURN_LOG_EVENTS).not.toContain('legacy.unknown');
  });
});
