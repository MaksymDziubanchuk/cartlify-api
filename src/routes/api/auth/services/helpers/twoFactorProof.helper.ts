import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type Role } from '@prisma/client';
import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { deviceLabel } from '@helpers/twoFactor/deviceLabel.js';
import { recoveryCodeHash } from '@helpers/twoFactor/recoveryCodes.js';
import { matchTotpCode } from '@helpers/twoFactor/totp.js';
import { decryptTwoFactorSecret } from '@helpers/twoFactor/twoFactorKeys.js';
import { hashToken, verifyTokenHash } from '@helpers/tokenHash.js';
import {
  AppError,
  BadRequestError,
  InternalError,
  TooManyRequestsError,
  UnauthorizedError,
} from '@utils/errors.js';

import { insertAccountLog } from './accountLog.helper.js';
import { TRUSTED_DEVICE_TTL_SEC } from './twoFactorTicket.helper.js';

// the proofs of the second step: the row of the account, the codes, the pause after failures and
// the trusted browsers

type Tx = Prisma.TransactionClient;

// A browser an admin trusts: the code of the app is not asked on it for 30 days
export type TrustedDevice = {
  id: string;
  tokenHash: string;
  label: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
};

type Row = {
  userId: number;
  secretEnc: string;
  enabledAt: Date;
  lastUsedStep: number;
  recoveryCodes: string[];
  usedRecoveryCodes: string[];
  trustedDevices: TrustedDevice[];
  failedCodes: number;
  pausedUntil: Date | null;
};

// what proves the person at the second step: a code of the app, or a recovery code
export type TwoFactorProof = { code?: string | undefined; recoveryCode?: string | undefined };

// five wrong codes in a row pause the second step of the account for 15 minutes; a used recovery
// code is no guess and does not count
const FAILURES_BEFORE_PAUSE = 5;

const PAUSE_MS = 15 * 60 * 1000;

const MAX_TRUSTED_DEVICES = 10;

export const isStaff = (role: Role): role is 'ADMIN' | 'ROOT' =>
  role === 'ADMIN' || role === 'ROOT';

// the row of the account, locked for the rest of the transaction: two logins of one admin at once
// change the codes and the browsers one after the other
export async function lockRow(tx: Tx, userId: number): Promise<Row | null> {
  const rows = await tx.$queryRaw<Row[]>`
    select "userId", "secretEnc", "enabledAt", "lastUsedStep", "recoveryCodes",
      "usedRecoveryCodes", "trustedDevices", "failedCodes", "pausedUntil"
    from cartlify.user_two_factor
    where "userId" = ${userId}::int
    for update
  `;

  return rows[0] ?? null;
}

export const liveDevices = (devices: TrustedDevice[], now: Date) =>
  devices.filter((device) => new Date(device.expiresAt).getTime() > now.getTime());

export const devicesJson = (devices: TrustedDevice[]) =>
  devices as unknown as Prisma.InputJsonValue;

// the device of the cookie <id>.<token> among the live ones of the row
export function deviceOfCookie(devices: TrustedDevice[], cookie: string | undefined) {
  if (!cookie) return undefined;
  const dot = cookie.indexOf('.');
  if (dot <= 0) return undefined;

  const id = cookie.slice(0, dot);
  const token = cookie.slice(dot + 1);
  const device = devices.find((one) => one.id === id);

  return device && token && verifyTokenHash(token, device.tokenHash) ? device : undefined;
}

// a new trusted browser; the eleventh pushes out the oldest
export function trustDevice(devices: TrustedDevice[], userAgent: string | undefined, now: Date) {
  const token = randomBytes(32).toString('base64url');
  const device: TrustedDevice = {
    id: randomUUID(),
    tokenHash: hashToken(token),
    label: deviceLabel(userAgent),
    createdAt: now.toISOString(),
    lastUsedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + TRUSTED_DEVICE_TTL_SEC * 1000).toISOString(),
  };
  const kept = [...devices]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(-(MAX_TRUSTED_DEVICES - 1));

  return { devices: [...kept, device], cookie: `${device.id}.${token}` };
}

export function assertNotPaused(row: Pick<Row, 'pausedUntil'>, now: Date) {
  if (row.pausedUntil && row.pausedUntil.getTime() > now.getTime()) {
    const retryAfterSeconds = Math.ceil((row.pausedUntil.getTime() - now.getTime()) / 1000);
    throw new TooManyRequestsError('TWO_FACTOR_PAUSED', { retryAfterSeconds });
  }
}

// The count of the wrong codes typed in a signed-in session (a new set of recovery codes, the move to
// a new app) and the pause the fifth sets: the session's own, on its open token, carried to the next
// token at each renewal (rotateFixedDeadlineTokens). The login keeps its own count on the row of the
// account: a session that guesses pauses only itself, a paused login pauses no session
export type SessionCount = { id: number; failedCodes: number; codesPausedUntil: Date | null };

// the open token of the session, locked for the rest of the transaction (before the row of the
// account, the order closeAllSessions takes them in)
export async function lockSessionCount(
  tx: Tx,
  userId: number,
  sessionId: string | undefined,
): Promise<SessionCount> {
  const rows = sessionId
    ? await tx.$queryRaw<SessionCount[]>`
        select id, "failedCodes", "codesPausedUntil"
        from cartlify.user_tokens
        where "userId" = ${userId}::int
          and type = 'REFRESH_TOKEN'::cartlify."UserTokenType"
          and "sessionId" = ${sessionId}::uuid
          and "usedAt" is null
        for update
      `
    : [];

  // closed a moment ago (a logout in another tab): the guard of the request saw it open
  const session = rows[0];
  if (!session) throw new UnauthorizedError('LOGIN_REQUIRED');
  return session;
}

export const assertSessionNotPaused = (session: SessionCount, now: Date) =>
  assertNotPaused({ pausedUntil: session.codesPausedUntil }, now);

// a proof typed in a signed-in session: what it takes of the codes (the step, a recovery code) is the
// account's and goes to its row; the count of the wrong ones and the pause go to the session
export async function takeSessionProof(
  tx: Tx,
  row: Row,
  session: SessionCount,
  proof: TwoFactorProof,
  now: Date,
  opts: { recovery: boolean },
): Promise<ProofTaken> {
  const taken = takeProof({ ...row, failedCodes: session.failedCodes }, proof, now, opts);
  const { failedCodes, pausedUntil, ...ofAccount } = taken.data;

  if (Object.keys(ofAccount).length) {
    await tx.userTwoFactor.update({ where: { userId: row.userId }, data: ofAccount });
  }
  if (failedCodes !== undefined || pausedUntil !== undefined) {
    await tx.userToken.update({
      where: { id: session.id },
      data: {
        ...(failedCodes !== undefined ? { failedCodes: failedCodes as number } : {}),
        ...(pausedUntil !== undefined ? { codesPausedUntil: pausedUntil as Date | null } : {}),
      },
    });
  }
  return taken;
}

type ProofTaken =
  | { ok: true; data: Prisma.UserTwoFactorUpdateInput; recovery: boolean; codesLeft: number }
  | { ok: false; data: Prisma.UserTwoFactorUpdateInput; error: AppError };

// checks the proof against the row: the update it needs (the step taken, the recovery code moved to
// the used ones, the count of wrong codes back at 0) or the refusal and the count it leaves
export function takeProof(
  row: Row,
  proof: TwoFactorProof,
  now: Date,
  { recovery }: { recovery: boolean },
): ProofTaken {
  const code = proof.code?.trim();
  const recoveryCode = recovery ? proof.recoveryCode?.trim() : undefined;
  if (!code === !recoveryCode) {
    throw new BadRequestError(recovery ? 'TWO_FACTOR_PROOF_REQUIRED' : 'TWO_FACTOR_CODE_REQUIRED');
  }

  const passed = { failedCodes: 0, pausedUntil: null };

  if (code) {
    const step = matchTotpCode(decryptTwoFactorSecret(row.secretEnc), code, {
      lastUsedStep: row.lastUsedStep,
      nowMs: now.getTime(),
    });
    if (step !== null) {
      return {
        ok: true,
        data: { ...passed, lastUsedStep: step },
        recovery: false,
        codesLeft: row.recoveryCodes.length,
      };
    }
  } else if (recoveryCode) {
    const hash = recoveryCodeHash(recoveryCode);
    if (row.recoveryCodes.includes(hash)) {
      const left = row.recoveryCodes.filter((one) => one !== hash);
      return {
        ok: true,
        data: {
          ...passed,
          recoveryCodes: left,
          usedRecoveryCodes: [...row.usedRecoveryCodes, hash],
        },
        recovery: true,
        codesLeft: left.length,
      };
    }
    if (row.usedRecoveryCodes.includes(hash)) {
      return { ok: false, data: {}, error: new UnauthorizedError('TWO_FACTOR_RECOVERY_CODE_USED') };
    }
  }

  const failures = row.failedCodes + 1;
  const paused = failures >= FAILURES_BEFORE_PAUSE;

  return {
    ok: false,
    data: paused
      ? { failedCodes: 0, pausedUntil: new Date(now.getTime() + PAUSE_MS) }
      : { failedCodes: failures },
    error: new UnauthorizedError('TWO_FACTOR_CODE_INVALID'),
  };
}

// a line of the account log about the own second step; the address and the browser are those of
// the request (the context of the transaction)
export const accountLineOf = (
  tx: Tx,
  accountId: number,
  event:
    | 'two_factor.enable'
    | 'two_factor.replace'
    | 'two_factor.recovery_renew'
    | 'two_factor.device_forget'
    | 'two_factor.failed_code',
  change?: { field: string; old: unknown; new: unknown },
) => insertAccountLog(tx, { userId: accountId, event, ...(change ? { changes: [change] } : {}) });

// a wrong code is a line of the account log, written in the transaction that keeps the count of
// the wrong codes (it commits, the refusal is thrown after it); a used recovery code is no wrong
// code
export const failedCodeOf = (tx: Tx, accountId: number, error: AppError) =>
  error.errorCode === 'TWO_FACTOR_CODE_INVALID'
    ? accountLineOf(tx, accountId, 'two_factor.failed_code')
    : Promise.resolve();

// runs the work in a transaction as the account; a refusal the work returns (a wrong code) is
// thrown after the commit, so the count of wrong codes it wrote stays
export async function asAccount<T>(
  user: { id: number; role: Role },
  work: (tx: Tx) => Promise<T | AppError>,
): Promise<T> {
  let outcome: T | AppError;
  try {
    outcome = await tx(async (tx) => {
      await setUserContext(tx, { userId: user.id, role: user.role });
      return work(tx);
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new InternalError({ reason: 'TWO_FACTOR_SERVICE_UNEXPECTED' }, err);
  }

  if (outcome instanceof AppError) throw outcome;
  return outcome;
}
