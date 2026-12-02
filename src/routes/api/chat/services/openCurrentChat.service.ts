import { randomUUID } from 'node:crypto';

import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';

import { Prisma } from '@prisma/client';

import { getPgCode, prisma } from '@db/client.js';
import { setActorContext } from '@db/dbContext.service.js';
import { answerLocaleOf } from '@helpers/locale.js';
import { InternalError, isAppError } from '@utils/errors.js';

import {
  assertCurrentChatActor,
  currentChatOf,
  findOpenChat,
  toUserId,
} from './helpers/currentChat.helper.js';

import type { ChatThread } from '@prisma/client';
import type { CurrentChatDto, CurrentChatResponseDto } from 'types/dto/chats.dto.js';

// the greeting of a new chat names the shop, in the customer's own locale, else the shop's
const chatWelcomeMessage = (locale: string): string =>
  t('chatBot.welcome', locale, { shopName: shopSettings().shopName });

const CHAT_MESSAGE_PREVIEW_LIMIT = 120;

// builds short thread preview from message content
function buildChatMessagePreview(content: string): string {
  return content.slice(0, CHAT_MESSAGE_PREVIEW_LIMIT);
}

// the index of one open chat of a customer refused a second one
const isOpenChatTaken = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  (err.code === 'P2002' || getPgCode(err) === '23505');

// POST /api/chat/thread/current: the open chat of the customer, a new one with the bot when there
// is none
export async function openCurrentChatService(dto: CurrentChatDto): Promise<CurrentChatResponseDto> {
  assertCurrentChatActor(dto.actorRole);

  try {
    try {
      return await openChat(dto);
    } catch (err) {
      // two tabs opened the chat at once: both found none, the other one made it first and
      // the index of one open chat refused this one; it is there to read now
      if (!isOpenChatTaken(err)) throw err;

      return await openChat(dto);
    }
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'CHAT_CURRENT_OPEN_UNEXPECTED' }, err);
  }
}

const openChat = (dto: CurrentChatDto): Promise<CurrentChatResponseDto> =>
  prisma.$transaction(async (tx) => {
    // set rls session context
    await setActorContext(tx, { actorId: dto.actorId, role: dto.actorRole });

    const thread = (await findOpenChat(tx, dto)) ?? (await createBotChat(tx, dto));

    return currentChatOf(tx, thread, dto);
  });

// a new chat with the bot, with its welcome
async function createBotChat(
  tx: Prisma.TransactionClient,
  { actorId, actorRole, requestLocale }: CurrentChatDto,
): Promise<ChatThread> {
  const welcomeCreatedAt = new Date();
  const own =
    actorRole === 'USER'
      ? (
          await tx.user.findUnique({
            where: { id: toUserId(actorId) },
            select: { locale: true },
          })
        )?.locale
      : null;
  const welcomeMessage = chatWelcomeMessage(answerLocaleOf(own, requestLocale));

  const thread = await tx.chatThread.create({
    data: {
      id: randomUUID(),
      ...(actorRole === 'GUEST' ? { guestId: String(actorId) } : { userId: toUserId(actorId) }),
      type: 'bot',
      status: 'open',
      lastMessageAt: welcomeCreatedAt,
      lastMessagePreview: buildChatMessagePreview(welcomeMessage),
    },
  });

  await tx.chatMessage.create({
    data: {
      threadId: thread.id,
      senderId: null,
      senderType: 'bot',
      content: welcomeMessage,
      isRead: true,
      createdAt: welcomeCreatedAt,
    },
  });

  return thread;
}
