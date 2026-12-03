import type { FastifyBaseLogger } from 'fastify';
import type { Prisma, Role } from '@prisma/client';
import { shopSettings } from '@config/shopSettings.js';
import { newRecoveryCodes, recoveryCodeHash } from '@helpers/twoFactor/recoveryCodes.js';
import { matchTotpCode, newTotpSecret, otpauthUrl } from '@helpers/twoFactor/totp.js';
import {
  decryptTwoFactorSecret,
  encryptTwoFactorSecret,
} from '@helpers/twoFactor/twoFactorKeys.js';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '@utils/errors.js';

import { currentSessionIdOf } from './sessions.service.js';
import { closeAllSessions } from './helpers/tokenRotation.helper.js';
import { sendTwoFactorNoticeEmail } from './helpers/sendTwoFactorNoticeEmail.helper.js';
import { type TwoFactorTicket } from './helpers/twoFactorTicket.helper.js';
import {
  isStaff,
  lockRow,
  liveDevices,
  deviceOfCookie,
  lockSessionCount,
  assertSessionNotPaused,
  takeSessionProof,
  accountLineOf,
  failedCodeOf,
  asAccount,
  type TwoFactorProof,
} from './helpers/twoFactorProof.helper.js';
import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';

// the second step of an admin or root in their own account: where it stands, the trusted
// browsers, the recovery codes and another application

// a login with a recovery code lets the move to a new app go without another proof this long
const RECENT_RECOVERY_LOGIN_MS = 10 * 60 * 1000;

type Tx = Prisma.TransactionClient;
// sessionId: the session of the request (src/middlewares/auth.ts)
type Actor = { id: number; role: Role; sessionId?: string | undefined };

// the session the step that ends the other sessions keeps
const ownSessionOf = (actor: Actor): string => {
  if (!actor.sessionId) throw new UnauthorizedError('LOGIN_REQUIRED');
  return actor.sessionId;
};

const requireRow = async (tx: Tx, userId: number) => {
  const row = await lockRow(tx, userId);
  // an access token of a session from before the second step, or of a reset one
  if (!row) throw new NotFoundError('TWO_FACTOR_NOT_FOUND');
  return row;
};

export type TwoFactorStatus = {
  enabledAt: Date;
  recoveryCodesLeft: number;
  devices: {
    id: string;
    label: string;
    createdAt: string;
    lastUsedAt: string;
    expiresAt: string;
    current: boolean;
  }[];
};

// the second step of the account as its profile shows it: the browsers without their tokens
export async function twoFactorStatus(
  actor: Actor,
  deviceCookie: string | undefined,
): Promise<TwoFactorStatus> {
  return asAccount(actor, async (tx) => {
    const row = await requireRow(tx, actor.id);
    const now = new Date();
    const devices = liveDevices(row.trustedDevices, now);
    const current = deviceOfCookie(devices, deviceCookie);

    return {
      enabledAt: row.enabledAt,
      recoveryCodesLeft: row.recoveryCodes.length,
      devices: devices.map(({ id, label, createdAt, lastUsedAt, expiresAt }) => ({
        id,
        label,
        createdAt,
        lastUsedAt,
        expiresAt,
        current: id === current?.id,
      })),
    };
  });
}

// the admin no longer trusts a browser: it may be in other hands, so it goes the way a change of
// the password goes. Every other session of the account ends and every trusted browser is
// forgotten, the one of this session too (closeAllSessions): the code is asked on each at its next
// login; this session goes on
export async function forgetTrustedDevice(actor: Actor, deviceId: string): Promise<void> {
  const keepSessionId = ownSessionOf(actor);

  await asAccount(actor, async (tx) => {
    const row = await requireRow(tx, actor.id);
    const device = row.trustedDevices.find((one) => one.id === deviceId);
    if (!device) return new NotFoundError('TRUSTED_DEVICE_NOT_FOUND');

    await closeAllSessions(tx, { userId: actor.id, at: new Date(), keepSessionId });
    await accountLineOf(tx, actor.id, 'two_factor.device_forget', {
      field: 'trustedDevice',
      old: device.label,
      new: null,
    });
    return undefined;
  });

  // after the commit: the chat sockets close with the other sessions (the one of this browser
  // connects again with its session, which goes on)
  chatWsConnectionManager.closeActor(actor.id, 'SESSION_CLOSED');
}

// a new set of recovery codes for a code of the app; the old ones stop working
export async function renewRecoveryCodes(actor: Actor, code: string): Promise<string[]> {
  const now = new Date();
  const codes = newRecoveryCodes();

  return asAccount(actor, async (tx) => {
    const session = await lockSessionCount(tx, actor.id, actor.sessionId);
    const row = await requireRow(tx, actor.id);
    assertSessionNotPaused(session, now);

    const taken = await takeSessionProof(tx, row, session, { code }, now, { recovery: false });
    if (!taken.ok) {
      await failedCodeOf(tx, actor.id, taken.error);
      return taken.error;
    }

    await tx.userTwoFactor.update({
      where: { userId: actor.id },
      data: { recoveryCodes: codes.map(recoveryCodeHash), usedRecoveryCodes: [] },
    });
    await accountLineOf(tx, actor.id, 'two_factor.recovery_renew', {
      field: 'recoveryCodes',
      old: row.recoveryCodes.length,
      new: codes.length,
    });
    return codes;
  });
}

// whether this session was opened by a recovery code in the last minutes: that login proved the
// person, the move to a new app asks nothing more. Another session of the account (a stolen one)
// gets no such way
async function recentRecoveryLogin(
  tx: Tx,
  actor: Actor,
  now: Date,
  refreshToken: string | undefined,
): Promise<boolean> {
  const sessionId = await currentSessionIdOf(tx, actor.id, refreshToken);
  if (!sessionId) return false;

  const since = now.getTime() - RECENT_RECOVERY_LOGIN_MS;
  const row = await tx.userTwoFactor.findUnique({
    where: { userId: actor.id },
    select: { recoveryLoginAt: true, recoveryLoginSessionId: true },
  });
  return (
    row?.recoveryLoginSessionId === sessionId &&
    row.recoveryLoginAt !== null &&
    row.recoveryLoginAt.getTime() > since
  );
}

// the move to a new app: a code of the old app or a recovery code proves the person (none needed
// right after a login with a recovery code); the new secret waits in the ticket
export async function startTwoFactorReplace(
  actor: Actor,
  proof: TwoFactorProof,
  refreshToken?: string,
): Promise<{ ticket: TwoFactorTicket; otpauthUrl: string; secret: string }> {
  if (!isStaff(actor.role)) throw new ForbiddenError('INSUFFICIENT_ROLE');
  const now = new Date();

  const email = await asAccount(actor, async (tx) => {
    const session = await lockSessionCount(tx, actor.id, actor.sessionId);
    const row = await requireRow(tx, actor.id);
    assertSessionNotPaused(session, now);

    const found = await tx.user.findUnique({ where: { id: actor.id }, select: { email: true } });
    if (!found) throw new NotFoundError('TWO_FACTOR_NOT_FOUND');

    if (
      !proof.code &&
      !proof.recoveryCode &&
      (await recentRecoveryLogin(tx, actor, now, refreshToken))
    ) {
      return found.email;
    }

    // a used recovery code changes nothing
    const taken = await takeSessionProof(tx, row, session, proof, now, { recovery: true });
    if (!taken.ok) await failedCodeOf(tx, actor.id, taken.error);
    return taken.ok ? found.email : taken.error;
  });

  const secret = newTotpSecret();

  return {
    ticket: {
      userId: actor.id,
      role: actor.role,
      stage: 'replace',
      event: 'login.password',
      rememberMe: false,
      pending: encryptTwoFactorSecret(secret),
    },
    otpauthUrl: otpauthUrl({ secret, issuer: shopSettings().shopName, account: email }),
    secret,
  };
}

// the first code of the new app makes it the one: the old app stops working; the phone of the old
// app may be in other hands, so every other session ends and every trusted browser is forgotten
// (closeAllSessions, as a change of the password); this session goes on, and the owner gets a mail
export async function confirmTwoFactorReplace(
  actor: Actor,
  ticket: TwoFactorTicket,
  code: string,
  log: FastifyBaseLogger,
): Promise<void> {
  if (ticket.userId !== actor.id || !ticket.pending) {
    throw new UnauthorizedError('TWO_FACTOR_TICKET_INVALID');
  }
  const keepSessionId = ownSessionOf(actor);

  const now = new Date();
  const step = matchTotpCode(decryptTwoFactorSecret(ticket.pending), code, {
    lastUsedStep: 0,
    nowMs: now.getTime(),
  });
  if (step === null) throw new UnauthorizedError('TWO_FACTOR_CODE_INVALID');

  const owner = await asAccount(actor, async (tx) => {
    await requireRow(tx, actor.id);
    await tx.userTwoFactor.update({
      where: { userId: actor.id },
      data: {
        secretEnc: ticket.pending!,
        lastUsedStep: step,
        failedCodes: 0,
        pausedUntil: null,
      },
    });
    // the browsers trusted while the old app was in use go with the other sessions
    await closeAllSessions(tx, { userId: actor.id, at: now, keepSessionId });
    await accountLineOf(tx, actor.id, 'two_factor.replace', {
      field: 'twoFactorApp',
      old: 'replaced',
      new: 'new',
    });
    // where the mail below goes, and in which language
    return tx.user.findUniqueOrThrow({
      where: { id: actor.id },
      select: { email: true, name: true, locale: true },
    });
  });

  // after the commit: the chat sockets close with the other sessions (the one of this browser
  // connects again with its session, which goes on)
  chatWsConnectionManager.closeActor(actor.id, 'SESSION_CLOSED');

  // the owner learns that another app is the one now. After the commit; a failure of the mail is
  // only logged, the new app stands
  await sendTwoFactorNoticeEmail(
    {
      kind: 'replaced',
      to: owner.email,
      at: now,
      userName: owner.name,
      locale: owner.locale,
    },
    log,
  );
}
