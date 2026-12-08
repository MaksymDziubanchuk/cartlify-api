import type { AuthProvider, Role } from '@prisma/client';
import { tx } from '@db/client.js';

import {
  AppError,
  BadRequestError,
  ForbiddenError,
  InternalError,
  UnauthorizedError,
} from '@utils/errors.js';
import { assertEmail } from '@helpers/validateEmail.js';
import { verifyPass } from '@helpers/safePass.js';

import type { LoginDto } from 'types/dto/auth.dto.js';

import { setGuestContext } from '@db/dbContext.service.js';
import type { UserId } from 'types/ids.js';
import { openSession, type OpenedSession } from './helpers/openSession.helper.js';
import { writeFailedLogin } from './helpers/accountLog.helper.js';
import { secondStepOfLogin, type SecondStep } from './twoFactor.service.js';

// a login opens a session, or, for an admin or root, asks for the second step
export type LoginOutcome = { session: OpenedSession } | { secondStep: SecondStep };

// local login flow: the password, then the second step of an admin or root, then the session
export async function login({
  email,
  password,
  rememberMe = false,
  ip,
  userAgent,
  userId: guestId,
  acceptedDocumentIds = [],
  trustedDevice,
}: LoginDto & { trustedDevice?: string | undefined }): Promise<LoginOutcome> {
  const cleanEmail = email.trim().toLowerCase();

  assertEmail(cleanEmail);

  if (!cleanEmail) throw new BadRequestError('EMAIL_REQUIRED');

  // spaces at the edges of a password are dropped, the same at registration and password reset
  const cleanPassword = password?.trim() ?? '';
  if (!cleanPassword) throw new BadRequestError('PASSWORD_REQUIRED');

  const invalidCreds = () => new UnauthorizedError('INVALID_CREDENTIALS');
  // a wrong password of an account, or an email no account has: written after the refusal rolled
  // the transaction back
  let failed: { userId: number } | 'unknown' | null = null;

  // the login data of the account, read in a transaction of its own
  const readLogin = () =>
    tx(async (tx) => {
      // allow guest-scoped reads
      await setGuestContext(tx, guestId);
      const rows = await tx.$queryRaw<
        {
          id: number;
          password_hash: string | null;
          role: Role;
          is_verified: boolean;
          auth_provider: AuthProvider;
        }[]
      >`select * from cartlify.auth_get_user_for_login(${cleanEmail})`;
      return rows[0];
    });

  try {
    const u = await readLogin();
    if (!u) {
      failed = 'unknown';
      throw invalidCreds();
    }

    // an account of a provider logs in by the provider, or by a password it set by the link of the
    // reset (decision 16 of the check of the logic)
    if (u.auth_provider !== 'LOCAL' && !u.password_hash) {
      throw new ForbiddenError('AUTH_PROVIDER_MISMATCH', {
        authProvider: u.auth_provider,
      });
    }

    // verify password hash
    if (!u.password_hash) {
      throw new InternalError({ reason: 'LOCAL_ACCOUNT_PASSWORD_HASH_MISSING' });
    }

    // the hash is checked outside of any transaction: it takes the processor a while, and a
    // transaction that held a connection for it ran out of its time under load (409 RESOURCE_BUSY).
    // Registration used to keep edge spaces in the hash, such a password is checked once more
    // exactly as typed, so those accounts still log in
    const ok =
      (await verifyPass(cleanPassword, u.password_hash)) ||
      (cleanPassword !== password && (await verifyPass(password, u.password_hash)));
    if (!ok) {
      failed = { userId: u.id };
      throw invalidCreds();
    }

    // require verified email
    if (!u.is_verified) {
      throw new ForbiddenError('EMAIL_NOT_VERIFIED');
    }

    return await tx(async (tx) => {
      await setGuestContext(tx, guestId);
      // the password checked is still the one of the account (it may have changed meanwhile), and
      // the role and the email confirmed are the ones of now: root may have made the person an
      // admin or taken the role back while the hash was checked
      const [now] = await tx.$queryRaw<
        { id: number; password_hash: string | null; role: Role; is_verified: boolean }[]
      >`
        select id, password_hash, role, is_verified
        from cartlify.auth_get_user_for_login(${cleanEmail})
      `;
      if (!now || now.id !== u.id || now.password_hash !== u.password_hash) throw invalidCreds();
      if (!now.is_verified) throw new ForbiddenError('EMAIL_NOT_VERIFIED');

      // an admin or root goes on to the second step, unless the browser is one an admin trusts;
      // the password alone changes nothing then: no guest data move, no line of the journal
      const secondStep = await secondStepOfLogin(tx, {
        userId: u.id,
        role: now.role,
        event: 'login.password',
        rememberMe,
        deviceCookie: trustedDevice,
      });
      if (secondStep) return { secondStep };

      const session = await openSession(tx, {
        userId: u.id,
        role: now.role,
        guestId: guestId as UserId,
        rememberMe,
        event: 'login.password',
        ip,
        userAgent,
        acceptedDocumentIds,
      });

      return { session };
    });
  } catch (err) {
    // set inside the transaction, which the narrowing of typescript does not follow
    const failure = failed as { userId: number } | 'unknown' | null;
    if (failure) {
      await writeFailedLogin(
        failure === 'unknown'
          ? 'unknown'
          : { userId: failure.userId, event: 'login.failed_password' },
        { ip, userAgent },
      );
    }
    if (err instanceof AppError) throw err;

    throw new InternalError({ reason: 'LOGIN_SERVICE_UNEXPECTED' }, err);
  }
}
