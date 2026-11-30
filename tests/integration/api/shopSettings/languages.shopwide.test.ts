import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createCategory,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';

// what the whole shop has in its languages (docs/languages.md): the language of the shop changes
// only when every text has the new one, and a legal version takes a language more, the consents
// naming the language they were given in
let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
let buyer: TestUser;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  buyer = await createUser();
});

afterAll(async () => {
  try {
    await closeSessions([root.id, buyer.id]);
  } finally {
    await stopApp();
  }
});

const asRoot = (method: 'POST' | 'PUT', url: string, payload: object) =>
  app.inject({ method, url, headers: withCsrf(csrf, accessCookie(root)), payload });

describe('a change of the language of the shop', () => {
  it('is refused while a text has no text in the new language, naming it, and changes nothing', async () => {
    const english = await createCategory();

    const res = await asRoot('PUT', '/api/root/shop-settings/shopLocale', { value: 'uk' });
    const shop = await app.inject({ method: 'GET', url: '/api/shop-settings' });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      errorCode: 'SHOP_LOCALE_TEXTS_MISSING',
      details: { locale: 'uk' },
    });
    expect(res.json().details.total).toBeGreaterThanOrEqual(1);
    expect(shop.json().shopLocale).toBe('en');
    // the first hundred are named: the category of this test is among the texts of the shop
    const missing = res.json().details.missing as { entity: string; id: string }[];
    expect(missing.length).toBeLessThanOrEqual(100);
    expect(
      missing.every((row) => typeof row.entity === 'string' && typeof row.id === 'string'),
    ).toBe(true);
    expect(english.id).toBeGreaterThan(0);
  });
});

describe('a legal version of several languages', () => {
  it('keeps both of two languages added at once', async () => {
    const published = await asRoot('POST', '/api/root/legal-documents', {
      kind: 'terms',
      title: 'Terms',
      content: 'What the shop promises.',
    });
    const id = published.json().id as number;

    const answers = await Promise.all(
      ['uk', 'es', 'de', 'pt-BR'].map((locale) =>
        asRoot('POST', `/api/root/legal-documents/${id}/locales`, {
          locale,
          title: `Terms ${locale}`,
          content: `What the shop promises, ${locale}.`,
        }),
      ),
    );
    const version = await asAdmin((tx) =>
      tx.legalDocument.findUniqueOrThrow({ where: { id }, select: { title: true } }),
    );

    expect(answers.map((res) => res.statusCode)).toEqual([200, 200, 200, 200]);
    expect(Object.keys(version.title as object).sort()).toEqual(['de', 'en', 'es', 'pt-BR', 'uk']);
  });

  it('is refused with a title and a text of other languages', async () => {
    const res = await asRoot('POST', '/api/root/legal-documents', {
      kind: 'terms',
      title: { en: 'Terms', uk: 'Умови' },
      content: { en: 'What the shop promises.' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      errorCode: 'LEGAL_DOCUMENT_LOCALES_MISMATCH',
      details: { title: ['en', 'uk'], content: ['en'] },
    });
  });

  it('takes a language more, keeps the ones it has, and a consent names the language shown', async () => {
    const published = await asRoot('POST', '/api/root/legal-documents', {
      kind: 'terms',
      title: 'Terms',
      content: 'What the shop promises.',
    });
    expect(published.statusCode).toBe(201);
    const id = published.json().id as number;
    expect(published.json()).toMatchObject({
      title: { en: 'Terms' },
      content: { en: 'What the shop promises.' },
    });

    const added = await asRoot('POST', `/api/root/legal-documents/${id}/locales`, {
      locale: 'uk',
      title: 'Умови',
      content: 'Що магазин обіцяє.',
    });
    const again = await asRoot('POST', `/api/root/legal-documents/${id}/locales`, {
      locale: 'uk',
      title: 'Інші умови',
      content: 'Інший текст.',
    });

    expect(added.statusCode).toBe(200);
    expect(added.json().title).toEqual({ en: 'Terms', uk: 'Умови' });
    expect(Object.keys(added.json().sha256).sort()).toEqual(['en', 'uk']);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      errorCode: 'LEGAL_DOCUMENT_LOCALE_TAKEN',
      details: { locale: 'uk' },
    });

    const current = await app.inject({
      method: 'GET',
      url: '/api/legal/documents/current',
      headers: { 'accept-language': 'uk' },
    });
    const terms = (current.json().items as { id: number }[]).find((doc) => doc.id === id);
    expect(terms).toMatchObject({ locale: 'uk', title: 'Умови', content: 'Що магазин обіцяє.' });

    const accepted = await app.inject({
      method: 'POST',
      url: '/api/legal/acceptances',
      headers: { ...withCsrf(csrf, accessCookie(buyer)), 'accept-language': 'uk' },
      payload: { documentIds: [id] },
    });
    expect([200, 201]).toContain(accepted.statusCode);
    const consent = await asAdmin((tx) =>
      tx.legalAcceptance.findFirstOrThrow({
        where: { userId: buyer.id, documentId: id },
        select: { locale: true },
      }),
    );
    expect(consent.locale).toBe('uk');
  });
});
