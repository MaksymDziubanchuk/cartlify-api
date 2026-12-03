import type { Prisma } from '@prisma/client';

import { t } from '@config/i18n.js';
import { mailLocaleOf } from '@helpers/locale.js';

import type {
  AdminChatThreadItemDto,
  ChatCloseOutcome,
  ChatMessageItemDto,
  ChatThreadItemDto,
} from 'types/dto/chats.dto.js';

type Tx = Prisma.TransactionClient;

// The chat of the support: the server writes in it by itself (an agent joined, the chat closes
// soon, it is closed), each message in the language of the customer with the number of the chat
// (its id); a closed chat stays closed, the customer reads it and starts a new one with the
// assistant (POST /api/chat/thread/current)

// what the customer sees of their chat: how a chat of the support ends and who joined it are for
// the staff
export const customerThreadOf = (thread: ChatThreadItemDto): ChatThreadItemDto => ({
  id: thread.id,
  userId: thread.userId,
  guestId: thread.guestId,
  type: thread.type,
  status: thread.status,
  lastMessageAt: thread.lastMessageAt,
  unreadCount: thread.unreadCount,
  adminRequestedAt: thread.adminRequestedAt,
  adminUnreadSince: thread.adminUnreadSince,
  lastMessagePreview: thread.lastMessagePreview,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
});

// what the customer sees of a message of their chat: who wrote it by its kind (senderType); the
// account of an admin or root is for the staff, a message of the customer keeps its own id
export const customerMessageOf = (message: ChatMessageItemDto): ChatMessageItemDto =>
  message.senderType === 'user' || message.senderType === 'guest'
    ? message
    : { ...message, senderId: null };

// how many minutes before the system closes a chat the customer gives no answer in it warns them:
// 5 from a wait of 15 minutes, 1 from 2 to 14, none at 1
export const closeWarningMinutesOf = (minutes: number): number =>
  minutes >= 15 ? 5 : minutes >= 2 ? 1 : 0;

// the language the customer of a chat reads the messages of the server in: their own, else the
// language of the shop
export async function customerLocaleOf(db: Tx, userId: number): Promise<string> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { locale: true } });
  return mailLocaleOf(user?.locale ?? null);
}

// a message of the server itself; the customer has it unread until they see it
export const writeSystemMessage = (
  db: Tx,
  threadId: string,
  content: string,
): Promise<ChatMessageItemDto> =>
  db.chatMessage.create({
    data: { threadId, senderId: null, senderType: 'system', content, isRead: false },
  });

export type ChatClose = {
  outcome: ChatCloseOutcome;
  note: string | null;
  orderId: number | null;
  returnId: number | null;
  // the admin or root who closes it; null: the system
  closedById: number | null;
};

// closes an open chat of the support the caller has locked: the message that it is closed with
// its number, then the close itself; the chat leaves the queues of the admins
export async function closeSupportChat(
  db: Tx,
  thread: { id: string; userId: number },
  close: ChatClose,
): Promise<{ thread: AdminChatThreadItemDto; message: ChatMessageItemDto }> {
  const locale = await customerLocaleOf(db, thread.userId);
  const message = await writeSystemMessage(
    db,
    thread.id,
    t('chatSupport.closed', locale, { threadId: thread.id }),
  );

  const closed = await db.chatThread.update({
    where: { id: thread.id },
    data: {
      status: 'closed',
      closeOutcome: close.outcome,
      closeNote: close.note,
      closeOrderId: close.orderId,
      closeReturnId: close.returnId,
      closedById: close.closedById,
      closedAt: new Date(),
      unreadCount: 0,
      adminRequestedAt: null,
      adminUnreadSince: null,
    },
  });

  return { thread: closed, message };
}

// what a line of a journal says of a close: the chat, its customer, how it ended and what it went
// on with
export const closeChangesOf = (threadId: string, userId: number, close: ChatClose) => [
  { field: 'threadId', old: null, new: threadId },
  { field: 'customerId', old: null, new: userId },
  { field: 'outcome', old: null, new: close.outcome },
  ...(close.note === null ? [] : [{ field: 'note', old: null, new: close.note }]),
  ...(close.orderId === null ? [] : [{ field: 'orderId', old: null, new: close.orderId }]),
  ...(close.returnId === null ? [] : [{ field: 'returnId', old: null, new: close.returnId }]),
];
