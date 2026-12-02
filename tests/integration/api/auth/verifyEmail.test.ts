import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { logIn, sessionCookie, signIn } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { openCurrentChat } from '../../../helpers/currentChat.js';
import { asAdmin } from '../../../helpers/db.js';
import { cookieHeader, cookieJar } from '../../../helpers/cookies.js';
import {
  closeSessions,
  createProduct,
  createUser,
  createVerifyToken,
  removeProducts,
  uniqueEmail,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { mailedToken, refuseMail, watchMail, type SentMail } from '../../../helpers/mail.js';
import { withCaptcha } from '../../../helpers/turnstile.js';

// the resent link comes from the mail the SendGrid mock took (tests/helpers/mail.ts); the
// verification tests take a link stored the way the registration stores one

const GENERIC_RESEND = 'If the email exists, a verification link was sent.';

let app: FastifyInstance;
let csrf: Csrf;
const emails: string[] = [];

const register = (email: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: withCsrf(csrf),
    payload: withCaptcha({ email, password: 'password123' }),
  });

const resend = (email: string, cookie = '') =>
  app.inject({
    method: 'POST',
    url: '/api/auth/verify/resend',
    headers: withCsrf(csrf, cookie),
    payload: withCaptcha({ email }),
  });

// the page of the link reads the token after the # and posts it, with the csrf token every post needs
const verify = (token: string, cookie = '') =>
  app.inject({
    method: 'POST',
    url: '/api/auth/verify',
    headers: withCsrf(csrf, cookie),
    payload: { token },
  });

// a new account and the token of the link in its mail
async function registered(mails: SentMail[]) {
  const email = uniqueEmail('verify');
  emails.push(email);
  await register(email);

  return { email, token: mailedToken(mails, '/web/login') };
}

// an unverified account and its link, stored the way the registration stores one
async function unverified(opts: Parameters<typeof createVerifyToken>[1] = {}) {
  const user = await createUser({ email: uniqueEmail('verify'), isVerified: false });
  emails.push(user.email);

  return { email: user.email, token: await createVerifyToken(user.id, opts) };
}

const isVerified = async (email: string) =>
  (await asAdmin((tx) => tx.user.findUnique({ where: { email }, select: { isVerified: true } })))
    ?.isVerified;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  try {
    const users = await asAdmin((tx) =>
      tx.user.findMany({ where: { email: { in: emails } }, select: { id: true } }),
    );
    await closeSessions(users.map((u) => u.id));
  } finally {
    await stopApp();
  }
});

describe('POST /api/auth/verify', () => {
  it('verifies the email with a valid link', async () => {
    const { email, token } = await unverified();

    const res = await verify(token);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: 'Email verified' });
    expect(await isVerified(email)).toBe(true);
  });

  it('takes a link only once', async () => {
    const { token } = await unverified();

    const first = await verify(token);
    const second = await verify(token);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(400);
    expect(second.json()).toMatchObject({ errorCode: 'VERIFY_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('refuses a link past its deadline', async () => {
    const { email, token } = await unverified({
      createdAt: new Date(Date.now() - 2 * 86_400_000),
      expiresAt: new Date(Date.now() - 1000),
    });

    const res = await verify(token);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VERIFY_TOKEN_INVALID_OR_EXPIRED' });
    expect(await isVerified(email)).toBe(false);
  });

  // the database keeps only hashes: a code found in it as it is was not stored by us
  it('does not take a code that the database keeps as it is', async () => {
    const { email, token } = await unverified({ stored: 'as-is' });

    const res = await verify(token);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VERIFY_TOKEN_INVALID_OR_EXPIRED' });
    expect(await isVerified(email)).toBe(false);
  });

  // the person proved the email in this browser: the favorites and the chat of its guest are theirs
  it('moves the favorites and the chat of the guest of the browser to the account', async () => {
    const { email, token } = await unverified();
    const product = await createProduct();
    const added = await app.inject({
      method: 'POST',
      url: `/api/favorites/${product.variantId}`,
      headers: withCsrf(csrf),
    });
    const guestId = cookieJar(added).guestId!;
    const chat = await openCurrentChat(app, cookieHeader({ guestId }), { csrf });

    const res = await verify(token, cookieHeader({ guestId }));

    expect(res.statusCode).toBe(200);
    const { id } = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email }, select: { id: true } }),
    );
    const moved = await asAdmin(async (tx) => ({
      favorites: await tx.favorite.findMany({
        where: { productId: product.id },
        select: { userId: true },
      }),
      thread: await tx.chatThread.findUniqueOrThrow({
        where: { id: chat.json().thread.id },
        select: { userId: true, guestId: true },
      }),
    }));
    expect(moved).toEqual({ favorites: [{ userId: id }], thread: { userId: id, guestId: null } });
    await removeProducts([product]);
  });

  it('moves nothing when the link opens in a browser without a guest', async () => {
    const { token } = await unverified();
    const product = await createProduct();
    const added = await app.inject({
      method: 'POST',
      url: `/api/favorites/${product.variantId}`,
      headers: withCsrf(csrf),
    });
    const guestId = cookieJar(added).guestId!;

    expect((await verify(token)).statusCode).toBe(200);

    const favorites = await asAdmin((tx) =>
      tx.favorite.findMany({
        where: { productId: product.id },
        select: { userId: true, guestId: true },
      }),
    );
    expect(favorites).toEqual([{ userId: null, guestId }]);
    await removeProducts([product]);
  });

  it('refuses a made-up token', async () => {
    const res = await verify('made-up-token-0123456789');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VERIFY_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('refuses a request without a token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/verify',
      headers: withCsrf(csrf),
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  // like every post: a page of another site cannot make the browser of a person verify an email
  it('refuses a request without the csrf token', async () => {
    const { email, token } = await unverified();

    const res = await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { token } });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'CSRF_TOKEN_INVALID' });
    expect(await isVerified(email)).toBe(false);
  });

  // a GET changes nothing: a mail scanner or a link preview that opens an address verifies nobody
  it('has no GET: opening the address with a token verifies nothing', async () => {
    const { email, token } = await unverified();

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/verify?token=${encodeURIComponent(token)}`,
    });

    expect(res.statusCode).toBe(404);
    expect(await isVerified(email)).toBe(false);
  });

  it('refuses a token in the query: only the body carries it', async () => {
    const { email, token } = await unverified();

    const res = await app.inject({
      method: 'POST',
      url: `/api/auth/verify?token=${encodeURIComponent(token)}`,
      headers: withCsrf(csrf),
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(await isVerified(email)).toBe(false);
  });
});

describe('POST /api/auth/verify/resend', () => {
  it('mails a new link to an unverified user, and that link verifies the email', async () => {
    const mails = watchMail();
    const { email } = await registered(mails);

    const res = await resend(email.toUpperCase());

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC_RESEND });
    expect(mails).toHaveLength(2);
    expect(mails[1]).toMatchObject({ to: [email], accepted: true });

    expect((await verify(mailedToken(mails, '/web/login'))).statusCode).toBe(200);
  });

  // a visitor who is not signed in asks for it: the language is read from the account itself,
  // and the time the link lasts is in the words of that language too
  it('mails the new link in the language of the account', async () => {
    const user = await createUser({
      email: uniqueEmail('verify'),
      isVerified: false,
      locale: 'uk',
    });
    emails.push(user.email);
    const mails = watchMail();

    const res = await resend(user.email);

    expect(res.statusCode).toBe(200);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain('Підтвердьте свою електронну адресу');
    expect(mails[0]!.text).toMatch(/дійсне протягом \d+ (хвилини|хвилин|години|годин|дня|днів)\./);
  });

  // another answer would tell that an unconfirmed account has this email
  it('answers the same when SendGrid refuses the new mail, and logs it with the account and no email', async () => {
    const mails = watchMail();
    const { email } = await registered(mails);
    const { id } = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email }, select: { id: true } }),
    );
    refuseMail();

    const res = await resend(email);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC_RESEND });
    const logged = takeLogs({ msg: 'verification mail was not sent' });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 50, userId: id });
    expect(JSON.stringify(logged[0])).not.toContain(email);
  });

  // the same answer, so the form does not tell which emails have accounts
  it('answers the same for an unknown email and mails nothing', async () => {
    const mails = watchMail();

    const res = await resend(uniqueEmail('nobody'));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: GENERIC_RESEND });
    expect(mails).toHaveLength(0);
  });

  it('mails nothing to a user whose email is already verified', async () => {
    const user = await createUser({ email: uniqueEmail('verified') });
    emails.push(user.email);
    const mails = watchMail();

    const res = await resend(user.email);

    expect(res.json()).toEqual({ message: GENERIC_RESEND });
    expect(mails).toHaveLength(0);
  });

  it('refuses a browser that is already signed in', async () => {
    const user = await createUser({ email: uniqueEmail('signed-in') });
    emails.push(user.email);
    const session = await signIn(app, csrf, user);

    const res = await resend(user.email, sessionCookie(session));

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });

  it('refuses an email that is not an email', async () => {
    const res = await resend('not-an-email');

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});

describe('verified account', () => {
  it('logs in after the email is verified, not before', async () => {
    const { email, token } = await unverified();

    const before = await logIn(app, csrf, { email, password: 'password123' });
    await verify(token);
    const after = await logIn(app, csrf, { email, password: 'password123' });

    expect(before.json()).toMatchObject({ errorCode: 'EMAIL_NOT_VERIFIED' });
    expect(after.statusCode).toBe(200);
  });
});
