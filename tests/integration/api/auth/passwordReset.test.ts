import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';

import { logIn, refreshWith, signIn } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import {
  closeSessions,
  createResetToken,
  createUser,
  uniqueEmail,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { linkToken, refuseMail, watchMail } from '../../../helpers/mail.js';
import { withCaptcha } from '../../../helpers/turnstile.js';
import { asAdmin } from '../../../helpers/db.js';

// the mail goes to the SendGrid mock (tests/helpers/mail.ts); the reset tests take a link made
// the way /password/forgot stores one (createResetToken)

const GENERIC_FORGOT = 'If account exists, reset email will be sent';

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser({ email: uniqueEmail('reset'), ...opts });
  userIds.push(user.id);
  return user;
};

const forgot = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/password/forgot',
    headers: withCsrf(csrf),
    payload: withCaptcha({ email }),
  });

// the page of the link reads the token after the # of the address and posts it with the new password
const reset = (token: string, newPassword: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/password/reset',
    headers: withCsrf(csrf),
    payload: { token, newPassword },
  });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('POST /api/auth/password/forgot', () => {
  it('mails a reset link to the owner of a local account', async () => {
    const user = await newUser();
    const mails = watchMail();

    const res = await forgot(user.email.toUpperCase());

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC_FORGOT });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [user.email], accepted: true });
    expect(mails[0]!.subject).toContain('Reset your password');
    expect(linkToken(mails[0]!, '/web/auth/reset')).toEqual(expect.any(String));
  });

  // the language of the account, the time the link lasts too: the words of the period are the
  // ones of the mail, not English slotted into another language
  it('mails the link in the language of the account', async () => {
    const user = await newUser({ locale: 'es' });
    const mails = watchMail();

    const res = await forgot(user.email);

    expect(res.statusCode).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain('Restablece tu contraseña');
    expect(mails[0]!.text).toMatch(/Este enlace es válido durante \d+ (minutos?|horas?|días?)\./);
  });

  // another answer would tell that an account has this email
  it('answers the same when SendGrid refuses the mail, and logs it with the account and no email', async () => {
    const user = await newUser();
    refuseMail();

    const res = await forgot(user.email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC_FORGOT });
    const logged = takeLogs({ msg: 'password reset mail was not sent' });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 50, userId: user.id });
    expect(JSON.stringify(logged[0])).not.toContain(user.email);
  });

  // the same answer, so the form does not tell which emails have accounts
  it('answers the same for an unknown email and mails nothing', async () => {
    const mails = watchMail();

    const res = await forgot(uniqueEmail('nobody'));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC_FORGOT });
    expect(mails).toHaveLength(0);
  });

  // decision 16 of the check of the logic: an account of a provider sets its first password by the
  // link sent to its address
  it('mails the link to an account that signs in through oauth too', async () => {
    const user = await newUser({ authProvider: 'GITHUB', providerSub: `github-${Date.now()}` });
    const mails = watchMail();

    const res = await forgot(user.email);

    expect(res.json()).toEqual({ message: GENERIC_FORGOT });
    expect(mails).toHaveLength(1);
  });

  // anyone can ask for a link for any email: until the password really changes,
  // the owner must stay signed in on their devices
  it('leaves the sessions of the account alone', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    const mails = watchMail();

    await forgot(user.email);

    expect(mails).toHaveLength(1);
    expect((await refreshWith(app, csrf, session.refreshToken)).statusCode).toBe(204);
  });

  // the newest link is the one the person waits for: an older one in a mailbox is a way in
  it('closes the links it mailed before', async () => {
    const user = await newUser();
    const mails = watchMail();

    await forgot(user.email);
    await forgot(user.email);
    const [first, second] = mails.map((mail) => linkToken(mail, '/web/auth/reset')!);

    const old = await reset(first!, 'new-password-7');
    expect(old.statusCode).toBe(400);
    expect(old.json()).toMatchObject({ errorCode: 'RESET_TOKEN_INVALID_OR_EXPIRED' });
    expect((await reset(second!, 'new-password-7')).statusCode).toBe(200);
  });

  it('refuses an email that is not an email', async () => {
    const res = await forgot('not-an-email');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});

describe('POST /api/auth/password/reset', () => {
  // the link came to the mailbox: the reset proves the address, as the link of the confirmation does
  it('confirms the email of an account that never confirmed it', async () => {
    const user = await newUser({ isVerified: false });

    expect((await reset(await createResetToken(user.id), 'new-password-5')).statusCode).toBe(200);

    const login = await logIn(app, csrf, { email: user.email, password: 'new-password-5' });
    expect(login.statusCode).toBe(200);
  });

  // a link mailed while the account was local, and a provider took the account over since: it has
  // no password, the link would give it one
  it('sets the first password of an account that signs in with a provider, which keeps its provider', async () => {
    const user = await newUser({ authProvider: 'GITHUB', providerSub: `github-${Date.now()}` });
    const token = await createResetToken(user.id);

    const res = await reset(token, 'new-password-7');

    expect(res.statusCode).toBe(200);
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { passwordHash: true, authProvider: true },
      }),
    );
    expect(row.passwordHash).not.toBeNull();
    expect(row.authProvider).toBe('GITHUB');
  });

  it('sets the new password with a reset link', async () => {
    const user = await newUser();
    const token = await createResetToken(user.id);

    const res = await reset(token, 'new-password-1');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: 'Password reset successful' });
    expect(
      (await logIn(app, csrf, { email: user.email, password: 'new-password-1' })).statusCode,
    ).toBe(200);
    expect(
      (await logIn(app, csrf, { email: user.email, password: user.password })).statusCode,
    ).toBe(401);
  });

  it('ends every session of the account', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    const token = await createResetToken(user.id);
    const closed = jest.spyOn(chatWsConnectionManager, 'closeActor');

    await reset(token, 'new-password-2');

    const res = await refreshWith(app, csrf, session.refreshToken);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ errorCode: 'REFRESH_TOKEN_REVOKED' });
    // the chat sockets close with the sessions (answer 50 of the check of the logic)
    expect(closed).toHaveBeenCalledWith(user.id, 'SESSION_CLOSED');
    closed.mockRestore();
  });

  // the phone kept the cookie of a session the reset closed: it is no stolen token, the session
  // the person just opened on the laptop goes on
  it('leaves the session after the reset alone when a session it closed comes back', async () => {
    const user = await newUser();
    const phone = await signIn(app, csrf, user);
    await reset(await createResetToken(user.id), 'new-password-3');
    const laptop = await signIn(app, csrf, { ...user, password: 'new-password-3' });

    expect((await refreshWith(app, csrf, phone.refreshToken)).statusCode).toBe(401);
    expect((await refreshWith(app, csrf, laptop.refreshToken)).statusCode).toBe(204);
  });

  it('closes every other reset link of the account', async () => {
    const user = await newUser();
    const older = await createResetToken(user.id);
    const newer = await createResetToken(user.id);

    expect((await reset(newer, 'new-password-8')).statusCode).toBe(200);

    const res = await reset(older, 'new-password-9');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'RESET_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('takes a link only once', async () => {
    const user = await newUser();
    const token = await createResetToken(user.id);

    const first = await reset(token, 'new-password-3');
    const second = await reset(token, 'new-password-4');

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(400);
    expect(second.json()).toMatchObject({ errorCode: 'RESET_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('refuses a link past its deadline', async () => {
    const user = await newUser();
    const token = await createResetToken(user.id, {
      createdAt: new Date(Date.now() - 7_200_000),
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await reset(token, 'new-password-5');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'RESET_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('refuses a made-up token', async () => {
    const res = await reset('made-up-token-0123456789', 'new-password-6');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'RESET_TOKEN_INVALID_OR_EXPIRED' });
  });

  // the token rides in the body with the password: no log of an address or of a host holds it. A token
  // left in the query (the way the old link had it) is not read, and the link stays good
  it('does not read a token from the query', async () => {
    const user = await newUser();
    const token = await createResetToken(user.id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/auth/password/reset?token=${encodeURIComponent(token)}`,
      headers: withCsrf(csrf),
      payload: { newPassword: 'new-password-10' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect((await reset(token, 'new-password-10')).statusCode).toBe(200);
  });

  it.each([
    ['no token', { newPassword: 'new-password-11' }],
    ['a token that is not a text', { token: { id: 1 }, newPassword: 'new-password-11' }],
    ['a token of only a few signs', { token: 'short', newPassword: 'new-password-11' }],
    ['no password', { token: 'made-up-token-0123456789' }],
  ])('refuses %s', async (_case, payload) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password/reset',
      headers: withCsrf(csrf),
      payload,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('refuses a token of only spaces as no token', async () => {
    const res = await reset('            ', 'new-password-12');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'TOKEN_REQUIRED' });
  });

  // the route is for the page of the link, the state-changing post carries the csrf token like the others
  it('refuses a post without the csrf token', async () => {
    const user = await newUser();
    const token = await createResetToken(user.id);

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password/reset',
      payload: { token, newPassword: 'new-password-13' },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'CSRF_TOKEN_INVALID' });
    expect((await reset(token, 'new-password-13')).statusCode).toBe(200);
  });

  it('counts the new password without the spaces at its edges', async () => {
    const res = await reset('made-up-token-0123456789', '   abc   ');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'PASSWORD_TOO_SHORT' });
  });

  it('refuses a new password of only spaces as no password', async () => {
    const res = await reset('made-up-token-0123456789', '        ');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'NEW_PASSWORD_REQUIRED' });
  });

  it.each([
    ['a password under 6 characters', '12345'],
    ['a password over 64 characters', 'a'.repeat(65)],
    ['a password with non-ascii letters', 'pässwörd'],
  ])('refuses %s', async (_case, newPassword) => {
    const res = await reset('made-up-token-0123456789', newPassword);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});
