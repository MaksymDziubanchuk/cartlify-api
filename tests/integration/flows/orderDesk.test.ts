import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';
import { watchMail } from '../../helpers/mail.js';
import { deliveryBody, placeOrder } from '../../helpers/orders.js';
import { journeyOf, mailTo, mailsTo } from '../../helpers/returnJourney.js';

// The desk of the orders, each step with what its actor sees: an admin finds the paid orders of a
// buyer, puts the address right after a call of the buyer, records the send of each with its number
// (the order follows its parcel), puts a wrong number right, takes back a parcel marked delivered by
// mistake, then marks both delivered; the buyer reads every step in the mails and the order. Two
// admins with the same order open: the one whose page is old is told the parcel moved on and finds
// the step of the other. The rules of each step are the tests of api/orders.
let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let otherAdmin: TestUser;
let buyer: TestUser;
const j = journeyOf(
  () => app,
  () => csrf,
);

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  otherAdmin = await createUser({ role: 'ADMIN' });
  buyer = await createUser({ name: 'Desk Buyer' });
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, otherAdmin.id, buyer.id]);
  } finally {
    await stopApp();
  }
});

type Order = {
  id: number;
  status: string;
  shipments: { id: number; trackingNumber: string; state: string }[];
};

describe('the desk of the orders', () => {
  it('finds, puts right, sends and delivers the orders of a buyer', async () => {
    const product = await createProduct({ price: 15, stock: 5 });
    const placed = [
      await placeOrder(app, csrf, buyer, product, 'paid'),
      await placeOrder(app, csrf, buyer, product, 'paid'),
    ].sort((a, b) => a - b);
    const mails = watchMail();

    // the admin finds the paid orders of the buyer by the email
    const found = await j.get(
      admin,
      `/api/orders?q=${encodeURIComponent(buyer.email)}&status=paid`,
    );
    expect(found.statusCode).toBe(200);
    const [first, second] = (found.json().items as Order[])
      .map(({ id }) => id)
      .sort((a, b) => a - b);
    expect([first, second]).toEqual(placed);

    // the buyer calls: the first order goes to another street
    const moved = await j.patch(admin, `/api/orders/${first}/delivery`, {
      ...deliveryBody,
      address: { ...deliveryBody.address, street: 'New street', house: '7' },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().delivery.address).toMatchObject({ street: 'New street', house: '7' });

    // each goes with its number; the order follows its parcel, the buyer gets a mail of each
    for (const [orderId, number] of [
      [first, '20450000000001'],
      [second, '20450000000009'],
    ] as const) {
      const sent = await j.post(admin, `/api/orders/${orderId}/shipments`, {
        shipments: [{ carrier: 'Nova Poshta', trackingNumber: number }],
      });
      expect(sent.statusCode).toBe(200);
      expect(sent.json().status).toBe('shipped');
    }
    expect(mailTo(mails, buyer.email, `Order #${first} is shipped`).text).toContain(
      '20450000000001',
    );
    expect(mailTo(mails, buyer.email, `Order #${second} is shipped`).text).toContain(
      '20450000000009',
    );

    // the second number was wrong: the admin puts it right on the order
    const secondOrder = (await j.get(admin, `/api/orders/${second}`)).json() as Order;
    const fixed = await j.patch(
      admin,
      `/api/orders/${second}/shipments/${secondOrder.shipments[0]!.id}`,
      {
        trackingNumber: '20450000000002',
      },
    );
    expect(fixed.statusCode).toBe(200);
    expect(
      (await j.get(buyer, `/api/orders/${second}`)).json().delivery.shipments[0],
    ).toMatchObject({
      trackingNumber: '20450000000002',
    });

    // the first parcel was marked delivered by mistake: the admin takes it back, the order is
    // shipped again, and marks it once it really is
    const firstOrder = (await j.get(admin, `/api/orders/${first}`)).json() as Order;
    const parcel = firstOrder.shipments[0]!;
    const early = await j.post(admin, `/api/orders/${first}/shipments/${parcel.id}/state`, {
      from: parcel.state,
      state: 'delivered',
    });
    expect(early.json().status).toBe('delivered');
    const back = await j.post(admin, `/api/orders/${first}/shipments/${parcel.id}/state`, {
      from: early.json().shipments[0].state,
      state: 'sent',
    });
    expect(back.json().status).toBe('shipped');
    expect(
      mailTo(mails, buyer.email, `Order #${first}: please ignore our last mail`),
    ).toBeDefined();

    // both delivered, each parcel from the card; the buyer sees the period of withdrawal open
    for (const orderId of [first, second]) {
      const card = (await j.get(admin, `/api/orders/${orderId}`)).json() as Order;
      const delivered = await j.post(
        admin,
        `/api/orders/${orderId}/shipments/${card.shipments[0]!.id}/state`,
        { from: card.shipments[0]!.state, state: 'delivered' },
      );
      expect(delivered.json().status).toBe('delivered');
      const order = (await j.get(buyer, `/api/orders/${orderId}`)).json();
      expect(order).toMatchObject({ status: 'delivered', withdrawalOpen: true });
    }
    expect((await j.get(buyer, `/api/orders/${first}`)).json().delivery).toMatchObject({
      address: { street: 'New street' },
      shipments: [{ trackingNumber: '20450000000001', state: 'delivered' }],
    });
  });

  it('tells the admin whose page is old that the parcel moved on, and keeps the step of the other', async () => {
    const orderId = await placeOrder(
      app,
      csrf,
      buyer,
      await createProduct({ price: 15, stock: 5 }),
      'paid',
    );
    const sent = await j.post(admin, `/api/orders/${orderId}/shipments`, {
      shipments: [{ carrier: 'Nova Poshta', trackingNumber: '20450000000101' }],
    });
    expect(sent.statusCode).toBe(200);

    // both admins have the order open: both pages show its parcel on its way
    const first = (await j.get(admin, `/api/orders/${orderId}`)).json() as Order;
    const other = (await j.get(otherAdmin, `/api/orders/${orderId}`)).json() as Order;
    expect([first.shipments[0]!.state, other.shipments[0]!.state]).toEqual(['sent', 'sent']);
    const mails = watchMail();

    const delivered = await j.post(
      admin,
      `/api/orders/${orderId}/shipments/${first.shipments[0]!.id}/state`,
      { from: first.shipments[0]!.state, state: 'delivered' },
    );
    expect(delivered.statusCode).toBe(200);

    // the other admin presses the same button on the old page: told the state now, nothing changed
    const late = await j.post(
      otherAdmin,
      `/api/orders/${orderId}/shipments/${other.shipments[0]!.id}/state`,
      { from: other.shipments[0]!.state, state: 'delivered' },
    );
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({
      errorCode: 'PARCEL_STATE_CHANGED',
      details: { shipmentId: other.shipments[0]!.id, state: 'delivered' },
    });

    // the page reloads: delivered; the buyer got one mail of it
    const reloaded = (await j.get(otherAdmin, `/api/orders/${orderId}`)).json() as Order;
    expect(reloaded.status).toBe('delivered');
    expect(mailsTo(mails, buyer.email, `Order #${orderId} is delivered`)).toHaveLength(1);
  });
});
