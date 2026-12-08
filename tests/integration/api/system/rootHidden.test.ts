import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { declaredRoutes } from '../../../../src/plugins/personAccess.plugin.js';
import { setUserContext } from '@db/dbContext.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { testTx } from '../../../helpers/db.js';
import {
  closeSessions,
  createAccountLog,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { giveMoneyRight } from '../../../helpers/moneyManager.js';
import { operationsOf, type MoneyDocument } from '../../../helpers/moneyFields.js';

// The guard of what an admin sees of root (CLAUDE.md, journals: the lines of root an admin does
// not see; src/helpers/rootHidden.ts: in a journal of the staff root is its id and its role only).
// Every route an admin reads that shows accounts or journals (config.personalData, a card or a
// list) is read with root in the data, plain, narrowed to the period of root and sorted by each of
// its sorts: no answer carries the email, the name, the address or the browser of root, and the
// journal of the accounts has no line of root at all

let app: FastifyInstance;
let admin: TestUser;
let root: TestUser;
let doc: MoneyDocument;

const tag = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const MARKS = {
  name: `Rootsentinel${tag}`,
  ip: '203.0.113.79',
  userAgent: `RootSentinelBrowser/${tag}`,
};

// the path parameters the data here fills; a route with another is read by its own tests
const SKIPPED: Record<string, string> = {};

beforeAll(async () => {
  app = await startApp();
  doc = app.swagger() as unknown as MoneyDocument;
  root = await createUser({
    role: 'ROOT',
    name: MARKS.name,
    email: `root-sentinel-${tag}@example.com`,
  });
  admin = await createUser({ role: 'ADMIN' });
  // an admin with the right of the money reads the journals of the money too
  await giveMoneyRight(root.id, admin.id);

  // what root leaves in the journals: a login, a change in the admin log
  await createAccountLog(root, new Date(), {
    role: 'ROOT',
    ipAddress: MARKS.ip,
    userAgent: MARKS.userAgent,
  });
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: root.id, role: 'ROOT' });
    await tx.$executeRaw`select set_config('cartlify.request_ip', ${MARKS.ip}, true)`;
    await tx.$executeRaw`select set_config('cartlify.request_user_agent', ${MARKS.userAgent}, true)`;
    await tx.$executeRaw`select cartlify.log_admin_action(
      ${root.id}::int, 'ROOT'::cartlify."Role", 'product'::cartlify."AuditEntityType",
      ${2_000_000_099}::int, 'PRODUCT_UPDATE'::cartlify."AuditAction", 'product.update',
      ${JSON.stringify([{ field: 'name', old: 'a', new: 'b' }])}::jsonb)`;
  });
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, root.id]);
  } finally {
    await stopApp();
  }
});

// the values of a query parameter of a route the document names: its sorts
const enumOf = (url: string, name: string): string[] => {
  const operation = operationsOf(doc).find(
    (one) =>
      one.method === 'GET' && one.url.replace(/\{([^}]+)\}/g, ':$1').replace(/\/$/, '') === url,
  )?.operation;
  const parameter = operation?.parameters?.find((one) => one.in === 'query' && one.name === name);
  return ((parameter?.schema?.enum ?? []) as unknown[]).filter(
    (one): one is string => typeof one === 'string',
  );
};

const hasQuery = (url: string, name: string): boolean =>
  operationsOf(doc).some(
    (one) =>
      one.method === 'GET' &&
      one.url.replace(/\{([^}]+)\}/g, ':$1').replace(/\/$/, '') === url &&
      (one.operation.parameters ?? []).some((p) => p.in === 'query' && p.name === name),
  );

describe('what an admin reads of root', () => {
  it('is its id and its role only, in every route of accounts and journals, filtered or sorted', async () => {
    const routes = declaredRoutes().filter(
      (route) =>
        route.method === 'GET' &&
        route.roles?.includes('ADMIN') &&
        !route.roles.includes('GUEST') &&
        route.personalData !== null &&
        route.personalData?.kind !== 'none',
    );
    expect(routes.length).toBeGreaterThan(15);

    const wrong: string[] = [];
    const now = Date.now();
    const narrow = `from=${new Date(now - 600_000).toISOString()}&to=${new Date(now + 600_000).toISOString()}`;

    for (const route of routes) {
      const url = route.url.replace(/\/$/, '');
      const params = [...url.matchAll(/:([A-Za-z]+)/g)].map((match) => match[1]!);
      if (params.some((param) => param !== 'userId' && param !== 'adminId')) {
        SKIPPED[url] = params.join(', ');
        continue;
      }
      const path = url.replace(/:(userId|adminId)/g, String(root.id));
      const queries = [
        hasQuery(url, 'include')
          ? 'include=orders,reviews,favorites,votes,accountLog,consents'
          : '',
        hasQuery(url, 'from') ? narrow : '',
        ...enumOf(url, 'sortBy').map((sort) => `sortBy=${sort}`),
        ...(hasQuery(url, 'userId') ? [`userId=${root.id}`] : []),
        ...(hasQuery(url, 'actorId') ? [`actorId=${root.id}`] : []),
      ];

      // a page of groups needs what it groups by
      const groupBy = enumOf(url, 'groupBy')[0] ?? (hasQuery(url, 'groupBy') ? 'event' : null);
      for (const one of [...new Set(queries)]) {
        const query = [one, groupBy ? `groupBy=${groupBy}` : ''].filter(Boolean).join('&');
        const res = await app.inject({
          method: 'GET',
          url: query ? `${path}?${query}` : path,
          headers: { cookie: accessCookie(admin) },
        });
        // a card of root is not for an admin at all, or is the id and the role
        if (res.statusCode !== 200) {
          // a route of another right (the newsletters), a card of root not given, a sort that
          // needs a filter of its own
          const refused =
            res.statusCode === 403 ||
            (res.statusCode === 404 && params.length > 0) ||
            (res.statusCode === 400 && one.startsWith('sortBy='));
          if (!refused) {
            wrong.push(`${url}?${query}: ${res.statusCode}`);
          }
          continue;
        }
        for (const [what, mark] of Object.entries({ ...MARKS, email: root.email })) {
          if (res.body.includes(mark)) wrong.push(`${url}?${query}: the ${what} of root`);
        }
        // the journals of the accounts and of the consents have no line of root at all: a line
        // keeps its time, and the time of a login or of a consent given at a login tells when root
        // came in; the card of root lists none of them
        if (
          route.personalData?.kind !== 'none' &&
          (route.personalData?.place === 'account_log' ||
            route.personalData?.place === 'consent_log')
        ) {
          const items = (res.json() as { items?: { userId?: number }[] }).items ?? [];
          if (items.some((item) => item.userId === root.id)) {
            wrong.push(`${url}?${query}: a line of the account of root`);
          }
        }
        const card = res.json() as { id?: number; accountLog?: unknown[]; consents?: unknown[] };
        if (card.id === root.id && (card.accountLog?.length || card.consents?.length)) {
          wrong.push(`${url}?${query}: a login or a consent of root in its card`);
        }
      }
    }

    expect(wrong).toEqual([]);
  });

  // the data reaches the journals: root reads its own line with what the admin does not see
  it('is there for root itself', async () => {
    const read = (url: string) =>
      app.inject({ method: 'GET', url, headers: { cookie: accessCookie(root) } });

    expect((await read(`/api/admin/account-log?userId=${root.id}`)).body).toContain(MARKS.ip);
    expect((await read(`/api/admin/audit-log?actorId=${root.id}`)).body).toContain(MARKS.userAgent);
  });
});
