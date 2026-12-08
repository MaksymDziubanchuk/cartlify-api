import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  createCategory,
  createUser,
  uniqueTag,
  type TestUser,
} from '../../../helpers/factories.js';

// a category made and changed by an admin: the slug is one of a kind, a parent is a category of
// the shop, and the admin log keeps each change of a field
let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
});

afterAll(stopApp);

const send = (method: 'POST' | 'PATCH', url: string, payload: object) =>
  app.inject({ method, url, headers: withCsrf(csrf, accessCookie(admin)), payload });

const slugOf = (categoryId: number) =>
  asAdmin((tx) =>
    tx.category.findUniqueOrThrow({ where: { id: categoryId }, select: { slug: true } }),
  );

describe('POST /api/categories', () => {
  it('refuses a slug another category has with 409', async () => {
    const tag = uniqueTag();
    const first = await send('POST', '/api/categories', {
      name: `First ${tag}`,
      slug: `taken-${tag}`,
    });

    const second = await send('POST', '/api/categories', {
      name: `Second ${tag}`,
      slug: `taken-${tag}`,
    });

    expect(first.statusCode).toBe(201);
    expect({ status: second.statusCode, code: second.json().errorCode }).toEqual({
      status: 409,
      code: 'CATEGORY_SLUG_TAKEN',
    });
  });

  // a name, a slug and a description go into the pages, the lists and the index of the slugs: each has
  // its bounds (a slug past the index would be an error of the server)
  it.each([
    ['a name over 100 signs', { name: 'N'.repeat(101) }],
    ['a slug over 100 signs', { slug: 's'.repeat(101) }],
    ['a description over 5000 signs', { description: 'd'.repeat(5001) }],
  ])('refuses %s with 400', async (_case, over) => {
    const tag = uniqueTag();

    const res = await send('POST', '/api/categories', {
      name: `Bounds ${tag}`,
      slug: `bounds-${tag}`,
      ...over,
    });

    expect(res.statusCode).toBe(400);
  });

  it('refuses a parent that does not exist with 422', async () => {
    const tag = uniqueTag();

    const res = await send('POST', '/api/categories', {
      name: `Orphan ${tag}`,
      slug: `orphan-${tag}`,
      parentId: 2_000_000_000,
    });

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 422,
      code: 'CATEGORY_PARENT_NOT_FOUND',
    });
    expect(await asAdmin((tx) => tx.category.count({ where: { slug: `orphan-${tag}` } }))).toBe(0);
  });
});

describe('PATCH /api/categories/:categoryId', () => {
  it('answers 404 CATEGORY_NOT_FOUND for a category that is not there', async () => {
    const res = await send('PATCH', '/api/categories/2147483646', { name: 'Nowhere' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'CATEGORY_NOT_FOUND' });
  });

  it('changes the name, the slug and the description, each change in the admin log', async () => {
    const category = await createCategory();
    const before = await asAdmin((tx) =>
      tx.category.findUniqueOrThrow({ where: { id: category.id } }),
    );
    const tag = uniqueTag();

    const res = await send('PATCH', `/api/categories/${category.id}`, {
      name: `Renamed ${tag}`,
      slug: `renamed-${tag}`,
      description: 'A new description.',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: category.id,
      name: { en: `Renamed ${tag}` },
      slug: `renamed-${tag}`,
      description: { en: 'A new description.' },
    });
    const lines = await asAdmin((tx) =>
      tx.adminAuditLog.findMany({
        where: { entityType: 'category', entityId: category.id, action: 'CATEGORY_UPDATE' },
        select: { actorId: true, meta: true },
      }),
    );
    expect(lines).toEqual([
      {
        actorId: admin.id,
        meta: [
          { field: 'name', old: before.name, new: { en: `Renamed ${tag}` } },
          { field: 'slug', old: before.slug, new: `renamed-${tag}` },
          { field: 'description', old: before.description, new: { en: 'A new description.' } },
        ],
      },
    ]);
  });

  it('writes no change of the name or the description they have already', async () => {
    const category = await createCategory();
    const tag = uniqueTag();
    const described = await send('PATCH', `/api/categories/${category.id}`, {
      description: `A description ${tag}.`,
    });
    const linesOf = () =>
      asAdmin((tx) =>
        tx.adminAuditLog.findMany({
          where: { entityType: 'category', entityId: category.id, action: 'CATEGORY_UPDATE' },
          orderBy: { id: 'asc' },
          select: { meta: true },
        }),
      );
    const before = await linesOf();

    // the same texts, and a new slug beside them: only the slug is a change
    const same = await send('PATCH', `/api/categories/${category.id}`, {
      name: category.name,
      description: `A description ${tag}.`,
    });
    const slugOnly = await send('PATCH', `/api/categories/${category.id}`, {
      name: category.name,
      slug: `kept-${tag}`,
      description: `A description ${tag}.`,
    });

    expect([described, same, slugOnly].map((res) => res.statusCode)).toEqual([200, 200, 200]);
    expect((await linesOf()).slice(before.length)).toEqual([
      { meta: [{ field: 'slug', old: expect.any(String), new: `kept-${tag}` }] },
    ]);
  });

  it('refuses the slug of another category with 409 and keeps its own', async () => {
    const other = await createCategory();
    const category = await createCategory();
    const own = await slugOf(category.id);

    const res = await send('PATCH', `/api/categories/${category.id}`, {
      slug: (await slugOf(other.id)).slug,
    });

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 409,
      code: 'CATEGORY_SLUG_TAKEN',
    });
    expect(await slugOf(category.id)).toEqual(own);
  });
});
