import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { createUser, uniqueTag, type TestUser } from '../../../helpers/factories.js';

// the texts of the catalog of several languages (docs/languages.md): an admin writes a text of the
// language of the shop (en in the tests) or an object of languages, and changes some of them; a
// buyer reads the language of the request, an admin every language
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

const listAs = (search: string, headers: Record<string, string>) =>
  app.inject({
    method: 'GET',
    url: `/api/categories?search=${encodeURIComponent(search)}`,
    headers,
  });

describe('a category of several languages', () => {
  it('gives a buyer the language of the request, the shop language for one it lacks, an admin every one', async () => {
    const tag = uniqueTag();
    const made = await send('POST', '/api/categories', {
      name: { en: `Lamps ${tag}`, uk: `Лампи ${tag}` },
      slug: `lamps-${tag}`,
      description: `Light ${tag}`,
    });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({
      name: { en: `Lamps ${tag}`, uk: `Лампи ${tag}` },
      description: { en: `Light ${tag}` },
    });

    const uk = await listAs(tag, { 'accept-language': 'uk-UA,uk;q=0.9' });
    const es = await listAs(tag, { 'accept-language': 'es' });
    const ofAdmin = await listAs(tag, { cookie: accessCookie(admin) });

    expect(uk.json().items).toEqual([
      expect.objectContaining({ name: `Лампи ${tag}`, description: `Light ${tag}` }),
    ]);
    expect(es.json().items).toEqual([expect.objectContaining({ name: `Lamps ${tag}` })]);
    expect(ofAdmin.json().items[0].name).toEqual({ en: `Lamps ${tag}`, uk: `Лампи ${tag}` });
  });

  it('finds a category by a word of any of its languages', async () => {
    const tag = uniqueTag();
    await send('POST', '/api/categories', {
      name: { en: `Bulbs ${tag}`, uk: `Лампочки${tag}` },
      slug: `bulbs-${tag}`,
    });

    const found = await listAs(`Лампочки${tag}`, { 'accept-language': 'en' });

    expect(found.json().items).toEqual([expect.objectContaining({ name: `Bulbs ${tag}` })]);
  });

  it('puts in and takes out the languages a change names and keeps the others', async () => {
    const tag = uniqueTag();
    const made = await send('POST', '/api/categories', {
      name: { en: `Desks ${tag}`, uk: `Столи ${tag}` },
      slug: `desks-${tag}`,
    });

    const changed = await send('PATCH', `/api/categories/${made.json().id}`, {
      name: { uk: null, es: `Mesas ${tag}` },
    });

    expect(changed.statusCode).toBe(200);
    expect(changed.json().name).toEqual({ en: `Desks ${tag}`, es: `Mesas ${tag}` });
  });

  it('refuses a text without the language of the shop, and taking that language out', async () => {
    const tag = uniqueTag();
    const without = await send('POST', '/api/categories', {
      name: { uk: `Крісла ${tag}` },
      slug: `chairs-${tag}`,
    });
    const made = await send('POST', '/api/categories', {
      name: `Chairs ${tag}`,
      slug: `chairs-${tag}`,
    });
    const out = await send('PATCH', `/api/categories/${made.json().id}`, { name: { en: null } });

    expect(without.statusCode).toBe(400);
    expect(without.json()).toMatchObject({ errorCode: 'TEXT_SHOP_LOCALE_REQUIRED' });
    expect(out.statusCode).toBe(400);
    expect(out.json()).toMatchObject({ errorCode: 'TEXT_SHOP_LOCALE_REQUIRED' });
  });

  it('refuses a key that is no code of a language', async () => {
    const tag = uniqueTag();
    const res = await send('POST', '/api/categories', {
      name: { en: `Rugs ${tag}`, english: `Rugs ${tag}` },
      slug: `rugs-${tag}`,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });
});

describe('the names of the directory in each language', () => {
  it('are one in each language, letter case ignored, and the same word may stand in two languages', async () => {
    const tag = uniqueTag();
    const first = await send('POST', '/api/admin/attribute-groups', {
      name: { en: `Size ${tag}`, uk: `Розмір ${tag}` },
    });
    const sameInUk = await send('POST', '/api/admin/attribute-groups', {
      name: { en: `Other ${tag}`, uk: `РОЗМІР ${tag}` },
    });
    const otherLanguage = await send('POST', '/api/admin/attribute-groups', {
      name: { en: `Розмір ${tag}` },
    });

    expect(first.statusCode).toBe(201);
    expect(sameInUk.statusCode).toBe(409);
    expect(sameInUk.json()).toMatchObject({
      errorCode: 'ATTRIBUTE_GROUP_NAME_TAKEN',
      details: { groupId: first.json().id },
    });
    expect(otherLanguage.statusCode).toBe(201);
  });
});
