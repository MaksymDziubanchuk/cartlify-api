import { Prisma } from '@prisma/client';
import { prisma } from '@db/client.js';
import {
  UnauthorizedError,
  isAppError,
  BadRequestError,
  NotFoundError,
  InternalError,
} from '@utils/errors.js';
import { setUserContext } from '@db/dbContext.service.js';
import { enabledLocaleOf } from '@helpers/locale.js';
import { canManageMoneyOf } from '@helpers/moneyManager.js';
import { canManageNewslettersOf } from '@helpers/newsletterManager.js';
import { assertEmail } from '@helpers/validateEmail.js';
import { PROFILE_TEXT_MAX_LENGTH, isPhone, textLength } from '@helpers/profileText.js';
import {
  fileStorage,
  makePublicId,
  makeUploadPublicId,
  requireImageStream,
  UploadImageResult,
} from '@providers/files/index.js';
import { avatarOf } from '@utils/avatar.util.js';

import { deleteAvatarFile } from './helpers/avatarRemovals.helper.js';

import type {
  AvatarPart,
  FindMeByIdDto,
  UpdateMeDto,
  UserResponseDto,
  UserReviewResponseDto,
} from 'types/dto/users.dto.js';
import type { UserId } from 'types/ids.js';

// the fields of the own profile, as a read and a change answer with them
const profileSelect = {
  id: true,
  email: true,
  role: true,
  isVerified: true,
  createdAt: true,
  updatedAt: true,
  name: true,
  avatarUrl: true,
  locale: true,
  phone: true,
  canManageNewsletters: true,
  canManageMoney: true,
  deletedAt: true,
} satisfies Prisma.UserSelect;

type OwnProfileRow = Prisma.UserGetPayload<{ select: typeof profileSelect }>;

// the own reviews of a person that have a text, the latest change first, each with the own vote
async function ownReviewsOf(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<UserReviewResponseDto[]> {
  const rows = await tx.review.findMany({
    where: {
      userId,
      AND: [{ comment: { not: null } }, { NOT: { comment: '' } }],
    },
    select: {
      id: true,
      productId: true,
      rating: true,
      userId: true,
      createdAt: true,
      comment: true,
      upVotes: true,
      downVotes: true,
      updatedAt: true,
      votes: {
        where: { userId },
        select: { action: true },
        take: 1,
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  return rows
    .map((r) => {
      // a comment of spaces alone is no comment
      const comment = (r.comment ?? '').trim();
      if (!comment) return null;

      // rating is required in the response; the api never creates a review with text and without rating
      if (r.rating == null) return null;

      const action = r.votes[0]?.action;
      const userVote = action === 'UP' ? 'up' : action === 'DOWN' ? 'down' : null;

      return {
        id: r.id as any,
        productId: r.productId as any,
        rating: r.rating,
        userId: r.userId as any,
        createdAt: r.createdAt,
        comment,
        upVotes: r.upVotes,
        downVotes: r.downVotes,
        userVote,
        updatedAt: r.updatedAt,
      };
    })
    .filter((x): x is UserReviewResponseDto => x !== null);
}

// the own profile as the person gets it, after a read and after a change
function ownProfileOf(user: OwnProfileRow, reviews: UserReviewResponseDto[]) {
  // validate email format before returning it to client
  assertEmail(user.email);

  return {
    id: user.id,
    email: user.email,
    role: user.role,
    isVerified: user.isVerified,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    ...(user.name ? { name: user.name } : {}),
    // the own picture in its sizes, or the drawn letter
    ...avatarOf(user),
    // read from the row now, the access token holds no right: root's change shows at once
    canManageNewsletters: canManageNewslettersOf(user),
    canManageMoney: canManageMoneyOf(user),
    ...(user.locale ? { locale: user.locale } : {}),
    ...(user.phone ? { phone: user.phone } : {}),
    reviews,
  };
}

export async function findMe({ userId }: FindMeByIdDto): Promise<UserResponseDto> {
  // normalize user id from dto
  const id = typeof userId === 'string' ? Number(userId) : userId;
  // guard against unauthenticated/invalid context
  if (!Number.isInteger(id)) throw new UnauthorizedError('LOGIN_REQUIRED');

  try {
    return await prisma.$transaction(async (tx) => {
      // set db session context for RLS policies
      await setUserContext(tx, { userId: id, role: 'USER' });

      // load current user profile fields
      const user = await tx.user.findUnique({
        where: { id },
        select: profileSelect,
      });

      // should never happen after successful auth, treat as server inconsistency
      if (!user) throw new InternalError({ reason: 'USER_NOT_FOUND_AFTER_AUTH' });

      const reviews = await ownReviewsOf(tx, id);

      // the chats of the support of the account, the latest first: the number of each, when it began
      // and when it closed (how it ended is for the staff); a closed one is read and kept as a file
      const supportChats = await tx.chatThread.findMany({
        where: { userId: id, type: 'admin' },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        select: { id: true, createdAt: true, closedAt: true },
      });

      return { ...ownProfileOf(user, reviews), supportChats };
    });
  } catch (err) {
    // preserve known app errors and map everything else to a generic 500
    if (isAppError(err)) throw err;

    // keep a short diagnostic message without leaking full error objects

    throw new InternalError({ reason: 'USERS_FIND_ME_UNEXPECTED' }, err);
  }
}

export async function beginAvatarUpload(args: {
  userId: UserId;
  avatar: AvatarPart;
}): Promise<UploadImageResult> {
  const s: any = args.avatar.file;

  // fast fail: stream already dead
  if (!s || s.destroyed || s.readableEnded) {
    throw new BadRequestError('AVATAR_EMPTY');
  }

  // an empty file and one that is not a jpeg, png or webp by its bytes never reach the file storage
  const safeStream = await requireImageStream(args.avatar.file, {
    mimetype: args.avatar.mimetype,
    emptyCode: 'AVATAR_STREAM_ERROR',
  });

  // the avatar waits under an id of its own: updateMe moves it to the avatar of the account once
  // the profile is written, a refused request deletes it (the controller)
  return fileStorage.uploadImage({
    publicId: makeUploadPublicId(),
    file: safeStream,
    mimetype: args.avatar.mimetype,
    ...(args.avatar.filename ? { filename: args.avatar.filename } : {}),
    tags: ['avatar', `user:${args.userId}`],
  });
}

export async function updateMe({
  userId,
  userRole,
  name,
  locale,
  phone,
  avatarUploaded,
  removeAvatar,
  log,
}: UpdateMeDto): Promise<UserResponseDto> {
  // normalize user id from dto
  const id = typeof userId === 'string' ? Number(userId) : userId;
  // guard against unauthenticated/invalid context
  if (!Number.isInteger(id)) throw new UnauthorizedError('LOGIN_REQUIRED');

  // normalize actor role from dto/context
  const rawRole = userRole as unknown as string;
  if (rawRole !== 'USER' && rawRole !== 'ADMIN' && rawRole !== 'ROOT') {
    throw new InternalError({ reason: 'ACTOR_ROLE_INVALID' });
  }
  const role = rawRole as 'USER' | 'ADMIN' | 'ROOT';

  // unwrap multipart attached fields to plain strings
  const readStr = (v: unknown): string | undefined => {
    if (typeof v === 'string') return v;
    if (
      typeof v === 'object' &&
      v !== null &&
      'value' in v &&
      typeof (v as any).value === 'string'
    ) {
      return (v as any).value;
    }
    return undefined;
  };

  // build partial update payload for db
  const data: Record<string, unknown> = {};

  // a json body is checked against the limit by its schema; a form is not, so the limit is
  // checked here for both, on the text as it was sent
  const nameRaw = readStr(name);
  if (nameRaw !== undefined) {
    if (textLength(nameRaw) > PROFILE_TEXT_MAX_LENGTH) throw new BadRequestError('NAME_TOO_LONG');
    const v = nameRaw.trim();
    data.name = v ? v : null;
  }

  const localeRaw = readStr(locale);
  if (localeRaw !== undefined) {
    if (textLength(localeRaw) > PROFILE_TEXT_MAX_LENGTH) {
      throw new BadRequestError('LOCALE_TOO_LONG');
    }
    const v = localeRaw.trim();
    if (!v) {
      data.locale = null;
    } else {
      const code = enabledLocaleOf(v);
      if (!code) throw new BadRequestError('LOCALE_INVALID');
      data.locale = code;
    }
  }

  // clear phone explicitly
  if (phone === null) {
    data.phone = null;
  } else {
    const phoneRaw = readStr(phone);
    if (phoneRaw !== undefined) {
      // the same rule as the schema of a json body: empty removes the phone, anything else is
      // taken as sent or refused; a form does not get a number cleaned for it
      if (phoneRaw !== '' && !isPhone(phoneRaw)) throw new BadRequestError('PHONE_INVALID');
      data.phone = phoneRaw === '' ? null : phoneRaw;
    }
  }

  // the uploaded avatar still waits under its own id; the row gets the place it moves to
  const avatarPublicId = avatarUploaded ? makePublicId({ kind: 'avatar', userId: id }) : null;
  if (avatarUploaded && avatarPublicId) {
    data.publicId = avatarPublicId;
    data.avatarUrl = avatarUploaded.urlBase;
  }

  // an empty avatar removes it: the profile draws the letter, the file goes after the commit
  if (removeAvatar) {
    data.publicId = null;
    data.avatarUrl = null;
  }

  // reject empty updates to avoid silent no-op
  if (!Object.keys(data).length) throw new BadRequestError('NO_FIELDS_TO_UPDATE');

  // the file of the removed avatar, read before the row forgets it
  let removedPublicId: string | null = null;
  let profile: UserResponseDto;

  try {
    profile = await prisma.$transaction(
      async (tx) => {
        // set db session context for rls policies
        await setUserContext(tx, { userId: id, role });

        if (removeAvatar) {
          const before = await tx.user.findUnique({ where: { id }, select: { publicId: true } });
          removedPublicId = before?.publicId ?? null;
        }

        // update profile fields under rls
        let user = await tx.user.update({ where: { id }, data, select: profileSelect });

        // the row is written, so the request is taken: only now the upload replaces the avatar
        // file of the account; a refused request never touched it. The avatar keeps one path,
        // the copies cached of the old file are dropped
        if (avatarUploaded && avatarPublicId) {
          const placed = await fileStorage.moveImage(avatarUploaded.publicId, avatarPublicId, {
            invalidate: true,
          });
          user = await tx.user.update({
            where: { id },
            data: { avatarUrl: placed.urlBase },
            select: profileSelect,
          });
        }

        return ownProfileOf(user, await ownReviewsOf(tx, id));
        // the move in the file storage runs inside the transaction
      },
      { timeout: 20_000 },
    );
  } catch (err) {
    if (isAppError(err)) throw err;

    // rls hides a deleted account from its owner for changes; its access token still works for
    // a few minutes after the deletion
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
      throw new NotFoundError('USER_NOT_FOUND');
    }

    throw new InternalError({ reason: 'USERS_UPDATE_ME_UNEXPECTED' }, err);
  }

  if (removedPublicId && log) await deleteAvatarFile(removedPublicId, log);

  return profile;
}
