import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createChatThread,
  createFavorite,
  createAccountLog,
  createProduct,
  createReview,
  createReviewVote,
  createUser,
  uniqueTag,
  type TestUser,
} from '../../../helpers/factories.js';
import { drawnAvatarOf } from '../../../helpers/avatar.js';
import { placeOrder } from '../../../helpers/orders.js';

// the profile of any user: GET /api/users/:userId. A signed-in user sees the name, the avatar
// and the dates of an account, never the email, role, phone, locale or reviews. An admin or root
// sees the whole profile but the password, the provider id and the id of the avatar file, the
// open chat of the user with an admin, and the lists the checkboxes ask for (include) of a period
// (from, to: the last 30 days unless asked, at most 60 days)

const AVATAR_BASE = 'https://res.cloudinary.com/demo/image/upload/v1/users/1/avatar.jpg';
const DAY = 86_400_000;

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

const profileOf = (id: number | string, cookie: string, query: Record<string, string> = {}) => {
  const search = new URLSearchParams(query).toString();
  return app.inject({
    method: 'GET',
    url: `/api/users/${typeof id === 'string' ? encodeURIComponent(id) : id}${search ? `?${search}` : ''}`,
    headers: cookie ? { cookie } : {},
  });
};

const rowOf = (id: number) => asAdmin((tx) => tx.user.findUniqueOrThrow({ where: { id } }));

const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

// the statements of withdrawal and of return of the orders of a user, as the admin profile counts
// them, and the request to the list that shows them
const returnsOf = (userId: number, total: number, open: number) => ({
  total,
  open,
  list: { path: '/api/returns', query: { userId: String(userId) } },
});

const noReturnsOf = (userId: number) => returnsOf(userId, 0, 0);

// a user with a login 10, 40 and 100 days ago, to see which ones a period takes
async function userWithLogins(): Promise<{ user: TestUser; logins: Record<number, Date> }> {
  const user = await newUser();
  const logins: Record<number, Date> = {};
  for (const days of [10, 40, 100]) {
    logins[days] = daysAgo(days);
    await createAccountLog(user, logins[days]);
  }
  return { user, logins };
}

const loginTimes = (body: { accountLog?: { createdAt: string }[] }) =>
  (body.accountLog ?? []).map((log) => log.createdAt);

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

describe('GET /api/users/:userId', () => {
  it('returns the name, the avatar in four sizes and the dates of another user, and nothing else', async () => {
    const viewer = await newUser();
    const target = await newUser({
      name: 'Anna',
      locale: 'uk',
      phone: '+380501234567',
      avatarUrl: AVATAR_BASE,
    });
    const row = await rowOf(target.id);

    const res = await profileOf(target.id, accessCookie(viewer));

    expect(res.statusCode).toBe(200);
    const sized = (size: number) =>
      AVATAR_BASE.replace('/upload/', `/upload/c_fill,g_face,w_${size},h_${size},f_auto,q_auto/`);
    // exactly these fields: no email, role, phone, locale, verification or reviews
    expect(res.json()).toEqual({
      id: target.id,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      name: 'Anna',
      avatarUrls: { url32: sized(32), url64: sized(64), url128: sized(128), url256: sized(256) },
      avatarIsDefault: false,
    });
  });

  // the email stays hidden from another user, only its first letter is on the picture
  it('leaves out the name a user has not set and draws the first letter of the email', async () => {
    const viewer = await newUser();
    const target = await newUser({ email: `kate-${uniqueTag()}@example.com` });

    const res = await profileOf(target.id, accessCookie(viewer));

    expect(res.json()).toEqual({
      id: target.id,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      avatarUrls: expect.any(Object),
      avatarIsDefault: true,
    });
    expect(drawnAvatarOf(res.json().avatarUrls)).toMatchObject({ letter: 'K' });
  });

  // a name of signs only has no letter for the picture: the other user got a "?"
  it('draws the first letter of the email when the name has no letter or digit', async () => {
    const viewer = await newUser();
    const target = await newUser({ name: '~~ !!', email: `mira-${uniqueTag()}@example.com` });

    const res = await profileOf(target.id, accessCookie(viewer));

    expect(res.json()).toMatchObject({ name: '~~ !!', avatarIsDefault: true });
    expect(drawnAvatarOf(res.json().avatarUrls)).toMatchObject({ letter: 'M' });
  });

  it('lets a user read their own public profile', async () => {
    const user = await newUser({ name: 'Anna' });

    const res = await profileOf(user.id, accessCookie(user));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: user.id, name: 'Anna' });
    expect(res.json()).not.toHaveProperty('email');
  });

  // the checkboxes and the period are for an admin: a user who sends them gets the same profile
  it('gives a user no list and no field of an admin, whatever the query asks', async () => {
    const viewer = await newUser();
    const target = await newUser({ name: 'Anna' });
    await createAccountLog(target, daysAgo(1));

    const res = await profileOf(target.id, accessCookie(viewer), {
      include: 'orders,reviews,favorites,votes,accountLog,consents',
      from: daysAgo(10).toISOString(),
      to: daysAgo(20).toISOString(),
    });

    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json()).sort()).toEqual([
      'avatarIsDefault',
      'avatarUrls',
      'createdAt',
      'id',
      'name',
      'updatedAt',
    ]);
  });

  it('shows the profile of an admin the same way as any other', async () => {
    const viewer = await newUser();
    const admin = await newUser({ role: 'ADMIN', name: 'Chief' });

    const res = await profileOf(admin.id, accessCookie(viewer));

    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('role');
    expect(res.json()).not.toHaveProperty('email');
  });

  it('refuses a guest', async () => {
    const target = await newUser();

    const res = await profileOf(target.id, '');

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });

  it('answers 404 for a user that does not exist', async () => {
    const viewer = await newUser();

    const res = await profileOf(2_000_000_000, accessCookie(viewer));

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'USER_NOT_FOUND' });
  });

  it.each([
    ['letters', 'abc'],
    ['zero', '0'],
    ['a negative number', '-1'],
    ['a number with a leading zero', '01'],
    ['an exponent', '1e3'],
    ['spaces around a number', ' 7 '],
    ['a number beyond a safe integer', '99999999999999999999'],
  ])('refuses an id that is %s', async (_case, id) => {
    const viewer = await newUser();

    const res = await profileOf(id, accessCookie(viewer));

    expect(res.statusCode).toBe(400);
  });

  // 9999999999 is a safe integer but no id of the database: a missing user, not a server failure
  it('answers with a client error for an id larger than the database holds', async () => {
    const viewer = await newUser();

    const res = await profileOf(9_999_999_999, accessCookie(viewer));

    expect([400, 404]).toContain(res.statusCode);
  });
});

describe('GET /api/users/:userId for an admin', () => {
  it.each(['ADMIN', 'ROOT'] as const)(
    'gives a %s the whole profile but the password, the provider id and the avatar file',
    async (role) => {
      const viewer = await newUser({ role });
      const target = await newUser({
        name: 'Anna',
        locale: 'uk',
        phone: '+380501234567',
        avatarUrl: AVATAR_BASE,
        publicId: 'users/1/avatar',
      });
      const row = await rowOf(target.id);

      const res = await profileOf(target.id, accessCookie(viewer));

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        id: target.id,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        name: 'Anna',
        avatarUrls: expect.objectContaining({ url32: expect.any(String) }),
        avatarIsDefault: false,
        email: target.email,
        role: 'USER',
        authProvider: 'LOCAL',
        isVerified: true,
        locale: 'uk',
        phone: '+380501234567',
        blockedAt: null,
        blockReason: null,
        blockNote: null,
        openChatThreadId: null,
        avatarRemovals: 0,
        avatarRemovalsLimit: 2,
        reviewRemovals: 0,
        reviewRemovalsLimit: 2,
        returns: noReturnsOf(target.id),
        period: { from: expect.any(String), to: expect.any(String) },
      });
    },
  );

  it('leaves out the name, the locale and the phone a user has not set and draws the avatar', async () => {
    const target = await newUser({
      authProvider: 'GITHUB',
      providerSub: `gh-${uniqueTag()}`,
      isVerified: false,
    });

    const res = await profileOf(target.id, accessCookie(await newUser({ role: 'ADMIN' })));

    expect(res.json()).toEqual({
      id: target.id,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      avatarUrls: expect.any(Object),
      avatarIsDefault: true,
      email: target.email,
      role: 'USER',
      authProvider: 'GITHUB',
      isVerified: false,
      blockedAt: null,
      blockReason: null,
      blockNote: null,
      openChatThreadId: null,
      avatarRemovals: 0,
      avatarRemovalsLimit: 2,
      reviewRemovals: 0,
      reviewRemovalsLimit: 2,
      returns: noReturnsOf(target.id),
      period: expect.any(Object),
    });
  });

  // the statements are made by an admin through the route; one is settled (the shop does not accept
  // the goods, which closes it), the other waits for its parcel
  it('counts the statements of the orders of the user, all and the open ones, and names the list that shows them', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    const target = await newUser();
    const other = await newUser();
    const product = await createProduct({ price: 10, stock: 10 });

    const state = async (buyer: TestUser) => {
      const orderId = await placeOrder(app, csrf, buyer, product, 'shipped');
      const item = await asAdmin((tx) =>
        tx.orderItem.findFirstOrThrow({ where: { orderId }, select: { id: true } }),
      );
      const made = await app.inject({
        method: 'POST',
        url: '/api/returns',
        headers: withCsrf(csrf, accessCookie(admin)),
        payload: {
          orderId,
          items: [{ orderItemId: item.id, quantity: 1 }],
          basis: 'other',
          reason: 'defect',
        },
      });
      expect(made.statusCode).toBe(201);
      return made.json() as { id: number; items: Array<{ id: number }> };
    };
    const settled = await state(target);
    const waiting = await state(target);
    await state(other);
    const closed = await app.inject({
      method: 'POST',
      url: `/api/returns/${settled.id}/receive`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: {
        parcel: { buyerPaid: 0 },
        results: [
          {
            itemId: settled.items[0]!.id,
            quantity: 1,
            goods: 'not_accepted',
            notAcceptedReason: 'unsealed',
          },
        ],
      },
    });
    expect(closed.statusCode).toBe(200);
    expect(closed.json().closedAt).not.toBeNull();

    const profile = await profileOf(target.id, accessCookie(admin));
    const profileOfOther = await profileOf(other.id, accessCookie(admin));
    const profileOfNone = await profileOf((await newUser()).id, accessCookie(admin));

    // two statements, one open; the open statement of the other buyer is not theirs
    expect(profile.json().returns).toEqual(returnsOf(target.id, 2, 1));
    expect(profileOfOther.json().returns).toEqual(returnsOf(other.id, 1, 1));
    expect(profileOfNone.json().returns).toMatchObject({ total: 0, open: 0 });

    // the list the profile names shows exactly those statements
    const { path, query } = profile.json().returns.list;
    const list = await app.inject({
      method: 'GET',
      url: `${path}?${new URLSearchParams(query)}`,
      headers: { cookie: accessCookie(admin) },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().total).toBe(2);
    expect(
      list
        .json()
        .items.map((row: { id: number }) => row.id)
        .sort((a: number, b: number) => a - b),
    ).toEqual([settled.id, waiting.id].sort((a, b) => a - b));
  });

  // the admin goes from the profile into the chat the user opened and writes there
  it('gives the id of the open chat of the user with an admin', async () => {
    const target = await newUser();
    const { id: threadId } = await createChatThread(target.id, { type: 'admin', status: 'open' });

    const res = await profileOf(target.id, accessCookie(await newUser({ role: 'ADMIN' })));

    expect(res.json()).toMatchObject({ openChatThreadId: threadId });
  });

  it.each([
    ['a chat with the bot', { type: 'bot', status: 'open' }],
    ['a closed chat with an admin', { type: 'admin', status: 'closed' }],
  ] as const)('gives no chat id for %s', async (_case, chat) => {
    const target = await newUser();
    await createChatThread(target.id, chat);

    const res = await profileOf(target.id, accessCookie(await newUser({ role: 'ADMIN' })));

    expect(res.json()).toMatchObject({ openChatThreadId: null });
  });

  // the totals of the orders of a person are a sum over several orders: money of the shop (CLAUDE.md,
  // the right of the money)
  it('gives an admin without the right of the money the orders of a person without their totals', async () => {
    const target = await newUser();
    const product = await createProduct({ price: 10 });
    await placeOrder(app, csrf, target, product, 'cart');
    const ordersOf = async (viewer: Awaited<ReturnType<typeof newUser>>) =>
      (await profileOf(target.id, accessCookie(viewer), { include: 'orders' })).json().orders;

    expect(await ordersOf(await newUser({ role: 'ADMIN', money: false }))).toEqual([
      expect.objectContaining({ total: null }),
    ]);
    expect(await ordersOf(await newUser({ role: 'ADMIN' }))).toEqual([
      expect.objectContaining({ total: 10 }),
    ]);
    expect(await ordersOf(await newUser({ role: 'ROOT' }))).toEqual([
      expect.objectContaining({ total: 10 }),
    ]);
  });

  it('gives the lists the checkboxes ask for, newest first, of the last 30 days', async () => {
    const target = await newUser();
    const product = await createProduct({ price: 10 });
    const other = await createProduct();
    const orderId = await placeOrder(app, csrf, target, product, 'cart');
    const review = await createReview(target.id, product.id, { rating: 4, comment: 'Good' });
    await createFavorite(target.id, product.id);
    const othersReview = await createReview((await newUser()).id, other.id);
    await createReviewVote(target.id, othersReview.id, 'UP');
    await createAccountLog(target, daysAgo(2));
    await createAccountLog(target, daysAgo(1));

    const res = await profileOf(target.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'orders,reviews,favorites,votes,accountLog,consents',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    // the shop of this file has no version of the terms in force, nobody accepted one
    expect(body.consents).toEqual([]);
    expect(Date.parse(body.period.to) - Date.parse(body.period.from)).toBe(30 * DAY);
    expect(Math.abs(Date.parse(body.period.to) - Date.now())).toBeLessThan(60_000);
    expect(body.orders).toEqual([
      {
        id: orderId,
        status: 'pending',
        returnStatus: 'none',
        total: 10,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    ]);
    expect(body.reviews).toEqual([
      {
        id: review.id,
        productId: product.id,
        rating: 4,
        comment: 'Good',
        upVotes: 0,
        downVotes: 0,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    ]);
    // a favorite is a variant, kept with its product
    expect(body.favorites).toEqual([
      {
        id: expect.any(Number),
        productId: product.id,
        variantId: product.variantId,
        createdAt: expect.any(String),
      },
    ]);
    expect(body.votes).toEqual([
      {
        id: expect.any(Number),
        reviewId: othersReview.id,
        action: 'up',
        createdAt: expect.any(String),
      },
    ]);
    const login = {
      id: expect.any(Number),
      createdAt: expect.any(String),
      ipAddress: null,
      userAgent: null,
      event: 'login.password',
    };
    expect(body.accountLog).toEqual([login, login]);
    expect(Date.parse(body.accountLog[0].createdAt)).toBeGreaterThan(
      Date.parse(body.accountLog[1].createdAt),
    );
  });

  // an admin does not see who root is, from where, with what or when (docs/features.md): the account
  // log of root is no list of an admin, a period narrowed around a line would tell when root logged in
  it('gives an admin no login of root, of any period, and root all of them', async () => {
    const target = await newUser({ role: 'ROOT' });
    await createAccountLog(target, daysAgo(1), {
      role: 'ROOT',
      ipAddress: '203.0.113.7',
      userAgent: 'Firefox',
    });

    const admin = accessCookie(await newUser({ role: 'ADMIN' }));
    const ofAdmin = await profileOf(target.id, admin, { include: 'accountLog,consents' });
    const narrowed = await profileOf(target.id, admin, {
      include: 'accountLog',
      from: daysAgo(2).toISOString(),
      to: new Date().toISOString(),
    });
    const ofRoot = await profileOf(target.id, accessCookie(await newUser({ role: 'ROOT' })), {
      include: 'accountLog',
    });

    expect(ofAdmin.statusCode).toBe(200);
    expect(ofAdmin.json().accountLog).toEqual([]);
    expect(narrowed.statusCode).toBe(200);
    expect(narrowed.json().accountLog).toEqual([]);
    expect(ofRoot.json().accountLog).toEqual([
      expect.objectContaining({
        ipAddress: '203.0.113.7',
        userAgent: 'Firefox',
        createdAt: expect.any(String),
      }),
    ]);
  });

  // an admin knows which root it is (the id and the role), never its person
  it('shows an admin the id and the role of root, its email, name and phone hidden', async () => {
    const target = await newUser({ role: 'ROOT', name: 'Owner' });

    const ofAdmin = await profileOf(target.id, accessCookie(await newUser({ role: 'ADMIN' })));
    const ofRoot = await profileOf(target.id, accessCookie(await newUser({ role: 'ROOT' })));

    expect(ofAdmin.statusCode).toBe(200);
    expect(ofAdmin.json()).toMatchObject({
      id: target.id,
      role: 'ROOT',
      email: 'hidden',
      name: 'hidden',
    });
    expect(JSON.stringify(ofAdmin.json())).not.toContain(target.email);
    expect(ofRoot.json()).toMatchObject({ id: target.id, email: target.email, name: 'Owner' });
  });

  it('gives only the lists that are checked', async () => {
    const { user } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'accountLog',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty('accountLog');
    for (const list of ['orders', 'reviews', 'favorites', 'votes']) {
      expect(res.json()).not.toHaveProperty(list);
    }
  });

  it('gives no list when nothing is checked', async () => {
    const { user } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })));

    for (const list of ['orders', 'reviews', 'favorites', 'votes', 'accountLog']) {
      expect(res.json()).not.toHaveProperty(list);
    }
  });

  it('takes the records of the default 30 days only', async () => {
    const { user, logins } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'accountLog',
    });

    expect(loginTimes(res.json())).toEqual([logins[10]!.toISOString()]);
  });

  it('takes the records of the period asked for, dates long ago included', async () => {
    const { user, logins } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'accountLog',
      from: daysAgo(110).toISOString(),
      to: daysAgo(90).toISOString(),
    });

    expect(res.statusCode).toBe(200);
    expect(loginTimes(res.json())).toEqual([logins[100]!.toISOString()]);
  });

  it('takes 30 days before "to" when only "to" comes', async () => {
    const { user, logins } = await userWithLogins();
    const to = daysAgo(35);

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'accountLog',
      to: to.toISOString(),
    });

    expect(res.json().period).toEqual({
      from: new Date(to.getTime() - 30 * DAY).toISOString(),
      to: to.toISOString(),
    });
    expect(loginTimes(res.json())).toEqual([logins[40]!.toISOString()]);
  });

  it('takes the time up to now when only "from" comes', async () => {
    const { user, logins } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'accountLog',
      from: daysAgo(50).toISOString(),
    });

    expect(res.statusCode).toBe(200);
    expect(loginTimes(res.json())).toEqual([logins[10]!.toISOString(), logins[40]!.toISOString()]);
  });

  // the database dates the records by its own clock, at times a moment ahead of the clock of the
  // app: without "to" the lists take every record after "from", up to the last one written
  it('takes a record the database dated a moment ahead of the clock of the app when no "to" comes', async () => {
    const user = await newUser();
    const ahead = new Date(Date.now() + 5_000);
    await createAccountLog(user, ahead);
    const admin = accessCookie(await newUser({ role: 'ADMIN' }));

    for (const query of [{}, { from: daysAgo(5).toISOString() }]) {
      const res = await profileOf(user.id, admin, { include: 'accountLog', ...query });

      expect(res.statusCode).toBe(200);
      expect(loginTimes(res.json())).toEqual([ahead.toISOString()]);
    }
  });

  it('takes a period of exactly 60 days', async () => {
    const { user, logins } = await userWithLogins();
    const to = daysAgo(20);

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      include: 'accountLog',
      from: new Date(to.getTime() - 60 * DAY).toISOString(),
      to: to.toISOString(),
    });

    expect(res.statusCode).toBe(200);
    expect(loginTimes(res.json())).toEqual([logins[40]!.toISOString()]);
  });

  it('refuses a period longer than 60 days', async () => {
    const { user } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      from: daysAgo(100).toISOString(),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      errorCode: 'PROFILE_PERIOD_TOO_LONG',
      details: { maxDays: 60 },
    });
  });

  it('refuses a period that ends before it starts', async () => {
    const { user } = await userWithLogins();

    const res = await profileOf(user.id, accessCookie(await newUser({ role: 'ADMIN' })), {
      from: daysAgo(10).toISOString(),
      to: daysAgo(20).toISOString(),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'PROFILE_PERIOD_INVALID' });
  });

  it.each([
    ['a list it does not know', { include: 'orders,secrets' }],
    ['a date that is not a date', { from: 'yesterday' }],
  ])('refuses %s', async (_case, query) => {
    const viewer = await newUser({ role: 'ADMIN' });

    const res = await profileOf(viewer.id, accessCookie(viewer), query);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});
