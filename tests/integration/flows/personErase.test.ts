import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  removeProducts,
  type TestProduct,
  type TestUser,
} from '../../helpers/factories.js';
import { placePaidOrderOf } from '../../helpers/payments.js';
import { journeyOf } from '../../helpers/returnJourney.js';

// A person whose account is gone asks the shop to erase what it keeps of them (docs/returns.md,
// "What stays where, and for how long"): the shop cancelled a paid order of theirs and gave the
// money back, the person deleted the account, then wrote to the shop. Root finds the statement by
// the email the person names, erases the data and sees the statement without the person; the money
// of the statement stays. The order is paid as the setup of the test

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
const userIds: number[] = [];
const products: TestProduct[] = [];
const j = journeyOf(
  () => app,
  () => csrf,
);

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
  userIds.push(admin.id, root.id);
});

afterAll(async () => {
  try {
    await removeProducts(products);
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

type StatementCard = {
  id: number;
  closedAt: string | null;
  contact: { name: string; email: string };
  money: unknown[];
};

describe('the erasure of a person without an account', () => {
  it('takes the person out of the statement the shop made, the money stays', async () => {
    const buyer = await createUser({ name: 'Anna Koval' });
    userIds.push(buyer.id);
    const product = await createProduct({ price: 10, stock: 5 });
    products.push(product);
    const { orderId } = await placePaidOrderOf(app, csrf, buyer, [{ item: product, quantity: 1 }]);

    // the shop cannot send the order: the cancel gives the money back and closes the statement
    const order = (await j.get(admin, `/api/orders/${orderId}`)).json() as {
      items: Array<{ id: number; quantity: number }>;
    };
    const made = await j.post(admin, '/api/returns', {
      orderId,
      items: order.items.map((item) => ({ orderItemId: item.id, quantity: item.quantity })),
      basis: 'other',
      reason: 'shop_cancel',
    });
    expect(made.statusCode).toBe(201);

    // the buyer deletes the account
    const deleted = await j.del(buyer, '/api/users/me', { password: buyer.password });
    expect(deleted.statusCode).toBe(204);

    // the person writes to the shop with their email: root finds their statements by it
    const found = await j.get(root, `/api/returns?q=${encodeURIComponent(buyer.email)}`);
    expect(found.statusCode).toBe(200);
    const [statement] = found.json().items as Array<{ id: number }>;
    expect(statement).toBeDefined();
    const before = (await j.get(root, `/api/returns/${statement!.id}`)).json() as StatementCard;
    expect(before.closedAt).not.toBeNull();
    expect(before.contact.email).toBe(buyer.email);

    const erased = await j.post(root, '/api/root/person-erasure', { email: buyer.email });
    expect(erased.statusCode).toBe(200);
    expect(erased.json()).toMatchObject({ returns: 1, openReturns: 0 });

    // the statement is there with its money, without the person
    const after = (await j.get(root, `/api/returns/${statement!.id}`)).json() as StatementCard;
    expect(after.contact).toEqual({
      name: 'Recipient Customer',
      email: `return+${statement!.id}@example.com`,
    });
    expect(after.money).toEqual(before.money);
    const again = await j.get(root, `/api/returns?q=${encodeURIComponent(buyer.email)}`);
    expect(again.json().items).toEqual([]);
  });
});
