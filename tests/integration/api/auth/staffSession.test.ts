import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie, sessionCookie, signIn } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { cookieHeader } from '../../../helpers/cookies.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import {
  closeSessions,
  createUser,
  openTestSession,
  type TestUser,
} from '../../../helpers/factories.js';
import { enrollTwoFactor } from '../../../helpers/twoFactor.js';

// The access token of an admin or root names its session, and every request asks the database that
// the account still has the role, is not deleted and the session is open (decision 32 of the check
// of the logic): what root or the person ends stops the token at once, not when it runs out. The
// guard itself, and that a customer's token is not asked, is tests/unit/middlewares/auth.test.ts

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  userIds.push(root.id);
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const newAdmin = async (opts: { session?: boolean } = {}) => {
  const admin = await createUser({ role: 'ADMIN', ...opts });
  userIds.push(admin.id);
  return admin;
};

// a route of an admin and root without personal data
const settingsWith = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/admin/shop-settings', headers: { cookie } });

const asRoot = (method: 'DELETE', url: string) =>
  app.inject({ method, url, headers: withCsrf(csrf, accessCookie(root)) });

describe('the access token of an admin', () => {
  it('stops at once when root takes the role away', async () => {
    const admin = await newAdmin();
    const cookie = accessCookie(admin);
    expect((await settingsWith(cookie)).statusCode).toBe(200);

    expect((await asRoot('DELETE', `/api/root/admins/${admin.id}`)).statusCode).toBe(200);

    const res = await settingsWith(cookie);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ errorCode: 'LOGIN_REQUIRED' });
  });

  it('stops at once when root deletes the account', async () => {
    const admin = await newAdmin();
    const cookie = accessCookie(admin);

    expect((await asRoot('DELETE', `/api/users/${admin.id}`)).statusCode).toBeLessThan(300);

    expect((await settingsWith(cookie)).statusCode).toBe(401);
  });

  it('stops at once when root resets the second step', async () => {
    const admin = await newAdmin();
    await enrollTwoFactor({ id: admin.id, role: 'ADMIN' });
    const cookie = accessCookie(admin);

    expect(
      (await asRoot('DELETE', `/api/root/admins/${admin.id}/two-factor`)).statusCode,
    ).toBeLessThan(300);

    expect((await settingsWith(cookie)).statusCode).toBe(401);
  });

  it('stops every token of the person who logged out of every device', async () => {
    const admin = await newAdmin({ session: false });
    const session = await signIn(app, csrf, admin);
    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: withCsrf(csrf, sessionCookie(session)),
      payload: { allDevices: true },
    });
    expect(logout.statusCode).toBeLessThan(300);

    expect(
      (await settingsWith(cookieHeader({ accessToken: session.accessToken }))).statusCode,
    ).toBe(401);
  });

  it('stops the token of a session closed from another one, and leaves that one', async () => {
    const admin = await newAdmin({ session: false });
    const a = await openTestSession(admin.id);
    const b = await openTestSession(admin.id);

    const closed = await app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${b}`,
      headers: withCsrf(csrf, accessCookie({ ...admin, sessionId: a })),
    });

    expect(closed.statusCode).toBeLessThan(300);
    expect((await settingsWith(accessCookie({ ...admin, sessionId: b }))).statusCode).toBe(401);
    expect((await settingsWith(accessCookie({ ...admin, sessionId: a }))).statusCode).toBe(200);
  });
});
