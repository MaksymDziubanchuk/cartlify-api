import { randomUUID } from 'node:crypto';

import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';

import { Prisma } from '@prisma/client';

import { getPgCode, prisma } from '@db/client.js';
import { setActorContext } from '@db/dbContext.service.js';
import { answerLocaleOf } from '@helpers/locale.js';
import { BadRequestError, ForbiddenError, InternalError, isAppError } from '@utils/errors.js';

import { isAdminCallOffered } from './helpers/adminCall.helper.js';
import { readChatHistoryPage } from './helpers/chatHistory.helper.js';
import { customerThreadOf } from './helpers/chatSupport.helper.js';

import type { CurrentChatResponseDto, GetCurrentChatDto } from 'types/dto/chats.dto.js';

// normalize user id
function toUserId(actorId: string | number): number {
  const id = typeof actorId === 'number' ? actorId : Number(actorId);

  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError('USER_ID_INVALID');
  }

  return id;
}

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

export async function getCurrentChatService(
  dto: GetCurrentChatDto,
): Promise<CurrentChatResponseDto> {
  // check customer access
  if (dto.actorRole !== 'GUEST' && dto.actorRole !== 'USER') {
    throw new ForbiddenError('CHAT_CURRENT_FORBIDDEN');
  }

  try {
    try {
      return await readCurrentChat(dto);
    } catch (err) {
      // two tabs opened the chat at once: both found none, the other one made it first and
      // the index of one open chat refused this one; it is there to read now
      if (!isOpenChatTaken(err)) throw err;

      return await readCurrentChat(dto);
    }
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'CHAT_CURRENT_GET_UNEXPECTED' }, err);
  }
}

// the open chat of the customer with its newest messages, a new chat with the bot when there is none
function readCurrentChat({
  actorId,
  actorRole,
  requestLocale,
}: GetCurrentChatDto): Promise<CurrentChatResponseDto> {
  return prisma.$transaction(async (tx) => {
    // set rls session context
    await setActorContext(tx, {
      actorId,
      role: actorRole,
    });

    // build active thread filter
    const where =
      actorRole === 'GUEST'
        ? {
            guestId: String(actorId),
            status: 'open' as const,
          }
        : {
            userId: toUserId(actorId),
            status: 'open' as const,
          };

    // find active thread
    let thread = await tx.chatThread.findFirst({
      where,
      orderBy: {
        lastMessageAt: 'desc',
      },
    });

    // create initial bot thread
    // create initial bot thread with welcome message
    if (!thread) {
      const threadId = randomUUID();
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
      const locale = answerLocaleOf(own, requestLocale);
      const welcomeMessage = chatWelcomeMessage(locale);

      thread = await tx.chatThread.create({
        data:
          actorRole === 'GUEST'
            ? {
                id: threadId,
                guestId: String(actorId),
                type: 'bot',
                status: 'open',
                lastMessageAt: welcomeCreatedAt,
                lastMessagePreview: buildChatMessagePreview(welcomeMessage),
              }
            : {
                id: threadId,
                userId: toUserId(actorId),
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
    }

    // the newest messages, the ones before come page by page
    const { messages, nextCursor } = await readChatHistoryPage(tx, thread.id);

    // the button "call an admin": only a user, only while the chat is with the bot
    const adminCallAvailable =
      actorRole === 'USER' && thread.type === 'bot' ? await isAdminCallOffered(thread.id) : false;

    // return widget payload
    return {
      thread: customerThreadOf(thread),
      adminCallAvailable,
      messages,
      nextCursor,
      ws: {
        // the language of this request goes on to the socket, which cannot be sent a header
        url: requestLocale
          ? `/api/chat/ws?locale=${encodeURIComponent(requestLocale)}`
          : '/api/chat/ws',
        threadId: thread.id,
      },
    };
  });
}
