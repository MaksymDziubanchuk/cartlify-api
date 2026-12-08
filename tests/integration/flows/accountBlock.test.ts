import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie, logIn, refreshWith, signIn } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  uniqueTag,
  type TestUser,
} from '../../helpers/factories.js';
import { watchMail } from '../../helpers/mail.js';
import { shippingData } from '../../helpers/orders.js';
import { placePaidOrder } from '../../helpers/payments.js';
import { closeOpenSessions } from '../../helpers/stripe.js';
import { withCaptcha } from '../../helpers/turnstile.js';

// decision 17 of the check of the logic, as its people go it: root blocks a buyer with a reason of
// the list and a note; the buyer is mailed why, every session ends, no login and no new order, no new
// registration with the address; what was open goes on to its end (the admin sends the paid order);
// root unblocks and the buyer logs in again

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
let admin: TestUser;
const users: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  admin = await createUser({ role: 'ADMIN' });
  users.push(root.id, admin.id);
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(users);
  } finally {
    await stopApp();
  }
});

const send = (
  method: 'PUT' | 'DELETE' | 'POST' | 'PATCH',
  url: string,
  actor: TestUser | null,
  payload?: unknown,
) =>
  app.inject({
    method,
    url,
    headers: withCsrf(csrf, actor ? accessCookie(actor) : ''),
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

describe('a blocked buyer', () => {
  it('is told why, cannot log in nor order nor register again, and the open order goes on until root unblocks', async () => {
    const buyer = await createUser({ password: `pass-${uniqueTag()}` });
    users.push(buyer.id);
    const session = await signIn(app, csrf, buyer);
    const product = await createProduct({ price: 10, stock: 5 });
    const { orderId } = await placePaidOrder(app, csrf, buyer, product);
    const mails = watchMail();

    // an admin may not block; root blocks with a reason of the list and a note
    expect(
      (
        await send('PUT', `/api/users/${buyer.id}/block`, admin, {
          reason: 'payment_fraud',
          note: 'Stolen cards.',
        })
      ).statusCode,
    ).toBe(403);
    const blocked = await send('PUT', `/api/users/${buyer.id}/block`, root, {
      reason: 'payment_fraud',
      note: 'Stolen cards.',
    });
    expect(blocked.statusCode).toBe(200);

    // the buyer is told why
    const told = mails.filter((mail) => mail.to.includes(buyer.email));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('Stolen cards.');

    // every session ended, no new login, no registration with the address
    expect((await refreshWith(app, csrf, session.refreshToken)).statusCode).not.toBe(204);
    const login = await logIn(app, csrf, { email: buyer.email, password: buyer.password });
    expect([login.statusCode, login.json().errorCode]).toEqual([403, 'ACCOUNT_BLOCKED']);
    const again = await send(
      'POST',
      '/api/auth/register',
      null,
      withCaptcha({ email: buyer.email, password: 'another-pass-1' }),
    );
    expect(again.statusCode).toBe(409);

    // an access token still alive for some minutes places no new order
    const order = await send('POST', '/api/orders/current/confirm', buyer, {
      orderId,
      ...shippingData,
      expectedItemsTotal: 0,
    });
    expect([order.statusCode, order.json().errorCode]).toEqual([403, 'ACCOUNT_BLOCKED']);

    // what was open goes on: the admin sends the paid order
    const sent = await send('POST', `/api/orders/${orderId}/shipments`, admin, {
      shipments: [{ carrier: 'DHL', trackingNumber: `BL-${uniqueTag()}` }],
    });
    expect(sent.statusCode).toBe(200);

    // the card of the account tells root it is blocked, and why
    const card = (
      await app.inject({
        method: 'GET',
        url: `/api/users/${buyer.id}`,
        headers: { cookie: accessCookie(root) },
      })
    ).json();
    expect(card).toMatchObject({ blockedAt: expect.any(String), blockReason: 'payment_fraud' });

    // root unblocks: the buyer logs in again
    expect((await send('DELETE', `/api/users/${buyer.id}/block`, root)).statusCode).toBe(200);
    expect(
      (await logIn(app, csrf, { email: buyer.email, password: buyer.password })).statusCode,
    ).toBe(200);
  });
});
