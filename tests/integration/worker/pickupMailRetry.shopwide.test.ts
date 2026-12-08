import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { sendOrderNoticeEmail } from '@routes/api/orders/services/helpers/sendOrderNoticeEmail.helper.js';
import { retryMoneyMails } from '@routes/api/payments/services/helpers/moneyMailRetries.helper.js';

import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';
import { acceptMailTo, refuseMailTo, watchMail } from '../../helpers/mail.js';
import { deliverOrder, deliveryBody, placeOrder, shipOrder } from '../../helpers/orders.js';

// The notice that a pickup is ready, tried again by the worker of the money (item 10 of the last
// round of the logic): only while the pickup waits for its buyer (shipped, ready, a unit no
// statement holds); a pickup collected meanwhile gets no such mail, and the queue forgets it.
// Shopwide: the queue of the mails tried again is the shop's

let app: FastifyInstance;
let csrf: Csrf;
let buyer: TestUser;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  buyer = await createUser({ name: 'Anna' });
});

afterAll(async () => {
  try {
    await closeSessions([buyer.id]);
  } finally {
    await stopApp();
  }
});

const { address: _address, ...person } = deliveryBody;

// a paid pickup made ready at the shop by its step
async function readyPickup() {
  const product = await createProduct({ price: 10, stock: 5 });
  const orderId = await placeOrder(app, csrf, buyer, product, 'paid', 1, {
    ...person,
    method: 'pickup',
  });
  await shipOrder(orderId);
  return orderId;
}

const log = { error: () => undefined, warn: () => undefined, info: () => undefined };
const later = (minutes: number) => Date.now() + minutes * 60_000;

describe('the notice of a pickup ready, tried again', () => {
  it('goes again while the pickup waits, and not once it was collected', async () => {
    const waiting = await readyPickup();
    const collected = await readyPickup();
    refuseMailTo(buyer.email);
    await sendOrderNoticeEmail(waiting, 'pickup_ready', log);
    await sendOrderNoticeEmail(collected, 'pickup_ready', log);
    acceptMailTo(buyer.email);
    await deliverOrder(collected);
    const mails = watchMail();

    await retryMoneyMails(log, 20, later(2));
    await retryMoneyMails(log, 20, later(600));

    const went = mails.filter((mail) => mail.accepted && mail.to.includes(buyer.email));
    expect(went.map((mail) => mail.subject)).toEqual([expect.stringContaining(`#${waiting}`)]);
  });
});
