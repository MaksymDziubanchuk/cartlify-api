import { MAX_ID } from '@schemas/idPathParam.js';

const chatStatusSchema = ['open', 'closed'] as const;
const chatTypeSchema = ['bot', 'admin'] as const;
const chatSenderTypeSchema = ['user', 'admin', 'bot', 'guest', 'system'] as const;
export const chatCloseOutcomes = ['resolved', 'handed_over', 'no_reply', 'spam'] as const;

const chatThreadIdParamsSchema = {
  $id: 'chatThreadIdParamsSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    threadId: { type: 'string', format: 'uuid', description: 'The id of the chat thread.' },
  },
  required: ['threadId'],
} as const;

// the last message the reader was shown: what came after it stays unread
const chatThreadReadBodySchema = {
  $id: 'chatThreadReadBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    // a type list, not anyOf: with coerceTypes ajv would turn a null into 0 in the integer shape
    upToMessageId: {
      type: ['integer', 'null'],
      minimum: 1,
      maximum: MAX_ID,
      description:
        'The id of the last message of the chat the page showed: the messages up to it become ' +
        'read, a message that came after it stays unread (CHAT_MESSAGE_NOT_FOUND for a message ' +
        'of no such chat); null for a chat the page showed with no message, nothing becomes read.',
    },
  },
  required: ['upToMessageId'],
} as const;

const adminChatThreadsQuerySchema = {
  $id: 'adminChatThreadsQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    page: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_ID,
      description: 'The page of the queue, from 1.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: 'The most chats a page holds, from 1 to 100.',
    },
    queue: {
      type: 'string',
      enum: ['waiting', 'active', 'unread', 'closed'],
      description:
        'waiting (default): the chats no admin answered yet whose customer described the problem, ' +
        'read or not, the longest waiting first; active: every chat an admin answered, the latest ' +
        'first; unread: every chat with a message no admin has read, taken or not, the longest ' +
        'unread first; closed: the closed chats of the support, the latest closed first.',
    },
    outcome: {
      type: 'string',
      enum: chatCloseOutcomes,
      description:
        'Only with queue=closed: the chats that ended so (CHAT_OUTCOME_WITHOUT_CLOSED otherwise).',
    },
  },
} as const;

const closeChatThreadBodySchema = {
  $id: 'closeChatThreadBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    outcome: {
      type: 'string',
      enum: chatCloseOutcomes,
      description:
        'How the chat ended: resolved, handed_over (to an order or a statement of return), ' +
        'no_reply (the customer gave no answer), spam (or nothing for the shop).',
    },
    note: {
      type: 'string',
      maxLength: 2000,
      description:
        'The note of the staff, never shown to the customer: needed unless the chat is resolved ' +
        '(CHAT_CLOSE_NOTE_REQUIRED).',
    },
    orderId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_ID,
      description: 'Only with handed_over: the order of the customer the question went on with.',
    },
    returnId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_ID,
      description:
        'Only with handed_over: the statement of return of the customer the question went on with.',
    },
  },
  required: ['outcome'],
} as const;

const chatThreadItemSchema = {
  $id: 'chatThreadItemSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', format: 'uuid' },
    userId: { type: 'number', nullable: true },
    guestId: { type: 'string', format: 'uuid', nullable: true },
    type: { type: 'string', enum: chatTypeSchema },
    status: { type: 'string', enum: chatStatusSchema },
    lastMessageAt: { type: 'string', format: 'date-time' },
    unreadCount: { type: 'number' },
    adminRequestedAt: { type: 'string', format: 'date-time', nullable: true },
    adminUnreadSince: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description:
        'When the oldest message no admin has read was written; empty once an admin has read ' +
        'or answered the chat.',
    },
    lastMessagePreview: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  required: [
    'id',
    'userId',
    'guestId',
    'type',
    'status',
    'lastMessageAt',
    'unreadCount',
    'adminRequestedAt',
    'adminUnreadSince',
    'lastMessagePreview',
    'createdAt',
    'updatedAt',
  ],
} as const;

// a chat as the staff sees it: with how a chat of the support ended (the customer sees only when
// it closed, in GET /api/users/me)
const adminChatThreadItemSchema = {
  $id: 'adminChatThreadItemSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    ...chatThreadItemSchema.properties,
    adminJoinedAt: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description: 'The first message of an admin: the customer saw that an agent joined.',
    },
    autoCloseWarnedAt: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description:
        'The latest warning of the system that the chat closes soon without an answer of the customer.',
    },
    closeOutcome: {
      type: ['string', 'null'],
      enum: [...chatCloseOutcomes, null],
      description:
        'How the chat of the support ended; empty while it is open and for a chat closed with its ' +
        'deleted account.',
    },
    closeNote: {
      type: 'string',
      nullable: true,
      description: 'The note of the staff on the close.',
    },
    closeOrderId: {
      type: 'integer',
      nullable: true,
      description: 'The order the chat was handed over to.',
    },
    closeReturnId: {
      type: 'integer',
      nullable: true,
      description: 'The statement of return the chat was handed over to.',
    },
    closedAt: { type: 'string', format: 'date-time', nullable: true },
    closedById: {
      type: 'integer',
      nullable: true,
      description: 'The admin or root who closed it; empty when the system closed it.',
    },
  },
  required: [
    ...chatThreadItemSchema.required,
    'adminJoinedAt',
    'autoCloseWarnedAt',
    'closeOutcome',
    'closeNote',
    'closeOrderId',
    'closeReturnId',
    'closedAt',
    'closedById',
  ],
} as const;

const chatMessageItemSchema = {
  $id: 'chatMessageItemSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'number' },
    threadId: { type: 'string', format: 'uuid' },
    senderId: { type: 'number', nullable: true },
    senderType: { type: 'string', enum: chatSenderTypeSchema },
    content: { type: 'string' },
    isRead: { type: 'boolean' },
    createdAt: { type: 'string', format: 'date-time' },
  },
  required: ['id', 'threadId', 'senderId', 'senderType', 'content', 'isRead', 'createdAt'],
} as const;

const chatWsInfoSchema = {
  $id: 'chatWsInfoSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    url: {
      type: 'string',
      description:
        'The path of the socket of the chat; with the language of the request (`Accept-Language`) in `?locale=` when the shop answers in it, since a browser cannot send a socket a header: the fixed answers of the bot go in it.',
    },
    threadId: { type: 'string', format: 'uuid' },
  },
  required: ['url', 'threadId'],
} as const;

const currentChatResponseSchema = {
  $id: 'currentChatResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    thread: { $ref: 'chatThreadItemSchema#' },
    adminCallAvailable: {
      type: 'boolean',
      description:
        'true: show the button "call an admin" (POST /api/chat/threads/{threadId}/call-admin). The bot could not answer lately (the model gave no answer, the limit of the shop or of the customer is used up) and the customer is a user with a confirmed email; the chat is still with the bot. The WebSocket event thread:admin-call { threadId, available } says when it changes.',
    },
    messages: {
      type: 'array',
      items: { $ref: 'chatMessageItemSchema#' },
    },
    nextCursor: {
      type: ['string', 'null'],
      description:
        'Cursor of the messages before these, for GET /api/chat/threads/{threadId}/messages; null at the start of the chat.',
    },
    ws: { $ref: 'chatWsInfoSchema#' },
  },
  required: ['thread', 'adminCallAvailable', 'messages', 'nextCursor', 'ws'],
} as const;

const chatThreadMessagesQuerySchema = {
  $id: 'chatThreadMessagesQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    cursor: {
      type: 'string',
      description:
        'nextCursor of the page after this one (CURSOR_INVALID); without it the newest messages.',
    },
  },
} as const;

const chatThreadMessagesResponseSchema = {
  $id: 'chatThreadMessagesResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    messages: {
      type: 'array',
      description: 'Up to 50 messages, oldest first.',
      items: { $ref: 'chatMessageItemSchema#' },
    },
    nextCursor: {
      type: ['string', 'null'],
      description: 'Cursor of the messages before these; null at the start of the chat.',
    },
  },
  required: ['messages', 'nextCursor'],
} as const;

const adminChatThreadsResponseSchema = {
  $id: 'adminChatThreadsResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: { $ref: 'adminChatThreadItemSchema#' },
    },
    page: { type: 'number' },
    limit: { type: 'number' },
    total: { 'x-money': 'none', type: 'number' },
  },
  required: ['items', 'page', 'limit', 'total'],
} as const;

const adminChatThreadResponseSchema = {
  $id: 'adminChatThreadResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    thread: { $ref: 'adminChatThreadItemSchema#' },
    messages: {
      type: 'array',
      description: 'The newest 50 messages, oldest first.',
      items: { $ref: 'chatMessageItemSchema#' },
    },
    nextCursor: {
      type: ['string', 'null'],
      description:
        'Cursor of the messages before these, for GET /api/chat/threads/{threadId}/messages; null at the start of the chat.',
    },
    previousThreads: {
      type: 'array',
      description: 'The other chats of the customer, with how each one ended.',
      items: { $ref: 'adminChatThreadItemSchema#' },
    },
  },
  required: ['thread', 'messages', 'nextCursor', 'previousThreads'],
} as const;

const readChatThreadResponseSchema = {
  $id: 'readChatThreadResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    thread: { $ref: 'adminChatThreadItemSchema#' },
  },
  required: ['thread'],
} as const;

const callAdminChatResponseSchema = {
  $id: 'callAdminChatResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    thread: { $ref: 'chatThreadItemSchema#' },
    message: {
      $ref: 'chatMessageItemSchema#',
      description: 'What the bot wrote when it gave the chat to the admins.',
    },
  },
  required: ['thread', 'message'],
} as const;

const closeChatThreadResponseSchema = {
  $id: 'closeChatThreadResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    thread: { $ref: 'adminChatThreadItemSchema#' },
    message: {
      $ref: 'chatMessageItemSchema#',
      description: 'What the server wrote in the chat: it is closed, with its number.',
    },
  },
  required: ['thread', 'message'],
} as const;

export const chatsDtoSchemas = [
  chatThreadIdParamsSchema,
  chatThreadReadBodySchema,
  adminChatThreadsQuerySchema,
  closeChatThreadBodySchema,
  chatThreadItemSchema,
  adminChatThreadItemSchema,
  chatMessageItemSchema,
  chatWsInfoSchema,
  currentChatResponseSchema,
  chatThreadMessagesQuerySchema,
  chatThreadMessagesResponseSchema,
  adminChatThreadsResponseSchema,
  adminChatThreadResponseSchema,
  readChatThreadResponseSchema,
  closeChatThreadResponseSchema,
  callAdminChatResponseSchema,
];
