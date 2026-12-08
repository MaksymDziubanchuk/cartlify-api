import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { setUserContext } from '@db/dbContext.service.js';
import { asAutomation } from '@db/systemLog.helper.js';
import { autoCloseSupportChats } from '@routes/api/chat/services/autoCloseChats.service.js';
import { closeAdminChatThreadService } from '@routes/api/chat/services/closeAdminChatThread.service.js';

import { startApp, stopApp } from '../../helpers/app.js';
import { asAdmin, testTx } from '../../helpers/db.js';
import { closeSessions, createUser, type TestUser } from '../../helpers/factories.js';
import { resetShopSettings, setShopSettings } from '../../helpers/shopSettings.js';

// the worker of the chats of the support (decisions 6, 8-9, 20-22 of the close of a chat): the wait
// runs from the latest message of an admin for chatAutoCloseMinutes; the customer is warned 5
// minutes before from a wait of 15, 1 minute before from 2 to 14, not at all at 1, once a wait; a
// chat closes no sooner than the warning said, with no_reply, by the system. Each run is kept to the
// chats of its test: the chats of other files are not its own

let admin: TestUser;
const userIds: number[] = [];

beforeAll(async () => {
  await startApp();
  admin = await createUser({ role: 'ADMIN' });
  userIds.push(admin.id);
});

afterEach(() => {
  resetShopSettings();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const MINUTE = 60_000;

const log = { error: jest.fn<(obj: unknown, msg?: string) => void>() };

const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

// a chat of a customer an admin answered the given minutes ago, a minute after the customer
// wrote; the customer said nothing since
async function answeredChat(minutesAgo: number, opts: { locale?: string } = {}) {
  const user = await createUser(opts.locale ? { locale: opts.locale } : {});
  userIds.push(user.id);
  const chat = { id: randomUUID() };
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: user.id, role: 'USER' });
    await tx.chatThread.create({
      data: {
        id: chat.id,
        userId: user.id,
        type: 'admin',
        adminRequestedAt: new Date(),
        adminUnreadSince: new Date(),
        unreadCount: 1,
      },
    });
    await tx.chatMessage.create({
      data: {
        threadId: chat.id,
        senderId: user.id,
        senderType: 'user',
        content: 'Where is my order?',
        createdAt: ago(minutesAgo + 1),
      },
    });
  });
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: admin.id, role: 'ADMIN' });
    await tx.chatMessage.create({
      data: {
        threadId: chat.id,
        senderId: admin.id,
        senderType: 'admin',
        content: 'Is it solved?',
        createdAt: ago(minutesAgo),
      },
    });
    await tx.chatThread.update({
      where: { id: chat.id },
      data: {
        adminJoinedAt: ago(minutesAgo),
        unreadCount: 0,
        adminRequestedAt: null,
        adminUnreadSince: null,
      },
    });
  });
  return { user, threadId: chat.id };
}

// the system warned of the close the given minutes ago
const warnedAgo = (threadId: string, minutes: number) =>
  asAdmin((tx) =>
    tx.chatThread.update({ where: { id: threadId }, data: { autoCloseWarnedAt: ago(minutes) } }),
  );

const run = (threadId: string) =>
  asAutomation('worker.chat_auto_close', () =>
    autoCloseSupportChats(log, { threadIds: [threadId] }),
  );

const chatOf = (threadId: string) =>
  asAdmin((tx) =>
    tx.chatThread.findUniqueOrThrow({
      where: { id: threadId },
      select: { status: true, closeOutcome: true, closedById: true, autoCloseWarnedAt: true },
    }),
  );

const serverMessagesOf = async (threadId: string) =>
  (
    await asAdmin((tx) =>
      tx.chatMessage.findMany({
        where: { threadId, senderType: 'system' },
        orderBy: { id: 'asc' },
        select: { content: true },
      }),
    )
  ).map((message) => message.content);

const systemLinesOf = (threadId: string) =>
  asAdmin((tx) =>
    tx.systemLog.findMany({
      where: { meta: { array_contains: [{ field: 'threadId', old: null, new: threadId }] } },
      orderBy: { id: 'asc' },
      select: { source: true, event: true, outcome: true, entityType: true, action: true },
    }),
  );

describe('the chats of the support the customer gives no answer in', () => {
  it('warns the customer 5 minutes before a wait of 15 ends, once', async () => {
    const { threadId } = await answeredChat(11);

    expect(await run(threadId)).toEqual({ warned: 1, closed: 0 });
    expect(await run(threadId)).toEqual({ warned: 0, closed: 0 });

    expect(await serverMessagesOf(threadId)).toEqual([
      'This conversation will be closed in 5 minutes if there is no reply.',
    ]);
    expect((await chatOf(threadId)).status).toBe('open');
    expect(await systemLinesOf(threadId)).toEqual([
      {
        source: 'worker.chat_auto_close',
        event: 'chat.close_warning',
        outcome: 'done',
        entityType: 'chat',
        action: 'CHAT_CLOSE',
      },
    ]);
  });

  it('leaves a chat whose wait has time before the warning', async () => {
    const { threadId } = await answeredChat(9);

    expect(await run(threadId)).toEqual({ warned: 0, closed: 0 });
  });

  it('closes a chat the customer was warned of, once its wait ran out: no reply, by the system', async () => {
    const { threadId } = await answeredChat(16);
    await warnedAgo(threadId, 5);

    expect(await run(threadId)).toEqual({ warned: 0, closed: 1 });

    expect(await chatOf(threadId)).toMatchObject({
      status: 'closed',
      closeOutcome: 'no_reply',
      closedById: null,
    });
    expect(await serverMessagesOf(threadId)).toEqual([
      `This conversation is closed. Conversation number: ${threadId}.`,
    ]);
    expect((await systemLinesOf(threadId)).map((line) => line.event)).toEqual(['chat.auto_close']);
  });

  // the worker was down when the warning was due: the customer still gets its minutes
  it('closes no sooner than the warning said, when it came late', async () => {
    const { threadId } = await answeredChat(20);
    await warnedAgo(threadId, 2);

    expect(await run(threadId)).toEqual({ warned: 0, closed: 0 });
    expect((await chatOf(threadId)).status).toBe('open');
  });

  // root shortened the wait after the warning: the warning promised the minutes of the setting in
  // force when it was given (the rows of shop_settings), not of the one in force now (answer 42 of
  // the check of the logic)
  it('closes no sooner than the warning said when root shortened the wait after it', async () => {
    const { threadId } = await answeredChat(16);
    await warnedAgo(threadId, 0);
    setShopSettings({ chatAutoCloseMinutes: 10 });

    const twoMinutesOn = await asAutomation('worker.chat_auto_close', () =>
      autoCloseSupportChats(log, { threadIds: [threadId], now: Date.now() + 2 * MINUTE }),
    );

    expect(twoMinutesOn).toEqual({ warned: 0, closed: 0 });
    expect((await chatOf(threadId)).status).toBe('open');
  });

  it('warns again for a new wait: a warning before the latest answer of an admin is of a wait before', async () => {
    const { threadId } = await answeredChat(16);
    await warnedAgo(threadId, 30);

    expect(await run(threadId)).toEqual({ warned: 1, closed: 0 });
    expect((await chatOf(threadId)).status).toBe('open');
  });

  it('leaves a chat the customer answered', async () => {
    const { user, threadId } = await answeredChat(30);
    await testTx(async (tx) => {
      await setUserContext(tx, { userId: user.id, role: 'USER' });
      await tx.chatMessage.create({
        data: {
          threadId,
          senderId: user.id,
          senderType: 'user',
          content: 'Not yet',
          createdAt: ago(20),
        },
      });
    });

    expect(await run(threadId)).toEqual({ warned: 0, closed: 0 });
  });

  it('warns 1 minute before a wait of 2 to 14 minutes ends, in the language of the customer', async () => {
    setShopSettings({ chatAutoCloseMinutes: 10 });
    const { threadId } = await answeredChat(9.5, { locale: 'uk' });

    expect(await run(threadId)).toEqual({ warned: 1, closed: 0 });
    expect(await serverMessagesOf(threadId)).toEqual([
      'Розмову буде завершено через 1 хвилину, якщо не буде відповіді.',
    ]);
  });

  it('closes a chat without a warning when the wait is one minute', async () => {
    setShopSettings({ chatAutoCloseMinutes: 1 });
    const { threadId } = await answeredChat(1.5);

    expect(await run(threadId)).toEqual({ warned: 0, closed: 1 });
    expect(await serverMessagesOf(threadId)).toEqual([
      `This conversation is closed. Conversation number: ${threadId}.`,
    ]);
  });

  // an admin closes the chat at the very moment the worker does (B6.7): one of them closes it, with
  // one message in the chat and one line of a journal; the other finds it closed
  it('closes once when an admin and the worker close the chat at the same time', async () => {
    const { threadId } = await answeredChat(16);
    await warnedAgo(threadId, 5);

    const [byAdmin, byWorker] = await Promise.allSettled([
      closeAdminChatThreadService({
        actorId: admin.id as never,
        actorRole: 'ADMIN',
        threadId,
        outcome: 'resolved',
      }),
      run(threadId),
    ]);

    const adminClosed = byAdmin.status === 'fulfilled';
    const workerClosed = byWorker.status === 'fulfilled' && byWorker.value.closed === 1;
    expect([adminClosed, workerClosed].filter(Boolean)).toHaveLength(1);
    if (!adminClosed) {
      expect(byAdmin).toMatchObject({ reason: { errorCode: 'CHAT_THREAD_ALREADY_CLOSED' } });
    }
    expect(await chatOf(threadId)).toMatchObject({
      status: 'closed',
      closeOutcome: adminClosed ? 'resolved' : 'no_reply',
      closedById: adminClosed ? admin.id : null,
    });
    expect(await serverMessagesOf(threadId)).toEqual([
      `This conversation is closed. Conversation number: ${threadId}.`,
    ]);
    const adminLines = await asAdmin((tx) =>
      tx.adminAuditLog.count({
        where: {
          event: 'chat.close',
          meta: { array_contains: [{ field: 'threadId', old: null, new: threadId }] },
        },
      }),
    );
    const systemLines = (await systemLinesOf(threadId)).filter(
      (line) => line.event === 'chat.auto_close',
    ).length;
    expect(adminLines + systemLines).toBe(1);
  });
});
