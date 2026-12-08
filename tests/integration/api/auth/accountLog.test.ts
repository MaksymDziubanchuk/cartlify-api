import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import {
  logIn,
  refreshWith,
  renewedAMinuteAgo,
  sessionCookie,
  signIn,
  type Session,
} from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { setCookies } from '../../../helpers/cookies.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createResetToken,
  createUser,
  uniqueEmail,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail } from '../../../helpers/mail.js';
import { withCaptcha } from '../../../helpers/turnstile.js';
import { accessCookie } from '../../../helpers/actors.js';
import { inOwnerTx } from '../../../helpers/ownerDb.js';

// The account log keeps what happened to the access of an account, one line for each action: a
// logout of a browser, every session closed, one session closed from the list, the password changed,
// a link to reset it asked for and the password reset by it, a renewed token that came back. Each
// line has the address and the browser of the request; the account reads them in its export

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];

const BROWSER = 'account-log-browser/1.0';

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const newUser = async () => {
  const user = await createUser({ email: uniqueEmail('account_log') });
  userIds.push(user.id);
  return user;
};

// the events of the account after its login, oldest first, with the browser of each
const eventsOf = async (user: TestUser) =>
  (
    await asAdmin((tx) =>
      tx.accountLog.findMany({
        where: { userId: user.id },
        orderBy: { id: 'asc' },
        select: { event: true, userAgent: true },
      }),
    )
  ).filter((line) => !line.event.startsWith('login.'));

const post = (url: string, session: Session | null, payload: Record<string, unknown> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: {
      ...withCsrf(csrf, session ? sessionCookie(session) : undefined),
      'user-agent': BROWSER,
    },
    payload,
  });

describe('the account log', () => {
  it('keeps the logout of this browser', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);

    const res = await post('/api/auth/logout', session);

    expect(res.statusCode).toBe(204);
    expect(await eventsOf(user)).toEqual([{ event: 'auth.logout', userAgent: BROWSER }]);
  });

  it('keeps one line when the account closes every session', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    await signIn(app, csrf, user);

    await post('/api/auth/logout', session, { allDevices: true });

    expect(await eventsOf(user)).toEqual([{ event: 'session.close_all', userAgent: BROWSER }]);
  });

  it('keeps a session closed from the list of the sessions', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    const other = await signIn(app, csrf, user);
    const list = await app.inject({
      method: 'GET',
      url: '/api/auth/sessions',
      headers: { cookie: sessionCookie(session) },
    });
    const { id } = (list.json().items as { id: string; current: boolean }[]).find(
      (item) => !item.current,
    )!;

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/auth/sessions/${id}`,
      headers: { ...withCsrf(csrf, sessionCookie(session)), 'user-agent': BROWSER },
    });

    expect(res.statusCode).toBe(204);
    expect(other).toBeDefined();
    expect(await eventsOf(user)).toEqual([{ event: 'session.close', userAgent: BROWSER }]);
  });

  it('keeps the password changed as one line, not the sessions it closed', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);

    const res = await post('/api/auth/password/change', session, {
      currentPassword: user.password,
      newPassword: 'account-log-new-1',
    });

    expect(res.statusCode).toBe(204);
    expect(await eventsOf(user)).toEqual([{ event: 'password.change', userAgent: BROWSER }]);
  });

  it('keeps the link of a reset asked for and the password reset by it', async () => {
    const user = await newUser();
    watchMail();

    const asked = await post('/api/auth/password/forgot', null, withCaptcha({ email: user.email }));
    const token = await createResetToken(user.id);
    const done = await post('/api/auth/password/reset', null, {
      token,
      newPassword: 'account-log-new-2',
    });

    expect([asked.statusCode, done.statusCode]).toEqual([200, 200]);
    expect(await eventsOf(user)).toEqual([
      { event: 'password.reset_request', userAgent: BROWSER },
      { event: 'password.reset', userAgent: BROWSER },
    ]);
  });

  it('keeps a renewed token that came back as a theft', async () => {
    const user = await newUser();
    const login = await logIn(app, csrf, { email: user.email, password: user.password });
    const first = setCookies(login).refreshToken!.value;
    expect((await refreshWith(app, csrf, first)).statusCode).toBe(204);
    await renewedAMinuteAgo(user.id);

    const reused = await refreshWith(app, csrf, first);

    expect(reused.statusCode).toBe(403);
    expect((await eventsOf(user)).map((line) => line.event)).toEqual(['session.theft']);
  });

  // a line of root: an admin sees its role, not its browser and not what changed on it
  // decision 2 of the fourth check: an admin sees no line of root at all, root sees what changed
  it('gives an admin no line of root, and root the line with what changed', async () => {
    const root = await createUser({ role: 'ROOT' });
    const admin = await createUser({ role: 'ADMIN', money: false });
    userIds.push(root.id, admin.id);
    const [line] = await inOwnerTx(
      async (db) => {
        // root reads the line it writes back
        await db.as({ role: 'ROOT', userId: root.id });
        return db.rows<{ id: number }>(
          `insert into cartlify.account_log ("userId", email, role, event, meta)
           values ($1, $2, 'ROOT', 'two_factor.device_forget',
                   '[{"field":"trustedDevice","old":"Laptop","new":null}]'::jsonb)
           returning id`,
          root.id,
          root.email,
        );
      },
      { commit: true },
    );

    const seen = async (who: TestUser) =>
      (
        (
          await app.inject({
            method: 'GET',
            url: `/api/admin/account-log?events=two_factor.device_forget&from=${new Date(Date.now() - 60_000).toISOString()}&limit=100`,
            headers: { cookie: accessCookie(who) },
          })
        ).json().items as { id: number; meta: unknown }[]
      ).find((item) => item.id === line!.id);

    expect(await seen(admin)).toBeUndefined();
    expect((await seen(root))!.meta).toEqual([
      { field: 'trustedDevice', old: 'Laptop', new: null },
    ]);
  });

  it('sets the last login of the account with a login', async () => {
    const user = await newUser();
    const before = Date.now();

    await signIn(app, csrf, user);

    const row = await asAdmin((tx) =>
      tx.user.findUnique({ where: { id: user.id }, select: { lastLoginAt: true } }),
    );
    expect(row!.lastLoginAt!.getTime()).toBeGreaterThanOrEqual(before - 60_000);
  });
});
