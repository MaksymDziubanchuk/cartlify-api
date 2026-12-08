import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { giveMoneyRight } from '../../../helpers/moneyManager.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { closeChatSockets, openChatSocket } from '../../../helpers/chatSocket.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createChatThread,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { placeOrder } from '../../../helpers/orders.js';

// The access log: every route an admin or root reads that shows the data of a person writes who saw
// whom and where. A card is one line a day for the admin and the person, what was seen added to it
// once; a list is one line a day for the admin, the list and its filter, the people of its pages
// added. Root reads it (GET /api/root/access-log) and finds a person in their cards and in the
// lists that showed them; an admin does not

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await createUser({ role: 'ROOT' });
  userIds.push(root.id);
});

afterAll(async () => {
  try {
    closeChatSockets();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

const read = (who: TestUser, url: string) =>
  app.inject({ method: 'GET', url, headers: { cookie: accessCookie(who) } });

const accessOf = async (query: string) => {
  const res = await read(root, `/api/root/access-log?${query}`);
  expect(res.statusCode).toBe(200);
  return res.json().items as {
    kind: string;
    actor: { id: number };
    person: { id: number } | null;
    items: { place: string; id: number | null }[];
    place: string | null;
    search: string | null;
    personIds: number[];
  }[];
};

describe('the access log', () => {
  it('keeps one card a day for an admin and a person, each thing seen once', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    const buyer = await newUser();
    const product = await createProduct({ price: 9, stock: 2 });
    const orderId = await placeOrder(app, csrf, buyer, product, 'waiting', 1);

    await read(admin, `/api/users/${buyer.id}?include=orders`);
    await read(admin, `/api/orders/${orderId}`);
    await read(admin, `/api/orders/${orderId}`);

    const lines = await accessOf(`personId=${buyer.id}&actorId=${admin.id}`);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'card', person: { id: buyer.id } });
    expect(lines[0]!.items.map((one) => [one.place, one.id])).toEqual([
      ['profile', null],
      ['profile.orders', null],
      ['order', orderId],
    ]);
  });

  // the answer of the mark is the chat, its last message too
  it('keeps a chat an admin marked as read without opening it', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    const buyer = await newUser();
    const chat = await createChatThread(buyer.id);

    const [shown] = await asAdmin((tx) =>
      tx.chatMessage.findMany({ where: { threadId: chat.id }, orderBy: { id: 'desc' }, take: 1 }),
    );
    const res = await app.inject({
      method: 'POST',
      url: `/api/chat/admin/threads/${chat.id}/read`,
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { upToMessageId: shown!.id },
    });
    expect(res.statusCode).toBe(200);

    const lines = await accessOf(`personId=${buyer.id}&actorId=${admin.id}`);
    expect(lines).toEqual([
      expect.objectContaining({ kind: 'card', person: expect.objectContaining({ id: buyer.id }) }),
    ]);
    expect(lines[0]!.items.map((one) => one.place)).toEqual(['chat']);
  });

  it('keeps a list with its filter and the text searched, and finds the person in it', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    const buyer = await newUser();

    const res = await read(admin, `/api/users?email=${encodeURIComponent(buyer.email)}`);
    expect(res.statusCode).toBe(200);

    const lines = await accessOf(`personId=${buyer.id}&actorId=${admin.id}`);
    expect(lines).toEqual([
      expect.objectContaining({
        kind: 'list',
        place: 'users',
        search: `email=${buyer.email}`,
        personIds: [buyer.id],
      }),
    ]);
  });

  // each place the staff see a buyer in names the buyer, whatever the shape of its answer: the
  // lists of the orders, of the statements, of the refunds and of the chats, the cards of a
  // statement and of a chat
  it('finds the buyer in the lists and the cards of the orders, the returns, the money and the chats', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    // the list of the refunds is of the finances: an admin with the right of the money reads it
    await giveMoneyRight(root.id, admin.id);
    const buyer = await newUser();
    const product = await createProduct({ price: 9, stock: 2 });
    const orderId = await placeOrder(app, csrf, buyer, product, 'shipped', 1);
    const withdrawn = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/withdrawal`,
      headers: withCsrf(csrf, accessCookie(buyer)),
      payload: {},
    });
    expect(withdrawn.statusCode).toBe(201);
    const returnId = withdrawn.json().withdrawals[0].id as number;
    const chat = await createChatThread(buyer.id);

    const seen = [
      `/api/orders?userId=${buyer.id}`,
      `/api/returns?orderId=${orderId}`,
      `/api/returns/${returnId}`,
      `/api/payments/refunds?orderId=${orderId}`,
      `/api/chat/admin/threads?queue=waiting&limit=100`,
      `/api/chat/admin/threads/${chat.id}`,
    ];
    for (const url of seen) expect([url, (await read(admin, url)).statusCode]).toEqual([url, 200]);

    const lines = await accessOf(`personId=${buyer.id}&actorId=${admin.id}`);
    const lists = lines.filter((line) => line.kind === 'list').map((line) => line.place);
    expect(lists.sort()).toEqual(['chats', 'orders', 'returns']);
    const card = lines.find((line) => line.kind === 'card')!;
    expect(card.items.map((one) => one.place).sort()).toEqual(['chat', 'return']);
  });

  // the socket shows the chat as the route of the chat does: the admin reads what the buyer writes
  it('keeps the card of a chat an admin joins on the socket, once a day', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    const buyer = await newUser();
    const chat = await createChatThread(buyer.id);

    for (let joins = 0; joins < 2; joins += 1) {
      const socket = await openChatSocket(app, { cookie: accessCookie(admin) });
      await socket.join(chat.id);
    }

    const lines = await accessOf(`personId=${buyer.id}&actorId=${admin.id}`);
    expect(lines).toEqual([
      expect.objectContaining({ kind: 'card', person: expect.objectContaining({ id: buyer.id }) }),
    ]);
    expect(lines[0]!.items.map((one) => [one.place, one.id])).toEqual([['chat', null]]);
  });

  it('writes nothing of the own data of an admin, nor of a user reading a profile', async () => {
    const admin = await newUser({ role: 'ADMIN' });
    const user = await newUser();
    const other = await newUser();

    await read(admin, `/api/users/${admin.id}`);
    await read(user, `/api/users/${other.id}`);

    expect(await accessOf(`actorId=${admin.id}`)).toEqual([]);
    expect(await accessOf(`actorId=${user.id}`)).toEqual([]);
  });

  it('is for root only', async () => {
    const admin = await newUser({ role: 'ADMIN' });

    const res = await read(admin, '/api/root/access-log');

    expect(res.statusCode).toBe(403);
  });
});
