import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { setAdminContext, setUserContext } from '@db/dbContext.service.js';

import { writeSystemFailure } from '@db/systemLog.helper.js';

import { accessCookie, signIn } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf } from '../../../helpers/csrf.js';
import {
  closeSessions,
  createAccountLog,
  createProduct,
  createUser,
  createVariant,
  deleteProductFromCatalog,
  type TestUser,
} from '../../../helpers/factories.js';
import { testTx } from '../../../helpers/db.js';
import { markVariantDeleted } from '../../../helpers/variants.js';

// the journals an admin reads (GET /api/admin/audit-log, /price-log, /account-log): each sorts by any
// simple column both ways, reads a period, takes some events and some columns, gives a csv file,
// and pages by a cursor that holds its sort. Admin and root read the same lines with the same
// filters; what a journal knows about the account of root is left out for an admin. Other files
// write lines at the same time: a test narrows the journal to the lines of its own admin, product
// or user. The log of consents has a file of its own (it needs the versions in force)

let app: FastifyInstance;
let admin: TestUser;
let root: TestUser;
let buyer: TestUser;
const userIds: number[] = [];
let csrf: Awaited<ReturnType<typeof getCsrf>>;

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await newUser({ role: 'ADMIN' });
  root = await newUser({ role: 'ROOT' });
  buyer = await newUser();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const read = (path: string, query: string, actor: TestUser = admin) =>
  app.inject({
    method: 'GET',
    url: `/api/admin/${path}?${query}`,
    headers: { cookie: accessCookie(actor) },
  });

type Page = {
  items: Record<string, unknown>[];
  total: number;
  limit: number;
  nextCursor: string | null;
};

async function pageOf(path: string, query: string, actor: TestUser = admin): Promise<Page> {
  const res = await read(path, query, actor);
  expect(res.statusCode).toBe(200);
  return res.json() as Page;
}

// every line of a list in one page, or walking it one line at a time
const all = (path: string, query: string, actor?: TestUser) =>
  pageOf(path, `${query}&limit=100`, actor);

async function walk(path: string, query: string): Promise<Record<string, unknown>[]> {
  const seen: Record<string, unknown>[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await pageOf(path, `${query}&limit=1${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);

  return seen;
}

const DAY = 86_400_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- what each journal is made of

type Journal = {
  name: string;
  path: string;
  sorts: string[];
  columns: string[];
  // the lines of a test of its own, and the query that finds only them
  seed: () => Promise<{ narrow: string; events: string[] }>;
  // the csv header for the columns asked for
  header: (columns: string[]) => string;
  // the filters of the other columns, each with the lines of the seed it keeps
  filters: [string, (line: Record<string, unknown>) => boolean][];
  // a journal that began with its events has no event of the lines from before them
  legacy?: false;
};

type AuditSeed = {
  entityType: string;
  entityId: number | null;
  action: string;
  event: string;
  ip: string | null;
};

// a line of the admin log written by the database function, in the name of the admin
async function auditLine(who: TestUser, line: AuditSeed, userAgent: string | null = null) {
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: who.id, role: who.role });
    if (line.ip) await tx.$executeRaw`select set_config('cartlify.request_ip', ${line.ip}, true)`;
    if (userAgent) {
      await tx.$executeRaw`select set_config('cartlify.request_user_agent', ${userAgent}, true)`;
    }
    await tx.$executeRaw`select cartlify.log_admin_action(
      ${who.id}::int, ${who.role}::cartlify."Role", ${line.entityType}::cartlify."AuditEntityType",
      ${line.entityId}::int, ${line.action}::cartlify."AuditAction", ${line.event},
      ${JSON.stringify([{ field: 'name', old: 'a', new: 'b' }])}::jsonb)`;
  });
  // a line of its own moment
  await sleep(5);
}

// the ids of the things the seed lines are about are far past any row of the other test files: the
// lines of the other files are read by the id of a product or an order, and a seed line with a small
// id would be taken for one of theirs
const FAR = 2_000_000_000;

const AUDIT_LINES: AuditSeed[] = [
  {
    entityType: 'product',
    entityId: FAR + 11,
    action: 'PRODUCT_UPDATE',
    event: 'product.update',
    ip: '203.0.113.1',
  },
  {
    entityType: 'order',
    entityId: FAR + 22,
    action: 'ORDER_STATUS_CHANGE',
    event: 'order.ship',
    ip: null,
  },
  {
    entityType: 'product',
    entityId: FAR + 33,
    action: 'PRODUCT_DELETE',
    event: 'product.delete',
    ip: '203.0.113.9',
  },
  { entityType: 'other', entityId: null, action: 'OTHER', event: 'category.create', ip: null },
];

const AUDIT: Journal = {
  name: 'the admin log',
  path: 'audit-log',
  sorts: [
    'id',
    'createdAt',
    'actorId',
    'actorRole',
    'action',
    'event',
    'entityType',
    'entityId',
    'ip',
    'userAgent',
  ],
  columns: [
    'id',
    'createdAt',
    'actorId',
    'actor',
    'actorRole',
    'action',
    'event',
    'entityType',
    'entityId',
    'ip',
    'userAgent',
    'changes',
  ],
  seed: async () => {
    const owner = await newUser({ role: 'ADMIN' });
    for (const [index, line] of AUDIT_LINES.entries()) {
      await auditLine(owner, line, line.ip ? `Browser ${index}` : null);
    }
    return { narrow: `actorId=${owner.id}`, events: AUDIT_LINES.map((line) => line.event) };
  },
  filters: [
    ['ip=203.0.113.9', (line) => line.ip === '203.0.113.9'],
    [
      'userAgent=BROWSER%200',
      (line) =>
        String(line.userAgent ?? '')
          .toLowerCase()
          .includes('browser 0'),
    ],
  ],
  header: (columns) =>
    columns
      .flatMap((column) => (column === 'actor' ? ['actorName', 'actorEmail'] : [column]))
      .join(','),
};

const PRICE_LINES = [
  { oldPrice: 10, newPrice: 12, mode: 'fixed', value: 2, event: 'price.set', endsAt: null },
  { oldPrice: 12, newPrice: 9, mode: 'fixed', value: -3, event: 'price.set_batch', endsAt: null },
  { oldPrice: 9, newPrice: 8.1, mode: 'percent', value: -10, event: 'price.bulk', endsAt: null },
  {
    oldPrice: 8.1,
    newPrice: 7.2,
    mode: 'percent',
    value: -11.11,
    event: 'price.sale_start',
    endsAt: new Date(Date.now() + 3 * DAY).toISOString(),
  },
];

// a line of the log of prices, written the way the app writes it: by the function of the database,
// about a variant, in the name of the actor
async function priceLine(who: TestUser, variantId: number, line: (typeof PRICE_LINES)[number]) {
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: who.id, role: who.role });
    await tx.$executeRaw`select cartlify.log_variant_price_change(
      ${variantId}::int, ${line.oldPrice}::numeric, ${line.newPrice}::numeric,
      ${line.mode}::cartlify."PriceChangeMode", ${line.value}::numeric, ${line.event},
      (${line.endsAt}::timestamptz at time zone 'UTC'))`;
  });
  await sleep(5);
}

const PRICE: Journal = {
  name: 'the log of prices',
  path: 'price-log',
  sorts: [
    'id',
    'createdAt',
    'productId',
    'variantId',
    'actorId',
    'event',
    'oldPrice',
    'newPrice',
    'mode',
    'value',
    'endsAt',
  ],
  columns: [
    'id',
    'createdAt',
    'productId',
    'product',
    'variantId',
    'variant',
    'actorId',
    'actor',
    'event',
    'oldPrice',
    'newPrice',
    'mode',
    'value',
    'endsAt',
  ],
  seed: async () => {
    const owner = await newUser({ role: 'ADMIN' });
    const product = await createProduct({ price: 10 });
    for (const line of PRICE_LINES) await priceLine(owner, product.variantId, line);
    return {
      narrow: `productId=${product.id}&actorId=${owner.id}`,
      events: PRICE_LINES.map((line) => line.event),
    };
  },
  filters: [
    ['oldPriceTo=9', (line) => Number(line.oldPrice) <= 9],
    [
      'newPriceFrom=8.1&newPriceTo=9',
      (line) => Number(line.newPrice) >= 8.1 && Number(line.newPrice) <= 9,
    ],
    [
      `endsFrom=${new Date(Date.now() + DAY).toISOString()}`,
      (line) => line.endsAt !== null && new Date(String(line.endsAt)).getTime() > Date.now() + DAY,
    ],
  ],
  header: (columns) =>
    columns
      .flatMap((column) => {
        if (column === 'product') return ['productName'];
        if (column === 'variant') return ['variantName', 'variantSku'];
        if (column === 'actor') return ['actorName', 'actorEmail'];
        return [column];
      })
      .join(','),
};

const LOGIN_LINES = [
  { event: 'login.password', ipAddress: '198.51.100.1', userAgent: 'Agent a' },
  { event: 'login.google', ipAddress: null, userAgent: null },
  { event: 'login.github', ipAddress: '198.51.100.7', userAgent: 'Agent c' },
  { event: 'login.linkedin', ipAddress: '198.51.100.3', userAgent: null },
];

const LOGIN: Journal = {
  name: 'the account log',
  path: 'account-log',
  sorts: ['id', 'createdAt', 'userId', 'email', 'role', 'ipAddress', 'userAgent', 'event', 'count'],
  columns: [
    'id',
    'createdAt',
    'userId',
    'user',
    'email',
    'role',
    'ipAddress',
    'userAgent',
    'event',
    'count',
    'meta',
  ],
  seed: async () => {
    const person = await newUser();
    for (const [index, line] of LOGIN_LINES.entries()) {
      await createAccountLog(
        person,
        new Date(Date.now() - (LOGIN_LINES.length - index) * 60_000),
        line,
      );
    }
    return { narrow: `userId=${person.id}`, events: LOGIN_LINES.map((line) => line.event) };
  },
  filters: [
    ['ip=198.51.100.7', (line) => line.ipAddress === '198.51.100.7'],
    [
      'userAgent=AGENT%20A',
      (line) =>
        String(line.userAgent ?? '')
          .toLowerCase()
          .includes('agent a'),
    ],
  ],
  header: (columns) =>
    columns
      .flatMap((column) => (column === 'user' ? ['userName', 'userDeleted'] : [column]))
      .join(','),
};

// ---------------------------------------------------------------- the same for each journal

// a value to compare: numbers as numbers, the rest as text
const comparable = (value: unknown) =>
  value === null || value === undefined ? null : typeof value === 'number' ? value : String(value);

// the lines are in the order of the column, the lines without a value last, whichever way it goes
function expectSorted(items: Record<string, unknown>[], column: string, order: 'asc' | 'desc') {
  const values = items.map((item) => comparable(item[column]));
  const present = values.filter((value) => value !== null);
  const firstNull = values.indexOf(null);
  if (firstNull >= 0) expect(values.slice(firstNull).every((value) => value === null)).toBe(true);

  const ordered = [...present].sort((a, b) => (a! < b! ? -1 : a! > b! ? 1 : 0));
  if (order === 'desc') ordered.reverse();
  expect(present).toEqual(ordered);
}

// the lines of the system log a test writes, as the automation writes them (the system context)
const SYSTEM_LINES = [
  { event: 'order.reservation_expired', outcome: 'done', errorCode: null },
  { event: 'payment.order_paid', outcome: 'done', errorCode: null },
  { event: 'worker.failed', outcome: 'failed', errorCode: 'PROVIDER_DOWN' },
  { event: 'parcel.state_change', outcome: 'done', errorCode: null },
];

const SYSTEM: Journal = {
  name: 'the system log',
  path: 'system-log',
  sorts: [
    'id',
    'createdAt',
    'source',
    'entityType',
    'entityId',
    'action',
    'event',
    'outcome',
    'errorCode',
    'count',
  ],
  columns: [
    'id',
    'createdAt',
    'source',
    'entityType',
    'entityId',
    'action',
    'event',
    'meta',
    'outcome',
    'errorCode',
    'count',
  ],
  seed: async () => {
    // the lines name a thing of their own: an id no other test has
    const entityId = 900_000_000 + Math.floor(Math.random() * 90_000_000);
    for (const line of SYSTEM_LINES) {
      await testTx(async (tx) => {
        await setAdminContext(tx);
        await tx.$executeRaw`select cartlify.log_system_action(
          'worker.order_timeout', 'order', ${entityId}::int, 'ORDER_STATUS_CHANGE', ${line.event},
          '[]'::jsonb, ${line.outcome}::cartlify."SystemOutcome", ${line.errorCode})`;
      });
    }
    return {
      narrow: `entityType=order&entityId=${entityId}`,
      events: SYSTEM_LINES.map((line) => line.event),
    };
  },
  filters: [
    ['outcome=failed', (line) => line.outcome === 'failed'],
    ['errorCode=PROVIDER_DOWN', (line) => line.errorCode === 'PROVIDER_DOWN'],
  ],
  header: (columns) => columns.join(','),
  legacy: false,
};

describe.each([AUDIT, PRICE, LOGIN, SYSTEM])('$name', (journal) => {
  it('gives every column of every line unless columns are asked for, newest first by default', async () => {
    const { narrow } = await journal.seed();

    const page = await all(journal.path, narrow);

    expect(page.total).toBe(4);
    expect(page.items).toHaveLength(4);
    for (const item of page.items)
      expect(Object.keys(item).sort()).toEqual([...journal.columns].sort());
    expectSorted(page.items, 'createdAt', 'desc');
  });

  // one filter for every other column (the journals for the analysis, 13.11.2026)
  it('keeps the lines of the filters of the other columns, every one of them', async () => {
    const { narrow } = await journal.seed();
    const every = (await all(journal.path, narrow)).items;

    for (const [filter, keeps] of journal.filters) {
      const kept = (await all(journal.path, `${narrow}&${filter}`)).items;
      const expected = every.filter(keeps).map((line) => line.id);
      expect(expected.length).toBeGreaterThan(0);
      expect(kept.map((line) => line.id).sort()).toEqual(expected.sort());
    }
  });

  it('sorts by every simple column both ways, and the cursor walks the lines in the same order', async () => {
    const { narrow } = await journal.seed();

    for (const sortBy of journal.sorts) {
      for (const sortOrder of ['asc', 'desc'] as const) {
        const query = `${narrow}&sortBy=${sortBy}&sortOrder=${sortOrder}`;

        const whole = await all(journal.path, query);
        const walked = await walk(journal.path, query);

        expect(whole.items).toHaveLength(4);
        expectSorted(whole.items, sortBy, sortOrder);
        // the same lines in the same order, page by page
        expect(walked.map((item) => item.id)).toEqual(whole.items.map((item) => item.id));
      }
    }
  });

  it('gives the columns asked for, in the page and in the csv', async () => {
    const { narrow } = await journal.seed();
    const asked = ['event', 'id'];

    const page = await all(journal.path, `${narrow}&columns=${asked.join(',')}`);
    const csv = await read(journal.path, `${narrow}&columns=${asked.join(',')}&format=csv`);

    for (const item of page.items) expect(Object.keys(item).sort()).toEqual(['event', 'id']);
    const lines = csv.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    // the order of the journal, not the order of the request
    expect(lines[0]).toBe(journal.header(['id', 'event']));
    expect(lines).toHaveLength(5);
  });

  it('gives the csv of every line with the header of all the columns', async () => {
    const { narrow } = await journal.seed();

    const csv = await read(journal.path, `${narrow}&format=csv&sortBy=event`);

    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toContain(`cartlify-`);
    const lines = csv.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(journal.header(journal.columns));
    expect(lines).toHaveLength(5);
  });

  it('keeps the lines of the events asked for and counts only them', async () => {
    const { narrow, events } = await journal.seed();

    const some = await all(journal.path, `${narrow}&events=${events[0]},${events[2]}`);
    const none = await all(
      journal.path,
      `${narrow}&events=${journal.legacy === false ? events[1] : 'legacy.unknown'}`,
    );

    expect(some.total).toBe(2);
    expect(some.items.map((item) => item.event).sort()).toEqual([events[0], events[2]].sort());
    expect(none.total).toBe(journal.legacy === false ? 1 : 0);
  });

  it('refuses a column or an event the journal has not, and names what it has', async () => {
    const column = await read(journal.path, 'columns=id,secret');
    const event = await read(journal.path, 'events=product.update,nothing.here');

    expect(column.statusCode).toBe(400);
    expect(column.json()).toMatchObject({
      errorCode: 'LOG_COLUMNS_INVALID',
      details: { columns: ['secret'], allowed: journal.columns },
    });
    expect(event.statusCode).toBe(400);
    expect(event.json()).toMatchObject({
      errorCode: 'LOG_EVENTS_INVALID',
      details: { events: expect.arrayContaining(['nothing.here']) },
    });
  });

  it('refuses a sort by a column the journal does not sort by', async () => {
    const res = await read(journal.path, 'sortBy=changes');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('reads a period: from taken in, to left out', async () => {
    const { narrow } = await journal.seed();
    const now = Date.now();

    const inside = await all(
      journal.path,
      `${narrow}&from=${new Date(now - 2 * DAY).toISOString()}&to=${new Date(now + DAY).toISOString()}`,
    );
    const before = await all(journal.path, `${narrow}&to=${new Date(now - 2 * DAY).toISOString()}`);
    const after = await all(
      journal.path,
      `${narrow}&from=${new Date(now + 2 * DAY).toISOString()}`,
    );

    expect(inside.total).toBe(4);
    expect(before.total).toBe(0);
    expect(after.total).toBe(0);
  });

  it('refuses a cursor made for another sort', async () => {
    const { narrow } = await journal.seed();
    const first = await pageOf(journal.path, `${narrow}&limit=1&sortBy=event`);

    const res = await read(journal.path, `${narrow}&limit=1&sortBy=id&cursor=${first.nextCursor}`);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'CURSOR_INVALID' });
  });

  it('refuses a customer', async () => {
    const res = await read(journal.path, '', buyer);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });

  it('refuses a period that ends before it starts', async () => {
    const res = await read(
      journal.path,
      'from=2026-10-02T00:00:00.000Z&to=2026-10-01T00:00:00.000Z',
    );

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'INVALID_STATS_PERIOD' });
  });
});

// ---------------------------------------------------------------- root is hidden from an admin

describe('what the journals say of root', () => {
  // an admin sees the lines root sees, with the same filters; the id and the role of root, so the
  // admin knows which root to ask, and in place of its email, name, address and browser the word hidden
  const hiddenAccount = (id: number = root.id) => ({ id, email: 'hidden', role: 'ROOT' });
  const nameHidden = (name: unknown) => expect([null, 'hidden']).toContain(name);

  it('hides who root is in the admin log from an admin, and shows it to root', async () => {
    const productId = (await createProduct({ price: 10 })).id;
    await auditLine(
      root,
      {
        entityType: 'product',
        entityId: productId,
        action: 'PRODUCT_UPDATE',
        event: 'product.update',
        ip: '203.0.113.50',
      },
      'Root browser',
    );
    const query = `entityType=product&entityId=${productId}`;

    const seenByAdmin = (await all('audit-log', query)).items[0]!;
    const seenByRoot = (await all('audit-log', query, root)).items[0]!;

    expect(seenByAdmin).toMatchObject({
      actorId: root.id,
      actor: hiddenAccount(),
      // the role and the id stay: the admin knows which root did it, not its person
      actorRole: 'ROOT',
      event: 'product.update',
      entityId: productId,
      ip: 'hidden',
      userAgent: 'hidden',
    });
    nameHidden((seenByAdmin.actor as { name: unknown }).name);
    expect(seenByRoot).toMatchObject({
      actorId: root.id,
      actor: { id: root.id, email: root.email, role: 'ROOT' },
      ip: '203.0.113.50',
      userAgent: 'Root browser',
    });
    // the same fields for both: only the values differ
    expect(Object.keys(seenByAdmin).sort()).toEqual(Object.keys(seenByRoot).sort());
  });

  it.each(['ip', 'userAgent', 'actorId'])(
    'does not carry the value of a line of root in the cursor an admin is given when it sorts by %s',
    async (sortBy) => {
      const productId = (await createProduct({ price: 10 })).id;
      for (const ip of ['203.0.113.77', '203.0.113.76']) {
        await auditLine(
          root,
          {
            entityType: 'product',
            entityId: productId,
            action: 'PRODUCT_UPDATE',
            event: 'product.update',
            ip,
          },
          'Root browser 77',
        );
      }

      const page = await pageOf(
        'audit-log',
        `entityType=product&entityId=${productId}&sortBy=${sortBy}&sortOrder=desc&limit=1`,
      );

      expect(page.nextCursor).not.toBeNull();
      const cursor = JSON.parse(Buffer.from(page.nextCursor!, 'base64url').toString('utf8'));
      // the id of the line and the sort, no value of the line
      expect(Object.keys(cursor).sort()).toEqual(['id', 's']);
      expect(JSON.stringify(cursor)).not.toContain('203.0.113');
      expect(JSON.stringify(cursor)).not.toContain('Root browser');
      expect(JSON.stringify(cursor)).not.toContain(root.email);
    },
  );

  // an admin picks the lines of root by its account and its role, as root does
  it('lets an admin pick the lines of root by its account and its role, as root does', async () => {
    const productId = (await createProduct({ price: 10 })).id;
    await auditLine(root, {
      entityType: 'product',
      entityId: productId,
      action: 'PRODUCT_UPDATE',
      event: 'product.update',
      ip: null,
    });
    const ofProduct = `entityType=product&entityId=${productId}`;

    const listed = await all('audit-log', ofProduct);
    const byAccount = await all('audit-log', `actorId=${root.id}&${ofProduct}`);
    const byRole = await all('audit-log', `actorRole=ROOT&${ofProduct}`);
    const forRoot = await all('audit-log', `actorId=${root.id}&${ofProduct}`, root);

    expect(listed.total).toBe(1);
    expect(listed.items[0]).toMatchObject({ actorId: root.id, actor: hiddenAccount(), ip: null });
    expect(byAccount.total).toBe(1);
    expect(byRole.total).toBe(1);
    expect(forRoot.total).toBe(1);
  });

  it('shows the id of the account of root a line is about to an admin, and hides the values of its changes', async () => {
    const owner = await newUser({ role: 'ADMIN' });
    await auditLine(owner, {
      entityType: 'user',
      entityId: root.id,
      action: 'OTHER',
      event: 'user.delete',
      ip: null,
    });

    const seenByAdmin = (await all('audit-log', `actorId=${owner.id}`)).items[0]!;
    const seenByRoot = (await all('audit-log', `actorId=${owner.id}`, root)).items[0]!;
    const byThingForAdmin = await all('audit-log', `entityType=user&entityId=${root.id}`);
    const byThingForRoot = await all('audit-log', `entityType=user&entityId=${root.id}`, root);
    const byFieldForAdmin = await all('audit-log', `actorId=${owner.id}&field=name`);
    const byFieldForRoot = await all('audit-log', `actorId=${owner.id}&field=name`, root);

    // the field is named, the values are not
    expect(seenByAdmin).toMatchObject({
      entityType: 'user',
      entityId: root.id,
      changes: [{ field: 'name', old: 'hidden', new: 'hidden' }],
    });
    expect(seenByRoot).toMatchObject({
      entityType: 'user',
      entityId: root.id,
      changes: [{ field: 'name', old: 'a', new: 'b' }],
    });
    // the same lines for both
    expect(byThingForAdmin.total).toBe(byThingForRoot.total);
    expect(byThingForAdmin.total).toBeGreaterThan(0);
    expect(byFieldForAdmin.total).toBe(1);
    expect(byFieldForRoot.total).toBe(1);
  });

  it('shows the id of root in the log of prices to an admin, who picks its lines by the account', async () => {
    const product = await createProduct({ price: 10 });
    await priceLine(root, product.variantId, PRICE_LINES[0]!);
    const query = `productId=${product.id}`;

    const seenByAdmin = (await all('price-log', query)).items[0]!;
    const seenByRoot = (await all('price-log', query, root)).items[0]!;
    const byAccount = await all('price-log', `${query}&actorId=${root.id}`);
    const byAccountForRoot = await all('price-log', `${query}&actorId=${root.id}`, root);

    expect(seenByAdmin).toMatchObject({
      actorId: root.id,
      actor: hiddenAccount(),
      event: 'price.set',
    });
    expect(seenByRoot).toMatchObject({ actorId: root.id, actor: { id: root.id } });
    expect(byAccount.total).toBe(1);
    expect(byAccountForRoot.total).toBe(1);
  });

  // decision 2 of the fourth check: an admin does not see any line of root in the log of the
  // accounts (a line without its time still stood between the lines with theirs: a wrong code, a
  // logout told when root came in); root sees them
  it('gives an admin no line of root, by the account, the email, the role or the event, nor in the count', async () => {
    const from = new Date(Date.now() - 1_000).toISOString();
    const fresh = await newUser({ role: 'ROOT' });
    // the login of root goes through its second step; the line is written when the session opens
    await signIn(app, csrf, fresh);

    const seenByRoot = (await all('account-log', `userId=${fresh.id}`, root)).items[0]!;
    const byAccount = await all('account-log', `userId=${fresh.id}`);
    const byEmail = await all('account-log', `email=${encodeURIComponent(fresh.email)}`);
    const byRole = await all('account-log', `roles=ROOT&from=${encodeURIComponent(from)}`);
    const listed = (
      await all('account-log', `events=login.password&from=${encodeURIComponent(from)}`)
    ).items.filter((item) => item.role === 'ROOT');

    const csv = await app.inject({
      method: 'GET',
      url: `/api/admin/account-log?userId=${fresh.id}&format=csv`,
      headers: { cookie: accessCookie(admin) },
    });
    expect(byAccount).toMatchObject({ items: [], total: 0 });
    expect(byEmail.total).toBe(0);
    expect(byRole).toMatchObject({ items: [], total: 0 });
    expect(listed).toEqual([]);
    expect(csv.body.trim().split(/\r?\n/)).toHaveLength(1);
    expect(seenByRoot).toMatchObject({
      userId: fresh.id,
      email: fresh.email,
      role: 'ROOT',
      event: 'login.password',
      user: { id: fresh.id, role: 'ROOT' },
    });
    expect(seenByRoot.ipAddress).not.toBeNull();
    expect(seenByRoot.createdAt).toEqual(expect.any(String));
  });

  // a line of no account (a login with an email nobody has: no role, no person) is no line of root:
  // an admin reads it in the page, in the count and in the csv (a filter of NULL lost it once)
  it('gives an admin the line of a login with an unknown email', async () => {
    // one line an hour counts every such login: another file may have written the line of this
    // hour before, so the period starts with the hour
    const from = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
    const email = `nobody.${Date.now()}@example.com`;
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: withCsrf(csrf),
      payload: { email, password: 'wrong-password' },
    });
    expect(login.statusCode).toBe(401);
    // the line of the hour counts every such login, the email kept nowhere
    const query = `events=login.failed_unknown&from=${encodeURIComponent(from)}`;

    const page = await all('account-log', query);
    const csv = await app.inject({
      method: 'GET',
      url: `/api/admin/account-log?${query}&format=csv`,
      headers: { cookie: accessCookie(admin) },
    });

    expect(page.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: 'login.failed_unknown', userId: null, role: null }),
      ]),
    );
    expect(page.total).toBe(page.items.length);
    expect(csv.body.trim().split(/\r?\n/)).toHaveLength(page.items.length + 1);
  });

  // the same for the journal of the system: a line about the account of root (a mail to root that
  // did not go, at the moment of a login by a recovery code) is not an admin's to read
  it('gives an admin no line of the journal of the system about the account of root', async () => {
    const fresh = await newUser({ role: 'ROOT' });
    await writeSystemFailure(
      {
        entityType: 'user',
        entityId: fresh.id,
        action: 'OTHER',
        event: 'mail.failed',
        changes: [{ field: 'mail', old: null, new: 'user.two_factor' }],
      },
      'MAIL_RETRY_NOT_QUEUED',
      'worker.money_refund',
    );
    const query = `entityType=user&entityId=${fresh.id}`;

    expect(await all('system-log', query)).toMatchObject({ items: [], total: 0 });
    expect((await all('system-log', query, root)).total).toBe(1);
  });
});

// a line of the log of prices is about a variant: it names the variant and its product, and the log
// is read by either of them
describe('GET /api/admin/price-log and the variants', () => {
  it('gives each line with the variant and the product it is about', async () => {
    const owner = await newUser({ role: 'ADMIN' });
    const product = await createProduct({ price: 10, name: `Priced ${Date.now()}` });
    const second = await createVariant(product.id, { price: 20, sku: `PRICE-LOG-${Date.now()}` });
    await priceLine(owner, second.id, PRICE_LINES[0]!);

    const [line] = (await all('price-log', `actorId=${owner.id}`)).items;

    expect(line).toMatchObject({
      productId: product.id,
      product: { id: product.id, name: expect.stringContaining('Priced') },
      variantId: second.id,
      variant: {
        id: second.id,
        position: 2,
        name: expect.any(String),
        sku: expect.stringMatching(/^PRICE-LOG-/),
      },
      event: 'price.set',
    });
  });

  it('is read by the product, which lists a line for each of its variants, or by one variant', async () => {
    const owner = await newUser({ role: 'ADMIN' });
    const product = await createProduct({ price: 10 });
    const second = await createVariant(product.id, { price: 20 });
    const other = await createProduct({ price: 10 });
    await priceLine(owner, product.variantId, PRICE_LINES[0]!);
    await priceLine(owner, second.id, PRICE_LINES[1]!);
    await priceLine(owner, other.variantId, PRICE_LINES[2]!);

    const ofProduct = await all('price-log', `actorId=${owner.id}&productId=${product.id}`);
    const ofVariant = await all('price-log', `actorId=${owner.id}&variantId=${second.id}`);
    const ofBoth = await all(
      'price-log',
      `actorId=${owner.id}&productId=${other.id}&variantId=${second.id}`,
    );

    expect(ofProduct.items.map((item) => item.variantId).sort()).toEqual(
      [product.variantId, second.id].sort(),
    );
    expect(ofVariant.items.map((item) => item.event)).toEqual(['price.set_batch']);
    // the two filters together keep the lines that fit both
    expect(ofBoth.total).toBe(0);
  });

  // a variant goes out of sale and a product out of the catalog, their prices stay
  it('keeps the lines of a variant out of sale and of a product out of the catalog', async () => {
    const owner = await newUser({ role: 'ADMIN' });
    const product = await createProduct({ price: 10 });
    const gone = await createVariant(product.id, { price: 20 });
    await priceLine(owner, product.variantId, PRICE_LINES[0]!);
    await priceLine(owner, gone.id, PRICE_LINES[1]!);
    await markVariantDeleted(gone.id);
    await deleteProductFromCatalog(product.id);

    const ofProduct = await all('price-log', `productId=${product.id}`);
    const ofVariant = await all('price-log', `variantId=${gone.id}`);

    expect(ofProduct.items.map((item) => item.variantId)).toEqual([gone.id, product.variantId]);
    expect(ofVariant.items).toEqual([
      expect.objectContaining({ variant: expect.objectContaining({ id: gone.id, position: 2 }) }),
    ]);
  });

  // the email of an account of the list is null only for a deleted one
  it('gives the line of a deleted account without its email', async () => {
    const owner = await newUser({ role: 'ADMIN' });
    const product = await createProduct({ price: 10 });
    await priceLine(owner, product.variantId, PRICE_LINES[0]!);
    const actorOf = async () => (await all('price-log', `productId=${product.id}`)).items[0]!.actor;

    const before = await actorOf();
    const deletion = await app.inject({
      method: 'DELETE',
      url: `/api/users/${owner.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deletion.statusCode).toBe(200);
    const after = await actorOf();

    expect(before).toMatchObject({ id: owner.id, role: 'ADMIN', email: owner.email });
    expect(after).toMatchObject({ id: owner.id, role: 'ADMIN', email: null });
  });

  it('gives the name and the article number of the variant in the csv', async () => {
    const owner = await newUser({ role: 'ADMIN' });
    const product = await createProduct({ price: 10, sku: `CSV-${Date.now()}` });
    await priceLine(owner, product.variantId, PRICE_LINES[0]!);

    const csv = await read('price-log', `variantId=${product.variantId}&format=csv`);

    const lines = csv.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toContain('variantId,variantName,variantSku');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`,${product.variantId},`);
    expect(lines[1]).toContain('CSV-');
  });

  it('refuses a variant that is no id', async () => {
    const res = await read('price-log', 'variantId=0');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});

// the lines of root (the settings of the shop, the legal documents, the taxes) and of a chat closed
// by an admin: the admin log gives them and finds them by their action and their kind
describe('GET /api/admin/audit-log and the lines of root and of the support', () => {
  it.each([
    ['shop_settings', 'SHOP_SETTINGS_CHANGE', 'shop_settings.update'],
    ['legal_document', 'LEGAL_DOCUMENT_PUBLISH', 'legal.document_publish'],
    ['tax_country', 'TAX_CHANGE', 'tax.country_set'],
    ['tax_group', 'TAX_CHANGE', 'tax.group_rename'],
    ['chat', 'CHAT_CLOSE', 'chat.close'],
  ])('gives a line about %s (%s) and finds it by both', async (entityType, action, event) => {
    const entityId = FAR + 900 + Math.floor(Math.random() * 90_000);
    await auditLine(root, { entityType, entityId, action, event, ip: null });

    const res = await read(
      'audit-log',
      `entityType=${entityType}&entityId=${entityId}&actions=${action}`,
      root,
    );

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([
      expect.objectContaining({ entityType, entityId, action, event }),
    ]);
  });
});

// the system closes a chat that waited for the customer too long
describe('GET /api/admin/system-log and the chats', () => {
  it('finds a line about a chat by its kind', async () => {
    const entityId = 900_000_000 + Math.floor(Math.random() * 90_000_000);
    await testTx(async (tx) => {
      await setAdminContext(tx);
      await tx.$executeRaw`select cartlify.log_system_action(
        'worker.chat_auto_close', 'chat', ${entityId}::int, 'CHAT_CLOSE', 'chat.auto_close',
        '[]'::jsonb, 'done'::cartlify."SystemOutcome", null)`;
    });

    const res = await read('system-log', `entityType=chat&entityId=${entityId}`, root);

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toEqual([
      expect.objectContaining({ entityType: 'chat', entityId, action: 'CHAT_CLOSE' }),
    ]);
  });
});

describe('GET /api/admin/log-events', () => {
  it('lists the events of each journal, the one of the old lines among them', async () => {
    const res = await read('log-events', '');

    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, string[]>;
    expect(Object.keys(body).sort()).toEqual([
      'accountLog',
      'auditLog',
      'consentLog',
      'moneyLog',
      'priceLog',
      'returnLog',
      'stockLog',
      'systemLog',
    ]);
    expect(body.auditLog).toEqual(
      expect.arrayContaining(['product.update_batch', 'order.pickup_ready_bulk']),
    );
    // the stock is the stock of a variant: its lines name these events, with the lines of a variant
    expect(body.auditLog).toEqual(
      expect.arrayContaining(['stock.delivery', 'stock.write_off', 'variant.update']),
    );
    expect(body.priceLog).toEqual(expect.arrayContaining(['price.set', 'price.bulk']));
    expect(body.accountLog).toEqual(
      expect.arrayContaining(['login.password', 'login.google', 'login.github', 'login.linkedin']),
    );
    expect(body.accountLog).toEqual(
      expect.arrayContaining(['login.failed_password', 'auth.logout', 'two_factor.enable']),
    );
    expect(body.systemLog).toEqual(
      expect.arrayContaining(['payment.order_paid', 'order.reservation_expired', 'task.run']),
    );
    expect(body.systemLog).not.toContain('legacy.unknown');
    expect(body.consentLog).toEqual(expect.arrayContaining(['consent.register', 'consent.order']));
    // the stock log began with its events: no line of it is from before them
    expect(body.stockLog).toEqual(
      expect.arrayContaining([
        'stock.delivery',
        'stock.write_off',
        'stock.sale',
        'stock.return',
        'stock.return_write_off',
      ]),
    );
    expect(body.stockLog).not.toContain('legacy.unknown');
    // the money log too: every movement of money, a payment, a refund and its failure, the money
    // outside the app, the costs of the shipping, what a dispute took and gave back, a correction,
    // the money the shop got back outside the app
    expect(body.moneyLog).toEqual([
      'money.payment',
      'money.late_payment',
      'money.refund',
      'money.refund_failed',
      'money.outside',
      'money.return_parcel_cost',
      'money.shipping_cost',
      'money.shipping_refund',
      'money.dispute_withdrawn',
      'money.dispute_reinstated',
      'money.correction',
      'money.received',
    ]);
    const begunWithEvents = ['stockLog', 'moneyLog', 'systemLog', 'returnLog'];
    for (const [journal, events] of Object.entries(body)) {
      if (!begunWithEvents.includes(journal)) expect(events).toContain('legacy.unknown');
    }
  });

  it('refuses a customer', async () => {
    const res = await read('log-events', '', buyer);

    expect(res.statusCode).toBe(403);
  });
});

// the newsletters write to the admin log with kinds of thing and actions of their own: root giving
// an admin the right (the account), a newsletter, a subscriber and an address blocked for the form
describe('the admin log of the newsletters', () => {
  const NEWSLETTER_LINES: AuditSeed[] = [
    {
      entityType: 'user',
      entityId: FAR + 41,
      action: 'NEWSLETTER_MANAGER_CHANGE',
      event: 'newsletter.manager_granted',
      ip: null,
    },
    {
      entityType: 'newsletter_campaign',
      entityId: FAR + 42,
      action: 'NEWSLETTER_CAMPAIGN_CHANGE',
      event: 'newsletter.campaign_created',
      ip: null,
    },
    {
      entityType: 'newsletter_subscriber',
      entityId: FAR + 43,
      action: 'NEWSLETTER_SUBSCRIBER_DELETE',
      event: 'newsletter.subscriber_erased',
      ip: null,
    },
    {
      entityType: 'newsletter_block',
      entityId: FAR + 44,
      action: 'NEWSLETTER_BLOCK_CHANGE',
      event: 'newsletter.block_added',
      ip: null,
    },
  ];

  let owner: TestUser;

  beforeAll(async () => {
    owner = await newUser({ role: 'ADMIN' });
    for (const line of NEWSLETTER_LINES) await auditLine(owner, line);
  });

  it('keeps the kind of thing, the action and the event of each line', async () => {
    const page = await all('audit-log', `actorId=${owner.id}&sortBy=id&sortOrder=asc`);

    expect(
      page.items.map((line) => ({
        entityType: line.entityType,
        entityId: line.entityId,
        action: line.action,
        event: line.event,
      })),
    ).toEqual(
      NEWSLETTER_LINES.map(({ entityType, entityId, action, event }) => ({
        entityType,
        entityId,
        action,
        event,
      })),
    );
  });

  it.each(NEWSLETTER_LINES.map((line) => [line.entityType, line] as const))(
    'finds the line of %s by its kind of thing, for an admin and for root',
    async (_type, line) => {
      for (const reader of [admin, root]) {
        const page = await all(
          'audit-log',
          `actorId=${owner.id}&entityType=${line.entityType}`,
          reader,
        );

        expect(page.total).toBe(1);
        expect(page.items[0]).toMatchObject({ entityId: line.entityId, event: line.event });
      }
    },
  );

  it.each(NEWSLETTER_LINES.map((line) => [line.action, line] as const))(
    'finds the line of %s by its action',
    async (_action, line) => {
      const page = await all('audit-log', `actorId=${owner.id}&actions=${line.action}`);

      expect(page.total).toBe(1);
      expect(page.items[0]).toMatchObject({ event: line.event });
    },
  );

  it('finds the lines of several actions and of an event together', async () => {
    const byActions = await all(
      'audit-log',
      `actorId=${owner.id}&actions=NEWSLETTER_CAMPAIGN_CHANGE,NEWSLETTER_BLOCK_CHANGE`,
    );
    const byEvents = await all(
      'audit-log',
      `actorId=${owner.id}&events=newsletter.subscriber_erased,newsletter.manager_granted`,
    );

    expect(byActions.items.map((line) => line.event).sort()).toEqual([
      'newsletter.block_added',
      'newsletter.campaign_created',
    ]);
    expect(byEvents.items.map((line) => line.event).sort()).toEqual([
      'newsletter.manager_granted',
      'newsletter.subscriber_erased',
    ]);
  });

  it('lists every event the newsletters write, for the checkboxes of the page', async () => {
    const body = (await read('log-events', '')).json() as { auditLog: string[] };

    expect(body.auditLog).toEqual(
      expect.arrayContaining([
        'newsletter.manager_granted',
        'newsletter.manager_revoked',
        'newsletter.campaign_created',
        'newsletter.campaign_updated',
        'newsletter.campaign_deleted',
        'newsletter.campaign_copied',
        'newsletter.campaign_scheduled',
        'newsletter.campaign_cancelled',
        'newsletter.campaign_stopped',
        'newsletter.campaign_test_sent',
        'newsletter.subscriber_erased',
        'newsletter.block_added',
        'newsletter.block_removed',
      ]),
    );
  });

  // each event the newsletters write is one the filter of the log takes, for an admin and for root
  it.each([
    'newsletter.manager_granted',
    'newsletter.manager_revoked',
    'newsletter.campaign_created',
    'newsletter.campaign_updated',
    'newsletter.campaign_deleted',
    'newsletter.campaign_copied',
    'newsletter.campaign_scheduled',
    'newsletter.campaign_cancelled',
    'newsletter.campaign_stopped',
    'newsletter.campaign_test_sent',
    'newsletter.subscriber_erased',
    'newsletter.block_added',
    'newsletter.block_removed',
  ])('takes %s as a filter of the log', async (event) => {
    for (const reader of [admin, root]) {
      const page = await all('audit-log', `events=${event}`, reader);

      expect(page.items.every((line) => line.event === event)).toBe(true);
    }
  });

  it('refuses a kind of thing and an action the log does not know', async () => {
    for (const query of ['entityType=newsletter', 'actions=NEWSLETTER_CHANGE']) {
      const res = await read('audit-log', query);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    }
  });
});
