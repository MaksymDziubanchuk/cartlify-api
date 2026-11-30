import { Prisma } from '@prisma/client';

import { t } from '@config/i18n.js';
import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { isRetryableTxError, prisma, tx } from '@db/client.js';
import { setActorContext, setAdminContext } from '@db/dbContext.service.js';
import { variantNamesOf } from '@db/variantNames.helper.js';
import { answerLocaleOf } from '@helpers/locale.js';
import { asTexts, textOf } from '@helpers/texts.js';
import { getDeliveryMethods } from '@routes/api/delivery/services/getDeliveryMethods.service.js';
import {
  readVariantContext,
  variantRowSelect,
  variantShortOf,
  visibleVariantWhere,
  type VariantRow,
} from '@routes/api/products/services/helpers/variant.helper.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import { withdrawalRightOf, type WithdrawalRuleName } from '@helpers/withdrawal.js';
import {
  buyerReturnsOf,
  SHOWN_STATES,
} from '@routes/api/orders/services/helpers/ordersMapper.helper.js';
import {
  readReturnMoneyLines,
  rowSharesOf,
} from '@routes/api/returns/services/helpers/returnMoneyLines.helper.js';
import {
  withdrawalEndsOf,
  withdrawalOpenOf,
} from '@routes/api/orders/services/helpers/withdrawal.helper.js';
import { paymentProviders, shopCurrency } from '@providers/payments/index.js';
import { askAiForBotReply, askAiForBotText, type ChatBotLogger } from './chatBotAi.service.js';
import {
  BadRequestError,
  ForbiddenError,
  InternalError,
  isAppError,
  NotFoundError,
  ResourceBusyError,
} from '@utils/errors.js';

import {
  buildChatBotPrompt,
  ChatBotActorRole,
  ChatBotHistoryMessageDto,
  ChatBotOrderContextItemDto,
  ChatBotOrderStatus,
  ChatBotProductContextItemDto,
  ChatBotVariantContextItemDto,
} from './chatBotPrompt.service.js';
import { evaluateChatBotEscalation } from './chatBotEscalation.service.js';
import { botLimits } from './chatBotLimits.service.js';
import { offerAdminCall, withdrawAdminCall } from '../helpers/adminCall.helper.js';

import type { ChatMessageItemDto, ChatThreadItemDto } from 'types/dto/chats.dto.js';
import type { GetDeliveryMethodsResponseDto } from 'types/dto/delivery.dto.js';
import type { UserId } from 'types/ids.js';
import type { VariantContext } from 'types/dto/variants.dto.js';
import type { Role } from 'types/user.js';

interface HandleChatBotTurnDto {
  actorId: UserId;
  actorRole: Role;
  threadId: string;
  userMessageId: number;
  userMessage: string;
  // the address the customer writes from, for the limit of a customer who is no confirmed account
  ip?: string | null | undefined;
  // the language of the page the customer writes from (answerLocaleOf, src/helpers/locale.ts)
  requestLocale?: string | null | undefined;
  log: ChatBotLogger;
}

interface HandleChatBotTurnResultDto {
  thread: ChatThreadItemDto | null;
  botMessage: ChatMessageItemDto | null;
  adminPending: boolean;
  // the button "call an admin": offered because the bot could not answer, or taken away because
  // it can again; none when nothing changed
  adminCall: 'offered' | 'withdrawn' | null;
}

interface LoadedChatBotContextDto {
  thread: ChatThreadItemDto;
  history: ChatBotHistoryMessageDto[];
  productContext: ChatBotProductContextItemDto[];
  // the last orders of a user, none for a guest
  orders: ChatBotOrderContextItemDto[];
  // the ways the shop delivers an order now
  delivery: Pick<GetDeliveryMethodsResponseDto, 'methods' | 'zones'>;
  // only a user who confirmed the email talks to an admin
  emailConfirmed: boolean;
  // the answers the customer got from the bot in the last 24 hours
  recentTurns: number;
  // the language of the fixed texts a turn may give with no model call: the customer's own
  // enabled locale, else the language of the page it writes from, else the shop's (answerLocaleOf)
  locale: string;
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

const DAY_MS = 24 * 60 * 60 * 1000;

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

const PRODUCT_CONTEXT_LIMIT = 6;
const HISTORY_LIMIT = 12;
// the orders of a user the bot is told of, for "where is my order"
const ORDER_CONTEXT_LIMIT = 5;

const SEARCH_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'have',
  'need',
  'want',
  'show',
  'find',
  'give',
  'cheap',
  'budget',
  'product',
  'products',
]);

// normalizes numeric user ids used by user-owned chat threads
const toUserId = (actorId: string | number): number => {
  const id = typeof actorId === 'number' ? actorId : Number(actorId);

  if (!Number.isInteger(id) || id <= 0) {
    throw new BadRequestError('USER_ID_INVALID');
  }

  return id;
};

// ensures that only customer roles can trigger the bot
const getChatBotActorRole = (actorRole: Role): ChatBotActorRole => {
  if (actorRole === 'GUEST' || actorRole === 'USER') {
    return actorRole;
  }

  throw new ForbiddenError('CHAT_BOT_FORBIDDEN');
};

// validates customer ownership of the target thread
const assertCustomerThreadAccess = (
  actorId: UserId,
  actorRole: ChatBotActorRole,
  thread: ChatThreadItemDto,
): void => {
  if (actorRole === 'GUEST' && thread.guestId !== String(actorId)) {
    throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
  }

  if (actorRole === 'USER' && thread.userId !== toUserId(actorId)) {
    throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
  }
};

// converts prisma chat messages into prompt history messages
const mapHistoryMessages = (messages: ChatMessageItemDto[]): ChatBotHistoryMessageDto[] => {
  return messages
    .filter((message) => {
      return (
        message.senderType === 'user' ||
        message.senderType === 'guest' ||
        message.senderType === 'bot'
      );
    })
    .map((message) => ({
      senderType: message.senderType as ChatBotHistoryMessageDto['senderType'],
      content: message.content,
      createdAt: message.createdAt,
    }));
};

// extracts simple searchable terms from the customer message
const extractSearchTerms = (message: string): string[] => {
  const normalized = message
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) {
    return [];
  }

  return Array.from(new Set(normalized.split(' ')))
    .filter((term) => term.length >= 3)
    .filter((term) => !SEARCH_STOP_WORDS.has(term))
    .slice(0, 6);
};

// a variant the bot may recommend has free units: stock not taken by confirmed orders
const IN_STOCK = { gt: prisma.productVariant.fields.reservedStock };

// and is one the catalog lists: a product of the catalog with a variant a buyer sees (alive, with a
// picture) that has units to sell
const LISTED = {
  deletedAt: null,
  variants: { some: { ...visibleVariantWhere, stock: IN_STOCK } },
};

// the products a term finds in the description or the name of the category, in any of their
// languages (cartlify.texts_search); the name of the product is one text, asked by the query itself
const productsOfTexts = async (
  db: Prisma.TransactionClient,
  terms: string[],
): Promise<number[]> => {
  if (terms.length === 0) return [];
  // a sign of a pattern in a term is the sign itself
  const patterns = terms.map((term) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const rows = await db.$queryRaw<{ id: number }[]>`
    select p.id
    from cartlify.products as p
    join cartlify.categories as c on c.id = p."categoryId"
    where p."deletedAt" is null
      and (
        coalesce(cartlify.texts_search(p.description), '') ilike any (${patterns}::text[])
        or cartlify.texts_search(c.name) ilike any (${patterns}::text[])
      )
  `;
  return rows.map((row) => row.id);
};

// builds product search conditions from extracted terms
const buildProductSearchWhere = (
  terms: string[],
  textMatches: number[],
): Prisma.ProductWhereInput => {
  if (terms.length === 0) {
    return LISTED;
  }

  return {
    ...LISTED,
    OR: [
      ...terms.map((term) => ({
        name: {
          contains: term,
          mode: Prisma.QueryMode.insensitive,
        },
      })),
      { id: { in: textMatches } },
    ],
  };
};

// the variant a buyer sees as the prompt carries it: its name, its price, the sale while it lasts
// and the free units (the units of batches that are over are not free)
const mapVariantContext = (
  row: VariantRow,
  product: { name: string },
  context: VariantContext,
): ChatBotVariantContextItemDto => {
  const variant = variantShortOf(row, context, 'buyer');

  return {
    id: variant.id,
    name: variant.name,
    price: variant.price,
    // the sale while it lasts, the one the catalog shows next to the price
    sale:
      variant.salePrice != null && variant.saleEndsAt != null
        ? {
            price: variant.salePrice,
            endsAt: variant.saleEndsAt,
            priorPrice: variant.salePriorPrice ?? null,
          }
        : null,
    stock: variant.stock,
  };
};

// converts product rows with the variants a buyer sees into prompt context items; a product whose
// free units are all gone (held by waiting orders or in batches that are over) is no product to
// recommend
const mapProductContext = (
  products: Awaited<ReturnType<typeof findProductsForBotContext>>,
  variants: VariantRow[],
  context: VariantContext,
  locale: string,
): ChatBotProductContextItemDto[] => {
  return products
    .map((product) => ({
      id: product.id,
      name: product.name,
      // the texts of the catalog in the language of the chat
      categoryName: textOf(asTexts(product.category.name), locale) ?? '',
      description: textOf(asTexts(product.description), locale),
      popularity: product.popularity,
      variants: variants
        .filter((row) => row.productId === product.id)
        .map((row) => mapVariantContext(row, product, context)),
    }))
    .filter((product) => product.variants.some((variant) => variant.stock > 0));
};

const BOT_PRODUCT_ORDER: Prisma.ProductOrderByWithRelationInput[] = [
  { popularity: 'desc' },
  { views: 'desc' },
  { id: 'asc' },
];

// loads matching products for the bot prompt
const findProductsForBotContext = async (db: Prisma.TransactionClient, userMessage: string) => {
  const terms = extractSearchTerms(userMessage);
  const where = buildProductSearchWhere(terms, await productsOfTexts(db, terms));

  const products = await db.product.findMany({
    where,
    include: {
      category: {
        select: {
          name: true,
        },
      },
    },
    orderBy: BOT_PRODUCT_ORDER,
    take: PRODUCT_CONTEXT_LIMIT,
  });

  if (products.length > 0 || terms.length === 0) {
    return products;
  }

  return db.product.findMany({
    where: LISTED,
    include: {
      category: {
        select: {
          name: true,
        },
      },
    },
    orderBy: BOT_PRODUCT_ORDER,
    take: PRODUCT_CONTEXT_LIMIT,
  });
};

// the products the bot may name and the variants of them that a buyer sees, with the free units
const loadProductContext = async (
  db: Prisma.TransactionClient,
  userMessage: string,
  locale: string,
): Promise<ChatBotProductContextItemDto[]> => {
  const products = await findProductsForBotContext(db, userMessage);
  if (products.length === 0) return [];

  // every variant a buyer sees, not only the ones with units: the sold out ones are named too
  const variants = await db.productVariant.findMany({
    where: { productId: { in: products.map((product) => product.id) }, ...visibleVariantWhere },
    select: variantRowSelect,
    orderBy: [{ productId: 'asc' }, { position: 'asc' }],
  });
  const context = await readVariantContext(db, variants, 'buyer', { locale });

  return mapProductContext(products, variants, context, locale);
};

// loads thread, recent history, and product context for one bot turn
const loadChatBotContext = async ({
  actorId,
  actorRole,
  threadId,
  userMessageId,
  userMessage,
  requestLocale,
}: HandleChatBotTurnDto): Promise<LoadedChatBotContextDto | null> => {
  const chatBotActorRole = getChatBotActorRole(actorRole);

  return prisma.$transaction(async (db) => {
    // applies RLS context for reading customer thread data
    await setActorContext(db, {
      actorId,
      role: actorRole,
    });

    // loads target thread before deciding if bot is still allowed to answer
    const thread = await db.chatThread.findUnique({
      where: {
        id: threadId,
      },
    });

    // fails if the thread disappeared between customer message and bot turn
    if (!thread) {
      throw new NotFoundError('CHAT_THREAD_NOT_FOUND');
    }

    // validates that this customer owns the thread
    assertCustomerThreadAccess(actorId, chatBotActorRole, thread);

    // stops bot processing for closed or already escalated threads
    if (thread.status !== 'open' || thread.type !== 'bot') {
      return null;
    }

    // loads recent history without duplicating the current customer message
    const historyMessages = await db.chatMessage.findMany({
      where: {
        threadId,
        id: {
          not: userMessageId,
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: HISTORY_LIMIT,
    });

    const userId = chatBotActorRole === 'USER' ? toUserId(actorId) : null;
    const accountInfo = userId
      ? await loadCustomerAccountInfo(db, userId, requestLocale)
      : { emailConfirmed: false, locale: answerLocaleOf(null, requestLocale) };

    // returns prompt-ready context in chronological order
    return {
      thread,
      history: mapHistoryMessages(historyMessages.reverse()),
      // compact product context for shopping-related answers
      productContext: await loadProductContext(db, userMessage, accountInfo.locale),
      orders: userId ? await findOrdersForBotContext(db, userId, accountInfo.locale) : [],
      delivery: await getDeliveryMethods(),
      emailConfirmed: accountInfo.emailConfirmed,
      locale: accountInfo.locale,
      recentTurns: await countRecentBotTurns(db, chatBotActorRole, actorId),
    };
  });
};

// the last orders of the user under their own rights, newest first; the cart is no order
// the statuses of a dispute that end it; any other is open (an inquiry of the bank too)
const ENDED_DISPUTES = ['warning_closed', 'won', 'lost', 'prevented'] as const;

// the orders whose payment a dispute at the bank is open for. The disputes are not for the person,
// so they are read as the system, apart from the transaction of the person
const disputedOrderIds = async (orderIds: number[]): Promise<Set<number>> => {
  if (orderIds.length === 0) return new Set();

  const disputes = await prisma.$transaction(async (sys) => {
    await setAdminContext(sys);

    return sys.paymentDispute.findMany({
      where: { orderId: { in: orderIds }, status: { notIn: [...ENDED_DISPUTES] } },
      select: { orderId: true },
    });
  });

  return new Set(disputes.flatMap((one) => (one.orderId === null ? [] : [one.orderId])));
};

// the share of the delivery the money of each row of the statements carries now (the row that
// made the order whole carries it), from the money journal of the person; a row without one is not
// in the map
const deliverySharesOf = async (db: Prisma.TransactionClient, returnIds: number[]) => {
  const lines = await readReturnMoneyLines(db, returnIds);
  const shares = new Map<number, number>();
  for (const one of lines.values()) {
    for (const [rowId, share] of rowSharesOf(one)) shares.set(rowId, share.delivery);
  }
  return shares;
};

// whether the customer may still withdraw from the contract of the order and for which units; none
// for an order that is not paid, sent or delivered
const withdrawalOf = (
  order: {
    status: string;
    items: {
      id: number;
      withdrawal: WithdrawalRuleName;
      productName: unknown;
      product: { name: string };
      variantId: number;
    }[];
  },
  endsAt: Date | undefined,
  deadline: Date | undefined,
  free: { orderItemId: number; quantity: number }[],
  locale: string,
): ChatBotOrderContextItemDto['withdrawal'] => {
  if (order.status !== 'paid' && order.status !== 'shipped' && order.status !== 'delivered') {
    return null;
  }

  const now = Date.now();
  const open = withdrawalOpenOf(order.status, endsAt, now);

  return {
    open,
    // the end of the contract, the date the buyer is told; the grace only keeps it open longer
    endsAt: deadline?.toISOString() ?? null,
    ...(open && deadline && deadline.getTime() < now ? { late: true } : {}),
    noRight: open
      ? order.items
          .filter((item) => withdrawalRightOf(item.withdrawal) === 'none')
          .map((item) => itemNameOf(item, locale))
      : [],
    free: open
      ? free.flatMap((one) => {
          const item = order.items.find((candidate) => candidate.id === one.orderItemId);
          return item ? [{ name: itemNameOf(item, locale), quantity: one.quantity }] : [];
        })
      : [],
  };
};

const findOrdersForBotContext = async (
  db: Prisma.TransactionClient,
  userId: number,
  // the language of the chat, the names of the items are in it
  locale: string,
): Promise<ChatBotOrderContextItemDto[]> => {
  const orders = await db.order.findMany({
    where: { userId, status: { not: 'pending' } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: ORDER_CONTEXT_LIMIT,
    select: {
      id: true,
      status: true,
      total: true,
      createdAt: true,
      paidAt: true,
      deliveredAt: true,
      withdrawalDays: true,
      returnStatus: true,
      // what holds the order back from its sending: a dispute, a refund made by hand, a check
      holds: true,
      // an admin took a step of its shipping back: the order is for an admin
      stepBackAt: true,
      // how it goes, not where: the address and the phone are not for the model
      delivery: { select: { method: true, price: true, country: true } },
      items: {
        orderBy: { id: 'asc' },
        select: {
          id: true,
          withdrawal: true,
          quantity: true,
          productName: true,
          variantId: true,
          product: { select: { name: true } },
        },
      },
    },
  });

  // the sends are read apart: a query reads at most two relations side by side
  const sends = await db.orderShipment.findMany({
    where: { orderId: { in: orders.map((order) => order.id) }, returnId: null },
    orderBy: { id: 'asc' },
    select: {
      orderId: true,
      carrier: true,
      trackingNumber: true,
      trackingUrl: true,
      rolledBackAt: true,
      state: true,
    },
  });

  const disputed = await disputedOrderIds(orders.map((order) => order.id));

  // the statements as the buyer sees them, and the units still free to state, as the order view
  // of the buyer reads them
  const ends = await withdrawalEndsOf(db, orders);
  const deadlines = await withdrawalEndsOf(db, orders, 0);
  const { withdrawals, withdrawable } = await buyerReturnsOf(db, orders, ends);

  // the orders with money that failed to go back: the bank refused it or disputed it
  const failedTransfers = await db.orderReturnItem.findMany({
    where: {
      money: 'failed',
      return: { orderId: { in: orders.map((order) => order.id) } },
    },
    select: { return: { select: { orderId: true } } },
  });
  const failed = new Set(failedTransfers.map((row) => row.return.orderId));

  // the rows of the statements in the order the buyer sees them, and the delivery their money
  // carries (the money journal)
  const statementIds = [...withdrawals.values()].flatMap((list) => list.map((one) => one.id));
  const statementRows = statementIds.length
    ? await db.orderReturnItem.findMany({
        where: { returnId: { in: statementIds } },
        orderBy: { id: 'asc' },
        select: { id: true, returnId: true },
      })
    : [];
  const deliveryShares = await deliverySharesOf(db, statementIds);

  // the name of the variant of now, for the items of a cart that is not confirmed
  const liveNames = await variantNamesOf(
    db,
    orders
      .filter((order) => order.status === 'unconfirmed')
      .flatMap((order) => order.items.map((item) => item.variantId)),
    locale,
  );

  return orders.map((order) => {
    const shipments = sends.filter((send) => send.orderId === order.id);

    // the parcels on their way, as the buyer sees them: not taken back, the carrier has or had them
    const onTheirWay = shipments.filter(
      (send) => !send.rolledBackAt && SHOWN_STATES.includes(send.state),
    );

    return {
      id: order.id,
      status: order.status as ChatBotOrderStatus,
      total: Number(order.total),
      createdAt: order.createdAt.toISOString(),
      paidAt: order.paidAt?.toISOString() ?? null,
      // a send taken back, a step taken back, a transfer of money that failed, an order held back
      // from its sending or a payment the bank disputes is for an admin, the bot says nothing of
      // it. A cancellation is not: the bot tells that it is cancelled and where the money is
      unusual:
        shipments.some((send) => send.rolledBackAt !== null) ||
        order.stepBackAt !== null ||
        failed.has(order.id) ||
        (Array.isArray(order.holds) && order.holds.length > 0) ||
        disputed.has(order.id),
      returnStatus: order.returnStatus,
      withdrawal: withdrawalOf(
        order,
        ends.get(order.id),
        deadlines.get(order.id),
        withdrawable.get(order.id) ?? [],
        locale,
      ),
      returns: (withdrawals.get(order.id) ?? []).map((statement) => {
        // the rows of the statement in the order of its items
        const rows = statementRows.filter((row) => row.returnId === statement.id);

        return {
          id: statement.id,
          statedAt: statement.statedAt,
          step: statement.step,
          items: statement.items.map(({ quantity, amount, money, refundedAt, refusal }, index) => ({
            quantity,
            amount,
            deliveryAmount: deliveryShares.get(rows[index]?.id ?? 0) ?? 0,
            money,
            refundedAt,
            refusal,
          })),
        };
      }),
      delivery: order.delivery
        ? {
            method: order.delivery.method,
            price: Number(order.delivery.price),
            country: order.delivery.country,
          }
        : null,
      shipments: onTheirWay.map((send) => ({
        carrier: send.carrier,
        trackingNumber: send.trackingNumber,
        trackingUrl: send.trackingUrl,
        state: send.state,
      })),
      // the name an item was confirmed with (the copy of the name of its variant), the name of
      // the variant of now for an unconfirmed order
      items: order.items.map((item) => ({
        name:
          order.status === 'unconfirmed'
            ? (liveNames.get(item.variantId)?.name ?? item.product.name)
            : itemNameOf(item, locale),
        quantity: item.quantity,
      })),
    };
  });
};

// only a user who confirmed the email talks to an admin; the language of the fixed texts a turn
// may give with no model call comes from the same row
const loadCustomerAccountInfo = async (
  db: Prisma.TransactionClient,
  userId: number,
  requestLocale: string | null | undefined,
) => {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { isVerified: true, locale: true },
  });

  return {
    emailConfirmed: user?.isVerified === true,
    locale: answerLocaleOf(user?.locale, requestLocale),
  };
};

// the answers the bot gave the customer in the last 24 hours, in all of their chats; the welcome
// that opens a chat is the first message of it and no answer
const countRecentBotTurns = async (
  db: Prisma.TransactionClient,
  actorRole: ChatBotActorRole,
  actorId: UserId,
): Promise<number> => {
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const owner =
    actorRole === 'GUEST'
      ? Prisma.sql`t."guestId" = ${String(actorId)}::uuid`
      : Prisma.sql`t."userId" = ${toUserId(actorId)}`;

  const rows = await db.$queryRaw<{ turns: number }[]>`
        SELECT count(*)::int AS turns
        FROM cartlify.chat_messages m
        JOIN cartlify.chat_threads t ON t.id = m."threadId"
        WHERE ${owner}
          AND m."senderType" = 'bot'
          AND m."createdAt" > (${since}::timestamptz AT TIME ZONE 'UTC')
          AND EXISTS (
              SELECT 1 FROM cartlify.chat_messages p
              WHERE p."threadId" = m."threadId" AND p.id < m.id
          )
    `;

  return rows[0]?.turns ?? 0;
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
