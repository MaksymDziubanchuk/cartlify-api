import { Prisma } from '@prisma/client';
import { shopSettings } from '@config/shopSettings.js';
import { prisma } from '@db/client.js';
import { isAppError, BadRequestError, NotFoundError, InternalError } from '@utils/errors.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { assertEmail } from '@helpers/validateEmail.js';
import { avatarOf, nameGivesLetter } from '@utils/avatar.util.js';
import { countReviewRemovals } from '@routes/api/products/services/helpers/reviewRemovals.helper.js';

import {
  loadProfileLists,
  parseProfileLists,
  resolveProfilePeriod,
} from './helpers/adminProfile.helper.js';
import { countAvatarRemovals } from './helpers/avatarRemovals.helper.js';

import type { AuthProvider } from '@prisma/client';
import type {
  FindUserByIdDto,
  UserByIdResponseDto,
  PublicUserProfileDto,
} from 'types/dto/users.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// a row of cartlify.users_get_public_profile; the fields after avatarUrl are null for a user
type ProfileRow = {
  id: number;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
  role: Role | null;
  authProvider: AuthProvider | null;
  isVerified: boolean | null;
  locale: string | null;
  phone: string | null;
  deletedAt: Date | null;
};

// the email of an account for the letter of its drawn avatar; the transaction goes on as admin
async function emailForAvatar(tx: Prisma.TransactionClient, id: number): Promise<string | null> {
  await setAdminContext(tx);
  const row = await tx.user.findUnique({ where: { id }, select: { email: true } });
  return row?.email ?? null;
}

export async function findById({
  actorId,
  actorRole,
  userId,
  include,
  from,
  to,
}: FindUserByIdDto): Promise<UserByIdResponseDto> {
  // normalize user id from dto
  const id = typeof userId === 'string' ? Number(userId) : userId;
  // guard invalid id
  if (!Number.isInteger(id)) throw new BadRequestError('USER_ID_INVALID');

  // the checkboxes and the period are for an admin or root, the ones of a user are ignored
  const isAdmin = actorRole === 'ADMIN' || actorRole === 'ROOT';
  const period = isAdmin ? resolveProfilePeriod({ from, to }) : null;
  const lists = isAdmin ? parseProfileLists(include) : [];

  try {
    return await prisma.$transaction(async (tx) => {
      // the db function serves only a signed-in actor, so it needs the actor context
      await setUserContext(tx, { userId: actorId, role: actorRole });

      // the db function decides by the role what the profile holds: a user gets the name, the
      // avatar and the dates, an admin or root the whole profile; a deleted account is no row for
      // a user, as if it never was
      const rows = await tx.$queryRaw<ProfileRow[]>`
        select
          id,
          created_at as "createdAt",
          updated_at as "updatedAt",
          name,
          avatar_url as "avatarUrl",
          email,
          role,
          auth_provider as "authProvider",
          is_verified as "isVerified",
          locale,
          phone,
          deleted_at as "deletedAt"
        from cartlify.users_get_public_profile(${id}::int)
        limit 1
      `;

      const user = rows[0] ?? null;
      if (!user) throw new NotFoundError('USER_NOT_FOUND');

      // the drawn avatar of an account without a name takes the first letter of the email, which
      // the database function keeps from a user: it is read the way the authors of reviews are,
      // under the admin context, and only its first letter leaves the server
      const letterEmail =
        nameGivesLetter(user.name) || user.email !== null
          ? user.email
          : await emailForAvatar(tx, id);

      const profile: PublicUserProfileDto = {
        id: user.id as UserId,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        ...(user.name ? { name: user.name } : {}),
        ...avatarOf({ ...user, email: letterEmail, deleted: user.deletedAt !== null }),
      };

      if (!period) return profile;

      // the database gives an admin these fields always
      const { email, role, authProvider, isVerified } = user;
      if (email === null || role === null || authProvider === null || isVerified === null) {
        throw new InternalError({ reason: 'USER_ADMIN_PROFILE_INCOMPLETE' });
      }
      assertEmail(email);

      // the open chat of the user with an admin: the admin goes from the profile into it
      const chat = await tx.chatThread.findFirst({
        where: { userId: id, type: 'admin', status: 'open' },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });

      return {
        ...profile,
        email,
        role,
        authProvider,
        isVerified,
        ...(user.locale ? { locale: user.locale } : {}),
        ...(user.phone ? { phone: user.phone } : {}),
        ...(user.deletedAt ? { deletedAt: user.deletedAt } : {}),
        openChatThreadId: chat?.id ?? null,
        // past the limit the page tells the admin to take the account to root
        avatarRemovals: await countAvatarRemovals(tx, id),
        avatarRemovalsLimit: shopSettings().avatarRemovalsLimit,
        reviewRemovals: await countReviewRemovals(tx, id),
        reviewRemovalsLimit: shopSettings().reviewRemovalsLimit,
        returns: {
          total: await tx.orderReturn.count({ where: { order: { userId: id } } }),
          open: await tx.orderReturn.count({ where: { order: { userId: id }, closedAt: null } }),
          list: { path: '/api/returns' as const, query: { userId: String(id) } },
        },
        period,
        // the answer names the end of the period, now unless it came; the lists end there only
        // when it came
        ...(await loadProfileLists(tx, id, lists, {
          from: period.from,
          to: to ? period.to : null,
        })),
      };
    });
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'USERS_FIND_BY_ID_UNEXPECTED' }, err);
  }
}
