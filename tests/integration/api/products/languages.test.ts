import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createAttribute,
  createAttributeOption,
  createProduct,
  createUser,
  createVariant,
  createVariantValue,
  removeProducts,
  uniqueTag,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { createProductForm, sendForm } from '../../../helpers/productForm.js';

// the card of a product in the language of the request (docs/languages.md): the description, the
// name of the category, and the name of a variant made of the names of its characteristics and
// values, each part of a language it has, else of the language of the shop (en in the tests). An
// admin reads the texts the admin writes in every language
let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const products: TestProduct[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
});

afterAll(async () => {
  try {
    await removeProducts(products);
    await closeSessions([admin.id]);
  } finally {
    await stopApp();
  }
});

const cardIn = (productId: number, language: string | null, actor: TestUser | null = null) =>
  app.inject({
    method: 'GET',
    url: `/api/products/${productId}`,
    headers: {
      ...(language ? { 'accept-language': language } : {}),
      ...(actor ? { cookie: accessCookie(actor) } : {}),
    },
  });

describe('the card of a product of several languages', () => {
  it('gives the description in the language of the request, else of the shop, and an admin every one', async () => {
    const lamp = await createProduct({ name: 'Language lamp' });
    products.push(lamp);
    await asAdmin((tx) =>
      tx.product.update({
        where: { id: lamp.id },
        data: { description: { en: 'Warm light', uk: 'Тепле світло' } },
      }),
    );

    const uk = await cardIn(lamp.id, 'uk');
    const de = await cardIn(lamp.id, 'de-DE, es;q=0.1');
    const ofAdmin = await cardIn(lamp.id, 'uk', admin);

    expect(uk.json().product.description).toBe('Тепле світло');
    expect(de.json().product.description).toBe('Warm light');
    expect(ofAdmin.json().product.description).toEqual({ en: 'Warm light', uk: 'Тепле світло' });
  });

  it('names a variant in the language of the request, a part it lacks in the language of the shop, a yes by the characteristic', async () => {
    // the names of the directory are one in each language across the shop: a tag of the test
    const tag = uniqueTag();
    const phone = await createProduct({ name: 'Language phone' });
    products.push(phone);
    const second = await createVariant(phone.id);
    const colour = await createAttribute({ type: 'option' });
    const sealed = await createAttribute({ type: 'boolean' });
    const black = await createAttributeOption(colour.id, { name: 'black' });
    const white = await createAttributeOption(colour.id, { name: 'white' });
    await asAdmin(async (tx) => {
      await tx.attributeOption.update({
        where: { id: black.id },
        data: { name: { en: 'black', uk: 'чорний' } },
      });
      await tx.attribute.update({
        where: { id: sealed.id },
        data: { name: { en: `Sealed ${tag}`, uk: `Запечатаний ${tag}` } },
      });
    });
    await createVariantValue(phone.variantId, colour.id, { optionId: black.id });
    await createVariantValue(second.id, colour.id, { optionId: white.id });
    await createVariantValue(phone.variantId, sealed.id, { bool: true });
    await createVariantValue(second.id, sealed.id, { bool: false });

    const uk = await cardIn(phone.id, 'uk');
    const names = new Map(
      (uk.json().variants as { id: number; name: string; values: { value: unknown }[] }[]).map(
        (v) => [v.id, v],
      ),
    );

    expect(names.get(phone.variantId)!.name).toBe(`Language phone — чорний, Запечатаний ${tag}`);
    expect(names.get(second.id)!.name).toBe('Language phone — white');
    expect(names.get(phone.variantId)!.values.map((v) => v.value)).toEqual(['чорний', true]);
  });
});

// a json body is held by its schema; a field of a form and a text of a variant have none
describe('a text of what is no language', () => {
  const refusal = { errorCode: 'LOCALE_INVALID', details: { locale: 'EN' } };

  it('is refused in a form of a new product and of a change', async () => {
    const product = await createProduct();
    products.push(product);
    const extra = [{ name: 'description[EN]', value: 'A lamp' }];

    const created = await createProductForm(app, csrf, admin, {
      categoryId: product.categoryId,
      extra: [{ name: 'description', value: 'A lamp' }, ...extra],
    });
    const changed = await sendForm(app, csrf, 'PATCH', `/api/products/${product.id}`, extra, admin);

    expect([created.statusCode, changed.statusCode]).toEqual([400, 400]);
    expect(created.json()).toMatchObject(refusal);
    expect(changed.json()).toMatchObject(refusal);
  });

  it('is refused in the value of a variant', async () => {
    const product = await createProduct();
    products.push(product);
    const attribute = await createAttribute({ type: 'text' });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/products/${product.id}/variants/${product.variantId}`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { attributes: [{ attributeId: attribute.id, value: { en: 'wool', EN: 'wool' } }] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject(refusal);
  });
});
