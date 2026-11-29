import { t } from '@config/i18n.js';
import { prisma } from '@db/client.js';
import { setActorContext } from '@db/dbContext.service.js';
import { ForbiddenError, InternalError, isAppError, NotFoundError } from '@utils/errors.js';

import { customerLocaleOf } from './helpers/chatSupport.helper.js';

import type { ChatSenderType, GetChatTranscriptDto } from 'types/dto/chats.dto.js';

// The whole conversation of a chat of the support as a text file the customer keeps: its number
// (the id of the chat), when it began and closed, each message with its time and who wrote it,
// from the start of the chat with the assistant on. The customer is "you", the shop is the
// assistant or the support (an admin has no name here); how the chat ended and the note of the
// staff are not in it. Open or closed, the chat of the own account only

// the time of a message in the file, in UTC to the second
const timeOf = (at: Date): string => at.toISOString().slice(0, 19).replace('T', ' ');

const SENDER_KEYS: Record<ChatSenderType, string> = {
  user: 'chatSupport.senderYou',
  guest: 'chatSupport.senderYou',
  bot: 'chatSupport.senderAssistant',
  admin: 'chatSupport.senderSupport',
  system: 'chatSupport.senderSupport',
};

export async function getChatTranscriptService({
  actorId,
  actorRole,
  threadId,
}: GetChatTranscriptDto): Promise<{ fileName: string; body: string }> {
  const userId = Number(actorId);

  try {
    return await prisma.$transaction(async (tx) => {
      await setActorContext(tx, { actorId, role: actorRole });

      const thread = await tx.chatThread.findUnique({
        where: { id: threadId },
        select: { id: true, userId: true, type: true, createdAt: true, closedAt: true },
      });

      // another customer's chat is none to this one
      if (!thread || thread.userId !== userId) throw new NotFoundError('CHAT_THREAD_NOT_FOUND');

      // only a chat of the support is kept as a file
      if (thread.type !== 'admin') throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');

      const messages = await tx.chatMessage.findMany({
        where: { threadId },
        orderBy: { id: 'asc' },
        select: { senderType: true, content: true, createdAt: true },
      });

      const locale = await customerLocaleOf(tx, userId);

      const head = [
        t('chatSupport.transcriptTitle', locale, { threadId: thread.id }),
        t('chatSupport.transcriptStarted', locale, { date: timeOf(thread.createdAt) }),
        ...(thread.closedAt
          ? [t('chatSupport.transcriptClosed', locale, { date: timeOf(thread.closedAt) })]
          : []),
        t('chatSupport.transcriptTimes', locale),
      ];

      // a message of many lines keeps them, the ones after its first set in
      const lines = messages.map(
        (message) =>
          `[${timeOf(message.createdAt)}] ${t(SENDER_KEYS[message.senderType], locale)}: ` +
          message.content.replace(/\r?\n/g, '\n  '),
      );

      return {
        fileName: `cartlify-chat-${thread.id}.txt`,
        body: [...head, '', ...lines, ''].join('\n'),
      };
    });
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'CHAT_TRANSCRIPT_UNEXPECTED' }, err);
  }
}
