import type { FastifyBaseLogger } from 'fastify';

import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { blockedEmailHashOf } from '@helpers/blockedEmail.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { closeAllSessions } from '@routes/api/auth/services/helpers/tokenRotation.helper.js';
import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';
import {
  buildAccountBlockedTemplate,
  type BlockReason,
} from '@services/email/templates/users/accountBlocked.template.js';
import { BadRequestError, ConflictError, NotFoundError } from '@utils/errors.js';

import type { MessageResponseDto } from 'types/common.js';
import type { UserId } from 'types/ids.js';

type Log = Pick<FastifyBaseLogger, 'error' | 'warn'>;

// Root blocks an account (decision 17 of the check of the logic): no session opens for it (the
// database refuses the row of a session, ACCOUNT_BLOCKED), every open one ends, no new order, no new
// registration with its address; what is open (orders, statements, money) goes on to its end. The
// person is mailed why: the reason of the list and the note of root (tried again by the worker of the
// money when it fails: services/email/mailDuty.ts). The row keeps the keyed hash of the address
// (helpers/blockedEmail.ts): the same mailbox written another way is closed to a registration and to
// another account while the block stands. A line in the admin log. Root is never blocked, an account
// that is gone is not found
export async function blockUser(args: {
  actorId: UserId;
  userId: number;
  reason: BlockReason;
  note: string | null;
  log: Log;
}): Promise<MessageResponseDto> {
  const note = args.note?.trim() || null;
  const now = new Date();

  await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: 'ROOT' });
    const user = await db.user.findUnique({
      where: { id: args.userId },
      select: {
        role: true,
        email: true,
        name: true,
        locale: true,
        deletedAt: true,
        blockedAt: true,
      },
    });
    if (!user || user.deletedAt) throw new NotFoundError('USER_NOT_FOUND');
    if (user.role !== 'USER') throw new BadRequestError('USER_NOT_BLOCKABLE');
    if (user.blockedAt) throw new ConflictError('USER_ALREADY_BLOCKED');

    await db.user.update({
      where: { id: args.userId },
      data: {
        blockedAt: now,
        blockReason: args.reason,
        blockNote: note,
        blockedEmailHash: blockedEmailHashOf(user.email),
      },
      select: { id: true },
    });
    await closeAllSessions(db, { userId: args.userId, at: now });
    await writeAdminAuditLog(db, {
      actorId: args.actorId,
      actorRole: 'ROOT',
      entityType: 'user',
      entityId: args.userId,
      action: 'OTHER',
      event: 'user.block',
      changes: [
        { field: 'blockReason', old: null, new: args.reason },
        ...(note ? [{ field: 'blockNote', old: null, new: note }] : []),
      ],
    });
  });

  chatWsConnectionManager.closeActor(args.userId, 'SESSION_CLOSED');

  await sendAccountBlockedEmail(args.userId, args.log);

  return { message: 'The account is blocked' };
}

// the mail of a blocked account, built from the row as it is now: an account let in again or
// deleted meanwhile is mailed nothing
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendAccountBlockedEmail(userId: number, log: Log): Promise<void> {
  await whileOwed({ kind: 'user.blocked', args: [userId] }, () =>
    sendAccountBlockedEmailOnce(userId, log),
  );
}

async function sendAccountBlockedEmailOnce(userId: number, log: Log): Promise<void> {
  try {
    const person = await tx(async (db) => {
      await setAdminContext(db);
      return db.user.findUnique({
        where: { id: userId },
        select: {
          email: true,
          name: true,
          locale: true,
          deletedAt: true,
          blockedAt: true,
          blockReason: true,
          blockNote: true,
        },
      });
    });
    if (!person?.blockedAt || !person.blockReason || person.deletedAt) return;

    const mail = buildAccountBlockedTemplate({
      reason: person.blockReason as BlockReason,
      note: person.blockNote,
      userName: person.name ?? '',
      appName: shopSettings().shopName,
      logoUrl: shopSettings().logoUrl,
      locale: mailLocaleOf(person.locale),
    });
    await sendEmail({
      mail: 'accountBlocked',
      to: person.email,
      ...mail,
    });
  } catch (err) {
    await queueDutyMail(
      { kind: 'user.blocked', args: [userId] },
      { entityType: 'user', entityId: userId },
      log,
    );
    log.error({ err, userId }, 'the mail of a blocked account was not sent');
  }
}

// root lets a blocked account in again: it logs in and orders as before. An account deleted while it
// was blocked keeps the hash of its address to close it to a new account: the block taken back (a
// mistake) frees the address, the person may register again
export async function unblockUser(args: {
  actorId: UserId;
  userId: number;
}): Promise<MessageResponseDto> {
  await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: 'ROOT' });
    const user = await db.user.findUnique({
      where: { id: args.userId },
      select: { blockedAt: true, blockReason: true, blockedEmailHash: true },
    });
    if (!user) throw new NotFoundError('USER_NOT_FOUND');
    if (!user.blockedAt && !user.blockedEmailHash) throw new ConflictError('USER_NOT_BLOCKED');

    await db.user.update({
      where: { id: args.userId },
      data: { blockedAt: null, blockReason: null, blockNote: null, blockedEmailHash: null },
      select: { id: true },
    });
    await writeAdminAuditLog(db, {
      actorId: args.actorId,
      actorRole: 'ROOT',
      entityType: 'user',
      entityId: args.userId,
      action: 'OTHER',
      event: 'user.unblock',
      changes: [{ field: 'blockReason', old: user.blockReason, new: null }],
    });
  });

  return { message: 'The account is not blocked any more' };
}
