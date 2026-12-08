import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { closeSessions, createUser, type TestUser } from '../../../helpers/factories.js';

// GET /api/admin/stats counts the buyers: the total and the verified ones are of the live accounts,
// the new ones are the accounts made in the period (deleted later or not), and beside them the
// accounts deleted in the period and in the last 7 and 30 days. The counts are of the whole shop, so
// this file runs alone (shopwide) and reads them before and after

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, root.id]);
  } finally {
    await stopApp();
  }
});

type Users = {
  total: number;
  newInPeriod: number;
  deletedInPeriod: number;
  deleted7d: number;
  deleted30d: number;
  verifiedTotal: number;
};

const usersNow = async (): Promise<Users> => {
  const query = new URLSearchParams({
    from: new Date(Date.now() - 3_600_000).toISOString(),
    to: new Date(Date.now() + 3_600_000).toISOString(),
  });
  const res = await app.inject({
    method: 'GET',
    url: `/api/admin/stats?${query}`,
    headers: { cookie: accessCookie(admin) },
  });
  expect(res.statusCode).toBe(200);
  return res.json().users;
};

describe('the buyers of the statistics', () => {
  it('counts the live accounts in the total, and the deleted ones apart', async () => {
    const before = await usersNow();
    await createUser();
    const leaving = await createUser();
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/users/${leaving.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deleted.statusCode).toBe(200);

    const after = await usersNow();

    expect({
      total: after.total - before.total,
      newInPeriod: after.newInPeriod - before.newInPeriod,
      deletedInPeriod: after.deletedInPeriod - before.deletedInPeriod,
      deleted7d: after.deleted7d - before.deleted7d,
      deleted30d: after.deleted30d - before.deleted30d,
      verifiedTotal: after.verifiedTotal - before.verifiedTotal,
    }).toEqual({
      total: 1,
      newInPeriod: 2,
      deletedInPeriod: 1,
      deleted7d: 1,
      deleted30d: 1,
      verifiedTotal: 1,
    });
  });
});
