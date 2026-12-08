import type { FastifySchema } from 'fastify';

import env from '@config/env.js';
import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurityFor } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';

const chatThreadExample = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 1,
  guestId: null,
  type: 'bot',
  status: 'open',
  lastMessageAt: '2026-01-01T10:00:00.000Z',
  unreadCount: 1,
  adminRequestedAt: null,
  adminUnreadSince: null,
  lastMessagePreview: 'Hello, how can I help you?',
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
};

const adminChatThreadExample = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: 1,
  guestId: null,
  type: 'admin',
  status: 'open',
  lastMessageAt: '2026-01-01T10:05:00.000Z',
  unreadCount: 1,
  adminRequestedAt: '2026-01-01T10:05:00.000Z',
  adminUnreadSince: null,
  lastMessagePreview: 'I need help with my order.',
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:05:00.000Z',
};

// what the staff sees of a chat besides: nothing closed yet
const openCloseFields = {
  adminJoinedAt: null,
  autoCloseWarnedAt: null,
  closeOutcome: null,
  closeNote: null,
  closeOrderId: null,
  closeReturnId: null,
  closedAt: null,
  closedById: null,
};

const chatMessageExample = {
  id: 1,
  threadId: '11111111-1111-4111-8111-111111111111',
  senderId: 1,
  senderType: 'user',
  content: 'Hello, I need help with my order.',
  isRead: false,
  createdAt: '2026-01-01T10:00:00.000Z',
};

const adminChatMessageExample = {
  id: 2,
  threadId: '22222222-2222-4222-8222-222222222222',
  senderId: 1,
  senderType: 'user',
  content: 'I need help with my order.',
  isRead: false,
  createdAt: '2026-01-01T10:05:00.000Z',
};

const currentChatResponseExample = {
  thread: chatThreadExample,
  adminCallAvailable: false,
  messages: [chatMessageExample],
  nextCursor: null,
  ws: {
    url: '/api/chat/ws',
    threadId: '11111111-1111-4111-8111-111111111111',
  },
};

const adminChatThreadsQueryExample = {
  page: 1,
  limit: 20,
  queue: 'waiting',
};

const adminChatThreadsResponseExample = {
  items: [{ ...adminChatThreadExample, ...openCloseFields }],
  page: 1,
  limit: 20,
  total: 1,
};

const chatThreadIdParamsExample = {
  threadId: '22222222-2222-4222-8222-222222222222',
};

const adminChatThreadResponseExample = {
  thread: { ...adminChatThreadExample, ...openCloseFields },
  messages: [adminChatMessageExample],
  nextCursor: null,
  previousThreads: [{ ...chatThreadExample, ...openCloseFields }],
};

const readChatThreadResponseExample = {
  thread: {
    ...adminChatThreadExample,
    ...openCloseFields,
    unreadCount: 0,
    adminRequestedAt: null,
  },
};

const chatThreadMessagesResponseExample = {
  messages: [chatMessageExample],
  nextCursor: 'eyJpZCI6MSwidiI6bnVsbH0',
};

const callAdminChatResponseExample = {
  thread: {
    ...adminChatThreadExample,
    adminRequestedAt: '2026-01-01T10:10:00.000Z',
  },
  message: {
    ...chatMessageExample,
    id: 3,
    senderId: null,
    senderType: 'bot',
    content:
      'I have passed this chat to an admin. Please describe your issue in a message, an admin will answer when they are available.',
    isRead: true,
    createdAt: '2026-01-01T10:10:00.000Z',
  },
};

const closeChatThreadBodyExample = {
  outcome: 'handed_over',
  note: 'The customer will send the parcel back; the statement of return is open.',
  returnId: 7,
};

const closeChatThreadResponseExample = {
  thread: {
    ...adminChatThreadExample,
    status: 'closed',
    unreadCount: 0,
    adminRequestedAt: null,
    adminJoinedAt: '2026-01-01T10:06:00.000Z',
    autoCloseWarnedAt: null,
    closeOutcome: 'handed_over',
    closeNote: 'The customer will send the parcel back; the statement of return is open.',
    closeOrderId: null,
    closeReturnId: 7,
    closedAt: '2026-01-01T10:15:00.000Z',
    closedById: 2,
    updatedAt: '2026-01-01T10:15:00.000Z',
  },
  message: {
    ...adminChatMessageExample,
    id: 9,
    senderId: null,
    senderType: 'system',
    content: 'This conversation is closed. Conversation number: 22222222-2222-4222-8222-222222222222.',
    createdAt: '2026-01-01T10:15:00.000Z',
  },
};

// Schema for current guest or user chat thread
const getCurrentChatSchema = {
  operationId: 'getCurrentChat',
  summary: 'Get current chat',
  description:
    'Returns the open chat of the guest or the user with its newest 50 messages and WebSocket connection info. The messages before them come page by page from GET /api/chat/threads/{threadId}/messages with nextCursor. It only reads: a customer without an open chat opens one with POST.',

  response: {
    200: {
      description: 'Current chat thread was returned successfully.',
      $ref: 'currentChatResponseSchema#',
      examples: [currentChatResponseExample],
    },

    401: {
      description: 'Authentication or guest session is required to read current chat.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not allowed to read this chat.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'CHAT_THREAD_NOT_FOUND: the customer has no open chat (POST /api/chat/thread/current opens one).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading current chat.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for opening the current chat of a guest or a user
const openCurrentChatSchema = {
  operationId: 'openCurrentChat',
  summary: 'Open current chat',
  description:
    'Returns the open chat of the guest or the user, a new chat with the bot and its welcome when there is none; the answer is the one of GET /api/chat/thread/current. Called again it gives the same chat, and two tabs that open the chat at once get the same one. The welcome is in the language of the account, else in the one of the request (Accept-Language), else in the one of the shop.',

  response: {
    200: {
      description: 'The open chat of the customer.',
      $ref: 'currentChatResponseSchema#',
      examples: [currentChatResponseExample],
    },

    401: {
      description: 'Authentication or guest session is required to open the chat.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor has no chat of a customer.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while opening the chat.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for a page of older messages of a chat
const getChatThreadMessagesSchema = {
  operationId: 'getChatThreadMessages',
  summary: 'Get older chat messages',
  description:
    'Returns up to 50 messages of a chat, the newest before the cursor, oldest first; without a cursor the newest ones. A guest or a user reads their own chat, an admin or root a chat given to the admins, open or closed.',

  params: {
    $ref: 'chatThreadIdParamsSchema#',
    examples: [chatThreadIdParamsExample],
  },
  querystring: { $ref: 'chatThreadMessagesQuerySchema#' },

  response: {
    200: {
      description: 'A page of messages was returned successfully.',
      $ref: 'chatThreadMessagesResponseSchema#',
      examples: [chatThreadMessagesResponseExample],
    },
    400: {
      description: 'The cursor is not one this route gave (CURSOR_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: "An admin asked for a chat with the bot, it is the customer's alone (CHAT_THREAD_FORBIDDEN).",
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'There is no such chat, or it is a chat of another customer (CHAT_THREAD_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the file of a conversation
const getChatTranscriptSchema = {
  operationId: 'getChatTranscript',
  summary: 'Download a conversation',
  description:
    'The whole conversation of an own chat of the support, open or closed, as a text file ' +
    '(`cartlify-chat-<id>.txt`, UTF-8): its number (the id of the chat), when it began and ' +
    'closed, then each message from the start of the chat with the assistant on, with its time ' +
    '(UTC) and who wrote it (you, the assistant, the support), in the language of the account. ' +
    'How the chat ended and the note of the staff are not in it. The chats of the account are ' +
    'in `supportChats` of GET /api/users/me.',

  params: {
    $ref: 'chatThreadIdParamsSchema#',
    examples: [chatThreadIdParamsExample],
  },

  response: {
    200: {
      description: 'The conversation as a file.',
      content: {
        'text/plain': {
          schema: {
            type: 'string',
            description: 'The lines of the conversation.',
          },
        },
      },
    },
    400: {
      description: 'The thread id is not a uuid.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'Only a user keeps a conversation (INSUFFICIENT_ROLE). `CHAT_THREAD_FORBIDDEN`: a chat ' +
        'with the assistant alone is no chat of the support.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        "`CHAT_THREAD_NOT_FOUND`: there is no such chat, or it is another customer's.",
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while making the file.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for admin chat queue lookup
const getAdminChatThreadsSchema = {
  operationId: 'getAdminChatThreads',
  summary: 'Get admin chat threads',
  description:
    'Returns paginated admin chat queue threads for waiting or active support conversations, ' +
    'or both with a message no admin has read (queue=unread, the alerts of an admin send to it), ' +
    'or the closed ones with how each ended (queue=closed, filtered by outcome when asked).',

  querystring: {
    $ref: 'adminChatThreadsQuerySchema#',
    examples: [adminChatThreadsQueryExample],
  },

  response: {
    200: {
      description: 'Admin chat threads were returned successfully.',
      $ref: 'adminChatThreadsResponseSchema#',
      examples: [adminChatThreadsResponseExample],
    },

    400: {
      description:
        'Invalid admin chat queue query parameters. `CHAT_OUTCOME_WITHOUT_CLOSED`: outcome is ' +
        'a filter of queue=closed only.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read admin chat threads.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only admin or root users can read admin chat threads.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading admin chat threads.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for single admin chat thread lookup
const getAdminChatThreadSchema = {
  operationId: 'getAdminChatThread',
  summary: 'Get admin chat thread',
  description:
    'Returns one admin chat thread with its newest 50 messages and previous related customer threads; the messages before them come from GET /api/chat/threads/{threadId}/messages with nextCursor. It only reads: POST /api/chat/admin/threads/{threadId}/read marks the messages of the customer as read.',

  params: {
    $ref: 'chatThreadIdParamsSchema#',
    examples: [chatThreadIdParamsExample],
  },

  response: {
    200: {
      description: 'Admin chat thread was returned successfully.',
      $ref: 'adminChatThreadResponseSchema#',
      examples: [adminChatThreadResponseExample],
    },

    400: {
      description: 'Invalid chat thread id.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read admin chat thread.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        "Only admin or root users can read this chat thread; a chat with the bot is the customer's alone (CHAT_THREAD_FORBIDDEN).",
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'Chat thread was not found (CHAT_THREAD_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading admin chat thread.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for an admin who read a chat
const readAdminChatThreadSchema = {
  operationId: 'readAdminChatThread',
  summary: 'Mark admin chat thread as read',
  description:
    'An admin read an open chat given to the admins up to the last message the page showed (`upToMessageId`): every message of the customer up to it becomes read; what the customer wrote after it stays unread, from the oldest of them. A read is no answer: the chat stays in the waiting queue until an admin answers it. The chat hears it (the WebSocket event thread:read), the same as when a socket sends thread:read with the same id. Called again it changes nothing.',

  params: {
    $ref: 'chatThreadIdParamsSchema#',
    examples: [chatThreadIdParamsExample],
  },

  body: {
    $ref: 'chatThreadReadBodySchema#',
    examples: [{ upToMessageId: 42 }],
  },

  response: {
    200: {
      description: 'The chat was read.',
      $ref: 'readChatThreadResponseSchema#',
      examples: [readChatThreadResponseExample],
    },

    400: {
      description: 'Invalid chat thread id.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read a chat of the admins.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        "Only admin or root users read a chat of the admins (INSUFFICIENT_ROLE); a chat with the bot is the customer's alone (CHAT_THREAD_FORBIDDEN).",
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'Chat thread was not found (CHAT_THREAD_NOT_FOUND), or `upToMessageId` is no message of it (CHAT_MESSAGE_NOT_FOUND, `details.upToMessageId`).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'CHAT_THREAD_CLOSED: the chat is closed. RESOURCE_BUSY: the chat is being changed, try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while marking the chat as read.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for giving a chat with the bot to the admins by the button
const callAdminChatSchema = {
  operationId: 'callAdminChat',
  summary: 'Call an admin',
  description:
    'The button "call an admin" of a chat the bot could not answer. The bot cannot answer when the ' +
    'model gives no answer, the limit of the shop is used up or the limit of the customer is used ' +
    'up; then, for a user with a confirmed email, GET /api/chat/thread/current has ' +
    '`adminCallAvailable: true` and the socket sends `thread:admin-call` ' +
    '(`{ threadId, available }`). The button comes back every time the bot is down and goes away ' +
    'when the bot answers again, the chat goes to the admins, or the mark runs out (30 minutes). ' +
    'This route gives the own open chat that is still with the bot to the admins, and only while ' +
    'the chat has the mark: the bot writes that the chat was passed on and asks to describe the ' +
    'issue, and the chat enters the queue of the admins with the next message of the customer. At ' +
    'most ' +
    env.LIMIT_CHAT_CALL_ADMIN_PER_USER +
    ' a user an hour.',

  params: {
    $ref: 'chatThreadIdParamsSchema#',
    examples: [chatThreadIdParamsExample],
  },

  response: {
    200: {
      description: 'The chat was given to the admins.',
      $ref: 'callAdminChatResponseSchema#',
      examples: [callAdminChatResponseExample],
    },
    400: {
      description: 'The thread id is not a uuid.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'Only a user calls an admin (INSUFFICIENT_ROLE). `CHAT_ADMIN_EMAIL_NOT_CONFIRMED`: the ' +
        'email is not confirmed.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        "`CHAT_THREAD_NOT_FOUND`: there is no such chat, or it is another customer's (the user does " +
        'not see it).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`CHAT_THREAD_CLOSED`: the chat is closed. `CHAT_ADMIN_CALL_UNAVAILABLE`: the chat has no ' +
        'button (the bot answered since, the mark ran out) or is with the admins already.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description: 'Too many calls in the last hour (RATE_LIMITED, `details.limit` chatCallAdmin).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while giving the chat to the admins.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description: '`REDIS_UNAVAILABLE`: the mark of the button cannot be read.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for closing admin chat thread
const closeAdminChatThreadSchema = {
  operationId: 'closeAdminChatThread',
  summary: 'Close admin chat thread',
  description:
    'Closes a chat of the support with how it ended, a note of the staff and the order or the ' +
    'statement of return it went on with; the admin log keeps the close. The server writes in the ' +
    'chat that it is closed, with its number (the id of the chat), and the socket sends ' +
    '`thread:closed` (`{ threadId, closedAt }`): the customer reads the chat that closed, never ' +
    'writes in it again, and starts a new one with the assistant (POST /api/chat/thread/current).',

  params: {
    $ref: 'chatThreadIdParamsSchema#',
    examples: [chatThreadIdParamsExample],
  },

  body: {
    $ref: 'closeChatThreadBodySchema#',
    examples: [closeChatThreadBodyExample],
  },

  response: {
    200: {
      description: 'Admin chat thread was closed successfully.',
      $ref: 'closeChatThreadResponseSchema#',
      examples: [closeChatThreadResponseExample],
    },

    400: {
      description:
        'Invalid close chat thread request. `CHAT_CLOSE_NOTE_REQUIRED`: a chat closed unsolved ' +
        'needs the note. `CHAT_CLOSE_LINK_REQUIRED`: a chat handed over names its order or ' +
        'statement. `CHAT_CLOSE_LINK_FORBIDDEN`: only a chat handed over names one. ' +
        '`CHAT_CLOSE_RETURN_OF_OTHER_ORDER`: the statement is of another order than the one named. ' +
        '`TEXT_NUL_FORBIDDEN`: the note has a NUL sign.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to close admin chat thread.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'Only admin or root users close a chat. `CHAT_THREAD_FORBIDDEN`: it is a chat with the ' +
        "bot, the customer's alone.",
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`CHAT_THREAD_NOT_FOUND`: there is no such chat. `CHAT_CLOSE_ORDER_NOT_FOUND`: the ' +
        'customer has no such confirmed order. `CHAT_CLOSE_RETURN_NOT_FOUND`: the customer has no ' +
        'such statement of return.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description: '`CHAT_THREAD_ALREADY_CLOSED`: the chat is closed already.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while closing admin chat thread.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Group chat routes under the chat Swagger tag
const taggedChatSchemas = withOpenApiTag(
  {
    getCurrentChatSchema,
    openCurrentChatSchema,
    getChatThreadMessagesSchema,
    getChatTranscriptSchema,
    getAdminChatThreadsSchema,
    getAdminChatThreadSchema,
    readAdminChatThreadSchema,
    closeAdminChatThreadSchema,
    callAdminChatSchema,
  },
  'chat',
);

// Add guest or user cookie security to current chat route
const chatSchemasWithCurrentSecurity = withOpenApiSecurityFor(
  taggedChatSchemas,
  openApiSecurity.userOrGuestCookie,
  ['getCurrentChatSchema', 'openCurrentChatSchema', 'getChatThreadMessagesSchema'],
);

// Add access token security to admin chat routes
export const chatsSchemas = withOpenApiSecurityFor(
  chatSchemasWithCurrentSecurity,
  openApiSecurity.accessTokenCookie,
  [
    'getAdminChatThreadsSchema',
    'getAdminChatThreadSchema',
    'readAdminChatThreadSchema',
    'closeAdminChatThreadSchema',
    'callAdminChatSchema',
    'getChatTranscriptSchema',
  ],
);