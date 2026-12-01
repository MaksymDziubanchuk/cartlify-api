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
import { type TwoFactorTicket } from './helpers/twoFactorTicket.helper.js';
import {
  isStaff,
  lockRow,
  liveDevices,
  devicesJson,
  deviceOfCookie,
  assertNotPaused,
  takeProof,
  accountLineOf,
  failedCodeOf,
  asAccount,
  type TwoFactorProof,
} from './helpers/twoFactorProof.helper.js';

// the second step of an admin or root in their own account: where it stands, the trusted
// browsers, the recovery codes and another application

// a login with a recovery code lets the move to a new app go without another proof this long
const RECENT_RECOVERY_LOGIN_MS = 10 * 60 * 1000;

type Tx = Prisma.TransactionClient;
type Actor = { id: number; role: Role };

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

// the admin no longer trusts a browser: the code is asked on it at the next login
export async function forgetTrustedDevice(actor: Actor, deviceId: string): Promise<void> {
  await asAccount(actor, async (tx) => {
    const row = await requireRow(tx, actor.id);
    const device = row.trustedDevices.find((one) => one.id === deviceId);
    if (!device) return new NotFoundError('TRUSTED_DEVICE_NOT_FOUND');

    await tx.userTwoFactor.update({
      where: { userId: actor.id },
      data: {
        trustedDevices: devicesJson(row.trustedDevices.filter((one) => one.id !== deviceId)),
      },
    });
    await accountLineOf(tx, actor.id, 'two_factor.device_forget', {
      field: 'trustedDevice',
      old: device.label,
      new: null,
    });
    return undefined;
  });
}

// a new set of recovery codes for a code of the app; the old ones stop working
export async function renewRecoveryCodes(actor: Actor, code: string): Promise<string[]> {
  const now = new Date();
  const codes = newRecoveryCodes();

  return asAccount(actor, async (tx) => {
    const row = await requireRow(tx, actor.id);
    assertNotPaused(row, now);

    const taken = takeProof(row, { code }, now, { recovery: false });
    if (!taken.ok) {
      await tx.userTwoFactor.update({ where: { userId: actor.id }, data: taken.data });
      await failedCodeOf(tx, actor.id, taken.error);
      return taken.error;
    }

    await tx.userTwoFactor.update({
      where: { userId: actor.id },
      data: { ...taken.data, recoveryCodes: codes.map(recoveryCodeHash), usedRecoveryCodes: [] },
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
    const row = await requireRow(tx, actor.id);
    assertNotPaused(row, now);

    const found = await tx.user.findUnique({ where: { id: actor.id }, select: { email: true } });
    if (!found) throw new NotFoundError('TWO_FACTOR_NOT_FOUND');

    if (
      !proof.code &&
      !proof.recoveryCode &&
      (await recentRecoveryLogin(tx, actor, now, refreshToken))
    ) {
      return found.email;
    }

    const taken = takeProof(row, proof, now, { recovery: true });
    // a used recovery code changes nothing
    if (Object.keys(taken.data).length) {
      await tx.userTwoFactor.update({ where: { userId: actor.id }, data: taken.data });
    }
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

// the first code of the new app makes it the one: the old app stops working, the session goes on
export async function confirmTwoFactorReplace(
  actor: Actor,
  ticket: TwoFactorTicket,
  code: string,
): Promise<void> {
  if (ticket.userId !== actor.id || !ticket.pending) {
    throw new UnauthorizedError('TWO_FACTOR_TICKET_INVALID');
  }

  const now = new Date();
  const step = matchTotpCode(decryptTwoFactorSecret(ticket.pending), code, {
    lastUsedStep: 0,
    nowMs: now.getTime(),
  });
  if (step === null) throw new UnauthorizedError('TWO_FACTOR_CODE_INVALID');

  await asAccount(actor, async (tx) => {
    await requireRow(tx, actor.id);
    await tx.userTwoFactor.update({
      where: { userId: actor.id },
      // the browsers trusted while the old app was in use are trusted no more: the code is asked on
      // each at its next login
      data: {
        secretEnc: ticket.pending!,
        lastUsedStep: step,
        failedCodes: 0,
        pausedUntil: null,
        trustedDevices: devicesJson([]),
      },
    });
    await accountLineOf(tx, actor.id, 'two_factor.replace', {
      field: 'twoFactorApp',
      old: 'replaced',
      new: 'new',
    });
    return undefined;
  });
}
