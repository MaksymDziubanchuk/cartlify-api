import type { FastifyBaseLogger } from 'fastify';
import type { Prisma, Role } from '@prisma/client';

import { setUserContext } from '@db/dbContext.service.js';
import { shopSettings } from '@config/shopSettings.js';
import { newRecoveryCodes, recoveryCodeHash } from '@helpers/twoFactor/recoveryCodes.js';
import { matchTotpCode, newTotpSecret, otpauthUrl } from '@helpers/twoFactor/totp.js';
import {
  decryptTwoFactorSecret,
  encryptTwoFactorSecret,
} from '@helpers/twoFactor/twoFactorKeys.js';
import { ConflictError, UnauthorizedError } from '@utils/errors.js';
import type { UserId } from 'types/ids.js';

import { openSession, type OpenedSession } from './helpers/openSession.helper.js';
import { currentSessionIdOf } from './sessions.service.js';
import { insertAccountLog } from './helpers/accountLog.helper.js';
import { sendTwoFactorNoticeEmail } from './helpers/sendTwoFactorNoticeEmail.helper.js';
import { type TwoFactorTicket } from './helpers/twoFactorTicket.helper.js';
import {
  isStaff,
  lockRow,
  liveDevices,
  devicesJson,
  deviceOfCookie,
  trustDevice,
  assertNotPaused,
  takeProof,
  accountLineOf,
  failedCodeOf,
  asAccount,
  type TwoFactorProof,
} from './helpers/twoFactorProof.helper.js';

type Tx = Prisma.TransactionClient;

// THE FIRST STEP

export type SecondStep = {
  twoFactor: 'setup' | 'code';
  canTrustDevice: boolean;
  ticket: TwoFactorTicket;
};

// After the password or the provider let an ADMIN or ROOT in: the second step the login asks for, or
// null when the login goes on at once (a customer; an admin on a browser it trusts, whose last use
// moves to now). It runs inside the login transaction and leaves it in the context of the account.
export async function secondStepOfLogin(
  tx: Tx,
  args: {
    userId: number;
    role: Role;
    event: TwoFactorTicket['event'];
    rememberMe: boolean;
    deviceCookie?: string | undefined;
    now?: Date;
  },
): Promise<SecondStep | null> {
  const { userId, role } = args;
  if (!isStaff(role)) return null;

  const now = args.now ?? new Date();
  await setUserContext(tx, { userId, role });
  const row = await lockRow(tx, userId);

  const ticket = (stage: 'setup' | 'code'): SecondStep => ({
    twoFactor: stage,
    canTrustDevice: role === 'ADMIN',
    ticket: { userId, role, stage, event: args.event, rememberMe: args.rememberMe },
  });

  if (!row) return ticket('setup');

  const devices = liveDevices(row.trustedDevices, now);
  const device = role === 'ADMIN' ? deviceOfCookie(devices, args.deviceCookie) : undefined;
  if (device) device.lastUsedAt = now.toISOString();

  if (device || devices.length !== row.trustedDevices.length) {
    await tx.userTwoFactor.update({
      where: { userId },
      data: { trustedDevices: devicesJson(devices) },
    });
  }

  return device ? null : ticket('code');
}

// THE SECOND STEP OF A LOGIN

// the account of the ticket as it is now: the role it had at the first step, not deleted since. A
// role changed or an account deleted while the ticket was out ends the login: it starts again
async function accountOfTicket(tx: Tx, ticket: TwoFactorTicket): Promise<{ email: string }> {
  const found = await tx.user.findUnique({
    where: { id: ticket.userId },
    select: { email: true, role: true, deletedAt: true },
  });
  if (!found || found.deletedAt || found.role !== ticket.role) {
    throw new UnauthorizedError('TWO_FACTOR_TICKET_INVALID');
  }
  return { email: found.email };
}

type SessionContext = {
  guestId: UserId;
  ip?: string | undefined;
  userAgent?: string | undefined;
  log: FastifyBaseLogger;
};

export type SecondStepSession = OpenedSession & { deviceCookie?: string; recoveryCodes?: string[] };

// an account without a second step starts its setup: a new secret, kept encrypted in the ticket
// until the first code of the app confirms it
export async function startTwoFactorSetup(
  ticket: TwoFactorTicket,
): Promise<{ ticket: TwoFactorTicket; otpauthUrl: string; secret: string }> {
  const user = { id: ticket.userId, role: ticket.role };

  const email = await asAccount(user, async (tx) => {
    const { email: address } = await accountOfTicket(tx, ticket);
    if (await lockRow(tx, user.id)) return new ConflictError('TWO_FACTOR_ALREADY_ENABLED');
    return address;
  });

  const secret = newTotpSecret();

  return {
    ticket: { ...ticket, pending: encryptTwoFactorSecret(secret) },
    otpauthUrl: otpauthUrl({ secret, issuer: shopSettings().shopName, account: email }),
    secret,
  };
}

// the first code of the new app confirms the secret: the row is written with a set of recovery
// codes (shown this once), and the session opens
export async function confirmTwoFactorSetup(
  ticket: TwoFactorTicket,
  args: SessionContext & { code: string; trustDevice?: boolean | undefined },
): Promise<SecondStepSession> {
  if (!ticket.pending) throw new UnauthorizedError('TWO_FACTOR_TICKET_INVALID');

  const now = new Date();
  const step = matchTotpCode(decryptTwoFactorSecret(ticket.pending), args.code, {
    lastUsedStep: 0,
    nowMs: now.getTime(),
  });
  if (step === null) throw new UnauthorizedError('TWO_FACTOR_CODE_INVALID');

  const user = { id: ticket.userId, role: ticket.role };
  const codes = newRecoveryCodes();
  const trusted =
    args.trustDevice && user.role === 'ADMIN' ? trustDevice([], args.userAgent, now) : undefined;

  const session = await asAccount(user, async (tx) => {
    await accountOfTicket(tx, ticket);

    // a confirmation of the same ticket at the same time waits for this one and writes nothing
    const written = await tx.$queryRaw<{ userId: number }[]>`
      insert into cartlify.user_two_factor
        ("userId", "secretEnc", "enabledAt", "lastUsedStep", "recoveryCodes", "trustedDevices")
      values (
        ${user.id}::int,
        ${ticket.pending},
        ${now},
        ${step}::int,
        ${codes.map(recoveryCodeHash)}::text[],
        ${JSON.stringify(trusted?.devices ?? [])}::jsonb
      )
      on conflict ("userId") do nothing
      returning "userId"
    `;
    if (written.length === 0) return new ConflictError('TWO_FACTOR_ALREADY_ENABLED');

    await accountLineOf(tx, user.id, 'two_factor.enable', {
      field: 'twoFactor',
      old: null,
      new: 'enabled',
    });

    return openSession(tx, {
      userId: user.id,
      role: user.role,
      guestId: args.guestId,
      rememberMe: ticket.rememberMe,
      event: ticket.event,
      ip: args.ip,
      userAgent: args.userAgent,
    });
  });

  // the account has a second step now and whoever set it up knew the password: the owner learns of
  // it. After the commit; a failure of the mail is only logged, the setup stands
  await sendTwoFactorNoticeEmail(
    {
      kind: 'enabled',
      to: session.result.email,
      at: now,
      userName: session.result.name ?? null,
      locale: session.result.locale ?? null,
    },
    args.log,
  );

  return { ...session, recoveryCodes: codes, ...(trusted ? { deviceCookie: trusted.cookie } : {}) };
}

// the code of the app or a recovery code finishes the login; an admin may trust the browser
export async function verifyTwoFactor(
  ticket: TwoFactorTicket,
  args: SessionContext & TwoFactorProof & { trustDevice?: boolean | undefined },
): Promise<SecondStepSession> {
  const user = { id: ticket.userId, role: ticket.role };
  const now = new Date();
  let recoveryLeft: number | undefined;
  let deviceCookie: string | undefined;

  const session = await asAccount(user, async (tx) => {
    // root reset the second step, changed the role or deleted the account while the ticket was
    // out: the login starts again
    await accountOfTicket(tx, ticket);
    const row = await lockRow(tx, user.id);
    if (!row) return new UnauthorizedError('TWO_FACTOR_TICKET_INVALID');
    assertNotPaused(row, now);

    const taken = takeProof(row, args, now, { recovery: true });
    if (!taken.ok) {
      if (Object.keys(taken.data).length) {
        await tx.userTwoFactor.update({ where: { userId: user.id }, data: taken.data });
      }
      await failedCodeOf(tx, user.id, taken.error);
      return taken.error;
    }

    let devices = liveDevices(row.trustedDevices, now);
    if (args.trustDevice && user.role === 'ADMIN') {
      const trusted = trustDevice(devices, args.userAgent, now);
      devices = trusted.devices;
      deviceCookie = trusted.cookie;
    }

    await tx.userTwoFactor.update({
      where: { userId: user.id },
      data: { ...taken.data, trustedDevices: devicesJson(devices) },
    });

    const opened = await openSession(tx, {
      userId: user.id,
      role: user.role,
      guestId: args.guestId,
      rememberMe: ticket.rememberMe,
      event: ticket.event,
      ip: args.ip,
      userAgent: args.userAgent,
    });

    // the line names the session the recovery code opened: only that session moves to a new app
    // without another proof (recentRecoveryLogin)
    if (taken.recovery) {
      recoveryLeft = taken.codesLeft;
      const sessionId = await currentSessionIdOf(tx, user.id, opened.refreshToken);
      await tx.userTwoFactor.update({
        where: { userId: user.id },
        data: { recoveryLoginAt: now, recoveryLoginSessionId: sessionId },
      });
      await insertAccountLog(tx, {
        userId: user.id,
        event: 'two_factor.recovery_login',
        changes: [
          { field: 'recoveryCodes', old: taken.codesLeft + 1, new: taken.codesLeft },
          { field: 'sessionId', old: null, new: sessionId },
        ],
        ip: args.ip,
        userAgent: args.userAgent,
      });
    }

    return opened;
  });

  if (recoveryLeft !== undefined) {
    await sendTwoFactorNoticeEmail(
      {
        kind: 'recovery',
        userId: user.id,
        to: session.result.email,
        at: now,
        recoveryCodesLeft: recoveryLeft,
        userName: session.result.name ?? null,
        locale: session.result.locale ?? null,
      },
      args.log,
    );
  }

  return { ...session, ...(deviceCookie ? { deviceCookie } : {}) };
}
