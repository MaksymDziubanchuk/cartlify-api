import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { setUserContext } from '@db/dbContext.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { testTx } from '../../../helpers/db.js';
import {
  closeSessions,
  createChatThread,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';

// what the customer keeps of the chats of the support (decisions 12-18 of the close of a chat): the
// list of them in the own profile, and the whole conversation of one as a text file, open or
// closed, with its number; the customer is "you", the shop the assistant or the support, and how
// the chat ended stays with the staff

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
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const customer = async (opts: { locale?: string } = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  return user;
};

// a chat that began with the assistant and went to the admins, the way the bot passes it on, and
// an admin answered in
async function supportChat(user: TestUser): Promise<string> {
  const id = randomUUID();
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: user.id, role: 'USER' });
    await tx.chatThread.create({ data: { id, userId: user.id, type: 'bot' } });
    await tx.chatMessage.create({
      data: { threadId: id, senderType: 'bot', content: 'Hi! How can I help?' },
    });
    await tx.chatMessage.create({
      data: { threadId: id, senderId: user.id, senderType: 'user', content: 'Where is\nmy order?' },
    });
    await tx.chatThread.update({
      where: { id },
      data: { type: 'admin', adminRequestedAt: new Date(), adminUnreadSince: new Date() },
    });
    await setUserContext(tx, { userId: admin.id, role: 'ADMIN' });
    await tx.chatMessage.create({
      data: { threadId: id, senderId: admin.id, senderType: 'admin', content: 'It is on its way.' },
    });
  });
  return id;
}

const transcriptOf = (threadId: string, actor: TestUser) =>
  app.inject({
    method: 'GET',
    url: `/api/chat/threads/${threadId}/transcript`,
    headers: { cookie: accessCookie(actor) },
  });

const close = (threadId: string) =>
  app.inject({
    method: 'PATCH',
    url: `/api/chat/admin/threads/${threadId}/close`,
    headers: withCsrf(csrf, accessCookie(admin)),
    payload: { outcome: 'spam', note: 'The staff only' },
  });

// the lines of a file without the times of the messages
const linesOf = (body: string) =>
  body
    .trimEnd()
    .split('\n')
    .map((line) => line.replace(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] /, ''));

describe('GET /api/chat/threads/:threadId/transcript', () => {
  it('gives the customer the whole conversation of an open chat as a file', async () => {
    const user = await customer();
    const threadId = await supportChat(user);

    const res = await transcriptOf(threadId, user);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="cartlify-chat-${threadId}.txt"`,
    );
    const lines = linesOf(res.body);
    expect(lines[0]).toBe(`Conversation ${threadId}`);
    expect(lines[1]).toMatch(/^Started: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(lines.slice(2)).toEqual([
      'Times are in UTC.',
      '',
      'Assistant: Hi! How can I help?',
      'You: Where is',
      '  my order?',
      'Support: It is on its way.',
    ]);
  });

  it('gives a closed chat with when it closed, without how it ended', async () => {
    const user = await customer();
    const threadId = await supportChat(user);
    await close(threadId);

    const res = await transcriptOf(threadId, user);

    const lines = linesOf(res.body);
    expect(lines[2]).toMatch(/^Closed: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(lines.at(-1)).toBe(
      `Support: This conversation is closed. Conversation number: ${threadId}.`,
    );
    expect(res.body).not.toContain('The staff only');
    expect(res.body).not.toContain('spam');
  });

  it('writes the file in the language of the account', async () => {
    const user = await customer({ locale: 'uk' });
    const threadId = await supportChat(user);

    const lines = linesOf((await transcriptOf(threadId, user)).body);

    expect(lines[0]).toBe(`Розмова ${threadId}`);
    expect(lines.slice(-4)).toEqual([
      'Помічник: Hi! How can I help?',
      'Ви: Where is',
      '  my order?',
      'Підтримка: It is on its way.',
    ]);
  });

  it('refuses the chat of another customer, a chat with the assistant alone and the staff', async () => {
    const user = await customer();
    const other = await customer();
    const threadId = await supportChat(other);
    const bot = await createChatThread(user.id, { type: 'bot' });

    const foreign = await transcriptOf(threadId, user);
    const alone = await transcriptOf(bot.id, user);
    const staff = await transcriptOf(threadId, admin);

    expect([foreign, alone, staff].map((res) => [res.statusCode, res.json().errorCode])).toEqual([
      [404, 'CHAT_THREAD_NOT_FOUND'],
      [403, 'CHAT_THREAD_FORBIDDEN'],
      [403, 'INSUFFICIENT_ROLE'],
    ]);
  });
});

describe('the chats of the support in GET /api/users/me', () => {
  it('lists the chats of the support of the account, the latest first, with when each closed', async () => {
    const user = await customer();
    const first = await supportChat(user);
    await close(first);
    const second = await supportChat(user);

    const res = await app.inject({
      method: 'GET',
      url: '/api/users/me',
      headers: { cookie: accessCookie(user) },
    });

    const chats = res.json().supportChats as Array<{ id: string; closedAt: string | null }>;
    expect(chats.map((chat) => chat.id)).toEqual([second, first]);
    expect(chats[0]!.closedAt).toBeNull();
    expect(chats[1]!.closedAt).not.toBeNull();
    expect(Object.keys(chats[1]!).sort()).toEqual(['closedAt', 'createdAt', 'id']);
  });
});
