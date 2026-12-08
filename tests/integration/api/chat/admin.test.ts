import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { setUserContext } from '@db/dbContext.service.js';
import { asAutomation } from '@db/systemLog.helper.js';
import { autoCloseSupportChats } from '@routes/api/chat/services/autoCloseChats.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { closeChatSockets, openChatSocket, type ChatSocket } from '../../../helpers/chatSocket.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin, testTx } from '../../../helpers/db.js';
import {
  createChatThread,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail } from '../../../helpers/mail.js';
import { inRoleTx } from '../../../helpers/ownerDb.js';
import { placeOrder } from '../../../helpers/orders.js';
import { returnFlows } from '../../../helpers/returnFlows.js';

// the work of an admin in the support chat: the queues, a chat opened, answered, read and closed,
// and what the sockets of the chat hear of it
let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
});

afterAll(async () => {
  closeChatSockets();
  await stopApp();
});

// a customer with a chat of their own: a user has one open chat at a time
const customer = () => createUser();

// the chat the bot leaves when the customer asks for a person: an admin chat that waits for the
// customer to describe the problem, so no message of theirs waits for the admin yet
function escalatedChat(userId: number): Promise<{ id: string }> {
  return testTx(async (tx) => {
    await setUserContext(tx, { userId, role: 'USER' });
    const id = randomUUID();
    const requestedAt = new Date();
    await tx.chatThread.create({
      data: {
        id,
        userId,
        type: 'admin',
        status: 'open',
        adminRequestedAt: requestedAt,
        lastMessageAt: requestedAt,
      },
    });
    return { id };
  });
}

const threadOf = (id: string) =>
  asAdmin((tx) => tx.chatThread.findUniqueOrThrow({ where: { id } }));

const messagesOf = (threadId: string) =>
  asAdmin((tx) =>
    tx.chatMessage.findMany({
      where: { threadId },
      select: { senderType: true, isRead: true, content: true },
      orderBy: { id: 'asc' },
    }),
  );

const openChat = (threadId: string, actor: TestUser = admin) =>
  app.inject({
    method: 'GET',
    url: `/api/chat/admin/threads/${threadId}`,
    headers: { cookie: accessCookie(actor) },
  });

// the last message of the chat, the one a page that shows the whole chat names when it reads it
const lastMessageIdOf = async (threadId: string) =>
  (
    await asAdmin((tx) =>
      tx.chatMessage.findFirst({
        where: { threadId },
        orderBy: { id: 'desc' },
        select: { id: true },
      }),
    )
  )?.id ?? null;

const readChat = async (threadId: string, actor: TestUser = admin, upToMessageId?: number | null) =>
  app.inject({
    method: 'POST',
    url: `/api/chat/admin/threads/${threadId}/read`,
    headers: withCsrf(csrf, accessCookie(actor)),
    payload: {
      upToMessageId: upToMessageId === undefined ? await lastMessageIdOf(threadId) : upToMessageId,
    },
  });

const closeChat = (
  threadId: string,
  actor: TestUser = admin,
  payload: Record<string, unknown> = { outcome: 'resolved' },
) =>
  app.inject({
    method: 'PATCH',
    url: `/api/chat/admin/threads/${threadId}/close`,
    headers: withCsrf(csrf, accessCookie(actor)),
    payload,
  });

const flows = returnFlows({ app: () => app, csrf: () => csrf, admin: () => admin });

// the lines of the admin log about a chat
const closeLinesOf = (threadId: string) =>
  asAdmin((tx) =>
    tx.adminAuditLog.findMany({
      where: {
        entityType: 'chat',
        meta: { array_contains: [{ field: 'threadId', old: null, new: threadId }] },
      },
      select: { actorId: true, action: true, event: true, meta: true },
    }),
  );

// every chat of a queue, page by page: other files write chats at the same time
async function queueOf(
  queue: 'waiting' | 'active' | 'unread' | 'closed',
  filter = '',
): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; ; page++) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/chat/admin/threads?queue=${queue}&limit=100&page=${page}${filter}`,
      headers: { cookie: accessCookie(admin) },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ id: string }>; total: number };
    ids.push(...body.items.map((t) => t.id));
    if (ids.length >= body.total || body.items.length === 0) return ids;
  }
}

const socketOf = (actor: TestUser) => openChatSocket(app, { cookie: accessCookie(actor) });

// the error the socket answers an event with
const errorAfter = async (socket: ChatSocket, event: unknown) => {
  socket.send(event);
  return (await socket.take('error')).payload?.code as string;
};

describe('GET /api/chat/admin/threads', () => {
  it('gives the waiting queue the chats whose customer described the problem, the longest waiting first', async () => {
    const first = await createChatThread((await customer()).id);
    const second = await createChatThread((await customer()).id);

    const waiting = await queueOf('waiting');

    expect(waiting).toContain(first.id);
    expect(waiting.indexOf(first.id)).toBeLessThan(waiting.indexOf(second.id));
    expect(await queueOf('active')).not.toContain(first.id);
  });

  it('leaves out a chat whose customer has not described the problem yet', async () => {
    const chat = await escalatedChat((await customer()).id);

    expect(await queueOf('waiting')).not.toContain(chat.id);
    expect(await queueOf('active')).not.toContain(chat.id);
  });

  // a chat given to the admins whose customer has not described the problem (A0, B6.8): no queue
  // shows it, the alert of the chats does not count it, and nothing closes it, however old: it waits
  // for the customer, whose next message puts it in the waiting queue
  it('shows a chat with no description to no admin and closes it never, however old', async () => {
    const chat = await escalatedChat((await customer()).id);
    // given to the admins three days ago (the time is the database's to keep: written as postgres)
    await inRoleTx(
      'postgres',
      (db) =>
        db.rows(
          `update cartlify.chat_threads set "adminRequestedAt" = $2, "lastMessageAt" = $2 where id = $1::uuid`,
          chat.id,
          new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 23),
        ),
      { commit: true },
    );

    const queues = [
      ...(await queueOf('waiting')),
      ...(await queueOf('active')),
      ...(await queueOf('unread')),
    ];
    const aside = await app.inject({
      method: 'PUT',
      url: `/api/admin/alerts/dismissals/chats_waiting/${chat.id}`,
      headers: withCsrf(csrf, accessCookie(admin)),
    });
    const run = await asAutomation('worker.chat_auto_close', () =>
      autoCloseSupportChats({ error: () => undefined }, { threadIds: [chat.id] }),
    );

    expect(queues).not.toContain(chat.id);
    // the alert counts no such case: it is none to put aside
    expect(aside.statusCode).toBe(404);
    expect(run).toEqual({ warned: 0, closed: 0 });
    expect(await threadOf(chat.id)).toMatchObject({ status: 'open', type: 'admin' });
  });

  it('keeps a chat an admin read but did not answer in the waiting queue, until an admin answers', async () => {
    const chat = await createChatThread((await customer()).id);
    expect((await readChat(chat.id)).statusCode).toBe(200);

    expect(await queueOf('waiting')).toContain(chat.id);
    expect(await queueOf('active')).not.toContain(chat.id);
  });

  it('leaves out chats with the bot and closed chats', async () => {
    const bot = await createChatThread((await customer()).id, { type: 'bot' });
    const closed = await createChatThread((await customer()).id, { status: 'closed' });
    const all = [...(await queueOf('waiting')), ...(await queueOf('active'))];

    expect(all).not.toContain(bot.id);
    expect(all).not.toContain(closed.id);
  });

  // the alerts of an admin send to it: every chat with a message no admin has read, the one that
  // waits the longest first, whether an admin took it or not
  it('gives the unread queue the chats with a message no admin has read, the longest unread first', async () => {
    const first = await createChatThread((await customer()).id);
    const second = await createChatThread((await customer()).id);
    const read = await createChatThread((await customer()).id);
    expect((await readChat(read.id)).statusCode).toBe(200);
    const undescribed = await escalatedChat((await customer()).id);
    const bot = await createChatThread((await customer()).id, { type: 'bot' });

    const unread = await queueOf('unread');

    expect(unread).toContain(first.id);
    expect(unread).toContain(second.id);
    expect(unread.indexOf(first.id)).toBeLessThan(unread.indexOf(second.id));
    expect(unread).not.toContain(read.id);
    expect(unread).not.toContain(undescribed.id);
    expect(unread).not.toContain(bot.id);
  });

  it('keeps a chat an admin read in the waiting queue, out of the unread one', async () => {
    const chat = await createChatThread((await customer()).id);
    expect(await queueOf('unread')).toContain(chat.id);

    expect((await readChat(chat.id)).statusCode).toBe(200);

    expect(await queueOf('waiting')).toContain(chat.id);
    expect(await queueOf('unread')).not.toContain(chat.id);
    expect((await threadOf(chat.id)).adminUnreadSince).toBeNull();
    expect((await threadOf(chat.id)).adminRequestedAt).not.toBeNull();
  });

  it('refuses a page that is no whole number', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/chat/admin/threads?page=1.5',
      headers: { cookie: accessCookie(admin) },
    });

    expect(res.statusCode).toBe(400);
  });

  it('gives the closed queue the closed chats with how each ended, by an outcome when asked', async () => {
    const solved = await createChatThread((await customer()).id);
    const spam = await createChatThread((await customer()).id);
    await closeChat(solved.id);
    await closeChat(spam.id, admin, { outcome: 'spam', note: 'An advert' });

    const closed = await queueOf('closed');
    const spamOnly = await queueOf('closed', '&outcome=spam');

    expect(closed).toEqual(expect.arrayContaining([solved.id, spam.id]));
    // the latest closed first
    expect(closed.indexOf(spam.id)).toBeLessThan(closed.indexOf(solved.id));
    expect(spamOnly).toContain(spam.id);
    expect(spamOnly).not.toContain(solved.id);
    expect(await queueOf('active')).not.toContain(spam.id);
  });

  it('refuses an outcome for the queues of the open chats', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/chat/admin/threads?queue=active&outcome=spam',
      headers: { cookie: accessCookie(admin) },
    });

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 400,
      code: 'CHAT_OUTCOME_WITHOUT_CLOSED',
    });
  });

  it('refuses a user', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/chat/admin/threads',
      headers: { cookie: accessCookie(await customer()) },
    });

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'INSUFFICIENT_ROLE',
    });
  });
});

describe('GET /api/chat/admin/threads/:threadId', () => {
  // a list that opens its links ahead or a scanner may read it: the chat still waits
  it('shows a waiting chat with its messages and changes nothing of it', async () => {
    const chat = await createChatThread((await customer()).id);
    const before = await threadOf(chat.id);

    const res = await openChat(chat.id);
    const body = res.json();

    expect(res.statusCode).toBe(200);
    expect(body.thread).toMatchObject({
      id: chat.id,
      status: 'open',
      unreadCount: 1,
      adminRequestedAt: expect.any(String),
    });
    expect(body.messages).toEqual([
      expect.objectContaining({ content: 'Where is my order?', isRead: false }),
    ]);
    expect(await threadOf(chat.id)).toEqual(before);
    expect(await messagesOf(chat.id)).toEqual([
      { senderType: 'user', isRead: false, content: 'Where is my order?' },
    ]);
    expect(await queueOf('waiting')).toContain(chat.id);
  });

  // the admin goes into a chat from the profile of the customer (openChatThreadId) at any time
  it('opens a chat whose customer has not described the problem yet', async () => {
    const chat = await escalatedChat((await customer()).id);

    const res = await openChat(chat.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().thread).toMatchObject({ id: chat.id, type: 'admin', status: 'open' });
  });

  it('gives the closed chats of the same customer before it', async () => {
    const user = await customer();
    const closed = await createChatThread(user.id, { status: 'closed' });
    const chat = await createChatThread(user.id);

    const res = await openChat(chat.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().previousThreads.map((t: { id: string }) => t.id)).toEqual([closed.id]);
  });

  it('shows a closed chat as it is', async () => {
    const chat = await createChatThread((await customer()).id, { status: 'closed' });
    const before = await threadOf(chat.id);

    const res = await openChat(chat.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().thread).toMatchObject({ id: chat.id, status: 'closed' });
    expect(await threadOf(chat.id)).toEqual(before);
  });

  it('refuses a chat with the bot: it is the customer alone', async () => {
    const chat = await createChatThread((await customer()).id, { type: 'bot' });

    const res = await openChat(chat.id);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'CHAT_THREAD_FORBIDDEN',
    });
  });

  it('answers 404 for no such chat', async () => {
    const res = await openChat(randomUUID());

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 404,
      code: 'CHAT_THREAD_NOT_FOUND',
    });
  });

  it('refuses a user', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);

    const res = await openChat(chat.id, user);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'INSUFFICIENT_ROLE',
    });
  });
});

describe('POST /api/chat/admin/threads/:threadId/read', () => {
  it('marks the messages of the customer as read, the chat still waits for an answer, and the chat hears it', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const socket = await socketOf(user);
    await socket.join(chat.id);

    const res = await readChat(chat.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().thread).toMatchObject({
      id: chat.id,
      status: 'open',
      unreadCount: 0,
      adminRequestedAt: expect.any(String),
      adminUnreadSince: null,
    });
    expect(await messagesOf(chat.id)).toEqual([
      { senderType: 'user', isRead: true, content: 'Where is my order?' },
    ]);
    // the customer hears it by the kind of the reader, without the account of the admin
    const seen = (await socket.take('thread:read')).payload;
    expect(seen).toMatchObject({ senderType: 'admin', thread: { id: chat.id, unreadCount: 0 } });
    expect(seen).not.toHaveProperty('readerId');
    expect(seen).not.toHaveProperty('readerRole');
  });

  it('reads up to the message the page showed: what the customer wrote after it waits', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const shown = await lastMessageIdOf(chat.id);
    // the customer writes again after the page was shown
    const later = await testTx(async (tx) => {
      await setUserContext(tx, { userId: user.id, role: 'USER' });
      return tx.chatMessage.create({
        data: { threadId: chat.id, senderType: 'user', senderId: user.id, content: 'Hello?' },
        select: { createdAt: true },
      });
    });

    const res = await readChat(chat.id, admin, shown);

    expect(res.statusCode).toBe(200);
    expect(res.json().thread).toMatchObject({
      unreadCount: 1,
      adminRequestedAt: expect.any(String),
    });
    expect(new Date(res.json().thread.adminUnreadSince).getTime()).toBe(later.createdAt.getTime());
    expect(await messagesOf(chat.id)).toEqual([
      { senderType: 'user', isRead: true, content: 'Where is my order?' },
      { senderType: 'user', isRead: false, content: 'Hello?' },
    ]);
  });

  it('refuses a message of another chat as the one shown, and reads nothing', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const other = await createChatThread((await customer()).id);

    const res = await readChat(chat.id, admin, await lastMessageIdOf(other.id));

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'CHAT_MESSAGE_NOT_FOUND' });
    expect(await messagesOf(chat.id)).toEqual([
      { senderType: 'user', isRead: false, content: 'Where is my order?' },
    ]);
  });

  it('leaves a chat whose customer has not described the problem yet out of every queue when an admin reads it', async () => {
    const chat = await escalatedChat((await customer()).id);

    const res = await readChat(chat.id);

    expect(res.statusCode).toBe(200);
    // reading answers nothing: no message of the customer waits, and no admin answered yet
    expect(await queueOf('active')).not.toContain(chat.id);
    expect(await queueOf('waiting')).not.toContain(chat.id);
  });

  it('changes nothing when it is called again', async () => {
    const chat = await createChatThread((await customer()).id);
    await readChat(chat.id);
    const messages = await messagesOf(chat.id);

    const again = await readChat(chat.id);

    expect(again.statusCode).toBe(200);
    expect(again.json().thread).toMatchObject({
      unreadCount: 0,
      adminRequestedAt: expect.any(String),
    });
    expect(await messagesOf(chat.id)).toEqual(messages);
  });

  it('refuses a closed chat and leaves it as it is', async () => {
    const chat = await createChatThread((await customer()).id, { status: 'closed' });
    const before = await threadOf(chat.id);

    const res = await readChat(chat.id);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 409,
      code: 'CHAT_THREAD_CLOSED',
    });
    expect(await threadOf(chat.id)).toEqual(before);
  });

  it('refuses a chat with the bot: it is the customer alone', async () => {
    const chat = await createChatThread((await customer()).id, { type: 'bot' });

    const res = await readChat(chat.id);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'CHAT_THREAD_FORBIDDEN',
    });
  });

  it('answers 404 for no such chat', async () => {
    const res = await readChat(randomUUID());

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 404,
      code: 'CHAT_THREAD_NOT_FOUND',
    });
  });

  it('refuses a user', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);

    const res = await readChat(chat.id, user);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'INSUFFICIENT_ROLE',
    });
  });
});

describe('PATCH /api/chat/admin/threads/:threadId/close', () => {
  it('closes an open chat, tells its sockets, and the customer writes no more into it', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const socket = await socketOf(user);
    await socket.join(chat.id);

    const res = await closeChat(chat.id);

    expect(res.statusCode).toBe(200);
    expect(res.json().thread).toMatchObject({
      id: chat.id,
      status: 'closed',
      unreadCount: 0,
      adminRequestedAt: null,
      adminUnreadSince: null,
      closeOutcome: 'resolved',
      closeNote: null,
      closedById: admin.id,
    });
    expect(res.json().message).toMatchObject({
      senderType: 'system',
      senderId: null,
      content: `This conversation is closed. Conversation number: ${chat.id}.`,
    });
    // the customer reads that it is closed with its number, and when; how it ended is not theirs
    expect((await socket.take('message:new')).payload.senderType).toBe('system');
    expect((await socket.take('thread:closed')).payload).toEqual({
      threadId: chat.id,
      closedAt: res.json().thread.closedAt,
    });

    const code = await errorAfter(socket, {
      type: 'message:send',
      payload: { threadId: chat.id, content: 'Are you there?' },
    });
    expect(['THREAD_NOT_JOINED', 'CHAT_THREAD_CLOSED']).toContain(code);
    expect((await messagesOf(chat.id)).map((m) => m.senderType)).toEqual(['user', 'system']);
  });

  it('keeps the close in the admin log: the chat, its customer, how it ended and the note', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);

    const res = await closeChat(chat.id, admin, { outcome: 'spam', note: '  An advert  ' });

    expect(res.statusCode).toBe(200);
    expect(res.json().thread.closeNote).toBe('An advert');
    expect(await closeLinesOf(chat.id)).toEqual([
      {
        actorId: admin.id,
        action: 'CHAT_CLOSE',
        event: 'chat.close',
        meta: [
          { field: 'threadId', old: null, new: chat.id },
          { field: 'customerId', old: null, new: user.id },
          { field: 'outcome', old: null, new: 'spam' },
          { field: 'note', old: null, new: 'An advert' },
        ],
      },
    ]);
  });

  it('writes the message of the close in the language of the customer', async () => {
    const user = await createUser({ locale: 'uk' });
    const chat = await createChatThread(user.id);

    const res = await closeChat(chat.id);

    expect(res.json().message.content).toBe(`Розмову завершено. Номер розмови: ${chat.id}.`);
  });

  it.each([
    [
      'a chat closed unsolved without the note',
      { outcome: 'no_reply' },
      'CHAT_CLOSE_NOTE_REQUIRED',
    ],
    ['a note of spaces only', { outcome: 'spam', note: '   ' }, 'CHAT_CLOSE_NOTE_REQUIRED'],
    [
      'a chat handed over without its order or statement',
      { outcome: 'handed_over', note: 'To the returns' },
      'CHAT_CLOSE_LINK_REQUIRED',
    ],
    [
      'a solved chat that names an order',
      { outcome: 'resolved', orderId: 1 },
      'CHAT_CLOSE_LINK_FORBIDDEN',
    ],
  ])('refuses %s', async (_case, payload, code) => {
    const chat = await createChatThread((await customer()).id);

    const res = await closeChat(chat.id, admin, payload);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({ status: 400, code });
    expect((await threadOf(chat.id)).status).toBe('open');
  });

  it('hands a chat over to an order and a statement of its customer', async () => {
    const user = await customer();
    const product = await createProduct({ price: 10, stock: 5 });
    const sent = await flows.shippedOrder(user, product, 1);
    const returnId = await flows.withdrawFromAccount(user, sent.orderId);
    const chat = await createChatThread(user.id);

    const res = await closeChat(chat.id, admin, {
      outcome: 'handed_over',
      note: 'The buyer sends it back',
      orderId: sent.orderId,
      returnId,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().thread).toMatchObject({
      closeOutcome: 'handed_over',
      closeOrderId: sent.orderId,
      closeReturnId: returnId,
    });
  });

  it('refuses an order or a statement that is not of the customer of the chat', async () => {
    const other = await customer();
    const product = await createProduct({ price: 10, stock: 5 });
    const sent = await flows.shippedOrder(other, product, 1);
    const returnId = await flows.withdrawFromAccount(other, sent.orderId);
    const chat = await createChatThread((await customer()).id);
    const handOver = (link: Record<string, number>) =>
      closeChat(chat.id, admin, { outcome: 'handed_over', note: 'Elsewhere', ...link });

    const order = await handOver({ orderId: sent.orderId });
    const statement = await handOver({ returnId });

    expect([order, statement].map((res) => [res.statusCode, res.json().errorCode])).toEqual([
      [404, 'CHAT_CLOSE_ORDER_NOT_FOUND'],
      [404, 'CHAT_CLOSE_RETURN_NOT_FOUND'],
    ]);
    expect((await threadOf(chat.id)).status).toBe('open');
  });

  it('refuses a statement of another order of the customer than the one named', async () => {
    const user = await customer();
    const product = await createProduct({ price: 10, stock: 5 });
    const sent = await flows.shippedOrder(user, product, 1);
    const returnId = await flows.withdrawFromAccount(user, sent.orderId);
    const otherOrder = await placeOrder(app, csrf, user, product, 'waiting');
    const chat = await createChatThread(user.id);

    const res = await closeChat(chat.id, admin, {
      outcome: 'handed_over',
      note: 'Elsewhere',
      orderId: otherOrder,
      returnId,
    });

    expect([res.statusCode, res.json().errorCode]).toEqual([
      400,
      'CHAT_CLOSE_RETURN_OF_OTHER_ORDER',
    ]);
  });

  it('answers 409 for a chat closed already', async () => {
    const chat = await createChatThread((await customer()).id, { status: 'closed' });

    const res = await closeChat(chat.id);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 409,
      code: 'CHAT_THREAD_ALREADY_CLOSED',
    });
  });

  it('refuses a chat with the bot', async () => {
    const chat = await createChatThread((await customer()).id, { type: 'bot' });

    const res = await closeChat(chat.id);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'CHAT_THREAD_FORBIDDEN',
    });
    expect((await threadOf(chat.id)).status).toBe('open');
  });

  it('answers 404 for no such chat', async () => {
    const res = await closeChat(randomUUID());

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 404,
      code: 'CHAT_THREAD_NOT_FOUND',
    });
  });

  it('refuses a user', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);

    const res = await closeChat(chat.id, user);

    expect({ status: res.statusCode, code: res.json().errorCode }).toEqual({
      status: 403,
      code: 'INSUFFICIENT_ROLE',
    });
    expect((await threadOf(chat.id)).status).toBe('open');
  });
});

describe('the chat socket of an admin', () => {
  it('lets an admin join an admin chat and refuses a chat with the bot', async () => {
    const chat = await createChatThread((await customer()).id);
    const bot = await createChatThread((await customer()).id, { type: 'bot' });
    const socket = await socketOf(admin);

    await socket.join(chat.id);
    expect(await errorAfter(socket, { type: 'thread:join', payload: { threadId: bot.id } })).toBe(
      'CHAT_THREAD_FORBIDDEN',
    );
  });

  // the chat of another user is no chat the user can see, the way the history of it answers 404
  it('refuses a user the chat of another user, and a closed chat', async () => {
    const other = await createChatThread((await customer()).id);
    const user = await customer();
    const closed = await createChatThread(user.id, { status: 'closed' });
    const socket = await socketOf(user);

    expect(await errorAfter(socket, { type: 'thread:join', payload: { threadId: other.id } })).toBe(
      'CHAT_THREAD_NOT_FOUND',
    );
    expect(
      await errorAfter(socket, { type: 'thread:join', payload: { threadId: closed.id } }),
    ).toBe('CHAT_THREAD_CLOSED');
  });

  it('refuses a message, a read and typing in a chat the socket has not joined', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const socket = await socketOf(user);

    for (const event of [
      { type: 'message:send', payload: { threadId: chat.id, content: 'Hello' } },
      {
        type: 'thread:read',
        payload: { threadId: chat.id, upToMessageId: await lastMessageIdOf(chat.id) },
      },
      { type: 'typing:start', payload: { threadId: chat.id } },
    ]) {
      expect(await errorAfter(socket, event)).toBe('THREAD_NOT_JOINED');
    }
    expect(await messagesOf(chat.id)).toHaveLength(1);
  });

  it('answers an event it does not know', async () => {
    const socket = await socketOf(await customer());

    expect(await errorAfter(socket, { type: 'thread:leave', payload: {} })).toBe(
      'UNKNOWN_EVENT_TYPE',
    );
  });

  it('tells the chat when the admin reads it: the customer messages are read, nothing waits', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const userSocket = await socketOf(user);
    const adminSocket = await socketOf(admin);
    await userSocket.join(chat.id);
    await adminSocket.join(chat.id);

    adminSocket.send({
      type: 'thread:read',
      payload: { threadId: chat.id, upToMessageId: await lastMessageIdOf(chat.id) },
    });

    const seen = await userSocket.take('thread:read');
    expect(seen.payload).toMatchObject({
      senderType: 'admin',
      thread: { id: chat.id, unreadCount: 0 },
    });
    expect(seen.payload).not.toHaveProperty('readerId');
    // how a chat of the support ends and who joined it are for the staff
    for (const field of ['adminJoinedAt', 'autoCloseWarnedAt', 'closeOutcome', 'closedById']) {
      expect(seen.payload.thread).not.toHaveProperty(field);
    }
    expect(await messagesOf(chat.id)).toEqual([
      { senderType: 'user', isRead: true, content: 'Where is my order?' },
    ]);
    expect((await threadOf(chat.id)).adminRequestedAt).not.toBeNull();
    expect((await threadOf(chat.id)).adminUnreadSince).toBeNull();
    expect(await queueOf('waiting')).toContain(chat.id);
    expect(await queueOf('unread')).not.toContain(chat.id);
  });

  it('lets the admin read a chat whose customer has not described the problem yet', async () => {
    const chat = await escalatedChat((await customer()).id);
    const socket = await socketOf(admin);
    await socket.join(chat.id);

    socket.send({
      type: 'thread:read',
      payload: { threadId: chat.id, upToMessageId: await lastMessageIdOf(chat.id) },
    });

    expect((await socket.take('thread:read')).payload.thread.id).toBe(chat.id);
    expect(await queueOf('active')).not.toContain(chat.id);
    expect(await queueOf('waiting')).not.toContain(chat.id);
  });

  it('marks what the admin wrote read when the customer reads, not what the customer wrote', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const userSocket = await socketOf(user);
    const adminSocket = await socketOf(admin);
    await userSocket.join(chat.id);
    await adminSocket.join(chat.id);
    adminSocket.send({
      type: 'message:send',
      payload: { threadId: chat.id, content: 'On its way.' },
    });
    await userSocket.take('message:new', (e) => e.payload?.senderType === 'admin');

    // the answer of the admin, and the server saying an agent joined, wait for the customer until
    // they read them
    expect(await messagesOf(chat.id)).toEqual([
      { senderType: 'user', isRead: true, content: 'Where is my order?' },
      {
        senderType: 'system',
        isRead: false,
        content: `An agent has joined the chat. Conversation number: ${chat.id}.`,
      },
      { senderType: 'admin', isRead: false, content: 'On its way.' },
    ]);

    userSocket.send({
      type: 'thread:read',
      payload: { threadId: chat.id, upToMessageId: await lastMessageIdOf(chat.id) },
    });
    await adminSocket.take('thread:read', (e) => e.payload?.readerRole === 'USER');

    expect((await messagesOf(chat.id)).map((m) => m.isRead)).toEqual([true, true, true]);
  });

  it('brings the answer of the admin to the customer: nothing waits for an admin then', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const userSocket = await socketOf(user);
    const adminSocket = await socketOf(admin);
    await userSocket.join(chat.id);
    await adminSocket.join(chat.id);

    adminSocket.send({ type: 'message:send', payload: { threadId: chat.id, content: 'Hello!' } });

    // the server says first that an agent joined, with the number of the chat
    const joined = await userSocket.take('message:new', (e) => e.payload?.senderType === 'system');
    expect(joined.payload.content).toBe(
      `An agent has joined the chat. Conversation number: ${chat.id}.`,
    );
    const answer = await userSocket.take('message:new', (e) => e.payload?.senderType === 'admin');
    // the customer sees the kind of the sender, the staff its account
    expect(answer.payload).toMatchObject({
      threadId: chat.id,
      content: 'Hello!',
      senderType: 'admin',
      senderId: null,
    });
    const staffSeen = await adminSocket.take(
      'message:new',
      (e) => e.payload?.senderType === 'admin',
    );
    expect(staffSeen.payload.senderId).toBe(admin.id);
    expect(answer.payload.id).toBeGreaterThan(joined.payload.id);
    const thread = await threadOf(chat.id);
    expect({
      unreadCount: thread.unreadCount,
      adminRequestedAt: thread.adminRequestedAt,
      adminUnreadSince: thread.adminUnreadSince,
    }).toEqual({
      unreadCount: 0,
      adminRequestedAt: null,
      adminUnreadSince: null,
    });
    expect(await queueOf('unread')).not.toContain(chat.id);
  });

  it('says once that an agent joined: before the first answer of an admin, not the next ones', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const adminSocket = await socketOf(admin);
    await adminSocket.join(chat.id);

    for (const content of ['Hello!', 'Let me check.']) {
      adminSocket.send({ type: 'message:send', payload: { threadId: chat.id, content } });
      await adminSocket.take('message:new', (e) => e.payload?.content === content);
    }

    expect((await messagesOf(chat.id)).map((m) => m.senderType)).toEqual([
      'user',
      'system',
      'admin',
      'admin',
    ]);
    expect((await threadOf(chat.id)).adminJoinedAt).not.toBeNull();
  });

  it('lets the admin answer a chat whose customer has not described the problem yet', async () => {
    const user = await customer();
    const chat = await escalatedChat(user.id);
    const userSocket = await socketOf(user);
    const adminSocket = await socketOf(admin);
    await userSocket.join(chat.id);
    await adminSocket.join(chat.id);

    adminSocket.send({
      type: 'message:send',
      payload: { threadId: chat.id, content: 'How can I help?' },
    });

    const answer = await userSocket.take('message:new', (e) => e.payload?.senderType === 'admin');
    expect(answer.payload.content).toBe('How can I help?');
    expect(await queueOf('active')).toContain(chat.id);

    expect(await queueOf('unread')).not.toContain(chat.id);

    // what the customer writes then reaches the admin who answered, the chat stays active and is
    // unread again, from the first message no admin has read
    userSocket.send({ type: 'message:send', payload: { threadId: chat.id, content: 'My order.' } });
    await adminSocket.take('message:new', (e) => e.payload?.content === 'My order.');
    const thread = await threadOf(chat.id);
    expect({ unreadCount: thread.unreadCount, requested: thread.adminRequestedAt }).toEqual({
      unreadCount: 1,
      requested: null,
    });
    expect(thread.adminUnreadSince).not.toBeNull();
    expect(await queueOf('active')).toContain(chat.id);
    expect(await queueOf('unread')).toContain(chat.id);

    userSocket.send({ type: 'message:send', payload: { threadId: chat.id, content: 'Please.' } });
    await adminSocket.take('message:new', (e) => e.payload?.content === 'Please.');
    const later = await threadOf(chat.id);
    expect(later.unreadCount).toBe(2);
    expect(later.adminUnreadSince).toEqual(thread.adminUnreadSince);
  });

  it('shares typing with the others of the chat', async () => {
    const user = await customer();
    const chat = await createChatThread(user.id);
    const userSocket = await socketOf(user);
    const adminSocket = await socketOf(admin);
    await userSocket.join(chat.id);
    await adminSocket.join(chat.id);

    userSocket.send({ type: 'typing:start', payload: { threadId: chat.id } });
    expect((await adminSocket.take('typing:start')).payload).toEqual({
      threadId: chat.id,
      actorId: user.id,
      actorRole: 'USER',
    });

    userSocket.send({ type: 'typing:stop', payload: { threadId: chat.id } });
    expect((await adminSocket.take('typing:stop')).payload.actorId).toBe(user.id);
  });
});

// an answer of an admin is told in the chat only (decision 9 of the final check): a customer away
// from the shop gets no mail of it, and a chat they leave unanswered closes with its warning in the
// chat itself
describe('an answer to a customer away from the shop', () => {
  it('sends the customer no mail', async () => {
    const mails = watchMail();
    const user = await customer();
    const chat = await createChatThread(user.id);
    const adminSocket = await socketOf(admin);
    await adminSocket.join(chat.id);

    adminSocket.send({ type: 'message:send', payload: { threadId: chat.id, content: 'Hello!' } });
    await adminSocket.take('message:new', (e) => e.payload?.content === 'Hello!');
    // a mail would go once the answer is saved: the test gives it the time it took
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(mails.filter((m) => m.to.includes(user.email))).toEqual([]);
  });
});
