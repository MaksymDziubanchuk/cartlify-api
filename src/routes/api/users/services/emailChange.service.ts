import type { FastifyBaseLogger } from 'fastify';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { getPgMessage, tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import {
  makeManageSalt,
  manageHashOf,
  manageTokenOf,
  unsubscribeTokenOf,
} from '@helpers/newsletterTokens.js';
import { createPlaceholder } from '@helpers/placeholder.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { hashToken } from '@helpers/tokenHash.js';
import { assertEmail } from '@helpers/validateEmail.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { insertAccountLog } from '@routes/api/auth/services/helpers/accountLog.helper.js';
import { isEmailHeld } from '@routes/api/auth/services/helpers/emailHeld.helper.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { closeAllSessions } from '@routes/api/auth/services/helpers/tokenRotation.helper.js';
import {
  assertSessionNotPaused,
  failedCodeOf,
  isStaff,
  lockRow,
  lockSessionCount,
  takeSessionProof,
} from '@routes/api/auth/services/helpers/twoFactorProof.helper.js';
import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';
import {
  buildEmailChangeTemplate,
  type EmailChangeKind,
} from '@services/email/templates/auth/emailChange.template.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '@utils/errors.js';

import type { MessageResponseDto } from 'types/common.js';
import type { Role } from 'types/user.js';

type Log = Pick<FastifyBaseLogger, 'error' | 'warn'>;

// a login of this browser this recent asks for the change, from a session that is still open: a
// stolen old session, or one the owner closed a minute ago, cannot move the account to another
// mailbox. An admin and root type the code of their second step with the request as well: a trusted
// browser opened their session without it
const RECENT_LOGIN_MAX_AGE_MS = 10 * 60_000;
// the days the link "this is not me" brings the address before a change back
const UNDO_DAYS = 7;

// The change of the email of an account (decision 16 of the check of the logic): asked from a fresh
// login, confirmed by the link sent to the new address, told to the address before it with the link
// "this is not me" that brings it back for some days; every session of the account ends with each
// step, and each is a line of the journal of the account. While that link is open the account takes
// no other change and nobody else takes the address before the change (cartlify.email_held), so the
// link always can bring it back; a blocked account changes nothing; the subscription to the
// newsletters and the contact of the statements of return follow the address

// the mail to the address before the change is owed: it stands in the queue of the mails tried
// again while it goes (whileOwed)
async function mailLink(
  kind: EmailChangeKind,
  to: string,
  token: string,
  user: { name: string | null; locale: string | null },
  newEmail: string,
  log: Log,
  userId: number,
): Promise<void> {
  const once = () => mailLinkOnce(kind, to, token, user, newEmail, log, userId);
  if (kind !== 'changed') return once();
  await whileOwed({ kind: 'user.email_changed', args: [userId] }, once);
}

async function mailLinkOnce(
  kind: EmailChangeKind,
  to: string,
  token: string,
  user: { name: string | null; locale: string | null },
  newEmail: string,
  log: Log,
  userId: number,
): Promise<void> {
  const page = kind === 'confirm' ? env.WEB_PAGE_EMAIL_CHANGE : env.WEB_PAGE_EMAIL_UNDO;
  const mail = buildEmailChangeTemplate({
    kind,
    linkUrl: webPageUrl(page, { fragment: { token } }),
    newEmail,
    userName: user.name ?? '',
    appName: shopSettings().shopName,
    logoUrl: shopSettings().logoUrl,
    locale: mailLocaleOf(user.locale),
  });
  try {
    await sendEmail({
      mail: 'emailChange',
      to,
      ...mail,
    });
  } catch (err) {
    // the step is done. The link that confirms: the person asks again (a new link). The mail to the
    // address before the change is the owner's only way back: tried again by the worker of the money
    // (services/email/mailDuty.ts) with a new link, as the database keeps only the hash of this one
    if (kind === 'changed') {
      await queueDutyMail(
        { kind: 'user.email_changed', args: [userId] },
        { entityType: 'user', entityId: userId },
        log,
      );
    }
    log.error({ err, userId, kind }, 'a mail of the change of the email was not sent');
  }
}

// the mail to the address before a change tried again: its link "this is not me" is made anew (the
// one before stops) with the deadline it had, so the address before is held no longer than it was;
// nothing is sent once that link is used or over, or the account is gone
export async function resendEmailChanged(userId: number, log: Log): Promise<void> {
  const told = await tx(async (db) => {
    await setAdminContext(db);
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { email: true, previousEmail: true, name: true, locale: true, deletedAt: true },
    });
    const open = await db.userToken.findFirst({
      where: {
        userId,
        type: 'EMAIL_CHANGE_UNDO',
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { id: 'desc' },
      select: { id: true, expiresAt: true },
    });
    if (!user || user.deletedAt || !user.previousEmail || !open) return null;

    const token = createPlaceholder();
    await db.userToken.update({ where: { id: open.id }, data: { usedAt: new Date() } });
    await db.userToken.create({
      data: {
        userId,
        type: 'EMAIL_CHANGE_UNDO',
        token: hashToken(token),
        expiresAt: open.expiresAt,
      },
    });
    return { to: user.previousEmail, token, user, newEmail: user.email };
  });
  if (!told) return;

  await mailLink('changed', told.to, told.token, told.user, told.newEmail, log, userId);
}

// POST /api/users/me/email: the new address gets the link that confirms it; the account keeps its
// email until then
export async function requestEmailChange(args: {
  userId: number;
  role: Role;
  sessionId: string | undefined;
  newEmail: string;
  // the code of the app of the second step: an admin and root type it, a customer has none
  code?: string | undefined;
  log: Log;
}): Promise<MessageResponseDto> {
  const newEmail = args.newEmail?.trim().toLowerCase();
  if (!newEmail) throw new BadRequestError('EMAIL_REQUIRED');
  assertEmail(newEmail);

  const job = await tx(async (db) => {
    await setUserContext(db, { userId: args.userId, role: args.role });
    const user = await db.user.findUnique({
      where: { id: args.userId },
      select: { email: true, name: true, locale: true, deletedAt: true, blockedAt: true },
    });
    if (!user || user.deletedAt) throw new NotFoundError('USER_NOT_FOUND');
    // the access token of a blocked account lives some minutes on: its email stays its email
    if (user.blockedAt) throw new ForbiddenError('ACCOUNT_BLOCKED');
    if (user.email === newEmail) throw new BadRequestError('EMAIL_SAME');

    // the session of this browser: still open, and opened by a login in the last minutes
    const open = args.sessionId
      ? await db.userToken.findFirst({
          where: {
            userId: args.userId,
            type: 'REFRESH_TOKEN',
            sessionId: args.sessionId,
            usedAt: null,
            expiresAt: { gt: new Date() },
          },
          select: { id: true },
        })
      : null;
    const opened =
      open && args.sessionId
        ? await db.userToken.aggregate({
            where: { userId: args.userId, type: 'REFRESH_TOKEN', sessionId: args.sessionId },
            _min: { createdAt: true },
          })
        : null;
    const openedAt = opened?._min.createdAt ?? null;
    if (!openedAt || Date.now() - openedAt.getTime() > RECENT_LOGIN_MAX_AGE_MS) {
      throw new ForbiddenError('RECENT_LOGIN_REQUIRED');
    }

    // an admin and root prove the second step with the request itself; a wrong code is counted on
    // the session (the count commits, the refusal is thrown after it)
    if (isStaff(args.role)) {
      const now = new Date();
      const session = await lockSessionCount(db, args.userId, args.sessionId);
      const row = await lockRow(db, args.userId);
      if (!row) throw new NotFoundError('TWO_FACTOR_NOT_FOUND');
      assertSessionNotPaused(session, now);
      const taken = await takeSessionProof(db, row, session, { code: args.code }, now, {
        recovery: false,
      });
      if (!taken.ok) {
        await failedCodeOf(db, args.userId, taken.error);
        return taken.error;
      }
    }

    await db.user.update({
      where: { id: args.userId },
      data: { pendingEmail: newEmail },
      select: { id: true },
    });

    // the link is the system's to write; the older links of a change close
    await setAdminContext(db);
    // the link "this is not me" of the change before this one is open: a second change would close
    // the way back of the first (a thief changes twice and the owner's link is dead)
    const undoOpen = await db.userToken.count({
      where: {
        userId: args.userId,
        type: 'EMAIL_CHANGE_UNDO',
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
    if (undoOpen) throw new ConflictError('EMAIL_CHANGE_UNDO_OPEN');
    const taken = await db.user.count({ where: { email: newEmail, NOT: { id: args.userId } } });
    if (taken || (await isEmailHeld(db, newEmail, args.userId))) {
      throw new ConflictError('EMAIL_ALREADY_IN_USE');
    }
    await db.userToken.updateMany({
      where: { userId: args.userId, type: 'EMAIL_CHANGE', usedAt: null },
      data: { usedAt: new Date() },
    });
    const token = createPlaceholder();
    await db.userToken.create({
      data: {
        userId: args.userId,
        type: 'EMAIL_CHANGE',
        token: hashToken(token),
        expiresAt: new Date(Date.now() + env.VERIFY_TTL_MS),
      },
    });
    await insertAccountLog(db, { userId: args.userId, event: 'email.change_request' });
    return { token, user };
  });
  if (job instanceof AppError) throw job;

  await mailLink('confirm', newEmail, job.token, job.user, newEmail, args.log, args.userId);
  return { message: 'A link to confirm the new email was sent to it' };
}

// the refusals of the database of a step by a link
const LINK_REFUSALS: Record<string, () => AppError> = {
  EMAIL_ALREADY_IN_USE: () => new ConflictError('EMAIL_ALREADY_IN_USE'),
  EMAIL_CHANGE_UNDO_OPEN: () => new ConflictError('EMAIL_CHANGE_UNDO_OPEN'),
  ACCOUNT_BLOCKED: () => new ForbiddenError('ACCOUNT_BLOCKED'),
};

const LINK_OF = {
  auth_confirm_email_change: 'EMAIL_CHANGE',
  auth_undo_email_change: 'EMAIL_CHANGE_UNDO',
} as const;

// a step by a link: the database takes it (null: no open link), every session ends after it, and
// the subscription to the newsletters of the account follows its address (the one it had before
// the step ends there, the account is subscribed at the new one)
async function takeLink(
  fn: keyof typeof LINK_OF,
  token: string,
  then: (db: Parameters<Parameters<typeof tx>[0]>[0], userId: number) => Promise<void>,
): Promise<number> {
  const clean = token?.trim();
  if (!clean) throw new BadRequestError('TOKEN_REQUIRED');
  try {
    const userId = await tx(async (db) => {
      await setAdminContext(db);
      // the address the account leaves with the step
      const holder = await db.userToken.findFirst({
        where: { token: hashToken(clean), type: LINK_OF[fn] },
        select: { userId: true, user: { select: { email: true, pendingEmail: true } } },
      });
      // the address asked for may have been closed since the request (the address of a blocked
      // account deleted meanwhile): the database knows only the accounts, the keyed hash is the app's
      if (
        fn === 'auth_confirm_email_change' &&
        holder?.user.pendingEmail &&
        (await isEmailHeld(db, holder.user.pendingEmail, holder.userId))
      ) {
        throw new ConflictError('EMAIL_ALREADY_IN_USE');
      }
      const [row] = await db.$queryRawUnsafe<{ userId: number | null }[]>(
        `select cartlify.${fn}($1::text) as "userId"`,
        hashToken(clean),
      );
      const id = row?.userId ?? null;
      if (!id) throw new BadRequestError('EMAIL_CHANGE_TOKEN_INVALID_OR_EXPIRED');
      await closeAllSessions(db, { userId: id, at: new Date() });
      if (holder) {
        const salt = makeManageSalt();
        await db.$executeRaw`
          select cartlify.newsletter_follow_email_change(
            ${id}::int, ${holder.user.email}::text, ${salt}::text,
            ${manageHashOf(manageTokenOf(salt))}::text,
            ${manageHashOf(unsubscribeTokenOf(salt))}::text,
            ${fn === 'auth_undo_email_change'}::boolean
          )
        `;
      }
      await then(db, id);
      return id;
    });
    chatWsConnectionManager.closeActor(userId, 'SESSION_CLOSED');
    return userId;
  } catch (err) {
    const refusal = LINK_REFUSALS[getPgMessage(err) ?? ''];
    if (refusal) throw refusal();
    throw err;
  }
}

// POST /api/users/email/confirm: the new address is the email of the account; the address before it
// is told, with the link "this is not me"
export async function confirmEmailChange(args: {
  token: string;
  log: Log;
}): Promise<MessageResponseDto> {
  let told: {
    to: string;
    token: string;
    user: { name: string | null; locale: string | null };
    newEmail: string;
  } | null = null;
  const userId = await takeLink('auth_confirm_email_change', args.token, async (db, id) => {
    const user = await db.user.findUniqueOrThrow({
      where: { id },
      select: { email: true, previousEmail: true, name: true, locale: true },
    });
    const undo = createPlaceholder();
    await db.userToken.create({
      data: {
        userId: id,
        type: 'EMAIL_CHANGE_UNDO',
        token: hashToken(undo),
        expiresAt: new Date(Date.now() + UNDO_DAYS * 86_400_000),
      },
    });
    await insertAccountLog(db, { userId: id, event: 'email.change' });
    if (user.previousEmail) {
      told = { to: user.previousEmail, token: undo, user, newEmail: user.email };
    }
  });

  if (told) {
    const { to, token, user, newEmail } = told;
    await mailLink('changed', to, token, user, newEmail, args.log, userId);
  }
  return { message: 'The email of the account changed' };
}

// POST /api/users/email/undo: the address before the change is the email of the account again
export async function undoEmailChange(args: { token: string }): Promise<MessageResponseDto> {
  await takeLink('auth_undo_email_change', args.token, async (db, id) => {
    await insertAccountLog(db, { userId: id, event: 'email.change_undo' });
  });
  return { message: 'The email of the account is the one before the change again' };
}
