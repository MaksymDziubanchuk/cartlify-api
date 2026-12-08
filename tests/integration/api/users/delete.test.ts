import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import cloudinary from '@providers/files/cloudinary/cloudinaryClient.js';
import env from '@config/env.js';
import { DELETED_AVATAR_COLOR } from '@utils/avatar.util.js';

import {
  accessCookie,
  getMe,
  logIn,
  refreshWith,
  sessionCookie,
  signIn,
  type Session,
} from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { drawnAvatarOf } from '../../../helpers/avatar.js';
import { setCookies } from '../../../helpers/cookies.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createChatThread,
  createFavorite,
  createAccountLog,
  createProduct,
  createReview,
  createUser,
  stockOf,
  uniqueTag,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { refuseMail, watchMail } from '../../../helpers/mail.js';
import { withCaptcha } from '../../../helpers/turnstile.js';
import { closeChatSockets, openChatSocket } from '../../../helpers/chatSocket.js';
import { deliveryBody, placeOrder } from '../../../helpers/orders.js';

// DELETE /api/users/:userId: only root, and it does not drop the row, it empties it: orders,
// reviews and logs keep pointing at an account that no longer holds anything personal.
// The deletion is the one the user's own DELETE /api/users/me runs (deleteMe.test.ts); what it does
// to the orders, chats and the rest of the account is tested here

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
let rootCookie: string;
const userIds: number[] = [];
// a paid order keeps its product, so these products stay; the test database goes after the run
const products: TestProduct[] = [];

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

const deleteUser = (id: number | string, cookie: string, payload?: Record<string, unknown>) =>
  app.inject({
    method: 'DELETE',
    url: `/api/users/${id}`,
    headers: withCsrf(csrf, cookie),
    ...(payload ? { payload } : {}),
  });

const newProduct = async () => {
  const product = await createProduct({ price: 10, stock: 5 });
  products.push(product);
  return product;
};

const rowOf = (id: number) => asAdmin((tx) => tx.user.findUniqueOrThrow({ where: { id } }));

const sessionOf = async (user: TestUser) => signIn(app, csrf, user);

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);

  // nobody makes a root through the api; its password is unique to the run
  root = await createUser({ role: 'ROOT', password: `root-${uniqueTag()}` });
  userIds.push(root.id);
  rootCookie = accessCookie(root);

  // the avatar file lives at Cloudinary and the test environment has only made-up Cloudinary keys:
  // the call that removes it is caught here and checked, it never leaves the test
  jest.spyOn(cloudinary.uploader, 'destroy').mockResolvedValue({ result: 'ok' });
});

afterAll(async () => {
  jest.restoreAllMocks();
  closeChatSockets();
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('who may delete', () => {
  it.each(['USER', 'ADMIN'] as const)('refuses a %s and keeps the account', async (role) => {
    const actor = await newUser({ role });
    const target = await newUser({ name: 'Anna' });
    const cookie = accessCookie(actor);

    const res = await deleteUser(target.id, cookie);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
    expect(await rowOf(target.id)).toMatchObject({ email: target.email, name: 'Anna' });
  });

  it('refuses a guest', async () => {
    const target = await newUser();

    const res = await deleteUser(target.id, '');

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
    expect((await rowOf(target.id)).email).toBe(target.email);
  });
});

describe('what is refused', () => {
  it('does not let a root delete their own account', async () => {
    const res = await deleteUser(root.id, rootCookie);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'ROOT_CANNOT_DELETE_SELF' });
    expect((await rowOf(root.id)).email).toBe(root.email);
  });

  it('does not let a root delete another root and changes nothing', async () => {
    const other = await newUser({ role: 'ROOT' });

    const res = await deleteUser(other.id, rootCookie);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'USER_IS_ROOT' });
    expect(await rowOf(other.id)).toMatchObject({ email: other.email, deletedAt: null });
  });

  it('answers 404 for a user that does not exist', async () => {
    const res = await deleteUser(2_000_000_000, rootCookie);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'USER_NOT_FOUND' });
  });

  // a second click of root emptied the row once more, a longer address and a new date of the
  // deletion, and mailed the person again
  it('answers 404 for an account that is already deleted and changes nothing', async () => {
    const target = await newUser();
    expect((await deleteUser(target.id, rootCookie)).statusCode).toBe(200);
    const before = await rowOf(target.id);
    const mails = watchMail();

    const res = await deleteUser(target.id, rootCookie);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'USER_NOT_FOUND' });
    const after = await rowOf(target.id);
    expect({ email: after.email, deletedAt: after.deletedAt }).toEqual({
      email: before.email,
      deletedAt: before.deletedAt,
    });
    expect(mails).toHaveLength(0);
  });

  it.each([
    ['letters', 'abc'],
    ['zero', '0'],
    ['a negative number', '-1'],
    ['an exponent', '1e3'],
  ])('refuses an id that is %s', async (_case, id) => {
    const res = await deleteUser(id, rootCookie);

    expect(res.statusCode).toBe(400);
  });

  // 9999999999 is a safe integer but no id of the database: a missing user, not a server failure
  it('answers with a client error for an id larger than the database holds', async () => {
    const res = await deleteUser(9_999_999_999, rootCookie);

    expect([400, 404]).toContain(res.statusCode);
  });
});

describe('what the deletion does', () => {
  it('answers with a message and empties the account of everything personal', async () => {
    const target = await newUser({
      name: 'Anna',
      locale: 'uk',
      phone: '+380501234567',
      avatarUrl: 'https://res.cloudinary.com/demo/image/upload/v1/users/1/avatar.jpg',
      publicId: 'users/1/avatar',
    });

    const res = await deleteUser(target.id, rootCookie);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ message: 'user deleted' });
    const row = await rowOf(target.id);
    // the new address is on the domain of the site (SITE_DOMAIN), so a mail that still goes to it
    // never leaves for a domain of someone else, and it keeps nothing of the old address
    expect(row.email).toBe(`deleted+${target.id}@shop.example.com`);
    // the name Guest is what reviews and chats show for the account, deletedAt marks it deleted
    expect(row).toMatchObject({
      passwordHash: null,
      authProvider: 'LOCAL',
      providerSub: null,
      isVerified: false,
      name: 'Guest',
      avatarUrl: null,
      publicId: null,
      locale: null,
      phone: null,
      deletedAt: expect.any(Date),
    });
  });

  // the log of logins stays, its lines take the email the account has now
  // the deletion of an account is the heaviest step of root, it keeps a line in the admin log
  it('writes the deletion to the admin log under the name of root', async () => {
    const target = await newUser();

    await deleteUser(target.id, rootCookie);

    const lines = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'user', entityId: target.id },
        select: { actorId: true, actorRole: true, action: true, meta: true },
      }),
    );
    expect(lines).toEqual([
      {
        actorId: root.id,
        actorRole: 'ROOT',
        action: 'OTHER',
        meta: [{ field: 'deletedAt', old: null, new: expect.any(String) }],
      },
    ]);
  });

  it('gives the logins of the account its new email, the rest of the log stays', async () => {
    const target = await newUser();
    const times = [new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 3_600_000)];
    for (const at of times) await createAccountLog(target, at);

    await deleteUser(target.id, rootCookie);

    const { email } = await rowOf(target.id);
    const logins = await asAdmin((tx) =>
      tx.accountLog.findMany({
        where: { userId: target.id },
        orderBy: { createdAt: 'asc' },
        select: { email: true, createdAt: true },
      }),
    );
    expect(logins).toEqual(times.map((createdAt) => ({ email, createdAt })));
  });

  it('cuts an oauth account from its provider', async () => {
    const target = await newUser({ authProvider: 'GITHUB', providerSub: `gh-${uniqueTag()}` });

    await deleteUser(target.id, rootCookie);

    expect(await rowOf(target.id)).toMatchObject({ authProvider: 'LOCAL', providerSub: null });
  });

  it('frees the email and refuses a login with the old credentials', async () => {
    const target = await newUser();

    await deleteUser(target.id, rootCookie);

    expect(
      await asAdmin((tx) => tx.user.findUnique({ where: { email: target.email } })),
    ).toBeNull();
    const res = await logIn(app, csrf, { email: target.email, password: target.password });
    expect(res.statusCode).toBe(401);
  });

  // the address a deleted account gets is easy to guess (deleted+<id>@<domain>, the id is seen in
  // the reviews): it is no account to log in to, reset or verify
  describe('the address a deleted account gets', () => {
    const deletedAddressOf = async () => {
      const user = await newUser();
      expect((await deleteUser(user.id, rootCookie)).statusCode).toBe(200);
      return { user, address: (await rowOf(user.id)).email };
    };

    const tokensOf = (userId: number, type: 'RESET_PASSWORD' | 'VERIFY_EMAIL') =>
      asAdmin((tx) => tx.userToken.count({ where: { userId, type } }));

    it('answers a login with it as a login with a wrong password', async () => {
      const { address } = await deletedAddressOf();

      const res = await logIn(app, csrf, { email: address, password: 'anything-1' });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ errorCode: 'INVALID_CREDENTIALS' });
    });

    it('mails no link of a password reset to it and makes none', async () => {
      const { user, address } = await deletedAddressOf();
      const mails = watchMail();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/password/forgot',
        headers: withCsrf(csrf),
        payload: withCaptcha({ email: address }),
      });

      expect(res.statusCode).toBe(200);
      expect(mails.filter((m) => m.to.includes(address))).toHaveLength(0);
      expect(await tokensOf(user.id, 'RESET_PASSWORD')).toBe(0);
    });

    it('mails no new link of the verification to it and makes none', async () => {
      const { user, address } = await deletedAddressOf();
      const mails = watchMail();

      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/verify/resend',
        headers: withCsrf(csrf),
        payload: withCaptcha({ email: address }),
      });

      expect(res.statusCode).toBe(200);
      expect(mails.filter((m) => m.to.includes(address))).toHaveLength(0);
      expect(await tokensOf(user.id, 'VERIFY_EMAIL')).toBe(0);
    });
  });

  it('closes every session of the user', async () => {
    const target = await newUser();
    const sessions: Session[] = [await sessionOf(target), await sessionOf(target)];

    await deleteUser(target.id, rootCookie);

    for (const session of sessions) {
      expect((await refreshWith(app, csrf, session.refreshToken)).statusCode).not.toBe(204);
    }
    expect(await asAdmin((tx) => tx.userToken.count({ where: { userId: target.id } }))).toBe(0);
  });

  // the access token is not stored on the server: a deleted customer keeps working until it runs
  // out (its lifetime is the access ttl of the env) and the session is not renewed after that.
  // Accepted: the admin tells the person the account goes within that time. The token of an admin or
  // root is asked of the database on every request and stops at once (api/auth/staffSession.test.ts)
  describe.each(['USER'] as const)('a deleted %s', (role) => {
    it('keeps the access cookie only for the lifetime of the access token', async () => {
      const target = await newUser({ role });
      const session = await sessionOf(target);

      await deleteUser(target.id, rootCookie);

      const res = await getMe(app, sessionCookie({ accessToken: session.accessToken }));
      expect(res.statusCode).toBe(200);
      const { iat, exp } = jwt.decode(session.accessToken) as { iat: number; exp: number };
      expect(exp - iat).toBe(Number(env.JWT_ACCESS_TTL_SHORT));
    });

    // once the access cookie has run out the browser sends only the refresh cookie
    it('cannot renew the session once the access cookie is gone', async () => {
      const target = await newUser({ role });
      const session = await sessionOf(target);

      await deleteUser(target.id, rootCookie);

      const res = await getMe(app, sessionCookie({ refreshToken: session.refreshToken }));
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ errorCode: 'LOGIN_REQUIRED' });
      const cookies = setCookies(res);
      expect(cookies.accessToken?.cleared).toBe(true);
      expect(cookies.refreshToken?.cleared).toBe(true);
    });
  });

  it('deletes an admin as well', async () => {
    const target = await newUser({ role: 'ADMIN' });

    const res = await deleteUser(target.id, rootCookie);

    expect(res.statusCode).toBe(200);
    expect((await rowOf(target.id)).email).toMatch(/^deleted\+.*@shop\.example\.com$/);
  });

  it('leaves the other users alone', async () => {
    const target = await newUser();
    const bystander = await newUser({ name: 'Boris' });

    await deleteUser(target.id, rootCookie);

    expect(await rowOf(bystander.id)).toMatchObject({ email: bystander.email, name: 'Boris' });
    const login = await logIn(app, csrf, { email: bystander.email, password: bystander.password });
    expect(login.statusCode).toBe(200);
  });

  // the root still reads the account, the person is not in it any more
  it('leaves nothing of the person in the public profile of the account', async () => {
    const target = await newUser({
      name: 'Anna',
      avatarUrl: 'https://res.cloudinary.com/demo/image/upload/v1/x.jpg',
    });

    await deleteUser(target.id, rootCookie);

    const res = await app.inject({
      method: 'GET',
      url: `/api/users/${target.id}`,
      headers: { cookie: rootCookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      name: 'Guest',
      deletedAt: expect.any(String),
      avatarIsDefault: true,
    });
    // the picture is gone, the avatar is G on grey
    expect(drawnAvatarOf(res.json().avatarUrls)).toEqual({
      letter: 'G',
      color: DELETED_AVATAR_COLOR,
    });
  });
});

describe('what happens around the account', () => {
  const orderOf = (id: number) => asAdmin((tx) => tx.order.findUnique({ where: { id } }));

  it('cancels an order waiting for payment and gives its stock back', async () => {
    const target = await newUser();
    const product = await newProduct();
    const orderId = await placeOrder(app, csrf, target, product, 'waiting', 2);
    expect(await stockOf(product)).toEqual({ stock: 5, reservedStock: 2 });

    const res = await deleteUser(target.id, rootCookie);

    expect(res.statusCode).toBe(200);
    // the order is gone: a payment that still comes for it is refunded by the webhook
    expect(await orderOf(orderId)).toBeNull();
    expect(await stockOf(product)).toEqual({ stock: 5, reservedStock: 0 });
  });

  it('tells the sockets of an open chat of the support that it closed', async () => {
    const user = await newUser();
    const admin = await newUser({ role: 'ADMIN' });
    const chat = await createChatThread(user.id);
    const socket = await openChatSocket(app, { cookie: accessCookie(admin) });
    await socket.join(chat.id);

    expect((await deleteUser(user.id, rootCookie)).statusCode).toBe(200);

    const closed = await socket.take(
      'thread:closed',
      (e) => e.payload?.threadId === chat.id,
      5_000,
    );
    const row = await asAdmin((tx) => tx.chatThread.findUniqueOrThrow({ where: { id: chat.id } }));
    expect(closed.payload).toEqual({ threadId: chat.id, closedAt: row.closedAt!.toISOString() });
  });

  // a deleted admin keeps the access token until it runs out: the socket would hear every chat
  it('closes the chat sockets of the account at once', async () => {
    const target = await newUser({ role: 'ADMIN' });
    const own = await openChatSocket(app, { cookie: accessCookie(target) });
    const closed = new Promise<{ code: number; reason: string } | 'open'>((resolve) => {
      own.socket.once('close', (code, reason) => resolve({ code, reason: String(reason) }));
      setTimeout(() => resolve('open'), 5_000).unref();
    });

    expect((await deleteUser(target.id, rootCookie)).statusCode).toBe(200);

    expect(await closed).toEqual({ code: 4401, reason: 'SESSION_CLOSED' });
  });

  it('removes the cart', async () => {
    const target = await newUser();
    const orderId = await placeOrder(app, csrf, target, await newProduct(), 'cart');

    await deleteUser(target.id, rootCookie);

    expect(await orderOf(orderId)).toBeNull();
  });

  it('leaves paid and shipped orders to be delivered', async () => {
    const target = await newUser();
    const product = await newProduct();
    const paidId = await placeOrder(app, csrf, target, product, 'paid');
    const shippedId = await placeOrder(app, csrf, target, product, 'shipped');

    await deleteUser(target.id, rootCookie);

    expect(await orderOf(paidId)).toMatchObject({ userId: target.id, status: 'paid' });
    expect(
      await asAdmin((tx) => tx.orderDelivery.findUniqueOrThrow({ where: { orderId: paidId } })),
    ).toMatchObject({ street: 'Test street', city: 'Kyiv', house: '1' });
    expect(await orderOf(shippedId)).toMatchObject({ userId: target.id, status: 'shipped' });
    // the stock the payments took stays taken
    expect(await stockOf(product)).toEqual({ stock: 3, reservedStock: 0 });
  });

  // the popularity of a product counts them
  it('keeps the favorites and the reviews of the account', async () => {
    const target = await newUser();
    const product = await newProduct();
    await createFavorite(target.id, product.id);
    const review = await createReview(target.id, product.id, { rating: 4, comment: 'Fine' });

    await deleteUser(target.id, rootCookie);

    expect(
      await asAdmin((tx) =>
        tx.favorite.count({ where: { userId: target.id, productId: product.id } }),
      ),
    ).toBe(1);
    expect(await asAdmin((tx) => tx.review.findUnique({ where: { id: review.id } }))).toMatchObject(
      { userId: target.id, comment: 'Fine' },
    );
  });

  // the person asked root to take their reviews with the account: the rating of the product follows
  it('deletes the reviews of the account with it when root is asked to, and counts the product again', async () => {
    const target = await newUser();
    const product = await newProduct();
    const review = await createReview(target.id, product.id, { rating: 2, comment: 'Bad' });

    const res = await deleteUser(target.id, rootCookie, { deleteReviews: true });

    expect(res.statusCode).toBe(200);
    expect(await asAdmin((tx) => tx.review.findUnique({ where: { id: review.id } }))).toBeNull();
    expect(
      await asAdmin((tx) =>
        tx.product.findUniqueOrThrow({
          where: { id: product.id },
          select: { reviewsCount: true },
        }),
      ),
    ).toEqual({ reviewsCount: 0 });
  });

  // an open admin chat waits in the admin queue; nobody would answer it any more
  it.each(['admin', 'bot'] as const)(
    'closes an open %s chat of the account and keeps its messages',
    async (type) => {
      const target = await newUser();
      const chat = await createChatThread(target.id, { type });

      await deleteUser(target.id, rootCookie);

      expect(
        await asAdmin((tx) =>
          tx.chatThread.findUniqueOrThrow({
            where: { id: chat.id },
            select: {
              status: true,
              adminRequestedAt: true,
              adminUnreadSince: true,
              unreadCount: true,
            },
          }),
        ),
      ).toEqual({
        status: 'closed',
        adminRequestedAt: null,
        adminUnreadSince: null,
        unreadCount: 0,
      });
      expect(await asAdmin((tx) => tx.chatMessage.count({ where: { threadId: chat.id } }))).toBe(1);
    },
  );

  it('removes the avatar file of the account at Cloudinary', async () => {
    const destroy = jest.mocked(cloudinary.uploader.destroy);
    destroy.mockClear();
    const tag = uniqueTag();
    const target = await newUser({
      avatarUrl: `https://res.cloudinary.com/demo/image/upload/v1/test/users/${tag}/avatar.jpg`,
      publicId: `test/users/${tag}/avatar`,
    });

    await deleteUser(target.id, rootCookie);

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledWith(
      `test/users/${tag}/avatar`,
      expect.objectContaining({ invalidate: true }),
    );
  });

  // dev is restored from a copy of prod: its rows point to the avatars of prod and to the shared
  // files from before the folders, which prod still shows
  it.each(['prod', 'old'])('leaves an avatar file of %s alone', async (where) => {
    const destroy = jest.mocked(cloudinary.uploader.destroy);
    destroy.mockClear();
    const tag = uniqueTag();
    const publicId = where === 'prod' ? `prod/users/${tag}/avatar` : `users/${tag}/avatar`;
    const target = await newUser({
      avatarUrl: `https://res.cloudinary.com/demo/image/upload/v1/${publicId}.jpg`,
      publicId,
    });

    const res = await deleteUser(target.id, rootCookie);

    expect(res.statusCode).toBe(200);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('asks Cloudinary nothing for an account without an avatar', async () => {
    const destroy = jest.mocked(cloudinary.uploader.destroy);
    destroy.mockClear();
    const target = await newUser();

    await deleteUser(target.id, rootCookie);

    expect(destroy).not.toHaveBeenCalled();
  });

  // SendGrid refuses the mail of the deletion: the account is deleted all the same, the failure
  // only goes to the log
  it('deletes the account even when the mail cannot be sent', async () => {
    const target = await newUser();
    await placeOrder(app, csrf, target, await newProduct(), 'paid');
    refuseMail();

    const res = await deleteUser(target.id, rootCookie);

    expect(res.statusCode).toBe(200);
    expect((await rowOf(target.id)).email).toMatch(/^deleted\+/);
    // the failed mail goes to the log with the id of the account, never with its address
    const [logged] = takeLogs({ msg: 'account deleted mail was not sent' });
    expect(logged).toMatchObject({ userId: target.id });
    expect(JSON.stringify(logged)).not.toContain(target.email);
  });

  it('tells a pickup as a pickup in the mail of the deletion', async () => {
    const mails = watchMail();
    const target = await newUser({ name: 'Anna' });
    const { address: _address, ...person } = deliveryBody;
    const pickupId = await placeOrder(app, csrf, target, await newProduct(), 'paid', 1, {
      ...person,
      method: 'pickup',
    });

    await deleteUser(target.id, rootCookie);

    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain(
      `Order #${pickupId}, €10.00: paid, it will be prepared for pickup at the shop`,
    );
  });

  it('mails the old address with the orders still on their way and the cancelled ones', async () => {
    const mails = watchMail();
    const target = await newUser({ name: 'Anna' });
    const product = await newProduct();
    const paidId = await placeOrder(app, csrf, target, product, 'paid');
    const waitingId = await placeOrder(app, csrf, target, product, 'waiting');

    await deleteUser(target.id, rootCookie);

    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: [target.email], accepted: true });
    expect(mails[0]!.subject).toBe('Cartlify — Your account is deleted');
    expect(mails[0]!.text).toContain(`Order #${paidId}, €10.00: paid, it will be shipped`);
    // no payment page was opened for it, so nothing is known for sure about a payment
    expect(mails[0]!.text).toContain(
      `Order #${waitingId}, €10.00: cancelled; if you paid for it, the payment is refunded`,
    );
  });

  // the items of an order are variants: the mail names each one as the order was confirmed with it,
  // not as its product is called by the time the account goes
  it('names the items of the orders in the mail with the names they were confirmed with', async () => {
    const mails = watchMail();
    const target = await newUser({ name: 'Anna' });
    const name = `Account lamp ${uniqueTag()}`;
    const product = await createProduct({ price: 10, stock: 5, name });
    products.push(product);
    await placeOrder(app, csrf, target, product, 'paid', 2);
    await placeOrder(app, csrf, target, product, 'waiting');
    await asAdmin((tx) =>
      tx.product.update({ where: { id: product.id }, data: { name: `Renamed ${name}` } }),
    );

    await deleteUser(target.id, rootCookie);

    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain(`${name} x 2`);
    expect(mails[0]!.text).toContain(`${name} x 1`);
    expect(mails[0]!.text).not.toContain('Renamed');
  });
});
