import { avatarIsDefaultField, avatarUrlsField } from '@schemas/avatarFields.js';
import { canManageMoneyField } from '@schemas/moneyManagerField.js';
import { canManageNewslettersField } from '@schemas/newsletterManagerField.js';
import { MAX_ID, idPathParam } from '@schemas/idPathParam.js';

const rootAdminsGetQuerySchema = {
  $id: 'rootAdminsGetQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: 'The most rows a page holds, from 1 to 100.',
    },
    cursor: {
      type: 'string',
      minLength: 1,
      pattern: '^[A-Za-z0-9_-]+$',
      description: 'The nextCursor of the previous page.',
    },
    search: {
      type: 'string',
      description: 'A part of the email or the name, letter case ignored.',
    },
  },
} as const;

// an admin of the list of root; a deleted admin keeps the role and has its deletedAt
const rootAdminsItemSchema = {
  $id: 'rootAdminsItemSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'number' },
    email: { type: 'string', format: 'email' },
    role: { type: 'string', enum: ['USER', 'ADMIN', 'ROOT'] },
    isVerified: { type: 'boolean' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
    name: { type: 'string' },
    avatarUrls: avatarUrlsField,
    avatarIsDefault: avatarIsDefaultField,
    canManageNewsletters: {
      ...canManageNewslettersField,
      description:
        'May the admin run the newsletters: true when root gave the right and the account is ' +
        'not deleted, false otherwise (a deleted admin has no right, whatever was kept). Root ' +
        'gives and takes it with PATCH /api/root/admins/{adminId}; it goes away when the person ' +
        'stops being an admin and does not come back when root makes them an admin again.',
    },
    canManageMoney: {
      ...canManageMoneyField,
      description:
        'May the admin handle the money the way root does: true when root gave the right and ' +
        'the account is not deleted, false otherwise (a deleted admin has no right, whatever ' +
        'was kept). Root gives and takes it with PATCH /api/root/admins/{adminId}; it goes away ' +
        'when the person stops being an admin and does not come back when root makes them an ' +
        'admin again.',
    },
    locale: { type: 'string' },
    phone: { type: 'string' },
    deletedAt: {
      type: ['string', 'null'],
      format: 'date-time',
      description: 'When the account was deleted; null for a working admin.',
    },
  },
  required: [
    'id',
    'email',
    'role',
    'isVerified',
    'createdAt',
    'updatedAt',
    'avatarUrls',
    'avatarIsDefault',
    'canManageNewsletters',
    'canManageMoney',
    'deletedAt',
  ],
} as const;

const rootAdminsGetResponseSchema = {
  $id: 'rootAdminsGetResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    items: { type: 'array', items: { $ref: 'rootAdminsItemSchema#' } },
    limit: { type: 'number' },
    nextCursor: {
      anyOf: [{ type: 'string', minLength: 1, pattern: '^[A-Za-z0-9_-]+$' }, { type: 'null' }],
    },
    total: { 'x-money': 'shop', type: 'number' },
  },
  required: ['items', 'limit', 'total'],
} as const;

const rootAdminsAddBodySchema = {
  $id: 'rootAdminsAddBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    userId: { type: 'integer', minimum: 1, maximum: MAX_ID },
  },
  required: ['userId'],
} as const;

const rootAdminsAddResponseSchema = {
  $id: 'rootAdminsAddResponseSchema',
  allOf: [{ $ref: 'usersUserResponseSchema#' }],
} as const;

const rootAdminsUpdateParamsSchema = {
  $id: 'rootAdminsUpdateParamsSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    adminId: idPathParam('the admin'),
  },
  required: ['adminId'],
} as const;

const rootAdminsUpdateBodySchema = {
  $id: 'rootAdminsUpdateBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    canManageNewsletters: {
      // a list of the two values and no type: the server turns a value into the type of the schema
      // (coerceTypes), so a boolean type would take 1, "true" and null; a right is given by a
      // boolean only
      enum: [true, false],
      description:
        'A JSON boolean, nothing else is taken (1, "true" and null are refused). true gives the admin the right to run the newsletters (subscribers, the list of ' +
        'blocked addresses, newsletters), false takes it away. It works at once, also in a ' +
        'session that is open. The same value again changes nothing and writes nothing to the ' +
        'admin log.',
    },
    canManageMoney: {
      enum: [true, false],
      description:
        'A JSON boolean, nothing else is taken (1, "true" and null are refused). true gives the ' +
        'admin the right to handle the money the way root does (money sent outside the app, rows ' +
        'of a statement closed without money, the decisions on refunds made by hand and on the ' +
        'money of a bank, the holds root lets go), false takes it away. It works at once, also ' +
        'in a session that is open. The same value again changes nothing and writes nothing to ' +
        'the admin log.',
    },
  },
  // at least one of the two rights
  minProperties: 1,
} as const;

const rootAdminsDeleteParamsSchema = {
  $id: 'rootAdminsDeleteParamsSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    adminId: idPathParam('the admin'),
  },
  required: ['adminId'],
} as const;

const rootAdminsDeleteResponseSchema = {
  $id: 'rootAdminsDeleteResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string' },
  },
  required: ['message'],
} as const;

// the access log
const rootAccessLogQuerySchema = {
  $id: 'rootAccessLogQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    personId: {
      type: 'integer',
      minimum: 1,
      maximum: 2147483647,
      description: 'The person: the cards of them and every list whose pages showed them.',
    },
    actorId: {
      type: 'integer',
      minimum: 1,
      maximum: 2147483647,
      description: 'Only what this admin or root saw.',
    },
    kind: { type: 'string', enum: ['card', 'list'], description: 'Only cards, or only lists.' },
    from: { type: 'string', format: 'date', description: 'The first day, taken in (UTC).' },
    to: { type: 'string', format: 'date', description: 'The last day, taken in (UTC).' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 20,
      description: 'Lines on a page.',
    },
    cursor: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description: 'The nextCursor of the page before.',
    },
  },
} as const;

const accessAccountSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'integer' },
    name: { type: ['string', 'null'] },
    email: { type: ['string', 'null'] },
  },
  required: ['id', 'name', 'email'],
} as const;

const rootAccessLogItemSchema = {
  $id: 'rootAccessLogItemSchema',
  type: 'object',
  additionalProperties: false,
  description:
    'One line a day: of an admin and a person (a card) or of an admin, a list and its filter.',
  properties: {
    id: { type: 'integer' },
    day: { type: 'string', format: 'date', description: 'The day of the line (UTC).' },
    createdAt: { type: 'string', format: 'date-time', description: 'When it was first seen.' },
    kind: { type: 'string', enum: ['card', 'list'] },
    actor: {
      ...accessAccountSchema,
      description: 'Who saw it.',
      properties: { ...accessAccountSchema.properties, role: { type: 'string' } },
      required: ['id', 'name', 'email', 'role'],
    },
    person: {
      ...accessAccountSchema,
      type: ['object', 'null'],
      description: 'The person of a card; none for a list.',
    },
    items: {
      type: 'array',
      description: 'What of the person was seen on the day (a card): the place, its id, the time.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          place: { type: 'string' },
          id: { type: ['integer', 'null'] },
          at: { type: 'string' },
        },
        required: ['place', 'id', 'at'],
      },
    },
    place: { type: ['string', 'null'], description: 'The list (users, orders, ...).' },
    filter: {
      type: ['object', 'null'],
      additionalProperties: true,
      description: 'The filter of the list, without the page and the order.',
    },
    search: {
      type: ['string', 'null'],
      description: 'The text searched; emptied when an account it found is deleted.',
    },
    personIds: {
      type: 'array',
      items: { type: 'integer' },
      description: 'The people of the pages seen (a list).',
    },
  },
  required: [
    'id',
    'day',
    'createdAt',
    'kind',
    'actor',
    'person',
    'items',
    'place',
    'filter',
    'search',
    'personIds',
  ],
} as const;

const rootAccessLogResponseSchema = {
  $id: 'rootAccessLogResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    items: { type: 'array', items: { $ref: 'rootAccessLogItemSchema#' } },
    limit: { type: 'integer' },
    nextCursor: {
      type: ['string', 'null'],
      description: 'The cursor of the next page; none at the end.',
    },
  },
  required: ['items', 'limit', 'nextCursor'],
} as const;

// what root erases on the word of a person without an account: one key that finds the data
const rootPersonErasureBodySchema = {
  $id: 'rootPersonErasureBodySchema',
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  maxProperties: 1,
  description:
    'Exactly one key: the email the person wrote in their statements of return, the number of ' +
    'one statement, or the id of a chat of a guest.',
  properties: {
    email: {
      type: 'string',
      format: 'email',
      maxLength: 320,
      description:
        'The email of the contact of the statements of return (the case does not count).',
    },
    returnId: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_ID,
      description: 'The number of one statement of return.',
    },
    chatId: {
      type: 'string',
      format: 'uuid',
      description:
        'The id of a chat of a guest (or of a deleted account): every chat of the same guest goes.',
    },
  },
} as const;

const rootPersonErasureResponseSchema = {
  $id: 'rootPersonErasureResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    returns: {
      type: 'integer',
      minimum: 0,
      description: 'How many closed statements of return were made anonymous now.',
    },
    openReturns: {
      type: 'integer',
      minimum: 0,
      description:
        'How many statements found are still open and kept their data: their mails go to the contact; erase them again once they are closed.',
    },
    chats: {
      type: 'integer',
      minimum: 0,
      description: 'How many chats went, with their messages.',
    },
    favorites: {
      type: 'integer',
      minimum: 0,
      description: 'How many favorites of the guest went.',
    },
    openChats: {
      type: 'integer',
      minimum: 0,
      description:
        'How many chats stayed because they were handed over to a statement still open: they go with a request again once it is closed.',
    },
  },
  required: ['returns', 'openReturns', 'chats', 'favorites', 'openChats'],
} as const;

export const rootAdminsDtoSchemas = [
  rootPersonErasureBodySchema,
  rootPersonErasureResponseSchema,
  rootAccessLogQuerySchema,
  rootAccessLogItemSchema,
  rootAccessLogResponseSchema,
  rootAdminsGetQuerySchema,
  rootAdminsItemSchema,
  rootAdminsGetResponseSchema,
  rootAdminsAddBodySchema,
  rootAdminsAddResponseSchema,
  rootAdminsUpdateParamsSchema,
  rootAdminsUpdateBodySchema,
  rootAdminsDeleteParamsSchema,
  rootAdminsDeleteResponseSchema,
];
