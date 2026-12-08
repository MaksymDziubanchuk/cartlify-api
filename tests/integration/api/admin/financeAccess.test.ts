import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf } from '../../../helpers/csrf.js';
import { asAdmin, testTx } from '../../../helpers/db.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { asAutomation, writeSystemLog } from '@db/systemLog.helper.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { placeOrder } from '../../../helpers/orders.js';
import { multipartBody, type FormPart } from '../../../helpers/multipart.js';
import { giveMoneyRight } from '../../../helpers/moneyManager.js';
import {
  FAKE_ID,
  isShopMoneyIn,
  moneyFieldsOf,
  operationsOf,
  reachesAdmin,
  sampleOf,
  type MoneyDocument,
} from '../../../helpers/moneyFields.js';

// the money of the shop (the accounting reports, the report of the tax, the money journal and the
// money of the statistics) is for root and an admin root allowed to handle the money; any other
// admin sees the money of an order only in its card

let app: FastifyInstance;
let admin: TestUser;
let cashier: TestUser;
let root: TestUser;

beforeAll(async () => {
  app = await startApp();
  admin = await createUser({ role: 'ADMIN', money: false });
  cashier = await createUser({ role: 'ADMIN', money: false });
  root = await createUser({ role: 'ROOT' });
  await giveMoneyRight(root.id, cashier.id);
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, cashier.id, root.id]);
  } finally {
    await stopApp();
  }
});

const period = new URLSearchParams({
  from: new Date(Date.now() - 86_400_000).toISOString(),
  to: new Date(Date.now() + 60_000).toISOString(),
}).toString();

const get = (url: string, actor: TestUser) =>
  app.inject({ method: 'GET', url, headers: { cookie: accessCookie(actor) } });

const FINANCE = [
  `/api/admin/reports/accounting?${period}`,
  `/api/admin/reports/accounting/products?${period}`,
  `/api/admin/reports/accounting/variants?${period}`,
  `/api/admin/reports/accounting/categories?${period}`,
  `/api/admin/reports/accounting/timeline?${period}`,
  `/api/admin/reports/vat?${period}`,
  '/api/admin/money-log',
  '/api/admin/money-log/groups?groupBy=event',
  // decision 13 of the second check: the refunds and the disputes of the whole shop
  '/api/payments/refunds',
  '/api/payments/disputes',
];

describe('the money of the shop', () => {
  it.each(FINANCE)('refuses %s to an admin without the right of the money', async (url) => {
    const res = await get(url, admin);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'MONEY_MANAGER_REQUIRED' });
  });

  it.each(FINANCE)('gives %s to an admin with the right and to root', async (url) => {
    expect([(await get(url, cashier)).statusCode, (await get(url, root)).statusCode]).toEqual([
      200, 200,
    ]);
  });

  it('gives an admin without the right the statistics without their money', async () => {
    const plain = (await get(`/api/admin/stats?${period}`, admin)).json();
    const full = (await get(`/api/admin/stats?${period}`, cashier)).json();

    expect(plain).toMatchObject({
      orders: { revenue: null, deliveryRevenue: null, returned: null },
      products: {
        topProductsByRevenue: null,
        topVariantsByRevenue: null,
        topCategoriesByRevenue: null,
      },
      money: null,
    });
    expect(typeof plain.orders.total).toBe('number');
    expect(full.orders.revenue).toEqual(expect.objectContaining({ total: expect.any(Number) }));
    expect(full.money).toEqual(expect.objectContaining({ income: expect.any(Object) }));
  });

  // decision 13 of the second check: what the goods cost the shop is money of the shop too
  it('gives an admin without the right the stock without what it cost', async () => {
    const product = await createProduct({ price: 10, stock: 3 });
    const batches = (actor: TestUser) =>
      get(`/api/admin/stock/batches?productId=${product.id}`, actor);
    const movements = (actor: TestUser) =>
      get(`/api/admin/stock/movements?productId=${product.id}&${period}`, actor);

    const plain = [(await batches(admin)).json(), (await movements(admin)).json()];
    const full = [(await batches(cashier)).json(), (await movements(root)).json()];
    const sorted = await get(
      `/api/admin/stock/batches?productId=${product.id}&sortBy=unitCost`,
      admin,
    );

    expect(plain[0].items[0]).toMatchObject({ quantity: 3, unitCost: null, value: null });
    expect(plain[1].items[0]).toMatchObject({ quantity: 3, value: null });
    expect(plain[1].items[0].batches[0]).toMatchObject({ quantity: 3, unitCost: null });
    expect(full[0].items[0]).toMatchObject({
      unitCost: expect.any(Number),
      value: expect.any(Number),
    });
    expect(full[1].items[0]).toMatchObject({ value: expect.any(Number) });
    expect([sorted.statusCode, sorted.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
  });

  // the money of each order in the list (its sums, the prices of its items and of its delivery, its
  // tax, what the carriers cost, its lines of the money journal) adds up to the money of the shop
  it('gives an admin without the right the list of the orders without their money', async () => {
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3 });
    const orderId = await placeOrder(app, await getCsrf(app), buyer, product, 'paid');
    const list = (actor: TestUser) => get(`/api/orders?userId=${buyer.id}`, actor);
    const file = (actor: TestUser) => get(`/api/orders?userId=${buyer.id}&format=csv`, actor);
    const columnIn = (csv: string, column: string) => {
      const [header, row] = csv.trim().split(/\r?\n/);
      return row!.split(',')[header!.split(',').indexOf(column)];
    };

    const plain = (await list(admin)).json().items[0];
    const full = (await list(cashier)).json().items[0];
    const card = (await get(`/api/orders/${orderId}`, admin)).json();
    const sorted = await get(`/api/orders?userId=${buyer.id}&sortBy=total`, admin);

    expect(plain).toMatchObject({ id: orderId, total: null, itemsTotal: null, money: [] });
    expect(plain.items[0]).toMatchObject({ unitPrice: null, totalPrice: null });
    expect(plain.items[0].tax).toBeUndefined();
    expect(plain.delivery.price).toBeNull();
    expect(plain.tax).toBeUndefined();
    expect(full).toMatchObject({ id: orderId, total: expect.any(Number) });
    expect(full.items[0]).toMatchObject({ unitPrice: 10, totalPrice: expect.any(Number) });
    expect(full.delivery.price).toEqual(expect.any(Number));
    expect(full.money).not.toEqual([]);
    // the card of an order keeps the money its buyer sees for every admin; the lines of the money
    // journal are money of the shop (CLAUDE.md, the right of the money, 1)
    expect(card.total).toEqual(expect.any(Number));
    expect(card.items[0].unitPrice).toBe(10);
    expect(card.money).toEqual([]);
    const plainFile = (await file(admin)).body;
    const fullFile = (await file(root)).body;
    expect(['Total', 'Delivery price', 'Shipping cost'].map((c) => columnIn(plainFile, c))).toEqual(
      ['', '', ''],
    );
    expect(columnIn(fullFile, 'Total')).not.toBe('');
    expect(columnIn(fullFile, 'Delivery price')).not.toBe('');
    expect([sorted.statusCode, sorted.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
  });

  // the third check: the cost of the units is in the lines of the stock log too (the batches of a
  // delivery, a sale, a write-off), and in the answer of a write-off
  it('gives an admin without the right the stock log and a write-off without what the units cost', async () => {
    const product = await createProduct({ price: 10, stock: 3 });
    const log = (actor: TestUser, csv = false) =>
      get(`/api/admin/stock-log?productId=${product.id}${csv ? '&format=csv' : ''}`, actor);
    const costIn = (text: string) => /unitCost[\\"]*\s*:\s*[\\"]*\d/.test(text);

    const csrf = await getCsrf(app);
    const written = await app.inject({
      method: 'POST',
      url: '/api/products/stock/write-offs',
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { reason: 'damaged', items: [{ variantId: product.variantId, quantity: 1 }] },
    });

    expect(written.statusCode).toBeLessThan(300);
    expect(written.json().items[0].batches[0]).toMatchObject({ quantity: 1, unitCost: null });
    expect(costIn((await log(admin)).body)).toBe(false);
    expect(costIn((await log(admin, true)).body)).toBe(false);
    expect(costIn((await log(cashier)).body)).toBe(true);
    expect(costIn((await log(root, true)).body)).toBe(true);
  });

  // the main session after the third check: the list of the statements of return gives the sums of
  // the statements of the whole shop, and the journals the sums of their lines
  it('gives an admin without the right the statements of return without their money', async () => {
    const csrf = await getCsrf(app);
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3 });
    const orderId = await placeOrder(app, csrf, buyer, product, 'shipped');
    const [item] = await asAdmin((tx) =>
      tx.orderItem.findMany({ where: { orderId }, select: { id: true } }),
    );
    const made = await app.inject({
      method: 'POST',
      url: '/api/returns',
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: {
        orderId,
        items: [{ orderItemId: item!.id, quantity: 1 }],
        basis: 'other',
        reason: 'defect',
      },
    });
    expect(made.statusCode).toBe(201);
    const list = (actor: TestUser, more = '') =>
      get(`/api/returns?orderId=${orderId}${more}`, actor);
    const columnIn = (csv: string, column: string) => {
      const [header, row] = csv.trim().split(/\r?\n/);
      return row!.split(',')[header!.split(',').indexOf(column)];
    };

    const plain = (await list(admin)).json().items[0];
    const full = (await list(cashier)).json().items[0];
    const sorted = await list(admin, '&sortBy=amount');
    const card = (await get(`/api/returns/${made.json().id}`, admin)).json();

    expect(plain).toMatchObject({ amount: null, refundedAmount: null, moneyLeft: null });
    expect(full).toMatchObject({ amount: expect.any(Number), refundedAmount: expect.any(Number) });
    expect([sorted.statusCode, sorted.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
    expect(columnIn((await list(admin, '&format=csv')).body, 'amount')).toBe('');
    expect(columnIn((await list(root, '&format=csv')).body, 'amount')).not.toBe('');
    // the card of a statement keeps its money for every admin
    expect(card.items[0].amount).toEqual(expect.any(Number));
  });

  it('gives an admin without the right the log of the admins without what a send cost', async () => {
    const csrf = await getCsrf(app);
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3 });
    const orderId = await placeOrder(app, csrf, buyer, product, 'paid');
    const shipped = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/shipments`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { shipments: [{ carrier: 'DHL' }] },
    });
    expect(shipped.statusCode).toBe(200);
    const [shipment] = await asAdmin((tx) => tx.orderShipment.findMany({ where: { orderId } }));
    const cost = await app.inject({
      method: 'PATCH',
      url: `/api/orders/${orderId}/shipments/${shipment!.id}`,
      headers: withCsrf(csrf, accessCookie(cashier)),
      payload: { cost: 6.5 },
    });
    expect(cost.statusCode).toBe(200);
    const lineOf = async (actor: TestUser) =>
      (
        await get(
          `/api/admin/audit-log?entityType=order&entityId=${orderId}&events=order.shipment_cost_change`,
          actor,
        )
      ).json().items[0];

    const plain = await lineOf(admin);
    const full = await lineOf(root);

    expect(plain.changes).toEqual(
      expect.arrayContaining([{ field: 'cost', old: null, new: null }]),
    );
    expect(full.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'cost', new: 6.5 })]),
    );
  });
});

// decision 1 of the fourth check: an admin without the right of the money sees only the sums a
// buyer sees and changes no money of the shop - no price, sale, tax rate, cost of a delivery to the
// stock or of a send, no refund. A route that changes money and other things refuses only a request
// that carries the money
describe('the money of the shop an admin without the right does not change', () => {
  const send = (actor: TestUser, method: 'POST' | 'PATCH', url: string, payload: object = {}) =>
    getCsrf(app).then((csrf) =>
      app.inject({ method, url, headers: withCsrf(csrf, accessCookie(actor)), payload }),
    );

  it('gives the cost of the latest delivery in the card of a product to an admin with the right only', async () => {
    const product = await createProduct({ price: 10, stock: 3 });
    const costOf = async (actor: TestUser) =>
      (await get(`/api/products/${product.id}`, actor)).json().variant.lastUnitCost;

    expect(await costOf(admin)).toBeNull();
    expect(await costOf(cashier)).toEqual(expect.any(Number));
    expect(await costOf(root)).toEqual(expect.any(Number));
  });

  const MONEY_REQUESTS: [
    string,
    (p: { id: number; variantId: number }) => ['POST' | 'PATCH', string, object],
  ][] = [
    ['a new product', () => ['POST', '/api/products', {}]],
    ['a tax group of a product', (p) => ['PATCH', `/api/products/${p.id}`, { taxGroupId: null }]],
    [
      'a tax group in the change of many products',
      (p) => ['PATCH', '/api/products/batch', { items: [{ productId: p.id, taxGroupId: null }] }],
    ],
    ['a sale of a product', (p) => ['PATCH', `/api/products/${p.id}/sale`, { sale: null }]],
    [
      'sales of products',
      (p) => ['POST', '/api/products/sales', { items: [{ productId: p.id, sale: null }] }],
    ],
    [
      'the prices of many products',
      (p) => [
        'PATCH',
        '/api/products',
        { mode: 'percent', value: 10, scope: { productIds: [p.id] } },
      ],
    ],
    [
      'the tax of many products',
      (p) => ['PATCH', '/api/products/tax', { scope: { productIds: [p.id] }, taxGroupId: null }],
    ],
    [
      'a delivery to the stock',
      (p) => [
        'POST',
        '/api/products/stock/deliveries',
        { source: 'supplier', unitCost: 2, items: [{ variantId: p.variantId, quantity: 1 }] },
      ],
    ],
    [
      'a new variant',
      (p) => [
        'POST',
        `/api/products/${p.id}/variants`,
        { variants: [{ price: 12, images: [{ imageId: 1, position: 1 }] }] },
      ],
    ],
    [
      'the price of a variant',
      (p) => ['PATCH', `/api/products/${p.id}/variants/${p.variantId}`, { price: 12 }],
    ],
    [
      'the sale of variants',
      (p) => [
        'PATCH',
        `/api/products/${p.id}/variants`,
        { variantIds: [p.variantId], sale: 'remove' },
      ],
    ],
    [
      'the price in a change of many variants',
      (p) => [
        'PATCH',
        '/api/products/variants/batch',
        { items: [{ variantId: p.variantId, price: 12 }] },
      ],
    ],
    [
      'the money of a statement of return',
      () => ['POST', '/api/returns/999999/refund', { itemIds: [1] }],
    ],
  ];

  it.each(MONEY_REQUESTS)('refuses %s to an admin without the right', async (_case, request) => {
    const product = await createProduct({ price: 10, stock: 3 });
    const [method, url, payload] = request(product);

    const plain = await send(admin, method, url, payload);
    const allowed = await send(cashier, method, url, payload);

    expect([plain.statusCode, plain.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
    expect(allowed.statusCode).not.toBe(403);
  });

  it('lets an admin without the right change what is no money in the same routes', async () => {
    const product = await createProduct({ price: 10, stock: 3 });

    const name = await send(admin, 'PATCH', `/api/products/${product.id}`, {
      name: 'Renamed lamp',
    });
    const sku = await send(
      admin,
      'PATCH',
      `/api/products/${product.id}/variants/${product.variantId}`,
      {
        sku: `SKU-${product.variantId}-X`,
      },
    );

    expect([name.statusCode, sku.statusCode]).toEqual([200, 200]);
  });

  it('refuses the cost of a send and of a parcel of a statement to an admin without the right', async () => {
    const csrf = await getCsrf(app);
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3 });
    const orderId = await placeOrder(app, csrf, buyer, product, 'paid');
    const shipped = await send(admin, 'POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL' }],
    });
    expect(shipped.statusCode).toBe(200);
    const [shipment] = await asAdmin((tx) => tx.orderShipment.findMany({ where: { orderId } }));

    const cost = await send(admin, 'PATCH', `/api/orders/${orderId}/shipments/${shipment!.id}`, {
      cost: 6.5,
    });
    const tracking = await send(
      admin,
      'PATCH',
      `/api/orders/${orderId}/shipments/${shipment!.id}`,
      {
        trackingNumber: 'JD0146',
      },
    );
    const parcelCost = await send(admin, 'PATCH', '/api/returns/999999/shipments/999999', {
      cost: 5,
    });
    // the cost of a parcel back, written when an admin confirms it or takes its goods in
    const confirmCost = await send(admin, 'POST', '/api/returns/999999/proof/confirm', {
      cost: 5,
    });
    const receiveCost = await send(admin, 'POST', '/api/returns/999999/receive', {
      results: [{ itemId: 1, quantity: 1, goods: 'to_stock' }],
      parcel: { cost: 5 },
    });
    const receiveOnly = await send(admin, 'POST', '/api/returns/999999/receive', {
      results: [{ itemId: 1, quantity: 1, goods: 'to_stock' }],
    });
    // what the buyer paid the carrier, from the receipt: the shop that pays the way back gives it
    // back, money of the shop as the cost is
    const confirmPaid = await send(admin, 'POST', '/api/returns/999999/proof/confirm', {
      buyerPaid: 6.5,
    });
    const receivePaid = await send(admin, 'POST', '/api/returns/999999/receive', {
      results: [{ itemId: 1, quantity: 1, goods: 'to_stock' }],
      parcel: { buyerPaid: 6.5 },
    });
    const confirmOnly = await send(admin, 'POST', '/api/returns/999999/proof/confirm', {});

    expect([cost.statusCode, cost.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
    expect(tracking.statusCode).toBe(200);
    expect([parcelCost.statusCode, parcelCost.json().errorCode]).toEqual([
      403,
      'MONEY_MANAGER_REQUIRED',
    ]);
    expect([confirmCost.statusCode, confirmCost.json().errorCode]).toEqual([
      403,
      'MONEY_MANAGER_REQUIRED',
    ]);
    expect([receiveCost.statusCode, receiveCost.json().errorCode]).toEqual([
      403,
      'MONEY_MANAGER_REQUIRED',
    ]);
    expect(receiveOnly.statusCode).not.toBe(403);
    expect([confirmPaid.statusCode, confirmPaid.json().errorCode]).toEqual([
      403,
      'MONEY_MANAGER_REQUIRED',
    ]);
    expect([receivePaid.statusCode, receivePaid.json().errorCode]).toEqual([
      403,
      'MONEY_MANAGER_REQUIRED',
    ]);
    expect(confirmOnly.statusCode).not.toBe(403);
  });

  // a form of a product carries its text fields as parts the route reads after its guards
  it('refuses the tax of a product sent as a form to an admin without the right', async () => {
    const product = await createProduct({ price: 10, stock: 3 });
    const form = (actor: TestUser, parts: FormPart[]) =>
      getCsrf(app).then((csrf) => {
        const { payload, headers } = multipartBody(parts);
        return app.inject({
          method: 'PATCH',
          url: `/api/products/${product.id}`,
          headers: { ...withCsrf(csrf, accessCookie(actor)), ...headers },
          payload,
        });
      });

    const group = await form(admin, [{ name: 'taxGroupId', value: '' }]);
    const exceptions = await form(admin, [{ name: 'taxExceptions', value: '[]' }]);
    const allowed = await form(cashier, [{ name: 'taxGroupId', value: '' }]);
    const name = await form(admin, [{ name: 'name', value: 'Renamed lamp' }]);

    expect([group.statusCode, group.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
    expect([exceptions.statusCode, exceptions.json().errorCode]).toEqual([
      403,
      'MONEY_MANAGER_REQUIRED',
    ]);
    expect(allowed.statusCode).not.toBe(403);
    expect(name.statusCode).toBe(200);
  });

  // the card keeps the money the buyer sees; what the shop pays the carriers and the lines of the
  // money journal are money of the shop
  it('gives an admin without the right the cards of an order and of a statement without what the parcels cost', async () => {
    const csrf = await getCsrf(app);
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3 });
    const orderId = await placeOrder(app, csrf, buyer, product, 'paid');
    const shipped = await send(cashier, 'POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL', cost: 4.5 }],
    });
    expect(shipped.statusCode).toBe(200);
    const [item] = await asAdmin((tx) => tx.orderItem.findMany({ where: { orderId } }));
    const made = await send(cashier, 'POST', '/api/returns', {
      orderId,
      items: [{ orderItemId: item!.id, quantity: 1 }],
      basis: 'withdrawal',
      reason: 'other',
    });
    expect(made.statusCode).toBe(201);
    const parcel = await send(cashier, 'POST', `/api/returns/${made.json().id}/shipments`, {
      direction: 'to_shop',
      carrier: 'DHL',
      cost: 3.5,
      shippedAt: new Date().toISOString(),
    });
    expect(parcel.statusCode).toBe(201);

    const order = async (actor: TestUser) => (await get(`/api/orders/${orderId}`, actor)).json();
    const statement = async (actor: TestUser) =>
      (await get(`/api/returns/${made.json().id}`, actor)).json();
    const [orderOfAdmin, orderOfCashier] = [await order(admin), await order(cashier)];
    const [statementOfAdmin, statementOfCashier] = [
      await statement(admin),
      await statement(cashier),
    ];

    expect(orderOfAdmin.shipments).toEqual([expect.objectContaining({ cost: null })]);
    expect(orderOfAdmin.money).toEqual([]);
    expect(orderOfAdmin.total).toBe(orderOfCashier.total);
    expect(orderOfCashier.shipments).toEqual([expect.objectContaining({ cost: 4.5 })]);
    expect(orderOfCashier.money.length).toBeGreaterThan(0);
    expect(statementOfAdmin.parcels).toEqual([expect.objectContaining({ cost: null })]);
    expect(statementOfAdmin.money).toEqual([]);
    expect(statementOfCashier.parcels).toEqual([expect.objectContaining({ cost: 3.5 })]);
  });

  it('refuses the cost of a parcel of a send by hand to an admin without the right', async () => {
    const csrf = await getCsrf(app);
    const buyer = await createUser();
    const paidOrder = async () => {
      const product = await createProduct({ price: 10, stock: 3 });
      return placeOrder(app, csrf, buyer, product, 'paid');
    };
    const [first, second, third] = [await paidOrder(), await paidOrder(), await paidOrder()];

    const one = await send(admin, 'POST', `/api/orders/${first}/shipments`, {
      shipments: [{ carrier: 'DHL', cost: 4.5 }],
    });
    const many = await send(admin, 'POST', `/api/orders/${second}/shipments`, {
      shipments: [{ carrier: 'UPS' }, { carrier: 'DHL', cost: 4.5 }],
    });
    // a cost of nothing writes no line: any admin's
    const none = await send(admin, 'POST', `/api/orders/${third}/shipments`, {
      shipments: [{ carrier: 'DHL', cost: 0 }],
    });
    const allowed = await send(cashier, 'POST', `/api/orders/${first}/shipments`, {
      shipments: [{ carrier: 'DHL', cost: 4.5 }],
    });

    expect([one.statusCode, one.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
    expect([many.statusCode, many.json().errorCode]).toEqual([403, 'MONEY_MANAGER_REQUIRED']);
    expect(none.statusCode).toBe(200);
    expect(allowed.statusCode).toBe(200);
  });
});

// the fourth check: the sums of the journals an admin without the right reads empty are the money
// of the shop by the line they are in - a refund made by hand in the journal of the system, the
// parts of a decision on money in the admin log - and never the discount of a sale, a price a
// buyer sees
describe('the journals of an admin without the right of the money', () => {
  it('give a refund made by hand without its sum in the journal of the system', async () => {
    const refundId = `re_hand_${Date.now()}`;
    await testTx(async (tx) => {
      await setAdminContext(tx);
      await asAutomation('payment.webhook', () =>
        writeSystemLog(tx, {
          entityType: 'payment',
          entityId: null,
          action: 'PAYMENT_CHANGE',
          event: 'payment.hand_refund',
          changes: [
            { field: 'refundId', old: null, new: refundId },
            { field: 'amount', old: null, new: 12.5 },
          ],
        }),
      );
    });
    const lineOf = async (actor: TestUser) =>
      (await get('/api/admin/system-log?events=payment.hand_refund&limit=100', actor))
        .json()
        .items.find((item: { meta: unknown }) => JSON.stringify(item.meta).includes(refundId));

    expect((await lineOf(admin)).meta).toEqual(
      expect.arrayContaining([{ field: 'amount', old: null, new: null }]),
    );
    expect((await lineOf(root)).meta).toEqual(
      expect.arrayContaining([{ field: 'amount', old: null, new: 12.5 }]),
    );
  });

  it('give a decision on money without its parts, and a sale with its discount, in the admin log', async () => {
    const orderId = 900_000 + Math.floor(Math.random() * 90_000);
    await testTx(async (tx) => {
      await setUserContext(tx, { userId: cashier.id, role: 'ADMIN' });
      await writeAdminAuditLog(tx, {
        actorId: cashier.id as never,
        actorRole: 'ADMIN',
        entityType: 'order',
        entityId: orderId,
        action: 'OTHER',
        event: 'payment.money_decision',
        changes: [
          { field: 'delivery', old: null, new: 4 },
          { field: 'rest', old: null, new: 6 },
        ],
      });
    });
    const product = await createProduct({ price: 10, stock: 3 });
    const csrf = await getCsrf(app);
    const sale = await app.inject({
      method: 'PATCH',
      url: `/api/products/${product.id}/sale`,
      headers: withCsrf(csrf, accessCookie(cashier)),
      payload: { sale: { amount: 2, endsAt: new Date(Date.now() + 86_400_000).toISOString() } },
    });
    expect(sale.statusCode).toBe(200);

    const decision = (
      await get(`/api/admin/audit-log?entityType=order&entityId=${orderId}`, admin)
    ).json().items[0];
    const saleLine = (await get(`/api/admin/audit-log?actorId=${cashier.id}&limit=100`, admin))
      .json()
      .items.find((item: { changes: unknown }) =>
        JSON.stringify(item.changes).includes('discount'),
      );

    expect(decision.changes).toEqual([
      { field: 'delivery', old: null, new: null },
      { field: 'rest', old: null, new: null },
    ]);
    expect(saleLine.changes).toEqual(
      expect.arrayContaining([{ field: 'discount', old: null, new: { amount: 2 } }]),
    );
  });
});

// The table of the right of the money, read from the swagger document by the marks of its fields
// (x-money, tests/helpers/moneyFields.ts) and not written by hand: every write of money of the
// shop is refused to an admin without the right and taken from one with it, every answer with
// money of the shop gives it null to an admin without the right and its value to root and to an
// admin with the right
describe('the right of the money by the marks of the swagger document', () => {
  let doc: MoneyDocument;

  beforeAll(() => {
    doc = app.swagger() as unknown as MoneyDocument;
  });

  const send = (actor: TestUser, method: string, url: string, payload: unknown) =>
    getCsrf(app).then((csrf) =>
      app.inject({
        method: method as 'POST',
        url,
        headers: withCsrf(csrf, accessCookie(actor)),
        payload: payload as object,
      }),
    );

  // what a write needs besides its field of money to change nothing of the other tests: a dry run,
  // a scope of a product no test has
  const WRITE_EXTRAS: Record<string, Record<string, unknown>> = {
    'PATCH /api/products/': { dryRun: true },
    'PATCH /api/products/tax': {},
  };

  // a body the schema of a route takes in one shape of several, given by hand
  const WRITE_BODIES: Record<string, object> = {
    'POST /api/products/sales sale.amount': {
      categoryId: FAKE_ID,
      sale: { amount: 1, endsAt: new Date(Date.now() + 86_400_000).toISOString() },
    },
  };

  it('refuses every write of money of the shop to an admin without the right, and takes it from one with it', async () => {
    const wrong: string[] = [];
    const fields = moneyFieldsOf(doc).filter(
      (field) => field.kind === 'shop' && field.where === 'request' && !field.form,
    );
    const operations = operationsOf(doc);
    expect(fields.length).toBeGreaterThan(20);

    for (const field of fields) {
      const { operation } = operations.find((one) => one.name === field.operation)!;
      if (!reachesAdmin(operation)) continue;
      const schema = operation.requestBody?.content?.['application/json']?.schema;
      const body = WRITE_BODIES[`${field.operation} ${field.path}`] ?? {
        ...(sampleOf(doc, schema, field.path.split('.')) as object),
        ...(WRITE_EXTRAS[field.operation] ?? {}),
      };
      if (field.operation === 'PATCH /api/products/') {
        (body as { scope: object }).scope = {
          ...(body as { scope: object }).scope,
          productIds: [FAKE_ID],
        };
      }
      const url = field.url.replace(/\{[^}]+\}/g, String(FAKE_ID)).replace(/\/$/, '');
      const refused = await send(admin, field.method, url, body);
      const taken = await send(cashier, field.method, url, body);
      const ofRoot = await send(root, field.method, url, body);

      if (refused.statusCode !== 403 || refused.json().errorCode !== 'MONEY_MANAGER_REQUIRED') {
        wrong.push(
          `${field.operation} ${field.path}: ${refused.statusCode} ${refused.body.slice(0, 160)}`,
        );
      }
      if (taken.statusCode === 403 || ofRoot.statusCode === 403) {
        wrong.push(
          `${field.operation} ${field.path}: with the right ${taken.statusCode}, root ${ofRoot.statusCode}`,
        );
      }
    }

    expect(wrong).toEqual([]);
  });

  // the leaf values at a path of a field (items[].cost) of an answer: none where a list is empty or
  // an object left out
  const valuesAt = (node: unknown, path: string[]): unknown[] => {
    if (path.length === 0) return [node];
    if (node === null || node === undefined) return [];
    const [head, ...rest] = path;
    const key = head!.replace('[]', '');
    const next =
      key === '*' ? Object.values(node as object) : [(node as Record<string, unknown>)[key]];
    return next.flatMap((value) =>
      head!.endsWith('[]')
        ? Array.isArray(value)
          ? value.flatMap((item) => valuesAt(item, rest))
          : []
        : valuesAt(value, rest),
    );
  };

  // the answers that need a row of a kind no data here makes, and the test that holds them
  const READS_ELSEWHERE: Record<string, string> = {
    'GET /api/payments/disputes/{disputeId}': 'tests/integration/api/payments/disputes.test.ts',
  };

  it('gives every answer with money of the shop null to an admin without the right, its value to one with it and to root', async () => {
    // the data the answers read: a paid order sent with a cost, a statement of it with a parcel
    // paid by the shop, a product with a batch
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3, name: `Money table ${Date.now()}` });
    const orderId = await placeOrder(app, await getCsrf(app), buyer, product, 'paid');
    const shipped = await send(cashier, 'POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL', cost: 4.5 }],
    });
    expect(shipped.statusCode).toBe(200);
    const [item] = await asAdmin((tx) => tx.orderItem.findMany({ where: { orderId } }));
    const made = await send(cashier, 'POST', '/api/returns', {
      orderId,
      items: [{ orderItemId: item!.id, quantity: 1 }],
      basis: 'withdrawal',
      reason: 'other',
    });
    expect(made.statusCode).toBe(201);
    const returnId = made.json().id as number;
    const parcel = await send(cashier, 'POST', `/api/returns/${returnId}/shipments`, {
      direction: 'to_shop',
      carrier: 'DHL',
      cost: 3.5,
      shippedAt: new Date().toISOString(),
    });
    expect(parcel.statusCode).toBe(201);
    const ids: Record<string, number> = {
      userId: buyer.id,
      orderId,
      returnId,
      productId: product.id,
      variantId: product.variantId,
    };
    const { name } = await asAdmin((tx) =>
      tx.product.findUniqueOrThrow({ where: { id: product.id }, select: { name: true } }),
    );
    const QUERIES: Record<string, string> = {
      'GET /api/users/{userId}': 'include=orders',
      'GET /api/products/': `search=${encodeURIComponent(name)}`,
      'GET /api/orders/': `userId=${buyer.id}`,
      'GET /api/returns/': `orderId=${orderId}`,
      'GET /api/admin/stats': period,
      'GET /api/admin/stock/batches': `productId=${product.id}`,
      'GET /api/admin/stock/movements': `productId=${product.id}&${period}`,
    };

    const wrong: string[] = [];
    const fields = moneyFieldsOf(doc).filter((field) => field.where === 'response');
    const reads = operationsOf(doc).filter(
      ({ name, method, operation }) =>
        method === 'GET' &&
        reachesAdmin(operation) &&
        operation['x-money-guard'] !== 'all' &&
        fields.some((field) => field.operation === name && isShopMoneyIn(field, operation)),
    );
    expect(reads.length).toBeGreaterThan(5);

    for (const { name: operationName, url, operation } of reads) {
      if (READS_ELSEWHERE[operationName]) continue;
      const params = [...url.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
      if (params.some((param) => ids[param] === undefined)) {
        wrong.push(`${operationName}: no data for ${params.join(', ')}`);
        continue;
      }
      const path = url.replace(/\{([^}]+)\}/g, (_, param: string) => String(ids[param]));
      const query = QUERIES[operationName];
      const full = query ? `${path}?${query}` : path;
      const [plain, withRight, ofRoot] = [
        await get(full, admin),
        await get(full, cashier),
        await get(full, root),
      ];
      const own = fields.filter(
        (field) => field.operation === operationName && isShopMoneyIn(field, operation),
      );
      const seen = (res: typeof plain, field: (typeof own)[number]) =>
        valuesAt(res.json(), field.path.split('.')).filter((value) => value !== null);

      if ([plain, withRight, ofRoot].some((res) => res.statusCode !== 200)) {
        wrong.push(
          `${operationName}: ${plain.statusCode} ${withRight.statusCode} ${ofRoot.statusCode}`,
        );
        continue;
      }
      for (const field of own) {
        if (seen(plain, field).length > 0) wrong.push(`${operationName} ${field.path}: shown`);
        if (seen(ofRoot, field).length > 0 && seen(withRight, field).length === 0) {
          wrong.push(`${operationName} ${field.path}: hidden from an admin with the right`);
        }
      }
      if (!own.some((field) => seen(ofRoot, field).length > 0)) {
        wrong.push(`${operationName}: root sees none of its money, the data does not reach it`);
      }
    }

    expect(wrong).toEqual([]);
  });
});

// a write that answers with the card of an order gives it the way the card gives it: without what
// the shop pays the carriers and the lines of the money journal to an admin without the right of
// the money (fable-recheck4, the full pass of the right of the money)
describe('the card of an order in the answer of a write', () => {
  it('is without the money of the shop for an admin without the right', async () => {
    const send = (actor: TestUser, method: 'POST' | 'PATCH', url: string, payload: object) =>
      getCsrf(app).then((csrf) =>
        app.inject({ method, url, headers: withCsrf(csrf, accessCookie(actor)), payload }),
      );
    const buyer = await createUser();
    const product = await createProduct({ price: 10, stock: 3 });
    const orderId = await placeOrder(app, await getCsrf(app), buyer, product, 'paid');
    const shipped = await send(cashier, 'POST', `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'DHL', cost: 4.5 }],
    });
    expect(shipped.statusCode).toBe(200);
    const shipmentId = shipped.json().shipments[0].id as number;

    const changed = await send(admin, 'PATCH', `/api/orders/${orderId}/shipments/${shipmentId}`, {
      trackingNumber: 'TRACK-1',
    });
    const ofCashier = await send(
      cashier,
      'PATCH',
      `/api/orders/${orderId}/shipments/${shipmentId}`,
      {
        trackingNumber: 'TRACK-2',
      },
    );

    expect(changed.statusCode).toBe(200);
    expect(changed.json().shipments).toEqual([expect.objectContaining({ cost: null })]);
    expect(changed.json().money).toEqual([]);
    expect(ofCashier.json().shipments).toEqual([expect.objectContaining({ cost: 4.5 })]);
    expect(ofCashier.json().money.length).toBeGreaterThan(0);
  });
});
