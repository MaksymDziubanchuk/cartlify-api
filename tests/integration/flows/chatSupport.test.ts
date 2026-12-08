import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import { asAutomation } from '@db/systemLog.helper.js';
import { autoCloseSupportChats } from '@routes/api/chat/services/autoCloseChats.service.js';

import { startApp, stopApp } from '../../helpers/app.js';
import { chatBotDriver } from '../../helpers/chatBot.js';
import { closeChatSockets, openChatSocket } from '../../helpers/chatSocket.js';
import { getCsrf, type Csrf } from '../../helpers/csrf.js';
import { openCurrentChat } from '../../helpers/currentChat.js';
import { closeSessions } from '../../helpers/factories.js';
import { takeLogs } from '../../helpers/logs.js';
import { answerAsModel, modelResponse, plainAnswer, stopModel } from '../../helpers/openai.js';
import { journeyOf } from '../../helpers/returnJourney.js';

// The help of the chat, each step with what its actor sees: a customer talks to the bot and asks
// for a person in words, or presses the button the bot leaves when it cannot answer; the chat comes
// to the queue of the admins, an admin opens it, answers on the socket (the customer sees first that
// an agent joined, with the number of the chat) and closes it with how it ended; the customer sees
// that it closed, finds it in the own profile, keeps it as a file, and the next chat is a new one
// with the bot. A chat the customer gives no answer in is warned of and closed by the system. The
// rules of each step (the button, the queues, the socket, the close, the worker) are the tests of
// api/chat and worker.
let app: FastifyInstance;
let csrf: Csrf;
const userIds: number[] = [];
const bot = chatBotDriver({ app: () => app, userIds });
const j = journeyOf(
  () => app,
  () => csrf,
);

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
});

afterEach(() => {
  stopModel();
});

afterAll(async () => {
  try {
    closeChatSockets();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

type Thread = { id: string; type: string; status: string };
type Message = { id: number; senderType: string; content: string };

// the model hands the chat over when the customer asks for a person
const handsOverOnRequest = () =>
  answerAsModel((call) =>
    call.purpose === 'answer' && /person/i.test(call.customerText ?? '')
      ? { reply: 'An admin will answer you here.', escalate: true, reason: 'DIRECT_ADMIN_REQUEST' }
      : plainAnswer(call),
  );

describe('the help of the chat', () => {
  it('a customer asks the bot, then a person; an admin answers and closes the chat, the next one is with the bot', async () => {
    handsOverOnRequest();
    const admin = await bot.openAdminSocket();
    const chat = await bot.openChat('user');

    const answer = await bot.ask(chat, 'Do you have lamps?');
    expect(answer.content).toContain('Bot answer to:');
    await bot.ask(chat, 'I need a person, my lamp came broken');
    bot.say(chat, 'Order 5, the glass is cracked');
    await admin.socket.take('admin:requested', (e) => e.payload.threadId === chat.threadId);

    // the admin finds the chat in the waiting queue, opens it and answers on the socket
    const queue = await j.get(admin.admin, '/api/chat/admin/threads?queue=waiting&limit=100');
    expect((queue.json().items as Thread[]).map(({ id }) => id)).toContain(chat.threadId);
    const opened = await j.get(admin.admin, `/api/chat/admin/threads/${chat.threadId}`);
    expect(opened.statusCode).toBe(200);
    expect((opened.json().messages as Message[]).map(({ content }) => content)).toContain(
      'Order 5, the glass is cracked',
    );
    // the page read the chat up to the last message it shows
    const shown = (opened.json().messages as Message[]).at(-1)!;
    const read = await j.post(admin.admin, `/api/chat/admin/threads/${chat.threadId}/read`, {
      upToMessageId: shown.id,
    });
    // read, not answered: the chat still waits for an admin
    expect(read.json().thread).toMatchObject({
      unreadCount: 0,
      adminRequestedAt: expect.any(String),
    });
    await admin.socket.join(chat.threadId);
    admin.socket.send({
      type: 'message:send',
      payload: { threadId: chat.threadId, content: 'We send you a new lamp.' },
    });
    // the customer sees that an agent joined, with the number of the conversation, then the answer
    const joined = await chat.socket.take('message:new', (e) => e.payload.senderType === 'system');
    const number = /Conversation number: ([0-9a-f-]{36})\./.exec(joined.payload.content)![1]!;
    const reply = await chat.socket.take('message:new', (e) => e.payload.senderType === 'admin');
    expect(reply.payload.content).toBe('We send you a new lamp.');

    // the admin closes the chat as solved; the closed queue has it with how it ended
    const closed = await j.patch(admin.admin, `/api/chat/admin/threads/${chat.threadId}/close`, {
      outcome: 'resolved',
      note: 'A new lamp goes out',
    });
    expect(closed.statusCode).toBe(200);
    const closedQueue = await j.get(
      admin.admin,
      '/api/chat/admin/threads?queue=closed&outcome=resolved&limit=100',
    );
    expect(
      (closedQueue.json().items as Array<Thread & { closeNote: string }>).find(
        ({ id }) => id === chat.threadId,
      ),
    ).toMatchObject({ status: 'closed', closeNote: 'A new lamp goes out' });

    // the customer sees that it is closed, with the same number, and nothing of how it ended
    const closeMessage = await chat.socket.take(
      'message:new',
      (e) => e.payload.senderType === 'system' && e.payload.content.includes('closed'),
    );
    expect(closeMessage.payload.content).toBe(
      `This conversation is closed. Conversation number: ${number}.`,
    );
    const ended = await chat.socket.take('thread:closed');
    expect(Object.keys(ended.payload).sort()).toEqual(['closedAt', 'threadId']);

    // the customer finds the chat in the own profile, reads the whole talk and keeps it as a file
    const me = await j.get(chat.user, '/api/users/me');
    const own = (me.json().supportChats as Array<{ id: string; closedAt: string | null }>).find(
      ({ id }) => id === number,
    );
    expect(own!.closedAt).toBe(ended.payload.closedAt);
    const talk = await j.get(chat.user, `/api/chat/threads/${own!.id}/messages`);
    expect((talk.json().messages as Message[]).map(({ senderType }) => senderType)).toEqual(
      expect.arrayContaining(['user', 'bot', 'system', 'admin']),
    );
    const file = await j.get(chat.user, `/api/chat/threads/${own!.id}/transcript`);
    expect(file.body).toContain('Support: We send you a new lamp.');
    expect(file.body).not.toContain('A new lamp goes out');

    // the next chat is a new one with the assistant, greeted as a new chat is
    const none = await j.get(chat.user, '/api/chat/thread/current');
    expect(none.statusCode).toBe(404);
    const next = await j.post(chat.user, '/api/chat/thread/current');
    expect(next.statusCode).toBe(200);
    expect(next.json().thread).toMatchObject({ type: 'bot', status: 'open' });
    expect(next.json().thread.id).not.toBe(chat.threadId);
    expect((next.json().messages as Message[]).map(({ senderType }) => senderType)).toEqual([
      'bot',
    ]);
  });

  it('a customer gives no answer: the system warns that the chat closes soon, then closes it', async () => {
    handsOverOnRequest();
    const admin = await bot.openAdminSocket();
    const chat = await bot.openChat('user');
    await bot.ask(chat, 'I need a person, the parcel is late');
    bot.say(chat, 'Order 7 has not come');
    await admin.socket.take('admin:requested', (e) => e.payload.threadId === chat.threadId);
    await admin.socket.join(chat.threadId);
    admin.socket.send({
      type: 'message:send',
      payload: { threadId: chat.threadId, content: 'Did the courier call you?' },
    });
    await chat.socket.take('message:new', (e) => e.payload.senderType === 'admin');

    // the customer says nothing: 11 minutes on the warning comes, 5 minutes after it the close
    const pass = (minutes: number) =>
      asAutomation('worker.chat_auto_close', () =>
        autoCloseSupportChats(app.log, {
          threadIds: [chat.threadId],
          now: Date.now() + minutes * 60_000,
        }),
      );
    await pass(11);
    const warning = await chat.socket.take(
      'message:new',
      (e) => e.payload.senderType === 'system' && e.payload.content.includes('will be closed'),
    );
    expect(warning.payload.content).toBe(
      'This conversation will be closed in 5 minutes if there is no reply.',
    );
    await pass(16);
    const closeMessage = await chat.socket.take(
      'message:new',
      (e) => e.payload.senderType === 'system' && e.payload.content.includes('is closed'),
    );
    expect(closeMessage.payload.content).toContain(chat.threadId);
    await chat.socket.take('thread:closed');

    // the admins find it among the closed ones the customer gave no answer in
    const closedQueue = await j.get(
      admin.admin,
      '/api/chat/admin/threads?queue=closed&outcome=no_reply&limit=100',
    );
    expect((closedQueue.json().items as Thread[]).map(({ id }) => id)).toContain(chat.threadId);
  });

  it('a customer the bot could not answer presses the button and the chat comes to the admins', async () => {
    const admin = await bot.openAdminSocket();
    const chat = await bot.openChat('user');

    // the answer of the model breaks off: the bot apologises and leaves the button
    answerAsModel((call) =>
      call.purpose === 'answer'
        ? modelResponse('{"reply":"We have six lamps: the fir', { incomplete: 'max_output_tokens' })
        : plainAnswer(call),
    );
    await bot.ask(chat, 'Tell me about all your lamps');
    expect(takeLogs({ msg: 'chat bot ai request failed' })).toHaveLength(1);
    expect((await chat.socket.take('thread:admin-call')).payload.available).toBe(true);
    expect((await j.get(chat.user, '/api/chat/thread/current')).json().adminCallAvailable).toBe(
      true,
    );

    const called = await j.post(chat.user, `/api/chat/threads/${chat.threadId}/call-admin`);
    expect(called.statusCode).toBe(200);
    bot.say(chat, 'Which lamp is the brightest?');
    const requested = await admin.socket.take(
      'admin:requested',
      (e) => e.payload.threadId === chat.threadId,
    );
    expect(requested.payload).toEqual({ threadId: chat.threadId });
  });

  it('a guest talks to the bot in the widget and reads the talk', async () => {
    const guest = `guestId=${crypto.randomUUID()}`;
    const guestChat = await openCurrentChat(app, guest, { csrf });
    const guestThread = guestChat.json().thread.id as string;
    const socket = await openChatSocket(app, { cookie: guest });
    await socket.join(guestThread);
    answerAsModel();
    socket.send({ type: 'message:send', payload: { threadId: guestThread, content: 'Hi there' } });
    await socket.take('message:new', (e) => e.payload.senderType === 'bot');
    const read = await app.inject({
      method: 'GET',
      url: `/api/chat/threads/${guestThread}/messages`,
      headers: { cookie: guest },
    });
    expect((read.json().messages as Message[]).map(({ senderType }) => senderType)).toEqual(
      expect.arrayContaining(['guest', 'bot']),
    );
  });
});
