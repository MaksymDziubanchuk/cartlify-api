import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import cloudinary from '@providers/files/cloudinary/cloudinaryClient.js';

import { accessCookie, getMe } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createReview,
  createReviewVote,
  createUser,
  removeProducts,
  uniqueTag,
  type TestProduct,
} from '../../../helpers/factories.js';
import { drawnAvatarOf } from '../../../helpers/avatar.js';
import { giveMoneyRight, takeMoneyRight } from '../../../helpers/moneyManager.js';
import { giveNewsletterRight } from '../../../helpers/newsletterManager.js';
import { takeLogs } from '../../../helpers/logs.js';

// the profile a signed-in user reads and edits for themselves: GET /api/users/me and PATCH with
// a json body. The form with an avatar is in meForm.test.ts

const AVATAR_BASE = 'https://res.cloudinary.com/demo/image/upload/v1/users/1/avatar.jpg';

let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];
const products: TestProduct[] = [];

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

const newProduct = async () => {
  const product = await createProduct();
  products.push(product);
  return product;
};

const rowOf = (id: number) => asAdmin((tx) => tx.user.findUniqueOrThrow({ where: { id } }));

const patch = (cookie: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'PATCH',
    url: '/api/users/me',
    headers: withCsrf(csrf, cookie),
    payload,
  });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterAll(async () => {
  try {
    await removeProducts(products);
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

describe('GET /api/users/me', () => {
  it('returns the profile of the user and nothing else of the account', async () => {
    const user = await newUser();

    const res = await getMe(app, accessCookie(user));

    expect(res.statusCode).toBe(200);
    // exactly these fields: no password hash, provider id or public id
    expect(res.json()).toEqual({
      id: user.id,
      email: user.email,
      role: 'USER',
      isVerified: true,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      avatarUrls: expect.any(Object),
      avatarIsDefault: true,
      canManageNewsletters: false,
      canManageMoney: false,
      reviews: [],
      supportChats: [],
    });
  });

  it('returns the name, locale, phone and the avatar in four sizes when the user has them', async () => {
    const user = await newUser({
      name: 'Anna',
      locale: 'uk',
      phone: '+380501234567',
      avatarUrl: AVATAR_BASE,
    });

    const res = await getMe(app, accessCookie(user));

    expect(res.json()).toMatchObject({ name: 'Anna', locale: 'uk', phone: '+380501234567' });
    const sized = (size: number) =>
      AVATAR_BASE.replace('/upload/', `/upload/c_fill,g_face,w_${size},h_${size},f_auto,q_auto/`);
    expect(res.json().avatarUrls).toEqual({
      url32: sized(32),
      url64: sized(64),
      url128: sized(128),
      url256: sized(256),
    });
    expect(res.json().avatarIsDefault).toBe(false);
  });

  it('leaves out the fields the user has not filled in and draws the letter of the name', async () => {
    const user = await newUser({ name: 'Anna' });

    const body = (await getMe(app, accessCookie(user))).json();

    expect(body).toHaveProperty('name', 'Anna');
    expect(body).not.toHaveProperty('locale');
    expect(body).not.toHaveProperty('phone');
    expect(body.avatarIsDefault).toBe(true);
    expect(drawnAvatarOf(body.avatarUrls)).toMatchObject({ letter: 'A' });
  });

  // the letter comes from the name as soon as there is one
  it('draws the first letter of the email until the user names themselves', async () => {
    const user = await newUser({ email: `kate-${uniqueTag()}@example.com` });

    const before = (await getMe(app, accessCookie(user))).json();
    const renamed = await app.inject({
      method: 'PATCH',
      url: '/api/users/me',
      headers: withCsrf(csrf, accessCookie(user)),
      payload: { name: 'Olena' },
    });

    expect(drawnAvatarOf(before.avatarUrls)).toMatchObject({ letter: 'K' });
    expect(renamed.statusCode).toBe(200);
    expect(drawnAvatarOf(renamed.json().avatarUrls)).toMatchObject({ letter: 'O' });
    expect(renamed.json().avatarIsDefault).toBe(true);
  });

  it('gives the dates of the account as they are stored', async () => {
    const user = await newUser();
    const row = await rowOf(user.id);

    const body = (await getMe(app, accessCookie(user))).json();

    expect(body.createdAt).toBe(row.createdAt.toISOString());
    expect(body.updatedAt).toBe(row.updatedAt.toISOString());
  });

  it.each(['ADMIN', 'ROOT'] as const)('serves a %s the profile with their role', async (role) => {
    const user = await newUser({ role });

    const res = await getMe(app, accessCookie(user));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: user.id, role });
  });

  describe('reviews', () => {
    it('lists the reviews with a comment, the latest change first, comments trimmed', async () => {
      const user = await newUser();
      const [first, second, third, fourth] = [
        await newProduct(),
        await newProduct(),
        await newProduct(),
        await newProduct(),
      ];
      const older = await createReview(user.id, first!.id, {
        rating: 5,
        comment: 'Great lamp',
        updatedAt: new Date('2026-01-01T10:00:00Z'),
      });
      const newer = await createReview(user.id, fourth!.id, {
        rating: 3,
        comment: '  Works fine  ',
        updatedAt: new Date('2026-02-01T10:00:00Z'),
      });
      // a rating without a text and a text of spaces are not comments
      await createReview(user.id, second!.id, { rating: 4 });
      await createReview(user.id, third!.id, { rating: 4, comment: '   ' });

      const { reviews } = (await getMe(app, accessCookie(user))).json();

      expect(reviews.map((r: { id: number }) => r.id)).toEqual([newer.id, older.id]);
      expect(reviews[0]).toEqual({
        id: newer.id,
        productId: fourth!.id,
        rating: 3,
        userId: user.id,
        createdAt: expect.any(String),
        comment: 'Works fine',
        upVotes: 0,
        downVotes: 0,
        userVote: null,
        updatedAt: '2026-02-01T10:00:00.000Z',
      });
    });

    it('shows only the reviews of the user', async () => {
      const user = await newUser();
      const other = await newUser();
      const product = await newProduct();
      await createReview(other.id, product.id, { rating: 2, comment: 'Not for me' });

      const { reviews } = (await getMe(app, accessCookie(user))).json();

      expect(reviews).toEqual([]);
    });

    it('counts the votes other users gave to a review', async () => {
      const user = await newUser();
      const fan = await newUser();
      const critic = await newUser();
      const product = await newProduct();
      const review = await createReview(user.id, product.id, { rating: 5, comment: 'Nice' });
      await createReviewVote(fan.id, review.id, 'UP');
      await createReviewVote(critic.id, review.id, 'DOWN');

      const { reviews } = (await getMe(app, accessCookie(user))).json();

      expect(reviews[0]).toMatchObject({ upVotes: 1, downVotes: 1, userVote: null });
    });
  });
});

// the right to run the newsletters, next to the role: the page decides by it whether to show the
// section of the newsletters. The access token holds the role only; the right is read from the
// database at every request
describe('the right to run the newsletters in GET /api/users/me', () => {
  const rightOf = async (cookie: string) => {
    const res = await getMe(app, cookie);
    expect(res.statusCode).toBe(200);
    return res.json().canManageNewsletters as unknown;
  };

  it('is false for a user', async () => {
    expect(await rightOf(accessCookie(await newUser()))).toBe(false);
  });

  it('is false for an admin root did not allow', async () => {
    expect(await rightOf(accessCookie(await newUser({ role: 'ADMIN', money: false })))).toBe(false);
  });

  it('is true for an admin root allowed', async () => {
    const root = await newUser({ role: 'ROOT' });
    const admin = await newUser({ role: 'ADMIN', money: false });
    await giveNewsletterRight(root.id, admin.id);

    expect(await rightOf(accessCookie(admin))).toBe(true);
  });

  it('is true for root, who runs the newsletters with no mark', async () => {
    const root = await newUser({ role: 'ROOT' });

    expect(await rightOf(accessCookie(root))).toBe(true);
  });

  it('is in the answer of the change of the profile too, with the same value', async () => {
    const root = await newUser({ role: 'ROOT' });
    const admin = await newUser({ role: 'ADMIN', money: false });
    const plain = await newUser({ role: 'ADMIN', money: false });
    await giveNewsletterRight(root.id, admin.id);

    const answers = [];
    for (const who of [admin, plain, root]) {
      answers.push(await patch(accessCookie(who), { name: 'Same name' }));
    }

    expect(answers.map((res) => res.statusCode)).toEqual([200, 200, 200]);
    expect(answers.map((res) => res.json().canManageNewsletters)).toEqual([true, false, true]);
  });
});

// the right to handle the money the way root does, next to the role, read from the database at every
// request as the right of the newsletters
describe('the right to handle the money in GET /api/users/me', () => {
  const rightOf = async (cookie: string) => {
    const res = await getMe(app, cookie);
    expect(res.statusCode).toBe(200);
    return res.json().canManageMoney as unknown;
  };

  it('is false for a user and for an admin root did not allow', async () => {
    expect(await rightOf(accessCookie(await newUser()))).toBe(false);
    expect(await rightOf(accessCookie(await newUser({ role: 'ADMIN', money: false })))).toBe(false);
  });

  it('is true for an admin root allowed and for root, and follows root at once', async () => {
    const root = await newUser({ role: 'ROOT' });
    const admin = await newUser({ role: 'ADMIN', money: false });

    expect(await rightOf(accessCookie(root))).toBe(true);
    await giveMoneyRight(root.id, admin.id);
    expect(await rightOf(accessCookie(admin))).toBe(true);
    await takeMoneyRight(root.id, admin.id);
    expect(await rightOf(accessCookie(admin))).toBe(false);
  });

  it('is in the answer of the change of the profile too, with the same value', async () => {
    const root = await newUser({ role: 'ROOT' });
    const admin = await newUser({ role: 'ADMIN', money: false });
    await giveMoneyRight(root.id, admin.id);

    const res = await patch(accessCookie(admin), { name: 'Same name' });

    expect(res.statusCode).toBe(200);
    expect(res.json().canManageMoney).toBe(true);
  });
});

describe('PATCH /api/users/me with json', () => {
  it('changes the name, locale and phone and answers with the whole profile', async () => {
    const user = await newUser({ name: 'Anna' });
    const cookie = accessCookie(user);
    const product = await newProduct();
    await createReview(user.id, product.id, { rating: 5, comment: 'Nice' });
    const before = await rowOf(user.id);

    const res = await patch(cookie, {
      name: 'Anna Smith',
      locale: 'uk',
      phone: '+380501234567',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: user.id,
      email: user.email,
      name: 'Anna Smith',
      locale: 'uk',
      phone: '+380501234567',
    });
    // the same profile GET /api/users/me gives, reviews included
    expect(res.json().reviews).toHaveLength(1);
    const after = await rowOf(user.id);
    expect(after).toMatchObject({ name: 'Anna Smith', locale: 'uk', phone: '+380501234567' });
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  });

  it('changes only the fields that were sent', async () => {
    const user = await newUser({ name: 'Anna', locale: 'uk', phone: '+380501234567' });

    const res = await patch(accessCookie(user), { name: 'Hanna' });

    expect(res.statusCode).toBe(200);
    expect(await rowOf(user.id)).toMatchObject({
      name: 'Hanna',
      locale: 'uk',
      phone: '+380501234567',
    });
  });

  it('changes nothing of other users', async () => {
    const user = await newUser({ name: 'Anna' });
    const other = await newUser({ name: 'Boris' });

    await patch(accessCookie(user), { name: 'Hanna' });

    expect((await rowOf(other.id)).name).toBe('Boris');
  });

  it('trims the name', async () => {
    const user = await newUser();

    const res = await patch(accessCookie(user), { name: '  Anna  ' });

    expect(res.json().name).toBe('Anna');
  });

  it.each([
    ['name', 'name'],
    ['locale', 'locale'],
  ] as const)('clears the %s when it is sent empty', async (_label, field) => {
    const user = await newUser({ name: 'Anna', locale: 'uk' });

    const res = await patch(accessCookie(user), { [field]: '   ' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty(field);
    expect((await rowOf(user.id))[field]).toBeNull();
  });

  // the service says "clear phone explicitly", the user must have a way to remove a number
  it.each([
    ['an empty string', ''],
    ['null', null],
  ])('clears the phone when it is sent as %s', async (_label, value) => {
    const user = await newUser({ phone: '+380501234567' });

    const res = await patch(accessCookie(user), { phone: value });

    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('phone');
    expect((await rowOf(user.id)).phone).toBeNull();
  });

  it.each(['+12345678', '+123456789012345'])(
    'takes the phone %s at the length limits',
    async (phone) => {
      const user = await newUser();

      const res = await patch(accessCookie(user), { phone });

      expect(res.statusCode).toBe(200);
      expect(res.json().phone).toBe(phone);
    },
  );

  it.each([
    ['letters', 'abc'],
    ['no plus sign', '380501234567'],
    ['a zero right after the plus', '+0123456789'],
    ['too few digits', '+1234567'],
    ['too many digits', '+1234567890123456'],
    // the same list as the form refuses (meForm.test.ts): one format for both
    ['spaces, brackets and dashes', '+38 (050) 123-45-67'],
    ['a space before the number', ' +380501234567'],
    ['a space after the number', '+380501234567 '],
    ['only spaces', '   '],
  ])('refuses a phone with %s', async (_case, phone) => {
    const user = await newUser({ phone: '+380501234567' });

    const res = await patch(accessCookie(user), { phone });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect((await rowOf(user.id)).phone).toBe('+380501234567');
  });

  it('removes the phone together with another change in one request', async () => {
    const user = await newUser({ name: 'Anna', phone: '+380501234567' });

    const res = await patch(accessCookie(user), { name: 'Hanna', phone: '' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Hanna' });
    expect(res.json()).not.toHaveProperty('phone');
    expect(await rowOf(user.id)).toMatchObject({ name: 'Hanna', phone: null });
  });

  it('leaves the phone as it is when the request does not mention it', async () => {
    const user = await newUser({ phone: '+380501234567' });

    await patch(accessCookie(user), { name: 'Hanna' });

    expect((await rowOf(user.id)).phone).toBe('+380501234567');
  });

  it('refuses a request with nothing to change', async () => {
    const user = await newUser({ name: 'Anna' });

    const res = await patch(accessCookie(user), {});

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'NO_FIELDS_TO_UPDATE' });
  });

  // a user must never change what the account is: the role, the login or the verification
  it.each([
    ['role', { role: 'ROOT' }],
    ['email', { email: 'taken-over@example.com' }],
    ['isVerified', { isVerified: false }],
    ['passwordHash', { passwordHash: 'x' }],
    ['id', { id: 1 }],
  ])('does not let the user set %s', async (_field, extra) => {
    const user = await newUser({ name: 'Anna' });
    const before = await rowOf(user.id);

    const res = await patch(accessCookie(user), { name: 'Hanna', ...extra });

    expect([200, 400]).toContain(res.statusCode);
    const after = await rowOf(user.id);
    expect(after).toMatchObject({
      id: before.id,
      email: before.email,
      role: before.role,
      isVerified: before.isVerified,
      passwordHash: before.passwordHash,
    });
  });

  describe('the name length limit', () => {
    it('takes 100 characters', async () => {
      const user = await newUser();

      const res = await patch(accessCookie(user), { name: 'x'.repeat(100) });

      expect(res.statusCode).toBe(200);
      expect(res.json().name).toBe('x'.repeat(100));
    });

    // an emoji is two UTF-16 units but one character, the way a person counts
    it('counts characters, not UTF-16 units', async () => {
      const user = await newUser();

      const res = await patch(accessCookie(user), { name: '😀'.repeat(100) });

      expect(res.statusCode).toBe(200);
      expect((await rowOf(user.id)).name).toBe('😀'.repeat(100));
    });

    it('refuses 101 characters and changes nothing', async () => {
      const user = await newUser({ name: 'Anna', locale: 'uk' });

      const res = await patch(accessCookie(user), { name: 'x'.repeat(101) });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
      expect(await rowOf(user.id)).toMatchObject({ name: 'Anna', locale: 'uk' });
    });

    it('refuses thousands of characters', async () => {
      const user = await newUser();

      const res = await patch(accessCookie(user), { name: 'x'.repeat(5000) });

      expect(res.statusCode).toBe(400);
    });
  });

  // a locale is two letters of a language (users_locale_chk, db/06) the shop answers in
  // (shopSettings().enabledLocales, src/locales)
  describe('the locale of a json body', () => {
    it('reads uk-UA and UK alike as uk, a region or the case make no difference', async () => {
      const user = await newUser();

      const res = await patch(accessCookie(user), { locale: ' UK ' });

      expect(res.statusCode).toBe(200);
      expect(res.json().locale).toBe('uk');
      expect((await rowOf(user.id)).locale).toBe('uk');
    });

    it('refuses 101 characters, by the schema, before the service reads it', async () => {
      const user = await newUser({ name: 'Anna', locale: 'uk' });

      const res = await patch(accessCookie(user), { locale: 'x'.repeat(101) });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
      expect(await rowOf(user.id)).toMatchObject({ name: 'Anna', locale: 'uk' });
    });

    it('refuses thousands of characters', async () => {
      const user = await newUser();

      const res = await patch(accessCookie(user), { locale: 'x'.repeat(5000) });

      expect(res.statusCode).toBe(400);
    });

    it.each(['english', 'u', 'u-k', '123'])(
      'refuses %s, not two letters of a language, and changes nothing',
      async (value) => {
        const user = await newUser({ locale: 'uk' });

        const res = await patch(accessCookie(user), { locale: value });

        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ errorCode: 'LOCALE_INVALID' });
        expect((await rowOf(user.id)).locale).toBe('uk');
      },
    );

    // the right shape, but not a language the shop answers in
    it('refuses a language with no dictionary, and changes nothing', async () => {
      const user = await newUser({ locale: 'uk' });

      const res = await patch(accessCookie(user), { locale: 'xx' });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ errorCode: 'LOCALE_INVALID' });
      expect((await rowOf(user.id)).locale).toBe('uk');
    });
  });

  it.each(['ADMIN', 'ROOT'] as const)(
    'lets a %s edit their own profile and keeps the role',
    async (role) => {
      const user = await newUser({ role });

      const res = await patch(accessCookie(user), { name: 'Chief' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ name: 'Chief', role });
      expect((await rowOf(user.id)).role).toBe(role);
    },
  );

  it('refuses a guest', async () => {
    const res = await patch('', { name: 'Anna' });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });
});

// an empty avatar removes the picture: the profile shows the drawn letter, the file of the folder of
// this environment goes from Cloudinary after the commit. The real file is in avatar.test.ts
describe('PATCH /api/users/me with an empty avatar', () => {
  const ownAvatar = (tag: string) => ({
    avatarUrl: `https://res.cloudinary.com/demo/image/upload/v1/test/users/${tag}/avatar.png`,
    publicId: `test/users/${tag}/avatar`,
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('removes the picture and the file and answers the profile with the letter', async () => {
    const tag = uniqueTag();
    const user = await newUser({ name: 'Anna', ...ownAvatar(tag) });
    const destroy = jest.spyOn(cloudinary.uploader, 'destroy');

    const res = await patch(accessCookie(user), { avatar: '' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Anna', avatarIsDefault: true });
    expect(drawnAvatarOf(res.json().avatarUrls)).toMatchObject({ letter: 'A' });
    expect(await rowOf(user.id)).toMatchObject({ avatarUrl: null, publicId: null });
    expect(destroy).toHaveBeenCalledWith(
      ownAvatar(tag).publicId,
      expect.objectContaining({ invalidate: true }),
    );
  });

  it('changes the other fields and removes the picture in one request', async () => {
    const user = await newUser({ name: 'Anna', ...ownAvatar(uniqueTag()) });

    const res = await patch(accessCookie(user), { name: 'Olena', avatar: '' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Olena', avatarIsDefault: true });
    expect(await rowOf(user.id)).toMatchObject({ name: 'Olena', avatarUrl: null });
  });

  it('answers the profile and deletes nothing for an account without a picture', async () => {
    const user = await newUser({ name: 'Anna' });
    const destroy = jest.spyOn(cloudinary.uploader, 'destroy');

    const res = await patch(accessCookie(user), { avatar: '' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ avatarIsDefault: true });
    expect(destroy).not.toHaveBeenCalled();
  });

  // a json body cannot carry a file: an avatar in it can only be the empty value that removes one
  it('refuses an avatar in json that is not empty', async () => {
    const user = await newUser({ ...ownAvatar(uniqueTag()) });

    const res = await patch(accessCookie(user), { avatar: 'https://images.example.com/me.png' });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
    expect((await rowOf(user.id)).avatarUrl).not.toBeNull();
  });

  // dev is restored from a copy of prod: its rows can point to the files of prod
  it('takes the picture from the row but keeps a file of another environment', async () => {
    const user = await newUser({
      avatarUrl: 'https://res.cloudinary.com/demo/image/upload/v1/prod/users/1/avatar.png',
      publicId: 'prod/users/1/avatar',
    });
    const destroy = jest.spyOn(cloudinary.uploader, 'destroy');

    const res = await patch(accessCookie(user), { avatar: '' });

    expect(res.statusCode).toBe(200);
    expect(await rowOf(user.id)).toMatchObject({ avatarUrl: null, publicId: null });
    expect(destroy).not.toHaveBeenCalled();
  });

  it('removes the picture even when Cloudinary does not delete the file, and logs it', async () => {
    const tag = uniqueTag();
    const user = await newUser({ ...ownAvatar(tag) });
    jest.spyOn(cloudinary.uploader, 'destroy').mockRejectedValue(new Error('cloudinary is down'));

    const res = await patch(accessCookie(user), { avatar: '' });

    expect(res.statusCode).toBe(200);
    expect(await rowOf(user.id)).toMatchObject({ avatarUrl: null, publicId: null });
    expect(takeLogs({ msg: 'avatar file was not deleted' })[0]).toMatchObject({
      publicId: ownAvatar(tag).publicId,
    });
  });
});
