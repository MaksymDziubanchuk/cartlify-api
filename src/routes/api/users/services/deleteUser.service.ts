import { prisma } from '@db/client.js';
import {
  UnauthorizedError,
  isAppError,
  BadRequestError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  InternalError,
} from '@utils/errors.js';
import { setUserContext } from '@db/dbContext.service.js';
import { verifyPass } from '@helpers/safePass.js';

import { deleteAccount } from './helpers/deleteAccount.helper.js';

import type { DeleteUserByIdDto, DeleteMeDto } from 'types/dto/users.dto.js';
import type { MessageResponseDto } from 'types/common.js';

export async function deleteUserById({
  actorId,
  userId,
  log,
}: DeleteUserByIdDto): Promise<MessageResponseDto> {
  // normalize ids
  const rootId = typeof actorId === 'string' ? Number(actorId) : actorId;
  const targetId = typeof userId === 'string' ? Number(userId) : userId;

  // guard invalid input
  if (!Number.isInteger(targetId) || targetId <= 0) throw new BadRequestError('USER_ID_INVALID');

  // avoid locking yourself out
  if (targetId === rootId) throw new ConflictError('ROOT_CANNOT_DELETE_SELF');

  // a root deletes without asking about the orders: the admin tells the person
  await deleteAccount({ userId: targetId, systemActorId: rootId, confirmOpenOrders: true, log });

  return { message: 'user deleted' };
}

// a login this recent confirms an oauth account, that has no password to ask for
const RECENT_LOGIN_MAX_AGE_MS = 10 * 60_000;

// what confirms a deletion: the own row and the last login, both the user's to read
async function loadDeletionConfirmation(id: number) {
  try {
    return await prisma.$transaction(async (tx) => {
      await setUserContext(tx, { userId: id, role: 'USER' });

      return {
        account: await tx.user.findUnique({
          where: { id },
          select: { authProvider: true, passwordHash: true, deletedAt: true, lastLoginAt: true },
        }),
      };
    });
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'USERS_DELETE_ME_UNEXPECTED' }, err);
  }
}

// a user deletes their own account: a local one confirms it with the password, an oauth one with
// a login of the last 10 minutes. Admins and roots never get here, the route lets only users in
export async function deleteMe({
  userId,
  password,
  confirmOpenOrders,
  log,
}: DeleteMeDto): Promise<void> {
  const id = typeof userId === 'string' ? Number(userId) : userId;
  if (!Number.isInteger(id)) throw new UnauthorizedError('LOGIN_REQUIRED');

  const { account } = await loadDeletionConfirmation(id);
  const lastLoginAt = account?.lastLoginAt ?? null;

  // the access token of a deleted account lives a few minutes on: the account is gone
  if (!account || account.deletedAt) throw new NotFoundError('USER_NOT_FOUND');

  if (account.authProvider === 'LOCAL') {
    // spaces at the edges of a password are dropped, the same as at the login
    const cleanPassword = password?.trim() ?? '';
    if (!cleanPassword) throw new BadRequestError('PASSWORD_REQUIRED');
    if (!account.passwordHash) {
      throw new InternalError({ reason: 'LOCAL_ACCOUNT_PASSWORD_HASH_MISSING' });
    }

    // an older password kept its edge spaces in the hash, it is checked once more as typed
    const ok =
      (await verifyPass(cleanPassword, account.passwordHash)) ||
      (cleanPassword !== password &&
        password !== undefined &&
        (await verifyPass(password, account.passwordHash)));

    // 403, not 401: the session is fine, only the confirmation is wrong
    if (!ok) throw new ForbiddenError('PASSWORD_INVALID');
  } else {
    const fresh =
      lastLoginAt !== null && Date.now() - lastLoginAt.getTime() <= RECENT_LOGIN_MAX_AGE_MS;

    // the frontend logs out, sends the person through the provider again and repeats the request
    if (!fresh) throw new ForbiddenError('RECENT_LOGIN_REQUIRED');
  }

  await deleteAccount({
    userId: id,
    systemActorId: id,
    confirmOpenOrders: confirmOpenOrders === true,
    log,
  });
}
