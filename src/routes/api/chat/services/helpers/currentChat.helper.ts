import { BadRequestError, ForbiddenError } from '@utils/errors.js';

import { isAdminCallOffered } from './adminCall.helper.js';
import { readChatHistoryPage } from './chatHistory.helper.js';
import { customerMessageOf, customerThreadOf } from './chatSupport.helper.js';

import type { ChatThread, Prisma } from '@prisma/client';
import type { CurrentChatDto, CurrentChatResponseDto } from 'types/dto/chats.dto.js';

// normalize user id
export function toUserId(actorId: string | number): number {
  const id = typeof actorId === 'number' ? actorId : Number(actorId);

  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError('USER_ID_INVALID');
  }

  return id;
}

// only a customer has a current chat
export function assertCurrentChatActor(actorRole: CurrentChatDto['actorRole']): void {
  if (actorRole !== 'GUEST' && actorRole !== 'USER') {
    throw new ForbiddenError('CHAT_CURRENT_FORBIDDEN');
  }
}

// the open chat of the customer, null when there is none
export const findOpenChat = (
  tx: Prisma.TransactionClient,
  { actorId, actorRole }: CurrentChatDto,
): Promise<ChatThread | null> =>
  tx.chatThread.findFirst({
    where: {
      ...(actorRole === 'GUEST' ? { guestId: String(actorId) } : { userId: toUserId(actorId) }),
      status: 'open',
    },
    orderBy: { lastMessageAt: 'desc' },
  });

// what the widget shows of the chat: its newest messages, the button "call an admin", the socket
export async function currentChatOf(
  tx: Prisma.TransactionClient,
  thread: ChatThread,
  { actorRole, requestLocale }: CurrentChatDto,
): Promise<CurrentChatResponseDto> {
  // the newest messages, the ones before come page by page
  const { messages, nextCursor } = await readChatHistoryPage(tx, thread.id);

  // the button "call an admin": only a user, only while the chat is with the bot
  const adminCallAvailable =
    actorRole === 'USER' && thread.type === 'bot' ? await isAdminCallOffered(thread.id) : false;

  return {
    thread: customerThreadOf(thread),
    adminCallAvailable,
    messages: messages.map(customerMessageOf),
    nextCursor,
    ws: {
      // the language of this request goes on to the socket, which cannot be sent a header
      url: requestLocale
        ? `/api/chat/ws?locale=${encodeURIComponent(requestLocale)}`
        : '/api/chat/ws',
      threadId: thread.id,
    },
  };
}
