import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestProduct,
  type TestUser,
} from '../../../helpers/factories.js';
import { placeOrder } from '../../../helpers/orders.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { placePaidOrder } from '../../../helpers/payments.js';
import { closeOpenSessions } from '../../../helpers/stripe.js';

// POST /api/root/person-erasure: root erases, on the word of a person without an account (a guest,
// a person whose account is deleted), what the shop keeps of them before the terms of the privacy
// policy end, the way the cleanups of the terms do it (db/05, erase_person_data): the personal data
// of the closed statements found by the email of their contact or by their number, the chats of a
// guest with their favorites. A statement still open keeps its data; the lines of the money journal
// and the tax documents stay. The answer counts what went, the admin log names no email

let app: FastifyInstance;
let csrf: Csrf;
let root: TestUser;
let admin: TestUser;
const userIds: number[] = [];
const products: TestProduct[] = [];

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  root = await newUser({ role: 'ROOT' });
  admin = await newUser({ role: 'ADMIN' });
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

async function newUser(opts: Parameters<typeof createUser>[0] = {}) {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
}

async function newProduct() {
  const product = await createProduct({ price: 10, stock: 5 });
  products.push(product);
  return product;
}

const erase = (actor: TestUser | null, payload: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/api/root/person-erasure',
    headers: withCsrf(csrf, actor ? accessCookie(actor) : ''),
    payload,
  });

// root deletes the account the way the card of the account does
async function deleteAccount(user: TestUser) {
  const res = await app.inject({
    method: 'DELETE',
    url: `/api/users/${user.id}`,
    headers: withCsrf(csrf, accessCookie(root)),
    payload: { confirmOpenOrders: true },
  });
  if (res.statusCode >= 300) throw new Error(`the deletion answered ${res.statusCode}`);
}

// the statement of an admin for the whole of an order of the buyer: its contact is the account
async function statementOn(orderId: number, basis: 'other' | 'withdrawal', reason: string) {
  const items = await asAdmin((tx) =>
    tx.orderItem.findMany({ where: { orderId }, select: { id: true, quantity: true } }),
  );
  const made = await app.inject({
    method: 'POST',
    url: '/api/returns',
    headers: withCsrf(csrf, accessCookie(admin)),
    payload: {
      orderId,
      items: items.map((item) => ({ orderItemId: item.id, quantity: item.quantity })),
      basis,
      reason,
    },
  });
  if (made.statusCode !== 201) throw new Error(`the statement answered ${made.statusCode}`);
  return made.json().id as number;
}

// a buyer whose paid order the shop cannot send: the cancel gives the money back through the
// provider and closes the statement
async function closedStatementOf(buyer: TestUser) {
  const { orderId } = await placePaidOrder(app, csrf, buyer, await newProduct());
  const returnId = await statementOn(orderId, 'other', 'shop_cancel');
  if (!(await statementOf(returnId)).closedAt) throw new Error('the statement is not closed');
  return { orderId, returnId };
}

// a buyer who took a shipped order back: the statement waits for the goods
async function openStatementOf(buyer: TestUser) {
  const orderId = await placeOrder(app, csrf, buyer, await newProduct(), 'shipped');
  return statementOn(orderId, 'withdrawal', 'other');
}

const statementOf = (returnId: number) =>
  asAdmin((tx) =>
    tx.orderReturn.findUniqueOrThrow({
      where: { id: returnId },
      select: { contactName: true, contactEmail: true, description: true, closedAt: true },
    }),
  );

const moneyLinesOf = (returnId: number) =>
  asAdmin((tx) => tx.moneyLog.count({ where: { returnId } }));

const eraseLinesOf = () =>
  asAdmin((tx) =>
    tx.adminAuditLog.findMany({
      where: { actorId: root.id, event: 'person.erase' },
      orderBy: { id: 'desc' },
      select: { entityType: true, entityId: true, action: true, meta: true },
    }),
  );

// a guest opens the chat of the widget and keeps a favorite: their cookie, the chat
async function guestWithChat() {
  const cookie = `guestId=${randomUUID()}`;
  const opened = await app.inject({
    method: 'POST',
    url: '/api/chat/thread/current',
    headers: withCsrf(csrf, cookie),
  });
  if (opened.statusCode !== 200) throw new Error(`the chat answered ${opened.statusCode}`);
  const product = await newProduct();
  const liked = await app.inject({
    method: 'POST',
    url: `/api/favorites/${product.variantId}`,
    headers: withCsrf(csrf, cookie),
  });
  if (liked.statusCode >= 300) throw new Error(`the favorite answered ${liked.statusCode}`);
  return { cookie, chatId: opened.json().thread.id as string };
}

const chatsOf = (ids: string[]) =>
  asAdmin((tx) => tx.chatThread.count({ where: { id: { in: ids } } }));

describe('who erases', () => {
  it.each(['USER', 'ADMIN'] as const)('refuses a %s', async (role) => {
    const res = await erase(await newUser({ role }), { email: 'someone@example.com' });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });

  it('refuses a guest', async () => {
    const res = await erase(null, { email: 'someone@example.com' });

    expect(res.statusCode).toBe(403);
  });
});

describe('the key', () => {
  it.each([
    [{}],
    [{ email: 'someone@example.com', returnId: 1 }],
    [{ returnId: 1, chatId: randomUUID() }],
  ])('is exactly one of the email, the statement and the chat: %j', async (payload) => {
    const res = await erase(root, payload);

    expect(res.statusCode).toBe(400);
  });

  it('names nothing: a statement or a chat that is not there', async () => {
    const noStatement = await erase(root, { returnId: 2_000_000_000 });
    const noChat = await erase(root, { chatId: randomUUID() });

    expect(noStatement.statusCode).toBe(404);
    expect(noStatement.json()).toMatchObject({ errorCode: 'RETURN_NOT_FOUND' });
    expect(noChat.statusCode).toBe(404);
    expect(noChat.json()).toMatchObject({ errorCode: 'CHAT_NOT_FOUND' });
  });

  it('is no data of a person with an account: the account is deleted instead', async () => {
    const buyer = await newUser();
    const { returnId } = await closedStatementOf(buyer);

    const byEmail = await erase(root, { email: buyer.email.toUpperCase() });
    const byStatement = await erase(root, { returnId });

    expect(byEmail.statusCode).toBe(409);
    expect(byEmail.json()).toMatchObject({ errorCode: 'PERSON_HAS_ACCOUNT' });
    expect(byStatement.statusCode).toBe(409);
    expect(byStatement.json()).toMatchObject({ errorCode: 'PERSON_HAS_ACCOUNT' });
    expect((await statementOf(returnId)).contactEmail).toBe(buyer.email);
  });
});

describe('the erasure', () => {
  it('makes the closed statements of the email anonymous, keeps an open one and the money journal, and writes the admin log without the email', async () => {
    const buyer = await newUser({ name: 'Anna Koval' });
    const closed = await closedStatementOf(buyer);
    const open = await openStatementOf(buyer);
    const linesBefore = await moneyLinesOf(closed.returnId);
    await deleteAccount(buyer);

    const res = await erase(root, { email: buyer.email.toUpperCase() });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      returns: 1,
      openReturns: 1,
      chats: 0,
      favorites: 0,
      openChats: 0,
    });
    expect(await statementOf(closed.returnId)).toMatchObject({
      contactName: 'Recipient Customer',
      contactEmail: `return+${closed.returnId}@example.com`,
      description: null,
    });
    // the statement still worked keeps where its mails go
    expect((await statementOf(open)).contactEmail).toBe(buyer.email);
    // the law keeps the money
    expect(await moneyLinesOf(closed.returnId)).toBe(linesBefore);

    const [line] = await eraseLinesOf();
    expect(line).toMatchObject({ entityType: 'other', entityId: null, action: 'OTHER' });
    expect(JSON.stringify(line!.meta)).not.toContain(buyer.email);
    expect(line!.meta).toEqual(
      expect.arrayContaining([
        { field: 'key', old: null, new: 'email' },
        { field: 'returns', old: null, new: 1 },
        { field: 'openReturns', old: null, new: 1 },
      ]),
    );

    // a second word of the person erases nothing more
    const again = await erase(root, { email: buyer.email });
    expect(again.json()).toEqual({
      returns: 0,
      openReturns: 1,
      chats: 0,
      favorites: 0,
      openChats: 0,
    });
  });

  it('erases the one statement named', async () => {
    const buyer = await newUser();
    const first = await closedStatementOf(buyer);
    const second = await closedStatementOf(buyer);
    await deleteAccount(buyer);

    const res = await erase(root, { returnId: first.returnId });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      returns: 1,
      openReturns: 0,
      chats: 0,
      favorites: 0,
      openChats: 0,
    });
    expect((await statementOf(first.returnId)).contactEmail).toBe(
      `return+${first.returnId}@example.com`,
    );
    expect((await statementOf(second.returnId)).contactEmail).toBe(buyer.email);
  });

  it('removes every chat and favorite of the guest of the chat named', async () => {
    const guest = await guestWithChat();
    // the same guest ends the chat with the bot and opens another one later
    await asAdmin((tx) =>
      tx.chatThread.update({
        where: { id: guest.chatId },
        data: { status: 'closed', closedAt: new Date() },
      }),
    );
    const next = await app.inject({
      method: 'POST',
      url: '/api/chat/thread/current',
      headers: withCsrf(csrf, guest.cookie),
    });
    const nextId = next.json().thread.id as string;
    const other = await guestWithChat();

    const res = await erase(root, { chatId: guest.chatId });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      returns: 0,
      openReturns: 0,
      chats: 2,
      favorites: 1,
      openChats: 0,
    });
    expect(await chatsOf([guest.chatId, nextId])).toBe(0);
    // another guest keeps theirs
    expect(await chatsOf([other.chatId])).toBe(1);
    const favorites = await app.inject({
      method: 'GET',
      url: '/api/favorites',
      headers: { cookie: guest.cookie },
    });
    expect(favorites.json().items).toEqual([]);
  });

  // a chat handed over to a statement still open is part of the work on it (item 11 of the last
  // round of the logic): it stays with the statement, and goes when root asks again once it is
  // closed; the other chats and the favorites of the same guest go at once (item 2 after the last
  // round of the logic)
  it('keeps a chat handed over to a statement still open, and removes it once that is closed', async () => {
    const buyer = await newUser();
    const open = await openStatementOf(buyer);
    await deleteAccount(buyer);
    const guest = await guestWithChat();
    const asSuperuser = (sql: string, ...values: unknown[]) =>
      inRoleTx('postgres', (db) => db.rows(sql, ...values), { commit: true });
    await asSuperuser(
      'update cartlify.chat_threads set "closeReturnId" = $1 where id = $2::uuid',
      open,
      guest.chatId,
    );
    // the same guest ends that chat and opens another one, with no statement
    await asAdmin((tx) =>
      tx.chatThread.update({
        where: { id: guest.chatId },
        data: { status: 'closed', closedAt: new Date() },
      }),
    );
    const next = await app.inject({
      method: 'POST',
      url: '/api/chat/thread/current',
      headers: withCsrf(csrf, guest.cookie),
    });
    const nextId = next.json().thread.id as string;

    const kept = await erase(root, { email: buyer.email });
    const stays = await chatsOf([guest.chatId]);
    const otherGone = await chatsOf([nextId]);
    await asSuperuser(
      `update cartlify.returns set "closedAt" = (now() at time zone 'UTC') where id = $1`,
      open,
    );
    const again = await erase(root, { email: buyer.email });

    expect(kept.json()).toMatchObject({ openReturns: 1, chats: 1, favorites: 1, openChats: 1 });
    expect(stays).toBe(1);
    expect(otherGone).toBe(0);
    expect(again.json()).toMatchObject({
      returns: 1,
      openReturns: 0,
      chats: 1,
      favorites: 0,
      openChats: 0,
    });
    expect(await chatsOf([guest.chatId])).toBe(0);
  });

  it('refuses the chat of a live account', async () => {
    const user = await newUser();
    const opened = await app.inject({
      method: 'POST',
      url: '/api/chat/thread/current',
      headers: withCsrf(csrf, accessCookie(user)),
    });

    const res = await erase(root, { chatId: opened.json().thread.id });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ errorCode: 'PERSON_HAS_ACCOUNT' });
    expect(await chatsOf([opened.json().thread.id])).toBe(1);
  });
});
