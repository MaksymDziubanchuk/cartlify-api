import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import {
  accessCookie,
  logIn,
  sessionCookie,
  signIn,
  type Session,
} from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createResetToken,
  createUser,
  removeProducts,
  uniqueTag,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { mailedToken, watchMail } from '../../../helpers/mail.js';
import {
  SUBSCRIPTIONS,
  arrange,
  forget,
  liveRowOf,
  newsletterApi,
} from '../../../helpers/newsletterApi.js';
import { inOwnerTx } from '../../../helpers/ownerDb.js';
import { returnFlows } from '../../../helpers/returnFlows.js';
import { withCaptcha } from '../../../helpers/turnstile.js';
import { codeOf, freshCodeOf } from '../../../helpers/twoFactor.js';

// The rules of the change of the email of an account (decision 16 of the check of the logic) that
// keep the link "this is not me" worth its name: while it is open no other change is taken and the
// address before the change is nobody else's, the session that asks is an open one, the links mailed
// to the old address stop, what follows the address (the newsletter, the contact of an open
// statement) moves with it, an admin and root type the code of their second step, and a blocked
// account changes nothing

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
const users: number[] = [];
const products: TestProduct[] = [];
// the addresses a test subscribed: no subscription is left for the audience of a campaign of another
// file (the passes of the newsletters take every subscription of the shop)
const subscribedAddresses: string[] = [];

const flows = returnFlows({ app: () => app, csrf: () => csrf, admin: () => admin });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  users.push(admin.id, root.id);
});

afterAll(async () => {
  try {
    await removeProducts(products);
    await closeSessions(users);
    await forget(subscribedAddresses);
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

const answerOf = (res: { statusCode: number; json: () => { errorCode?: string } }) => [
  res.statusCode,
  res.statusCode === 200 ? undefined : res.json().errorCode,
];

const newAddress = () => `moved-${uniqueTag()}@example.com`;

// an account whose email was changed a moment ago: the link "this is not me" mailed to the old
// address, and a session opened with the new address
async function changedAccount(opts: Parameters<typeof createUser>[0] = {}): Promise<{
  user: TestUser;
  oldEmail: string;
  newEmail: string;
  undoToken: string;
  session: Session;
}> {
  const user = await newUser(opts);
  const first = await signIn(app, csrf, user);
  const newEmail = newAddress();
  const mails = watchMail();

  const asked = await post('/api/users/me/email', { newEmail }, sessionCookie(first));
  if (asked.statusCode !== 200) throw new Error(`the change answered ${asked.statusCode}`);
  const confirmed = await post('/api/auth/email/confirm', {
    token: mailedToken(mails, '/account/email/confirm'),
  });
  if (confirmed.statusCode !== 200) throw new Error(`the confirm answered ${confirmed.statusCode}`);
  const undoToken = mailedToken(
    mails.filter((mail) => mail.to.includes(user.email)),
    '/account/email/undo',
  );

  const oldEmail = user.email;
  const session = await signIn(app, csrf, { ...user, email: newEmail });
  return { user, oldEmail, newEmail, undoToken, session };
}

describe('while the link "this is not me" is open', () => {
  it('takes no other change of the email, and the link still brings the first address back', async () => {
    const { oldEmail, user, undoToken, session } = await changedAccount();

    const again = await post(
      '/api/users/me/email',
      { newEmail: newAddress() },
      sessionCookie(session),
    );
    expect(answerOf(again)).toEqual([409, 'EMAIL_CHANGE_UNDO_OPEN']);

    expect((await post('/api/auth/email/undo', { token: undoToken })).statusCode).toBe(200);
    expect((await logIn(app, csrf, { email: oldEmail, password: user.password })).statusCode).toBe(
      200,
    );
  });

  it('keeps the address before the change from a registration and from another account', async () => {
    const { oldEmail, user, undoToken } = await changedAccount();
    const other = await newUser();
    const otherSession = await signIn(app, csrf, other);

    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: oldEmail, password: 'another-pass-1' }),
    );
    const taken = await post(
      '/api/users/me/email',
      { newEmail: oldEmail },
      sessionCookie(otherSession),
    );

    expect(answerOf(registered)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    expect(answerOf(taken)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    expect((await post('/api/auth/email/undo', { token: undoToken })).statusCode).toBe(200);
    expect((await logIn(app, csrf, { email: oldEmail, password: user.password })).statusCode).toBe(
      200,
    );
  });

  it('frees the address before the change once the link is over', async () => {
    const { oldEmail, user } = await changedAccount();
    await asAdmin((tx) =>
      tx.userToken.updateMany({
        where: { userId: user.id, type: 'EMAIL_CHANGE_UNDO' },
        data: { usedAt: new Date() },
      }),
    );

    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: oldEmail, password: 'another-pass-1' }),
    );
    expect(registered.statusCode).toBe(201);
    const made = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email: oldEmail }, select: { id: true } }),
    );
    users.push(made.id);
  });
});

describe('a change of the email', () => {
  it('is asked only by a session that is still open', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);

    // the person logged out (the session closed); the access token lives some minutes on
    const out = await post('/api/auth/logout', {}, sessionCookie(session));
    expect(out.statusCode).toBeLessThan(300);
    const asked = await post(
      '/api/users/me/email',
      { newEmail: newAddress() },
      sessionCookie({ accessToken: session.accessToken }),
    );

    expect(answerOf(asked)).toEqual([403, 'RECENT_LOGIN_REQUIRED']);
  });

  it('closes the links mailed to the address before it', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    const reset = await createResetToken(user.id);
    const newEmail = newAddress();
    const mails = watchMail();

    await post('/api/users/me/email', { newEmail }, sessionCookie(session));
    const confirmed = await post('/api/auth/email/confirm', {
      token: mailedToken(mails, '/account/email/confirm'),
    });
    expect(confirmed.statusCode).toBe(200);

    const used = await post('/api/auth/password/reset', {
      token: reset,
      newPassword: `stolen-${uniqueTag()}`,
    });
    expect(used.statusCode).toBe(400);
    expect((await logIn(app, csrf, { email: newEmail, password: user.password })).statusCode).toBe(
      200,
    );
  });

  it('takes the subscription to the newsletter and the contact of an open statement to the new address, and back', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    products.push(product);
    const user = await newUser();
    const first = await signIn(app, csrf, user);
    const subscribed = await newsletterApi(app, csrf).post(
      SUBSCRIPTIONS,
      {},
      { cookie: sessionCookie(first) },
    );
    expect(subscribed.statusCode).toBeLessThan(300);
    const order = await flows.shippedOrder(user, product, 1);
    const statement = await flows.adminStatement(order.orderId, order.itemId, 1);
    const newEmail = newAddress();
    subscribedAddresses.push(user.email, newEmail);
    const mails = watchMail();

    await post('/api/users/me/email', { newEmail }, sessionCookie(first));
    const confirmed = await post('/api/auth/email/confirm', {
      token: mailedToken(mails, '/account/email/confirm'),
    });
    expect(confirmed.statusCode).toBe(200);

    const liveOf = (email: string) =>
      inOwnerTx((db) =>
        db.rows<{ status: string }>(
          `select status::text from cartlify.newsletter_subscriptions
           where email = $1 and status in ('pending', 'active', 'paused_complaint')`,
          email,
        ),
      );
    const contactOf = () =>
      asAdmin((tx) =>
        tx.orderReturn.findUniqueOrThrow({
          where: { id: statement.id },
          select: { contactEmail: true },
        }),
      );

    // the profile of the account says "subscribed" at the new address, nothing goes to the old one
    const session = await signIn(app, csrf, { ...user, email: newEmail });
    const profile = await app.inject({
      method: 'GET',
      url: '/api/newsletters/me',
      headers: { cookie: sessionCookie(session) },
    });
    expect(profile.json()).toMatchObject({ subscribed: true });
    expect(await liveOf(newEmail)).toEqual([{ status: 'active' }]);
    expect(await liveOf(user.email)).toEqual([]);
    expect((await contactOf()).contactEmail).toBe(newEmail);

    // "this is not me": both follow the address back
    const undone = await post('/api/auth/email/undo', {
      token: mailedToken(
        mails.filter((mail) => mail.to.includes(user.email)),
        '/account/email/undo',
      ),
    });
    expect(undone.statusCode).toBe(200);
    expect(await liveOf(user.email)).toEqual([{ status: 'active' }]);
    expect(await liveOf(newEmail)).toEqual([]);
    expect((await contactOf()).contactEmail).toBe(user.email);
  });

  // decision 2 of the third check: a statement closed may open again (a refund the bank sent back):
  // its contact follows the address too, in every statement of the account that named the old one
  it('takes the contact of a closed statement to the new address, and back', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    products.push(product);
    const user = await newUser();
    const first = await signIn(app, csrf, user);
    const order = await flows.shippedOrder(user, product, 1);
    const statement = await flows.adminStatement(order.orderId, order.itemId, 1);
    const closed = await app.inject({
      method: 'POST',
      url: `/api/returns/${statement.id}/close`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { code: 'goods_not_returned', note: 'Nothing came.' },
    });
    expect(closed.statusCode).toBe(200);
    const { updatedAt: closedAt } = await asAdmin((tx) =>
      tx.orderReturn.findUniqueOrThrow({
        where: { id: statement.id },
        select: { updatedAt: true },
      }),
    );
    const newEmail = newAddress();
    const mails = watchMail();

    await post('/api/users/me/email', { newEmail }, sessionCookie(first));
    await post('/api/auth/email/confirm', { token: mailedToken(mails, '/account/email/confirm') });
    const rowOf = () =>
      asAdmin((tx) =>
        tx.orderReturn.findUniqueOrThrow({
          where: { id: statement.id },
          select: { contactEmail: true, updatedAt: true },
        }),
      );
    const contactOf = async () => (await rowOf()).contactEmail;
    expect(await contactOf()).toBe(newEmail);
    // the fourth check: the address that follows is no change of the statement, which keeps its
    // time in the list of the statements (sorted by the last change)
    expect((await rowOf()).updatedAt).toEqual(closedAt);

    await post('/api/auth/email/undo', {
      token: mailedToken(
        mails.filter((mail) => mail.to.includes(user.email)),
        '/account/email/undo',
      ),
    });
    expect(await contactOf()).toBe(user.email);
  });

  // the address the step back leaves is the one of whoever made the change: its subscription of the
  // form is not the account's, the account takes only its own back
  it('"this is not me" takes no subscription of the form of the address it leaves', async () => {
    const user = await newUser();
    const first = await signIn(app, csrf, user);
    const theirs = await arrange();
    const mails = watchMail();

    await post('/api/users/me/email', { newEmail: theirs.email }, sessionCookie(first));
    const confirmed = await post('/api/auth/email/confirm', {
      token: mailedToken(mails, '/account/email/confirm'),
    });
    expect(confirmed.statusCode).toBe(200);
    const undone = await post('/api/auth/email/undo', {
      token: mailedToken(
        mails.filter((mail) => mail.to.includes(user.email)),
        '/account/email/undo',
      ),
    });
    expect(undone.statusCode).toBe(200);

    try {
      expect(await liveRowOf(user.email)).toBeNull();
      expect(await liveRowOf(theirs.email)).toMatchObject({ status: 'active' });
    } finally {
      await forget([theirs.email, user.email]);
    }
  });

  // the fourth check: the account subscribed before the change, and the address it moved to had a
  // subscription of the form already (the change ended the one of the account and found that one
  // there): "this is not me" subscribes the account at its address again
  it('"this is not me" brings back the subscription of the account, though the address it left had one of the form', async () => {
    const user = await newUser();
    const first = await signIn(app, csrf, user);
    const subscribed = await newsletterApi(app, csrf).post(
      SUBSCRIPTIONS,
      {},
      { cookie: sessionCookie(first) },
    );
    expect(subscribed.statusCode).toBeLessThan(300);
    const theirs = await arrange();
    const mails = watchMail();

    await post('/api/users/me/email', { newEmail: theirs.email }, sessionCookie(first));
    await post('/api/auth/email/confirm', { token: mailedToken(mails, '/account/email/confirm') });
    const undone = await post('/api/auth/email/undo', {
      token: mailedToken(
        mails.filter((mail) => mail.to.includes(user.email)),
        '/account/email/undo',
      ),
    });
    expect(undone.statusCode).toBe(200);

    try {
      expect(await liveRowOf(user.email)).toMatchObject({ status: 'active' });
      expect(await liveRowOf(theirs.email)).toMatchObject({ status: 'active' });
    } finally {
      await forget([theirs.email, user.email]);
    }
  });

  // the step back gives again only the subscription the change itself ended (its reason
  // email_changed): one paused by a complaint stays ended, as the change ended it
  it('"this is not me" brings back no subscription of the account a complaint paused', async () => {
    const user = await newUser();
    const first = await signIn(app, csrf, user);
    await inOwnerTx(
      (db) =>
        db.rows(
          `insert into cartlify.newsletter_subscriptions
             (email, "userId", source, locale, status, "manageSalt", "manageHash", "unsubscribeHash",
              "confirmedAt")
           values ($1, $2, 'account', 'en', 'paused_complaint', $3, $4, $5,
             (now() at time zone 'UTC'))`,
          user.email,
          user.id,
          randomBytes(32).toString('hex'),
          randomBytes(32).toString('hex'),
          randomBytes(32).toString('hex'),
        ),
      { commit: true },
    );
    const theirs = await arrange();
    const mails = watchMail();

    await post('/api/users/me/email', { newEmail: theirs.email }, sessionCookie(first));
    await post('/api/auth/email/confirm', { token: mailedToken(mails, '/account/email/confirm') });
    const undone = await post('/api/auth/email/undo', {
      token: mailedToken(
        mails.filter((mail) => mail.to.includes(user.email)),
        '/account/email/undo',
      ),
    });
    expect(undone.statusCode).toBe(200);

    try {
      expect(await liveRowOf(user.email)).toBeNull();
      expect(await liveRowOf(theirs.email)).toMatchObject({ status: 'active' });
    } finally {
      await forget([theirs.email, user.email]);
    }
  });

  it('of an admin asks the code of the second step, whatever the browser', async () => {
    const staff = await newUser({ role: 'ADMIN' });
    const session = await signIn(app, csrf, staff);
    const newEmail = newAddress();

    const bare = await post('/api/users/me/email', { newEmail }, sessionCookie(session));
    const wrong = await post(
      '/api/users/me/email',
      { newEmail, code: '000000' },
      sessionCookie(session),
    );
    expect(answerOf(bare)).toEqual([400, 'TWO_FACTOR_CODE_REQUIRED']);
    expect(wrong.json().errorCode).toBe('TWO_FACTOR_CODE_INVALID');

    const asked = await post(
      '/api/users/me/email',
      { newEmail, code: await freshCodeOf(staff.twoFactorApp!) },
      sessionCookie(session),
    );
    expect(asked.statusCode).toBe(200);
    // the code of a customer is asked of nobody
    expect(codeOf(staff.twoFactorApp!)).toHaveLength(6);
  });
});

describe('a blocked account', () => {
  const block = (userId: number) =>
    app.inject({
      method: 'PUT',
      url: `/api/users/${userId}/block`,
      headers: withCsrf(csrf, accessCookie(root)),
      payload: { reason: 'payment_fraud', note: 'Stolen cards.' },
    });

  it('changes no email: not by a token still alive, not by a link mailed before the block', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    const newEmail = newAddress();
    const mails = watchMail();
    await post('/api/users/me/email', { newEmail }, sessionCookie(session));
    const confirmToken = mailedToken(mails, '/account/email/confirm');

    expect((await block(user.id)).statusCode).toBe(200);

    const asked = await post(
      '/api/users/me/email',
      { newEmail: newAddress() },
      sessionCookie({ accessToken: session.accessToken }),
    );
    const confirmed = await post('/api/auth/email/confirm', { token: confirmToken });

    expect(answerOf(asked)).toEqual([403, 'ACCOUNT_BLOCKED']);
    expect(answerOf(confirmed)).toEqual([403, 'ACCOUNT_BLOCKED']);
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { email: true } }),
    );
    expect(row.email).toBe(user.email);
  });

  it('brings no address back by the link "this is not me" either', async () => {
    const { user, newEmail, undoToken } = await changedAccount();

    expect((await block(user.id)).statusCode).toBe(200);
    const undone = await post('/api/auth/email/undo', { token: undoToken });

    expect(answerOf(undone)).toEqual([403, 'ACCOUNT_BLOCKED']);
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { email: true } }),
    );
    expect(row.email).toBe(newEmail);
  });

  // decision 5 (1) of the third check: the account that lives closes its mailbox as the one deleted
  // does, written another way too
  it('that lives closes its mailbox written another way to a registration and to another account', async () => {
    const user = await newUser();
    expect((await block(user.id)).statusCode).toBe(200);
    const other = await newUser();
    const otherSession = await signIn(app, csrf, other);
    const [name, domain] = user.email.split('@');
    const tagged = `${name}+again@${domain}`;

    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: tagged, password: 'another-pass-1' }),
    );
    const taken = await post(
      '/api/users/me/email',
      { newEmail: tagged },
      sessionCookie(otherSession),
    );

    expect(answerOf(registered)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    expect(answerOf(taken)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
  });

  it('let in again by root frees its mailbox written another way', async () => {
    const user = await newUser();
    expect((await block(user.id)).statusCode).toBe(200);
    const unblocked = await app.inject({
      method: 'DELETE',
      url: `/api/users/${user.id}/block`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(unblocked.statusCode).toBe(200);
    const [name, domain] = user.email.split('@');

    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: `${name}+free@${domain}`, password: 'another-pass-1' }),
    );
    expect(registered.statusCode).toBeLessThan(300);
  });

  it('may delete itself, and its address stays closed to a registration and to another account', async () => {
    const user = await newUser();
    const session = await signIn(app, csrf, user);
    expect((await block(user.id)).statusCode).toBe(200);

    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/users/me',
      headers: withCsrf(csrf, sessionCookie({ accessToken: session.accessToken })),
      payload: { password: user.password },
    });
    expect(deleted.statusCode).toBe(204);

    const other = await newUser();
    const otherSession = await signIn(app, csrf, other);
    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: user.email, password: 'another-pass-1' }),
    );
    // the same mailbox written another way is the same address
    const [name, domain] = user.email.split('@');
    const tagged = await post(
      '/api/auth/register',
      withCaptcha({ email: `${name}+again@${domain}`, password: 'another-pass-1' }),
    );
    const taken = await post(
      '/api/users/me/email',
      { newEmail: user.email },
      sessionCookie(otherSession),
    );

    expect(answerOf(registered)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    expect(answerOf(tagged)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    expect(answerOf(taken)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);

    // the row keeps no address and no words of root about the person, only the reason
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { email: true, blockNote: true, blockReason: true, blockedEmailHash: true },
      }),
    );
    expect(row.email).not.toBe(user.email);
    expect(row.blockNote).toBeNull();
    expect(row.blockReason).toBe('payment_fraud');
    expect(row.blockedEmailHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('deleted by root keeps its address closed the same way', async () => {
    const user = await newUser();
    expect((await block(user.id)).statusCode).toBe(200);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/users/${user.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deleted.statusCode).toBe(200);

    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: user.email, password: 'another-pass-1' }),
    );
    expect(answerOf(registered)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
  });

  // the address of a blocked account deleted after another account asked for it: the link mailed
  // before brings it to no account
  it('deleted keeps its address from a change asked for before', async () => {
    const blocked = await newUser();
    const other = await newUser();
    const address = newAddress();
    // both ask for the same free address, each gets its own link
    const linkOf = async (user: TestUser) => {
      const mails = watchMail();
      const asked = await post(
        '/api/users/me/email',
        { newEmail: address },
        sessionCookie(await signIn(app, csrf, user)),
      );
      expect(asked.statusCode).toBe(200);
      return mailedToken(mails, '/account/email/confirm');
    };
    const link = await linkOf(other);
    const blockedLink = await linkOf(blocked);

    // the one blocked later takes the address first, then it is blocked and deleted
    expect((await post('/api/auth/email/confirm', { token: blockedLink })).statusCode).toBe(200);
    expect((await block(blocked.id)).statusCode).toBe(200);
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/users/${blocked.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deleted.statusCode).toBe(200);

    const confirmed = await post('/api/auth/email/confirm', { token: link });

    expect(answerOf(confirmed)).toEqual([409, 'EMAIL_ALREADY_IN_USE']);
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { id: other.id }, select: { email: true } }),
    );
    expect(row.email).toBe(other.email);
  });

  // a block root takes back (a mistake) frees the address of an account deleted meanwhile: the
  // person may register again
  it('deleted and then let in again by root frees its address', async () => {
    const user = await newUser();
    expect((await block(user.id)).statusCode).toBe(200);
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/users/${user.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deleted.statusCode).toBe(200);

    const unblocked = await app.inject({
      method: 'DELETE',
      url: `/api/users/${user.id}/block`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    const again = await app.inject({
      method: 'DELETE',
      url: `/api/users/${user.id}/block`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: user.email, password: 'another-pass-1' }),
    );

    expect(unblocked.statusCode).toBe(200);
    expect(answerOf(again)).toEqual([409, 'USER_NOT_BLOCKED']);
    expect(registered.statusCode).toBe(201);
    const row = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { blockedAt: true, blockReason: true, blockedEmailHash: true },
      }),
    );
    expect(row).toEqual({ blockedAt: null, blockReason: null, blockedEmailHash: null });
    const made = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email: user.email }, select: { id: true } }),
    );
    users.push(made.id);
  });

  it('that was not blocked leaves its address free when it is deleted', async () => {
    const user = await newUser();

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/users/${user.id}`,
      headers: withCsrf(csrf, accessCookie(root)),
    });
    expect(deleted.statusCode).toBe(200);

    const registered = await post(
      '/api/auth/register',
      withCaptcha({ email: user.email, password: 'another-pass-1' }),
    );
    expect(registered.statusCode).toBe(201);
    const made = await asAdmin((tx) =>
      tx.user.findUniqueOrThrow({ where: { email: user.email }, select: { id: true } }),
    );
    users.push(made.id);
  });
});
