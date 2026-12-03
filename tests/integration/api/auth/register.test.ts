import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { logIn, sessionCookie, signIn } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { drawnAvatarOf } from '../../../helpers/avatar.js';
import { cookieHeader, cookieJar, setCookies } from '../../../helpers/cookies.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import { takeLogs } from '../../../helpers/logs.js';
import {
  closeSessions,
  createProduct,
  createUser,
  createVerifyToken,
  removeProducts,
  uniqueEmail,
  type TestProduct,
} from '../../../helpers/factories.js';
import { linkToken, mailedToken, refuseMail, watchMail } from '../../../helpers/mail.js';
import { withCaptcha } from '../../../helpers/turnstile.js';

// the mails go to the SendGrid mock (tests/helpers/mail.ts), a test reads its link from there

let app: FastifyInstance;
let csrf: Csrf;
const emails: string[] = [];
const products: TestProduct[] = [];

const register = (
  body: Record<string, unknown>,
  cookie = '',
  headers: Record<string, string> = {},
) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/register',
    headers: { ...withCsrf(csrf, cookie), ...headers },
    payload: withCaptcha(body),
  });

const newEmail = () => {
  const email = uniqueEmail('register');
  emails.push(email);
  return email;
};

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
    await removeProducts(products);
  } finally {
    await stopApp();
  }
});

describe('POST /api/auth/register', () => {
  it('creates an unverified user and mails a verification link', async () => {
    const mails = watchMail();
    const email = newEmail();

    const res = await register({
      email: email.toUpperCase(),
      password: 'password123',
      name: ' Ann ',
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      email,
      role: 'USER',
      isVerified: false,
      name: 'Ann',
      avatarIsDefault: true,
      // a new account is a user, and a user runs no newsletters and handles no money
      canManageNewsletters: false,
      canManageMoney: false,
    });
    expect(drawnAvatarOf(res.json().avatarUrls)).toMatchObject({ letter: 'A' });
    expect(JSON.stringify(res.json())).not.toMatch(/password/i);
    // registration does not sign in: the email has to be verified first
    expect(setCookies(res).accessToken).toBeUndefined();

    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [email], accepted: true });
    expect(mails[0]!.status).toBeGreaterThanOrEqual(200);
    expect(mails[0]!.status).toBeLessThan(300);
    expect(mails[0]!.subject).toContain('Verify your email');
    expect(linkToken(mails[0]!, '/web/login')).toEqual(expect.any(String));
  });

  // a language the shop answers in (shopSettings().enabledLocales, src/locales) is saved, and the
  // verify mail that follows goes out in it, not in English
  it('saves a language the shop answers in, and mails the verify link in it', async () => {
    const mails = watchMail();
    const email = newEmail();

    const res = await register({ email, password: 'password123', locale: 'UK' });

    expect(res.statusCode).toBe(201);
    expect(res.json().locale).toBe('uk');
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email }, select: { locale: true } }),
    );
    expect(row.locale).toBe('uk');

    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toContain('Підтвердьте свою електронну адресу');
    expect(mails[0]!.text).toContain('Підтвердьте свою електронну адресу');
    // the time the link lasts in the words of the mail, not English slotted into Ukrainian
    expect(mails[0]!.text).toMatch(/дійсне протягом \d+ (хвилини|хвилин|години|годин|дня|днів)\./);
  });

  // never refused: the account is made either way, only without a locale of its own
  it.each([
    ['a language the shop does not answer in', 'xx'],
    ['the wrong shape', 'english'],
  ])('drops %s, without refusing the registration', async (_case, locale) => {
    const email = newEmail();

    const res = await register({ email, password: 'password123', locale });

    expect(res.statusCode).toBe(201);
    expect(res.json().locale).toBeUndefined();
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email }, select: { locale: true } }),
    );
    expect(row.locale).toBeNull();
  });

  // the language of the page the person registers on (Accept-Language) when the body gives none
  // the shop answers in; the one of the body before it
  it.each([
    ['no language', {}, 'es'],
    ['a language the shop does not answer in', { locale: 'xx' }, 'es'],
    ['a language of its own', { locale: 'uk' }, 'uk'],
  ])('with %s, saves the language it should', async (_case, extra, expected) => {
    const email = newEmail();

    const res = await register({ email, password: 'password123', ...extra }, '', {
      'accept-language': 'de;q=0.9, es-MX;q=0.8',
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().locale).toBe(expected);
  });

  it('lets the link from the mail verify the email, after which the user logs in', async () => {
    const mails = watchMail();
    const email = newEmail();
    await register({ email, password: 'password123' });
    const token = mailedToken(mails, '/web/login');

    const verify = await app.inject({
      method: 'POST',
      url: '/api/auth/verify',
      headers: withCsrf(csrf),
      payload: { token },
    });
    const login = await logIn(app, csrf, { email, password: 'password123' });

    expect(verify.statusCode).toBe(200);
    expect(login.statusCode).toBe(200);
  });

  // a copy of the database must not be enough to verify someone else's email
  it('keeps the token of the link out of the database in the form it is mailed', async () => {
    const mails = watchMail();
    const email = newEmail();
    await register({ email, password: 'password123' });
    const token = mailedToken(mails, '/web/login');

    const stored = await asAdmin((tx) =>
      tx.userToken.findMany({
        where: { user: { email }, type: 'VERIFY_EMAIL' },
        select: { token: true },
      }),
    );

    expect(token).toEqual(expect.any(String));
    expect(stored).toHaveLength(1);
    expect(stored[0]!.token).not.toBe(token);
  });

  // nobody proved the email yet: a mistyped address would take the chats of the guest (the
  // address, the phone, the order) away from the browser into the account of somebody else. The
  // data of the guest moves with the verification of the email or with a login
  it('leaves the favorites of the guest with the guest', async () => {
    const product = await createProduct();
    products.push(product);
    const added = await app.inject({
      method: 'POST',
      url: `/api/favorites/${product.variantId}`,
      headers: withCsrf(csrf),
    });
    const guestId = cookieJar(added).guestId!;
    watchMail();

    const res = await register(
      { email: newEmail(), password: 'password123' },
      cookieHeader({ guestId }),
    );

    expect(res.statusCode).toBe(201);
    const favorites = await asAdmin((tx) =>
      tx.favorite.findMany({
        where: { productId: product.id },
        select: { userId: true, guestId: true },
      }),
    );
    expect(favorites).toEqual([{ userId: null, guestId }]);
  });

  // somebody registered the address with a password of their own and never verified it: the owner
  // registering now sets the password, and the link goes to the owner
  it('takes a new password for an account nobody verified yet and mails a new link', async () => {
    const taken = await createUser({
      email: newEmail(),
      isVerified: false,
      password: 'not-mine-1',
    });
    const mails = watchMail();

    const res = await register({ email: taken.email, password: 'my-password-1', name: 'Ann' });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      id: taken.id,
      email: taken.email,
      isVerified: false,
      name: 'Ann',
    });
    expect(mails).toHaveLength(1);

    const verify = await app.inject({
      method: 'POST',
      url: '/api/auth/verify',
      headers: withCsrf(csrf),
      payload: { token: mailedToken(mails, '/web/login') },
    });
    expect(verify.statusCode).toBe(200);
    expect(
      (await logIn(app, csrf, { email: taken.email, password: 'my-password-1' })).statusCode,
    ).toBe(200);
    expect(
      (await logIn(app, csrf, { email: taken.email, password: 'not-mine-1' })).statusCode,
    ).toBe(401);
  });

  it('closes the links mailed for the account before', async () => {
    const taken = await createUser({ email: newEmail(), isVerified: false });
    const old = await createVerifyToken(taken.id);
    watchMail();

    await register({ email: taken.email, password: 'my-password-2' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/verify',
      headers: withCsrf(csrf),
      payload: { token: old },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VERIFY_TOKEN_INVALID_OR_EXPIRED' });
  });

  it('still refuses an unverified account of a provider', async () => {
    const taken = await createUser({
      email: newEmail(),
      isVerified: false,
      authProvider: 'GITHUB',
      providerSub: `github-${Date.now()}`,
    });

    const res = await register({ email: taken.email, password: 'my-password-3' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'EMAIL_ALREADY_IN_USE' });
  });

  it('answers 502 VERIFY_EMAIL_SEND_FAILED when SendGrid refuses the mail', async () => {
    refuseMail();

    const res = await register({ email: newEmail(), password: 'password123' });

    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ errorCode: 'VERIFY_EMAIL_SEND_FAILED' });
    expect(takeLogs({ msg: 'request failed', errorCode: 'VERIFY_EMAIL_SEND_FAILED' })).toHaveLength(
      1,
    );
  });

  it('refuses an email that is already registered, in any case', async () => {
    const user = await createUser({ email: newEmail() });

    const same = await register({ email: user.email, password: 'password123' });
    const upper = await register({ email: user.email.toUpperCase(), password: 'password123' });

    for (const res of [same, upper]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ errorCode: 'EMAIL_ALREADY_IN_USE' });
    }
  });

  it.each([
    ['an email that is not an email', { email: 'not-an-email', password: 'password123' }],
    ['no password', { email: 'someone@example.com' }],
    ['a password under 6 characters', { email: 'someone@example.com', password: '12345' }],
    ['a password over 64 characters', { email: 'someone@example.com', password: 'a'.repeat(65) }],
    ['a password with non-ascii letters', { email: 'someone@example.com', password: 'pässwörd' }],
    [
      'a name over 100 characters',
      { email: 'someone@example.com', password: 'password123', name: 'N'.repeat(101) },
    ],
  ])('refuses %s', async (_case, body) => {
    const res = await register(body);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it('counts the password without the spaces at its edges', async () => {
    const res = await register({ email: newEmail(), password: '   abc   ' });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'PASSWORD_TOO_SHORT' });
  });

  it('refuses a browser that is already signed in', async () => {
    const user = await createUser({ email: newEmail() });
    const session = await signIn(app, csrf, user);

    const res = await register(
      { email: newEmail(), password: 'password123' },
      sessionCookie(session),
    );

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });
});

// the deletion of an account gives it deleted+<id>@<domain of the site> (SITE_DOMAIN of the tests is
// shop.example.com): an account registered on that address ahead would make the deletion fail
describe('the address a deleted account gets', () => {
  // an id no account of the run reaches; a refused registration takes no place in the limit of
  // one email, so a run again finds the same answer
  it('cannot be registered ahead, in any case, and leaves no row', async () => {
    const email = `deleted+${2_000_000_000 + Math.floor(Math.random() * 100_000_000)}@shop.example.com`;
    emails.push(email);

    for (const typed of [email, email.toUpperCase()]) {
      const res = await register({ email: typed, password: 'password123' });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ errorCode: 'EMAIL_ALREADY_IN_USE' });
    }
    expect(await asAdmin((tx) => tx.user.count({ where: { email } }))).toBe(0);
  });
});
