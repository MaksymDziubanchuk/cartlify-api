import type { FastifyBaseLogger } from 'fastify';
import type { Role } from '@prisma/client';

import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { hashPass, verifyPass } from '@helpers/safePass.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  isAppError,
  NotFoundError,
} from '@utils/errors.js';

import { sendPasswordChangedEmail } from './helpers/sendPasswordChangedEmail.helper.js';
import { closeAllSessions } from './helpers/tokenRotation.helper.js';
import { currentSessionIdOf } from './sessions.service.js';
import { insertAccountLog } from './helpers/accountLog.helper.js';
import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';

type ChangePasswordDto = {
  userId: number;
  role: Role;
  refreshToken?: string;
  currentPassword: string;
  newPassword: string;
  log: Pick<FastifyBaseLogger, 'warn' | 'error'>;
};

// a signed-in person changes the password, knowing the current one: the other sessions of the
// account end (a session somebody else holds), this one goes on, the pending reset links close,
// and the owner gets a mail. An account of a provider of accounts has no password of ours
export async function changePassword({
  userId,
  role,
  refreshToken,
  currentPassword,
  newPassword,
  log,
}: ChangePasswordDto): Promise<void> {
  // spaces at the edges of a password are dropped, the same at registration, login and reset
  const cleanNewPassword = newPassword?.trim();
  if (!cleanNewPassword) throw new BadRequestError('NEW_PASSWORD_REQUIRED');
  if (cleanNewPassword.length < 6) throw new BadRequestError('PASSWORD_TOO_SHORT');

  const passwordHash = await hashPass(cleanNewPassword);
  const now = new Date();

  let mail: { userId: number; to: string; userName?: string; locale: string };
  try {
    // the account as it is: read in a transaction of its own, the password is checked outside of any
    // (the hash takes the processor a while: a transaction that held a connection for it ran out of
    // its time under load)
    const readUser = () =>
      tx(async (tx) => {
        await setUserContext(tx, { userId, role });
        return tx.user.findUnique({
          where: { id: userId },
          select: {
            email: true,
            name: true,
            passwordHash: true,
            authProvider: true,
            deletedAt: true,
            locale: true,
          },
        });
      });
    const user = await readUser();
    if (!user || user.deletedAt) throw new NotFoundError('USER_NOT_FOUND');
    if (user.authProvider !== 'LOCAL' || !user.passwordHash) {
      throw new ConflictError('PASSWORD_NOT_SET');
    }

    // a password kept with its edge spaces by the registration of old is checked as typed too,
    // the same as the login does
    const cleanCurrent = currentPassword?.trim() ?? '';
    const ok =
      (cleanCurrent !== '' && (await verifyPass(cleanCurrent, user.passwordHash))) ||
      (cleanCurrent !== currentPassword && (await verifyPass(currentPassword, user.passwordHash)));
    if (!ok) throw new ForbiddenError('PASSWORD_INVALID');

    mail = await tx(async (tx) => {
      await setUserContext(tx, { userId, role });

      // the password checked is still the one of the account (it may have changed meanwhile)
      const still = await tx.user.findUnique({
        where: { id: userId },
        select: { passwordHash: true, deletedAt: true },
      });
      if (!still || still.deletedAt) throw new NotFoundError('USER_NOT_FOUND');
      if (still.passwordHash !== user.passwordHash) throw new ForbiddenError('PASSWORD_INVALID');

      await tx.user.update({
        where: { id: userId },
        data: { passwordHash, updatedAt: now },
        select: { id: true },
      });

      await closeAllSessions(tx, {
        userId,
        at: now,
        keepSessionId: await currentSessionIdOf(tx, userId, refreshToken),
      });
      await insertAccountLog(tx, { userId, event: 'password.change' });

      await tx.userToken.updateMany({
        where: { userId, type: 'RESET_PASSWORD', usedAt: null },
        data: { usedAt: now },
      });

      return {
        userId,
        to: user.email,
        locale: mailLocaleOf(user.locale),
        ...(user.name ? { userName: user.name } : {}),
      };
    });
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'PASSWORD_CHANGE_UNEXPECTED' }, err);
  }

  // after the commit: the chat sockets of the person close with the other sessions (the one of this
  // browser connects again with its session, which goes on)
  chatWsConnectionManager.closeActor(userId, 'SESSION_CLOSED');

  // the password is changed either way: a mail that did not go is logged and tried again
  await sendPasswordChangedEmail({ ...mail, changedAt: now }, log);
}
