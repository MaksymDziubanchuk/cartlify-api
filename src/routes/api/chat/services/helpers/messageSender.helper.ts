import { BadRequestError, ConflictError, ForbiddenError } from '@utils/errors.js';

import type { ChatSenderType } from 'types/dto/chats.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

export interface LockedChatThreadDto {
  id: string;
  userId: number | null;
  guestId: string | null;
  type: 'bot' | 'admin';
  status: 'open' | 'closed';
  adminRequestedAt: Date | null;
  adminUnreadSince: Date | null;
  adminJoinedAt: Date | null;
}

// normalizes actor id for DB comparisons and senderId writes
export function toUserId(actorId: string | number): number {
  const id = typeof actorId === 'number' ? actorId : Number(actorId);

  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError('USER_ID_INVALID');
  }

  return id;
}

// resolves stored chat sender type from actor role
export function getSenderType(actorRole: Role): ChatSenderType {
  if (actorRole === 'GUEST') return 'guest';
  if (actorRole === 'USER') return 'user';
  if (actorRole === 'ADMIN' || actorRole === 'ROOT') return 'admin';

  throw new ForbiddenError('CHAT_SENDER_FORBIDDEN');
}

// the chat is open and the actor may write in it: gives the sender type of the message
export function assertMayWrite(
  lockedThread: LockedChatThreadDto,
  actorId: UserId,
  actorRole: Role,
): ChatSenderType {
  // blocks writing into closed threads
  if (lockedThread.status === 'closed') {
    throw new ConflictError('CHAT_THREAD_CLOSED');
  }

  // checks guest ownership
  if (actorRole === 'GUEST' && lockedThread.guestId !== String(actorId)) {
    throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
  }

  // checks user ownership
  if (actorRole === 'USER' && lockedThread.userId !== toUserId(actorId)) {
    throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
  }

  // allows only valid chat actors
  if (
    actorRole !== 'GUEST' &&
    actorRole !== 'USER' &&
    actorRole !== 'ADMIN' &&
    actorRole !== 'ROOT'
  ) {
    throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
  }

  // resolves message sender type after access checks
  const senderType = getSenderType(actorRole);

  // prevents admins from writing into bot-only threads
  if (senderType === 'admin' && lockedThread.type !== 'admin') {
    throw new ConflictError('CHAT_THREAD_NOT_ESCALATED');
  }

  // prevents guests from writing into admin threads
  if (senderType === 'guest' && lockedThread.type === 'admin') {
    throw new ForbiddenError('CHAT_GUEST_ADMIN_FORBIDDEN');
  }

  return senderType;
}
