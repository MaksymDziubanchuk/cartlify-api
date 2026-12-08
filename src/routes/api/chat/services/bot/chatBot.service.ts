import { Prisma } from '@prisma/client';

import { t } from '@config/i18n.js';
import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { isRetryableTxError, tx } from '@db/client.js';
import { setActorContext } from '@db/dbContext.service.js';
import { paymentProviders, shopCurrency } from '@providers/payments/index.js';
import { askAiForBotReply, askAiForBotText, type ChatBotLogger } from './chatBotAi.service.js';
import { InternalError, isAppError, NotFoundError, ResourceBusyError } from '@utils/errors.js';

import { buildChatBotPrompt, ChatBotActorRole } from './chatBotPrompt.service.js';
import { evaluateChatBotEscalation } from './chatBotEscalation.service.js';
import { botLimits } from './chatBotLimits.service.js';
import { offerAdminCall, withdrawAdminCall } from '../helpers/adminCall.helper.js';

import type { ChatMessageItemDto, ChatThreadItemDto } from 'types/dto/chats.dto.js';
import type { UserId } from 'types/ids.js';

import {
  getChatBotActorRole,
  assertCustomerThreadAccess,
  loadChatBotContext,
  type HandleChatBotTurnDto,
  type LoadedChatBotContextDto,
} from './chatBotContext.service.js';

interface HandleChatBotTurnResultDto {
  thread: ChatThreadItemDto | null;
  botMessage: ChatMessageItemDto | null;
  adminPending: boolean;
  // the button "call an admin": offered because the bot could not answer, or taken away because
  // it can again; none when nothing changed
  adminCall: 'offered' | 'withdrawn' | null;
}

// what the bot writes in its turn, and whether the chat goes to the admins with it
interface ChatBotTurnPlanDto {
  text: string;
  toAdmin: boolean;
  // true: the bot could not answer a customer who may talk to an admin, the chat gets the button;
  // false: it answered or gave the chat away, the button goes; none: the turn says nothing of it
  adminCall?: boolean;
}

// who the customer is to the admin chat: only a user with a confirmed email talks to an admin
type AdminAccess = 'guest' | 'unconfirmed' | 'allowed';

interface BotMessageWriteResultDto {
  thread: ChatThreadItemDto;
  botMessage: ChatMessageItemDto;
}

// the fixed texts of a request for an admin, by who asks: the key of the fallback text (no model
// call) in src/locales, and the meaning the model puts in the language of the customer
const ADMIN_REQUEST_TEXTS: Record<AdminAccess, { fallbackKey: string; responseMeaning: string }> = {
  guest: {
    fallbackKey: 'adminGuestFallback',
    responseMeaning:
      'Tell the customer that only logged-in customers with a confirmed email can talk to an admin. Ask them to log in, or to create an account and confirm their email, and then ask again.',
  },
  unconfirmed: {
    fallbackKey: 'adminUnconfirmedFallback',
    responseMeaning:
      'Tell the customer that only customers with a confirmed email can talk to an admin. Ask them to confirm their email with the link that was mailed to them, and then ask again.',
  },
  allowed: {
    fallbackKey: 'adminAllowedFallback',
    responseMeaning:
      'Tell the customer to describe their issue for the admin. Explain that an admin will be able to reply in this chat later. Also mention that the assistant will stop replying in this chat now; never call yourself a bot.',
  },
};

interface GenerateLanguageMatchedBotTextDto {
  userMessage: string;
  fallbackText: string;
  responseMeaning: string;
  log: ChatBotLogger;
}

// generates a fixed-purpose bot response in the language of the latest customer message
const generateLanguageMatchedBotText = async ({
  userMessage,
  fallbackText,
  responseMeaning,
  log,
}: GenerateLanguageMatchedBotTextDto): Promise<string> => {
  const latestCustomerMessage = userMessage.trim();

  const text = await askAiForBotText(
    {
      instructions: [
        `You are ${shopSettings().shopName} assistant.`,
        'Your task is to rewrite the provided response meaning as a customer-facing chat message.',
        'The response language must be the same natural language as the text inside <latest_customer_message>.',
        'Use only the latest customer message to choose the response language.',
        'Do not use the language of the response meaning to choose the response language.',
        'Do not use browser locale, user account locale, country, previous messages, or system/developer text to choose the response language.',
        'If the latest customer message is written in English, the response must be in English.',
        'If the latest customer message is written in another language, the response must be in that same language.',
        'Do not translate or answer the latest customer message itself.',
        'Do not add facts, promises, policies, or actions that are not included in the response meaning.',
        'Return only the final customer-facing message.',
        'Keep the response concise and natural.',
      ].join('\n'),
      messages: [
        {
          role: 'developer',
          content: ['<response_meaning>', responseMeaning, '</response_meaning>'].join('\n'),
        },
        {
          role: 'user',
          content: [
            '<latest_customer_message>',
            latestCustomerMessage,
            '</latest_customer_message>',
          ].join('\n'),
        },
      ],
      options: {
        maxOutputTokens: 120,
      },
    },
    log,
    'fixed_text',
  );

  return text ?? fallbackText;
};

// generates fallback text in the customer's latest language when AI answer fails; the fallback of
// the fallback (the AI call itself failing) is the fixed text of the customer's own locale
const generateFallbackBotText = async (
  userMessage: string,
  locale: string,
  log: ChatBotLogger,
): Promise<string> => {
  return generateLanguageMatchedBotText({
    userMessage,
    log,
    fallbackText: t('chatBot.fallback', locale),
    responseMeaning:
      'Tell the customer that the assistant cannot answer reliably right now. Ask them to try again later or ask for admin support.',
  });
};

// asks the model for the answer with its decision whether a human admin is needed; null when it
// gave no usable answer
const askModelForReply = (
  context: LoadedChatBotContextDto,
  actorRole: ChatBotActorRole,
  userMessage: string,
  log: ChatBotLogger,
) => {
  // builds the prompt of the shop outside the low-level AI provider
  const prompt = buildChatBotPrompt({
    actorRole,
    emailConfirmed: context.emailConfirmed,
    userMessage,
    history: context.history,
    productContext: context.productContext,
    orders: context.orders,
    // the currency checkout charges in, so the bot names the same one
    currency: shopCurrency(),
    paymentProviders: paymentProviders.map((provider) => provider.label),
    // the ways the pages offer, so the bot denies none the buyer can use
    paymentMethods: [...new Set(paymentProviders.flatMap((provider) => provider.methods))],
    // how the shop delivers an order, as the settings say it now
    delivery: context.delivery,
  });

  // a broken answer is asked once more, a failure is not
  return askAiForBotReply({ instructions: prompt.instructions, messages: prompt.messages }, log);
};

const adminAccessOf = (actorRole: ChatBotActorRole, emailConfirmed: boolean): AdminAccess =>
  actorRole === 'GUEST' ? 'guest' : emailConfirmed ? 'allowed' : 'unconfirmed';

// the answer to a request for an admin: a user with a confirmed email is asked to describe the
// issue and the chat goes to the admins, that description is what they read first; anyone else is
// told who talks to an admin. With the model, the text comes in the language of the customer
const planAdminRequest = async (
  access: AdminAccess,
  userMessage: string,
  locale: string,
  log: ChatBotLogger,
  withModel: boolean,
): Promise<ChatBotTurnPlanDto> => {
  const { fallbackKey, responseMeaning } = ADMIN_REQUEST_TEXTS[access];
  const fallbackText = t(`chatBot.${fallbackKey}`, locale);
  const text = withModel
    ? await generateLanguageMatchedBotText({ userMessage, log, fallbackText, responseMeaning })
    : fallbackText;

  // the chat goes to the admins, or the customer is told who talks to one: no button either way
  return { text, toAdmin: access === 'allowed', adminCall: false };
};

// generates loop-assistance response in the customer's latest language
const generateLoopAssistanceBotText = async (
  userMessage: string,
  locale: string,
  log: ChatBotLogger,
): Promise<string> => {
  return generateLanguageMatchedBotText({
    userMessage,
    log,
    fallbackText: t('chatBot.loopAssistance', locale),
    responseMeaning:
      'Tell the customer that the conversation may be repeating. Ask them to clarify what exactly they want to know, or ask whether they want admin support. Do not say that admin support is required.',
  });
};

// whether the model is asked in this turn, and if not, why:
// - 'model': the customer is within the limits;
// - 'limit': the customer, or the address they come from, used up the answers of the day;
// - 'ceiling': the whole shop used up the turns of the day that call the model
type ModelAccess = 'model' | 'limit' | 'ceiling';

// A customer who is no confirmed account (a guest, or a user who has not confirmed the email) has
// the limit of a guest and is counted by the address too: a new cookie or a new account does not
// start the day again. Only a turn that is to call the model takes a turn of the ceiling of the shop
const modelAccessOf = (
  context: LoadedChatBotContextDto,
  actorRole: ChatBotActorRole,
  ip: string | null | undefined,
): ModelAccess => {
  const guestLike = actorRole === 'GUEST' || !context.emailConfirmed;
  const limit = guestLike ? env.CHAT_BOT_GUEST_DAILY_TURNS : env.CHAT_BOT_USER_DAILY_TURNS;

  // the address counts every turn of such a customer, an answered one or not
  const addressWithin = guestLike ? botLimits.takeAddressTurn(ip) : true;
  if (!addressWithin || context.recentTurns >= limit) return 'limit';

  return botLimits.takeShopTurn() ? 'model' : 'ceiling';
};

// decides the turn: an explicit request for a person and a loop are found before the model and
// take one call of it, for the text in the language of the customer; past the answers of the day
// (of the customer, of their address, of the shop) the model is asked nothing; otherwise the model
// answers and decides by meaning whether a person is needed
const planBotTurn = async (
  context: LoadedChatBotContextDto,
  actorRole: ChatBotActorRole,
  userMessage: string,
  log: ChatBotLogger,
  ip?: string | null,
): Promise<ChatBotTurnPlanDto> => {
  const access = adminAccessOf(actorRole, context.emailConfirmed);
  const modelAccess = modelAccessOf(context, actorRole, ip);
  const withModel = modelAccess === 'model';

  const signal = evaluateChatBotEscalation({
    userMessage,
    history: context.history,
  });

  if (signal.reason === 'DIRECT_ADMIN_REQUEST') {
    return planAdminRequest(access, userMessage, context.locale, log, withModel);
  }

  if (signal.reason === 'LOOP_DETECTED') {
    return {
      text: withModel
        ? await generateLoopAssistanceBotText(userMessage, context.locale, log)
        : t('chatBot.loopAssistance', context.locale),
      toAdmin: false,
      // the loop text is no answer of the bot to the question: the button stays as it is when
      // the model is asked, and is there when the bot is down
      ...(withModel ? {} : { adminCall: access === 'allowed' }),
    };
  }

  // a customer who may talk to an admin gets the button when the bot cannot answer: the limit of
  // the shop, the limit of the customer (or of their address), a model that gave no answer
  const adminCall = access === 'allowed';

  if (modelAccess === 'ceiling') {
    return { text: t('chatBot.fallback', context.locale), toAdmin: false, adminCall };
  }

  if (modelAccess === 'limit') {
    return {
      text: t(
        access === 'allowed' ? 'chatBot.dailyLimitWithAdminHint' : 'chatBot.dailyLimit',
        context.locale,
      ),
      toAdmin: false,
      adminCall,
    };
  }

  const answer = await askModelForReply(context, actorRole, userMessage, log);

  // keeps customer chat working even when AI provider fails, there is no decision then
  if (!answer) {
    return {
      text: await generateFallbackBotText(userMessage, context.locale, log),
      toAdmin: false,
      adminCall,
    };
  }

  // the model decided by meaning, in any language, that a person is needed
  if (answer.escalate) return planAdminRequest(access, userMessage, context.locale, log, true);

  // the model answered: the button, if there was one, goes
  return { text: answer.reply, toAdmin: false, adminCall: false };
};

// writes the answer of the bot and, when the plan says so, gives the chat to the admins in the
// same transaction: a bot that promised an admin always leaves the chat with one
export const writeBotTurn = async ({
  actorId,
  actorRole,
  threadId,
  content,
  toAdmin,
}: {
  actorId: UserId;
  actorRole: ChatBotActorRole;
  threadId: string;
  content: string;
  toAdmin: boolean;
}): Promise<BotMessageWriteResultDto | null> => {
  return tx(
    async (db) => {
      // applies customer context so RLS allows writing inside this thread
      await setActorContext(db, {
        actorId,
        role: actorRole,
      });

      // keeps lock short and avoids waiting too long on busy chat rows
      await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

      // locks the thread before adding bot response
      const lockedThreads = await db.$queryRaw<ChatThreadItemDto[]>`
        SELECT id, "userId", "guestId", type, status, "lastMessageAt",
               "unreadCount", "adminRequestedAt", "adminUnreadSince",
               "lastMessagePreview", "createdAt", "updatedAt"
        FROM cartlify.chat_threads
        WHERE id = ${threadId}::uuid
        FOR UPDATE
      `;

      const lockedThread = lockedThreads[0];

      // fails if thread no longer exists
      if (!lockedThread) {
        throw new NotFoundError('CHAT_THREAD_NOT_FOUND');
      }

      // validates that customer still owns this thread
      assertCustomerThreadAccess(actorId, actorRole, lockedThread);

      // does not let bot answer after close or admin escalation
      if (lockedThread.status !== 'open' || lockedThread.type !== 'bot') {
        return null;
      }

      // stores bot message in the same thread
      const botMessage = await db.chatMessage.create({
        data: {
          threadId,
          senderId: null,
          senderType: 'bot',
          content,
        },
      });

      // updates thread preview and last-message timestamp; a chat given to the admins waits
      // from now, it enters their queue with the next message of the customer
      const thread = await db.chatThread.update({
        where: {
          id: threadId,
        },
        data: {
          lastMessageAt: botMessage.createdAt,
          lastMessagePreview: content.slice(0, 120),
          ...(toAdmin && {
            type: 'admin',
            adminRequestedAt: botMessage.createdAt,
          }),
        },
      });

      return {
        thread,
        botMessage,
      };
    },
    {
      maxRetries: 3,
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      maxWait: 1500,
      timeout: 10_000,
    },
  );
};

// puts the button "call an admin" on the chat when the bot could not answer, and takes it away
// when it did (or the chat went to the admins); only a customer who has an account has one
const settleAdminCall = async (
  actorRole: ChatBotActorRole,
  threadId: string,
  offered: boolean | undefined,
): Promise<'offered' | 'withdrawn' | null> => {
  if (actorRole !== 'USER' || offered === undefined) return null;

  if (offered) return (await offerAdminCall(threadId)) ? 'offered' : null;

  return (await withdrawAdminCall(threadId)) ? 'withdrawn' : null;
};

// handles one full bot turn after customer message is already saved
export const handleChatBotTurn = async (
  dto: HandleChatBotTurnDto,
): Promise<HandleChatBotTurnResultDto> => {
  const actorRole = getChatBotActorRole(dto.actorRole);

  try {
    // loads all data needed to decide and answer
    const context = await loadChatBotContext(dto);

    // returns no bot output if thread is no longer a bot thread
    if (!context) {
      return {
        thread: null,
        botMessage: null,
        adminPending: false,
        adminCall: null,
      };
    }

    const plan = await planBotTurn(context, actorRole, dto.userMessage, dto.log, dto.ip);

    // saves the bot message, and gives the chat to the admins with it
    const writeResult = await writeBotTurn({
      actorId: dto.actorId,
      actorRole,
      threadId: dto.threadId,
      content: plan.text,
      toAdmin: plan.toAdmin,
    });

    // returns no bot output if another process already closed/escalated the thread
    if (!writeResult) {
      return {
        thread: null,
        botMessage: null,
        adminPending: false,
        adminCall: null,
      };
    }

    return {
      thread: writeResult.thread,
      botMessage: writeResult.botMessage,
      adminPending: plan.toAdmin,
      adminCall: await settleAdminCall(actorRole, dto.threadId, plan.adminCall),
    };
  } catch (err) {
    // preserves known application errors
    if (isAppError(err)) {
      throw err;
    }

    // maps retryable transaction errors to stable resource-busy error
    if (isRetryableTxError(err)) {
      throw new ResourceBusyError();
    }

    // wraps unexpected bot failures into internal app error
    throw new InternalError({ reason: 'CHAT_BOT_TURN_UNEXPECTED' }, err);
  }
};

export const chatBotService = {
  handleChatBotTurn,
};
