import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createUser,
  uniqueEmail,
  uniqueTag,
  type TestUser,
} from '../../helpers/factories.js';
import { linkParams, watchMail } from '../../helpers/mail.js';
import { deliveryBody } from '../../helpers/orders.js';
import { openPaymentPage, payPage } from '../../helpers/payments.js';
import { createProductForm, formVariant } from '../../helpers/productForm.js';
import { closeOpenSessions, deliver } from '../../helpers/stripe.js';
import { withCaptcha } from '../../helpers/turnstile.js';

// The catalog of several languages from the admin to the buyer (docs/languages.md): the admin writes
// the directory, the category and the product in the language of the shop (en in the tests) and in
// Ukrainian, through the routes only; a visitor whose browser asks for Ukrainian reads the catalog in
// it, registers in it and gets the mails in it, buys and reads the order in it; a visitor of a
// language the shop has no text in reads the language of the shop. Each step takes only what the
// person sees
let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  userIds.push(admin.id);
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

type Actor = Pick<TestUser, 'id' | 'role'> | null;

// a request of a person whose browser asks for a language
const ask = (
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  actor: Actor,
  language: string | null,
  payload?: object,
) =>
  app.inject({
    method,
    url,
    headers: {
      ...(method === 'GET'
        ? actor
          ? { cookie: accessCookie(actor) }
          : {}
        : actor
          ? withCsrf(csrf, accessCookie(actor))
          : withCsrf(csrf)),
      ...(language ? { 'accept-language': language } : {}),
    },
    ...(payload ? { payload } : {}),
  });

const UK = 'uk-UA,uk;q=0.9,en;q=0.5';

describe('a catalog of two languages, from the admin to the buyer', () => {
  it('is written by the admin in two languages, read, bought and mailed in the language of the buyer', async () => {
    const tag = uniqueTag();

    // the admin: a colour with values of two languages, a category of two languages that asks for
    // it, a product with a description of two languages, and its stock
    const group = await ask('POST', '/api/admin/attribute-groups', admin, null, {
      name: { en: `Look ${tag}`, uk: `Вигляд ${tag}` },
    });
    expect(group.statusCode).toBe(201);
    const colour = await ask('POST', '/api/admin/attributes', admin, null, {
      name: { en: `Colour ${tag}`, uk: `Колір ${tag}` },
      type: 'option',
      groupId: group.json().id,
      isMain: true,
    });
    expect(colour.statusCode).toBe(201);
    const colourId = colour.json().id as number;
    const black = await ask('POST', `/api/admin/attributes/${colourId}/options`, admin, null, {
      name: { en: 'black', uk: 'чорний' },
      colorCode: '#000000',
    });
    expect(black.statusCode).toBe(201);
    const white = await ask('POST', `/api/admin/attributes/${colourId}/options`, admin, null, {
      name: { en: 'white', uk: 'білий' },
      colorCode: '#ffffff',
    });
    expect(white.statusCode).toBe(201);
    const category = await ask('POST', '/api/categories', admin, null, {
      name: { en: `Lamps ${tag}`, uk: `Лампи ${tag}` },
      slug: `lamps-${tag}`,
    });
    expect(category.statusCode).toBe(201);
    const categoryId = category.json().id as number;
    const asked = await ask('PUT', `/api/categories/${categoryId}/attributes`, admin, null, {
      items: [{ attributeId: colourId, required: true }],
    });
    expect(asked.statusCode).toBe(200);
    const made = await createProductForm(app, csrf, admin, {
      categoryId,
      name: `Desk lamp ${tag}`,
      files: 2,
      variants: [
        formVariant({
          price: 15,
          attributes: [{ attributeId: colourId, value: black.json().id }],
          images: [{ file: 0, position: 1 }],
        }),
        formVariant({
          price: 16,
          attributes: [{ attributeId: colourId, value: white.json().id }],
          images: [{ file: 1, position: 1 }],
        }),
      ],
      extra: [
        { name: 'description[en]', value: 'A lamp of warm light.' },
        { name: 'description[uk]', value: 'Лампа теплого світла.' },
      ],
    });
    expect(made.statusCode).toBe(201);
    const productId = made.json().product.id as number;
    // the admin reads back every language written
    expect(made.json().product.description).toEqual({
      en: 'A lamp of warm light.',
      uk: 'Лампа теплого світла.',
    });
    const variants = made.json().variants as { id: number }[];
    const delivered = await ask('POST', '/api/products/stock/deliveries', admin, null, {
      source: 'supplier',
      unitCost: 5,
      items: variants.map((variant) => ({ variantId: variant.id, quantity: 4 })),
    });
    expect(delivered.statusCode).toBe(201);

    // a visitor of Ukrainian: the category in the tree, the card with its description, the variant
    // and its colour, all in Ukrainian
    const tree = (await ask('GET', '/api/categories/tree', null, UK)).json();
    const flat = (nodes: { id: number; name: string; children?: unknown[] }[]): typeof nodes =>
      nodes.flatMap((node) => [node, ...flat((node.children ?? []) as typeof nodes)]);
    expect(flat(tree.items ?? tree).find((node) => node.id === categoryId)?.name).toBe(
      `Лампи ${tag}`,
    );
    const card = (
      await ask('GET', `/api/products/${productId}?variantId=${variants[0]!.id}`, null, UK)
    ).json();
    expect(card.product.description).toBe('Лампа теплого світла.');
    expect(card.variant.name).toBe(`Desk lamp ${tag} — чорний`);

    // a visitor of a language the shop has no text in reads the language of the shop
    const german = (
      await ask(
        'GET',
        `/api/products/${productId}?variantId=${variants[0]!.id}`,
        null,
        'de-DE,de;q=0.9',
      )
    ).json();
    expect(german.product.description).toBe('A lamp of warm light.');
    expect(german.variant.name).toBe(`Desk lamp ${tag} — black`);

    // the visitor of Ukrainian registers: the mail of the confirmation comes in Ukrainian, and the
    // link of it confirms the address
    const mails = watchMail();
    const email = uniqueEmail('languages');
    const registered = await ask(
      'POST',
      '/api/auth/register',
      null,
      UK,
      withCaptcha({ email, password: 'Str0ng-Passw0rd!', name: 'Olena Koval' }),
    );
    expect(registered.statusCode).toBe(201);
    const buyer = { id: registered.json().id as number, role: 'USER' as const };
    userIds.push(buyer.id);
    const confirmMail = mails.find((mail) => mail.to.includes(email))!;
    expect(confirmMail.subject).toContain('Підтвердьте свою електронну адресу');
    const verified = await ask('POST', '/api/auth/verify', null, UK, {
      token: linkParams(confirmMail, '/web/login')!.get('token')!,
    });
    expect(verified.statusCode).toBe(200);

    // the buyer orders the variant of the card: the order names it in Ukrainian
    const added = await ask('POST', '/api/orders/current/items', buyer, UK, {
      variantId: card.variant.id,
      quantity: 1,
    });
    expect(added.statusCode).toBe(200);
    const orderId = added.json().id as number;
    const options = await ask('POST', '/api/orders/current/delivery-options', buyer, UK, {
      address: deliveryBody.address,
    });
    const confirmed = await ask('POST', '/api/orders/current/confirm', buyer, UK, {
      orderId,
      expectedItemsTotal: added.json().itemsTotal,
      delivery: deliveryBody,
      expectedDeliveryPrice: options.json().options[0].price,
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().items).toEqual([
      expect.objectContaining({
        variant: expect.objectContaining({ name: `Desk lamp ${tag} — чорний` }),
      }),
    ]);

    // the payment: the mail of it comes in the language the buyer registered in, whatever the
    // language of the shop; the order read in English names the line in English, the copy of the
    // order keeping both
    const { event } = await payPage(
      await openPaymentPage(app, csrf, { ...buyer, email, password: '' }, orderId),
    );
    expect((await deliver(app, event)).statusCode).toBe(200);
    const paidMail = mails.find(
      (mail) => mail.to.includes(email) && mail.subject.includes(`#${orderId}`),
    )!;
    expect(paidMail.subject).toContain(`Замовлення #${orderId} оплачено`);
    const inEnglish = (await ask('GET', `/api/orders/${orderId}`, buyer, 'en')).json();
    expect(inEnglish.items).toEqual([
      expect.objectContaining({
        variant: expect.objectContaining({ name: `Desk lamp ${tag} — black` }),
      }),
    ]);
  });
});
