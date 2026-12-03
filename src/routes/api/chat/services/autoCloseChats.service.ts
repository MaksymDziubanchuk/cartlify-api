import { Prisma } from '@prisma/client';

import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { writeSystemFailure, writeSystemLog } from '@db/systemLog.helper.js';
import { failureCodeOf, failureOf } from '@helpers/failureOf.js';

import { chatWsBroadcaster } from '../ws/chatWs.broadcaster.js';
import { chatWsConnectionManager } from '../ws/chatWs.connectionManager.js';
import {
  closeChangesOf,
  closeSupportChat,
  closeWarningMinutesOf,
  customerLocaleOf,
  writeSystemMessage,
  type ChatClose,
} from './helpers/chatSupport.helper.js';

// The system closes a chat of the support the customer gives no answer in: the wait runs from the
// latest message of an admin (the customer's answer ends it, the next message of an admin starts
// a new one) for chatAutoCloseMinutes, and the customer is warned before it ends (5 minutes from a
// wait of 15, 1 minute from 2 to 14, not at 1), once a wait. A chat is closed only as long after its
// warning as the warning said (by the setting in force when it was given), also when the warning
// came late or the setting changed since. Each chat is its own step: its line of the system log,
// its failure written on its own, the others go on

type Log = { error: (obj: unknown, msg?: string) => void };

type Candidate = { id: string };

type Wait = {
  userId: number;
  status: 'open' | 'closed';
  // the latest message of a person in the chat, an admin's or the customer's
  lastSenderType: 'user' | 'admin' | null;
  lastAt: Date | null;
  warnedAt: Date | null;
  // chatAutoCloseMinutes when the customer was warned: its row of that moment, the rows of the data
  // of the shop are only added (db/03); null without a row then
  warnedMinutes: number | null;
};

const MINUTE = 60_000;

const TX = {
  maxRetries: 3,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 1500,
  timeout: 10_000,
};

// the open chats an admin answered last, long enough ago to warn or to close
async function candidatesOf(since: Date, threadIds: string[] | undefined): Promise<Candidate[]> {
  return tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<Candidate[]>`
      SELECT t.id::text AS id
      FROM cartlify.chat_threads AS t
      CROSS JOIN LATERAL (
        SELECT m."senderType", m."createdAt"
        FROM cartlify.chat_messages AS m
        WHERE m."threadId" = t.id AND m."senderType" IN ('user', 'admin')
        ORDER BY m.id DESC
        LIMIT 1
      ) AS last
      WHERE t.status = 'open'
        AND t.type = 'admin'
        AND t."adminJoinedAt" IS NOT NULL
        AND last."senderType" = 'admin'
        AND last."createdAt" <= (${since.toISOString()}::timestamptz AT TIME ZONE 'UTC')
        ${threadIds === undefined ? Prisma.empty : Prisma.sql`AND t.id = ANY(${threadIds}::uuid[])`}
      ORDER BY t.id
    `;
  }, TX);
}

// the wait of a chat under its lock: the customer may have answered since it was found
async function waitOf(db: Prisma.TransactionClient, threadId: string): Promise<Wait | null> {
  const [row] = await db.$queryRaw<Wait[]>`
    SELECT
      t."userId",
      t.status,
      t."autoCloseWarnedAt" AS "warnedAt",
      (
        SELECT (s.value #>> '{}')::int
        FROM cartlify.shop_settings AS s
        WHERE s.key = 'chatAutoCloseMinutes'
          AND jsonb_typeof(s.value) = 'number'
          AND s."createdAt" <= t."autoCloseWarnedAt"
        ORDER BY s.id DESC
        LIMIT 1
      ) AS "warnedMinutes",
      last."senderType" AS "lastSenderType",
      last."createdAt" AS "lastAt"
    FROM cartlify.chat_threads AS t
    LEFT JOIN LATERAL (
      SELECT m."senderType", m."createdAt"
      FROM cartlify.chat_messages AS m
      WHERE m."threadId" = t.id AND m."senderType" IN ('user', 'admin')
      ORDER BY m.id DESC
      LIMIT 1
    ) AS last ON true
    WHERE t.id = ${threadId}::uuid
    FOR UPDATE OF t
  `;
  return row ?? null;
}

// one chat: closed, warned, or left as it is
async function stepOf(
  threadId: string,
  minutes: number,
  warnBefore: number,
  now: number,
): Promise<'closed' | 'warned' | null> {
  const outcome = await tx(async (db) => {
    await setAdminContext(db);
    await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

    const wait = await waitOf(db, threadId);
    if (!wait || wait.status !== 'open' || wait.lastSenderType !== 'admin' || !wait.lastAt) {
      return null;
    }

    const waited = now - wait.lastAt.getTime();
    const warned = wait.warnedAt !== null && wait.warnedAt.getTime() >= wait.lastAt.getTime();

    // the warning said how many minutes were left, by the setting in force when it was given: a
    // setting root changed since closes the chat no sooner than that
    const promised = warned ? closeWarningMinutesOf(wait.warnedMinutes ?? minutes) : null;

    const due =
      waited >= minutes * MINUTE &&
      (promised === null ? warnBefore === 0 : now - wait.warnedAt!.getTime() >= promised * MINUTE);

    if (due) {
      const close: ChatClose = {
        outcome: 'no_reply',
        note: null,
        orderId: null,
        returnId: null,
        closedById: null,
      };
      const closed = await closeSupportChat(db, { id: threadId, userId: wait.userId }, close);
      await writeSystemLog(db, {
        entityType: 'chat',
        entityId: null,
        action: 'CHAT_CLOSE',
        event: 'chat.auto_close',
        changes: closeChangesOf(threadId, wait.userId, close),
      });
      return { kind: 'closed' as const, ...closed };
    }

    if (warnBefore > 0 && !warned && waited >= (minutes - warnBefore) * MINUTE) {
      const locale = await customerLocaleOf(db, wait.userId);
      const message = await writeSystemMessage(
        db,
        threadId,
        t('chatSupport.closeWarning', locale, { count: warnBefore }),
      );
      await db.chatThread.update({
        where: { id: threadId },
        data: { autoCloseWarnedAt: new Date(now) },
      });
      await writeSystemLog(db, {
        entityType: 'chat',
        entityId: null,
        action: 'CHAT_CLOSE',
        event: 'chat.close_warning',
        changes: [
          { field: 'threadId', old: null, new: threadId },
          { field: 'customerId', old: null, new: wait.userId },
          { field: 'closesInMinutes', old: null, new: warnBefore },
        ],
      });
      return { kind: 'warned' as const, message };
    }

    return null;
  }, TX);

  if (!outcome) return null;

  // the chat sees the warning, or that it is closed: the customer starts a new one with the
  // assistant
  chatWsBroadcaster.broadcastToThread(threadId, { type: 'message:new', payload: outcome.message });
  if (outcome.kind === 'closed') {
    chatWsBroadcaster.broadcastToThread(threadId, {
      type: 'thread:closed',
      payload: { threadId, closedAt: outcome.thread.closedAt },
    });
    chatWsConnectionManager.removeThread(threadId);
  }

  return outcome.kind;
}

// one pass of the worker; threadIds keeps a run to the given chats and now sets the clock of the
// pass (a test runs its own chats, the minutes later it needs)
export async function autoCloseSupportChats(
  log: Log,
  opts: { threadIds?: string[]; now?: number } = {},
): Promise<{ warned: number; closed: number }> {
  const minutes = shopSettings().chatAutoCloseMinutes;
  const warnBefore = closeWarningMinutesOf(minutes);
  const now = opts.now ?? Date.now();
  const counts = { warned: 0, closed: 0 };

  const since = new Date(now - (minutes - warnBefore) * MINUTE);
  for (const { id } of await candidatesOf(since, opts.threadIds)) {
    try {
      const done = await stepOf(id, minutes, warnBefore, now);
      if (done) counts[done] += 1;
    } catch (err: unknown) {
      // the chat stays open and the next pass tries again
      log.error({ ...failureOf(err), threadId: id }, 'a chat of the support was not closed');
      await writeSystemFailure(
        {
          entityType: 'chat',
          entityId: null,
          action: 'CHAT_CLOSE',
          event: 'chat.auto_close',
          changes: [{ field: 'threadId', old: null, new: id }],
        },
        failureCodeOf(err),
      ).catch((logErr: unknown) =>
        log.error(failureOf(logErr), 'the failure was not written to the system log'),
      );
    }
  }

  return counts;
}
