import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { closeSessions, createUser, type TestUser } from '../../../helpers/factories.js';

// PUT /api/admin/alerts/subscriptions/:kind/mail and PUT /api/admin/alerts/digest: the choice of the
// mails of a kind and the hours of the digest, each person for themselves; the mails themselves are
// in tests/integration/flows/alertMails.shopwide.test.ts

let app: FastifyInstance;
let csrf: Csrf;
const users: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterAll(async () => {
  try {
    await closeSessions(users);
  } finally {
    await stopApp();
  }
});

const newAdmin = async () => {
  const admin = await createUser({ role: 'ADMIN' });
  users.push(admin.id);
  return admin;
};

const put = (actor: TestUser, url: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url, headers: withCsrf(csrf, accessCookie(actor)), payload });

const mailOf = (actor: TestUser, kind: string, mail: string) =>
  put(actor, `/api/admin/alerts/subscriptions/${kind}/mail`, { mail });

const subscriptionsOf = async (actor: TestUser) =>
  (
    await app.inject({
      method: 'GET',
      url: '/api/admin/alerts/subscriptions',
      headers: { cookie: accessCookie(actor) },
    })
  ).json() as { items: { kind: string; mail: string }[]; digestHours: number };

const codeOf = (res: { statusCode: number; json: () => { errorCode?: string } }) => [
  res.statusCode,
  res.json().errorCode,
];

describe('PUT /api/admin/alerts/subscriptions/:kind/mail', () => {
  it('keeps the choice of the person alone, none unless chosen', async () => {
    const admin = await newAdmin();
    const other = await newAdmin();

    const res = await mailOf(admin, 'out_of_stock', 'digest');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ kind: 'out_of_stock', mail: 'digest' });
    const own = await subscriptionsOf(admin);
    expect(own.items.find((item) => item.kind === 'out_of_stock')?.mail).toBe('digest');
    expect(own.items.filter((item) => item.mail !== 'none')).toHaveLength(1);
    expect((await subscriptionsOf(other)).items.every((item) => item.mail === 'none')).toBe(true);
  });

  it('refuses a mail not of the list, a kind with numbers not written, a kind not of the person', async () => {
    const admin = await newAdmin();

    expect(codeOf(await mailOf(admin, 'out_of_stock', 'weekly'))).toEqual([
      400,
      'VALIDATION_ERROR',
    ]);
    expect(codeOf(await mailOf(admin, 'low_stock', 'now'))).toEqual([
      400,
      'ALERT_THRESHOLD_REQUIRED',
    ]);
    expect(codeOf(await mailOf(admin, 'admin_actions', 'now'))).toEqual([
      404,
      'ALERT_KIND_NOT_FOUND',
    ]);
  });

  it('keeps the numbers of a mailed kind', async () => {
    const admin = await newAdmin();
    await put(admin, '/api/admin/alerts/subscriptions/low_stock/threshold', { value: 3 });
    expect((await mailOf(admin, 'low_stock', 'now')).statusCode).toBe(200);

    const dropped = await app.inject({
      method: 'DELETE',
      url: '/api/admin/alerts/subscriptions/low_stock/threshold',
      headers: withCsrf(csrf, accessCookie(admin)),
    });

    expect(codeOf(dropped)).toEqual([400, 'ALERT_THRESHOLD_REQUIRED']);
  });
});

describe('PUT /api/admin/alerts/digest', () => {
  it('keeps the hours of the person, 24 unless set', async () => {
    const admin = await newAdmin();
    expect((await subscriptionsOf(admin)).digestHours).toBe(24);

    const res = await put(admin, '/api/admin/alerts/digest', { hours: 6 });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ hours: 6 });
    expect((await subscriptionsOf(admin)).digestHours).toBe(6);
  });

  it.each([0, 169, 1.5])('refuses %s hours', async (hours) => {
    const admin = await newAdmin();

    expect(codeOf(await put(admin, '/api/admin/alerts/digest', { hours }))).toEqual([
      400,
      'VALIDATION_ERROR',
    ]);
  });
});
