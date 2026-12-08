import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { logIn, refreshWith, sessionCookie, signIn } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import { closeSessions, createUser, uniqueTag } from '../../helpers/factories.js';
import { mailedToken, watchMail } from '../../helpers/mail.js';
import { withCaptcha } from '../../helpers/turnstile.js';

// decision 16 of the check of the logic, as the person goes it: the email of an account changes only
// from a fresh login and only once the new address confirms it by the link sent to it; the old
// address is told, with a link "this is not me" that brings it back for some days; every session
// ends with each step. An account of a provider of accounts gets a password by the link "forgot the
// password" sent to its address, and logs in with it then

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

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser({ password: `pass-${uniqueTag()}`, ...opts });
  users.push(user.id);
  return user;
};

const post = (url: string, payload: Record<string, unknown>, cookie = '') =>
  app.inject({ method: 'POST', url, headers: withCsrf(csrf, cookie), payload });

describe('the email of an account', () => {
  it('changes once the new address confirms it, and comes back by the link sent to the old one', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    const newEmail = `moved-${uniqueTag()}@example.com`;
    const mails = watchMail();

    // a fresh login asks for the change: the new address gets the link, nothing changes yet
    const asked = await post('/api/users/me/email', { newEmail }, sessionCookie(session));
    expect(asked.statusCode).toBe(200);
    expect(mails.at(-1)!.to).toEqual([newEmail]);
    const confirmToken = mailedToken(mails, '/account/email/confirm');
    expect(
      (await logIn(app, csrf, { email: user.email, password: user.password })).statusCode,
    ).toBe(200);

    // the new address confirms: the account logs in with it, the old sessions end, the old address
    // is told with a link to bring it back
    const confirmed = await post('/api/auth/email/confirm', { token: confirmToken });
    expect(confirmed.statusCode).toBe(200);
    const toldOld = mails.filter((mail) => mail.to.includes(user.email));
    expect(toldOld).toHaveLength(1);
    expect((await refreshWith(app, csrf, session.refreshToken)).statusCode).not.toBe(204);
    expect((await logIn(app, csrf, { email: newEmail, password: user.password })).statusCode).toBe(
      200,
    );
    const undoToken = mailedToken(toldOld, '/account/email/undo');

    // "this is not me": the old address is the account's again, every session ends
    const undone = await post('/api/auth/email/undo', { token: undoToken });
    expect(undone.statusCode).toBe(200);
    expect(
      (await logIn(app, csrf, { email: user.email, password: user.password })).statusCode,
    ).toBe(200);
    expect(
      (await logIn(app, csrf, { email: newEmail, password: user.password })).statusCode,
    ).not.toBe(200);
    // a link used once is no link any more
    expect((await post('/api/auth/email/undo', { token: undoToken })).statusCode).toBe(400);
  });

  it('refuses an address another account has, and the address the account has', async () => {
    const user = await newUser();
    const other = await newUser();
    const session = await signIn(app, csrf, user);

    const taken = await post(
      '/api/users/me/email',
      { newEmail: other.email },
      sessionCookie(session),
    );
    const same = await post(
      '/api/users/me/email',
      { newEmail: user.email },
      sessionCookie(session),
    );

    expect([taken.statusCode, taken.json().errorCode]).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    expect([same.statusCode, same.json().errorCode]).toEqual([400, 'EMAIL_SAME']);
  });
});

describe('a password for an account of a provider of accounts', () => {
  it('is set by the link "forgot the password" sent to its address, and logs in then', async () => {
    const user = await newUser({ authProvider: 'GOOGLE', providerSub: uniqueTag() });
    const mails = watchMail();

    const asked = await post('/api/auth/password/forgot', withCaptcha({ email: user.email }));
    expect(asked.statusCode).toBe(200);
    const token = mailedToken(mails, '/web/auth/reset');
    const password = `set-${uniqueTag()}`;
    const reset = await post('/api/auth/password/reset', { token, newPassword: password });

    expect(reset.statusCode).toBe(200);
    expect((await logIn(app, csrf, { email: user.email, password })).statusCode).toBe(200);
  });
});
