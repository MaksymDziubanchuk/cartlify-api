import { AuthProvider } from '@prisma/client';

import { IDENTITY_PROVIDER_NAMES } from '@providers/identity/names.js';
import { avatarIsDefaultField, avatarUrlsField } from '@schemas/avatarFields.js';
import { canManageMoneyField } from '@schemas/moneyManagerField.js';
import { canManageNewslettersField } from '@schemas/newsletterManagerField.js';
import { MAX_UPLOAD_SIZE_BYTES } from '@config/limits.js';
import { PHONE_PATTERN, PROFILE_TEXT_MAX_LENGTH } from '@helpers/profileText.js';
import { idPathParam } from '@schemas/idPathParam.js';
import {
  PROFILE_LISTS,
  PROFILE_PERIOD_DEFAULT_DAYS,
  PROFILE_PERIOD_MAX_DAYS,
} from '@routes/api/users/services/helpers/adminProfile.helper.js';
import {
  USERS_LIST_DEFAULT_LIMIT,
  USERS_LIST_PROVIDERS,
  USERS_LIST_ROLES,
  USERS_LIST_SORT_FIELDS,
  USERS_LIST_SORT_ORDERS,
} from '@routes/api/users/services/helpers/usersList.helper.js';

import { returnStatusField } from './returns.dtoSchemas.js';

const usersGetByIdParamsSchema = {
  $id: 'usersGetByIdParamsSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    userId: idPathParam('the user'),
  },
  required: ['userId'],
} as const;

const profileListName = `(${PROFILE_LISTS.join('|')})`;

// the checkboxes of the admin page and the period of the lists; a user's are ignored
const usersGetByIdQuerySchema = {
  $id: 'usersGetByIdQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    include: {
      type: 'string',
      pattern: `^${profileListName}(,${profileListName})*$`,
      description:
        `For an admin or root: the lists to give, comma separated: ${PROFILE_LISTS.join(', ')}. ` +
        'Without it the profile has no list. Ignored for a user.',
    },
    from: {
      type: 'string',
      format: 'date-time',
      description:
        `For an admin or root: the start of the period of the lists, ${PROFILE_PERIOD_DEFAULT_DAYS} ` +
        `days before \`to\` unless given. At most ${PROFILE_PERIOD_MAX_DAYS} days before \`to\`. Ignored for a user.`,
    },
    to: {
      type: 'string',
      format: 'date-time',
      description:
        'For an admin or root: the end of the period of the lists. Without it the answer names now ' +
        'and the lists take every record after from, up to the last one written.',
    },
  },
} as const;

const dateTime = { type: 'string', format: 'date-time' } as const;
const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;

// the lists of the profile an admin reads, each one of the period, newest first
const usersAdminProfileListsSchema = {
  orders: {
    type: 'array',
    description: 'Orders of the user created in the period, the cart included.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'number' },
        status: {
          type: 'string',
          enum: ['pending', 'unconfirmed', 'waiting', 'paid', 'shipped', 'delivered', 'cancelled'],
        },
        returnStatus: returnStatusField,
        total: {
          type: ['number', 'null'],
          'x-money': 'shop',
          description:
            'What the order costs; null for an admin without the right of the money (the totals of ' +
            'the orders of a person are a sum over several orders: money of the shop).',
        },
        createdAt: dateTime,
        updatedAt: dateTime,
      },
      required: ['id', 'status', 'returnStatus', 'total', 'createdAt', 'updatedAt'],
    },
  },
  reviews: {
    type: 'array',
    description: 'Reviews the user wrote in the period.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'number' },
        productId: { type: 'number' },
        rating: { anyOf: [{ type: 'number' }, { type: 'null' }] },
        comment: nullableString,
        upVotes: { type: 'number' },
        downVotes: { type: 'number' },
        createdAt: dateTime,
        updatedAt: dateTime,
      },
      required: [
        'id',
        'productId',
        'rating',
        'comment',
        'upVotes',
        'downVotes',
        'createdAt',
        'updatedAt',
      ],
    },
  },
  favorites: {
    type: 'array',
    description: 'Variants the user added to favorites in the period, with the product of each.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'number' },
        productId: { type: 'number' },
        variantId: { type: 'number' },
        createdAt: dateTime,
      },
      required: ['id', 'productId', 'variantId', 'createdAt'],
    },
  },
  votes: {
    type: 'array',
    description: 'Votes of the user for reviews of other users, given in the period.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'number' },
        reviewId: { type: 'number' },
        action: { type: 'string', enum: ['up', 'down'] },
        createdAt: dateTime,
      },
      required: ['id', 'reviewId', 'action', 'createdAt'],
    },
  },
  accountLog: {
    type: 'array',
    description:
      'Logins of the user in the period; for an admin the list of root is always empty (when and ' +
      'from where root logs in is not told, a period narrowed would tell it).',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'number' },
        createdAt: dateTime,
        ipAddress: nullableString,
        userAgent: nullableString,
        event: {
          type: 'string',
          description: `How the person came in: login.password, or login.<provider> (${IDENTITY_PROVIDER_NAMES.join(', ')}).`,
        },
      },
      required: ['id', 'createdAt', 'ipAddress', 'userAgent', 'event'],
    },
  },
  consents: {
    type: 'array',
    description:
      'The versions of the terms and of the contract the user accepted in the period (orderId ' +
      'null) and the ones each order of the period was confirmed with, with the address and the ' +
      'browser of the request; the text of a version: GET /api/legal/documents/:documentId. For ' +
      'an admin the list of root is always empty (a consent given at a login keeps its time).',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'number' },
        documentId: { type: 'number' },
        kind: { type: 'string', enum: ['terms', 'contract'] },
        version: { type: 'number' },
        title: { type: 'string' },
        orderId: { anyOf: [{ type: 'number' }, { type: 'null' }] },
        ip: nullableString,
        userAgent: nullableString,
        event: {
          type: 'string',
          description:
            'Where the person agreed: consent.register, consent.login, consent.accept, consent.order, ...',
        },
        createdAt: dateTime,
      },
      required: [
        'id',
        'documentId',
        'kind',
        'version',
        'title',
        'orderId',
        'ip',
        'userAgent',
        'event',
        'createdAt',
      ],
    },
  },
} as const;

const usersUserReviewResponseSchema = {
  $id: 'usersUserReviewResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'number' },
    productId: { type: 'number' },
    rating: { type: 'number' },
    userId: { type: 'number' },
    createdAt: { type: 'string', format: 'date-time' },

    comment: { type: 'string' },

    upVotes: { type: 'number' },
    downVotes: { type: 'number' },
    // null in the enum too: swagger shows the field as nullable, and openapi 3.0 lets null
    // through a nullable enum only when the enum names it
    userVote: { type: 'string', enum: ['up', 'down', null], nullable: true },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  required: [
    'id',
    'productId',
    'rating',
    'userId',
    'createdAt',
    'comment',
    'upVotes',
    'downVotes',
    'userVote',
    'updatedAt',
  ],
} as const;

const usersUserResponseSchema = {
  $id: 'usersUserResponseSchema',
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
    canManageNewsletters: canManageNewslettersField,
    canManageMoney: canManageMoneyField,
    locale: { type: 'string' },
    phone: { type: 'string' },

    reviews: {
      type: 'array',
      items: { $ref: 'usersUserReviewResponseSchema#' },
    },
    supportChats: {
      type: 'array',
      description:
        'GET /api/users/me: the chats of the support of the account, the latest first. The id is ' +
        'the number of the conversation; the messages are read with GET ' +
        '/api/chat/threads/{threadId}/messages, the whole conversation is kept as a file with GET ' +
        '/api/chat/threads/{threadId}/transcript. A closed chat takes no message: a new question ' +
        'starts a new chat with the assistant.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', format: 'uuid' },
          createdAt: { type: 'string', format: 'date-time' },
          closedAt: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            description: 'Empty while the chat is open.',
          },
        },
        required: ['id', 'createdAt', 'closedAt'],
      },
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
  ],
} as const;

// the profile of any user. A user gets id, the dates, the name and the avatar, no email (the own
// one is in usersUserResponseSchema); an admin or root gets the fields marked so as well
const usersGetByIdResponseSchema = {
  $id: 'usersGetByIdResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'number' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },

    name: { type: 'string' },
    avatarUrls: avatarUrlsField,
    avatarIsDefault: avatarIsDefaultField,
    deletedAt: {
      type: 'string',
      format: 'date-time',
      description:
        'When the account was deleted. Only an admin or root reads a deleted account, ' +
        'for anyone else it is USER_NOT_FOUND.',
    },

    email: {
      type: 'string',
      description:
        'Admin or root only; the word hidden for root to an admin, with its name and phone.',
    },
    role: { type: 'string', enum: ['USER', 'ADMIN', 'ROOT'], description: 'Admin or root only.' },
    authProvider: {
      type: 'string',
      enum: Object.values(AuthProvider),
      description: 'Admin or root only: how the account logs in.',
    },
    isVerified: { type: 'boolean', description: 'Admin or root only.' },
    locale: { type: 'string', description: 'Admin or root only, when set.' },
    phone: { type: 'string', description: 'Admin or root only, when set.' },
    blockedAt: {
      type: ['string', 'null'],
      format: 'date-time',
      description: 'Admin or root only: when root blocked the account, null when it is not.',
    },
    blockReason: {
      type: ['string', 'null'],
      enum: ['payment_fraud', 'dispute_abuse', 'return_abuse', 'chat_abuse', 'terms_breach', null],
      description: 'Admin or root only: the reason of the block, of the list.',
    },
    blockNote: {
      type: ['string', 'null'],
      description: 'Admin or root only: the note root wrote with the block.',
    },
    openChatThreadId: {
      anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }],
      description:
        'Admin or root only: the open chat of the user with an admin, ' +
        'GET /api/chat/admin/threads/{threadId} opens it; null when there is none.',
    },
    avatarRemovals: {
      type: 'number',
      description:
        'Admin or root only: how many times a moderator removed the avatar of the account. ' +
        'Past avatarRemovalsLimit the page tells the admin to take the account to root.',
    },
    avatarRemovalsLimit: {
      type: 'number',
      description:
        'Admin or root only: the removals the rules allow (avatarRemovalsLimit, root sets it).',
    },
    returns: {
      type: 'object',
      additionalProperties: false,
      description:
        'Admin or root only: the statements of withdrawal and of return of the orders of the ' +
        'user, all and the open ones, and the request to the list that shows them.',
      properties: {
        total: { 'x-money': 'none', type: 'integer' },
        open: { type: 'integer' },
        list: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', enum: ['/api/returns'] },
            query: {
              type: 'object',
              additionalProperties: false,
              properties: { userId: { type: 'string' } },
              required: ['userId'],
            },
          },
          required: ['path', 'query'],
        },
      },
      required: ['total', 'open', 'list'],
    },
    reviewRemovals: {
      type: 'number',
      description:
        'Admin or root only: how many reviews of the account a moderator removed. ' +
        'Past reviewRemovalsLimit the page tells the admin to take the account to root.',
    },
    reviewRemovalsLimit: {
      type: 'number',
      description:
        'Admin or root only: the review removals the rules allow (reviewRemovalsLimit, root sets it).',
    },
    period: {
      type: 'object',
      additionalProperties: false,
      description: 'Admin or root only: the period the lists cover.',
      properties: { from: dateTime, to: dateTime },
      required: ['from', 'to'],
    },
    ...usersAdminProfileListsSchema,
  },
  required: ['id', 'createdAt', 'updatedAt', 'avatarUrls', 'avatarIsDefault'],
} as const;

// one name of the list or several through commas
const namesPattern = (names: readonly string[]) => {
  const one = `(${names.join('|')})`;
  return `^${one}(,${one})*$`;
};

// the filters, the email search and the order of the admin table of users
const usersListQuerySchema = {
  $id: 'usersListQuerySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: `Rows on a page, ${USERS_LIST_DEFAULT_LIMIT} unless given.`,
    },
    cursor: {
      type: 'string',
      minLength: 1,
      pattern: '^[A-Za-z0-9_-]+$',
      description:
        'nextCursor of the page before. It holds the order it was given for: with another sortBy ' +
        'or sortOrder it is CURSOR_INVALID.',
    },
    email: {
      type: 'string',
      maxLength: 254,
      description:
        'A part of the email, in any case; spaces around it are cut, _ and % are the characters ' +
        'themselves. A deleted account has the address deleted+<id>@<domain of the site>. It finds ' +
        'no root for an admin.',
    },
    role: {
      type: 'string',
      pattern: namesPattern(USERS_LIST_ROLES),
      description: `Roles, one or several through commas: ${USERS_LIST_ROLES.join(', ')}. All unless given.`,
    },
    authProvider: {
      type: 'string',
      pattern: namesPattern(USERS_LIST_PROVIDERS),
      description: `How the account logs in, one or several through commas: ${USERS_LIST_PROVIDERS.join(', ')}. All unless given.`,
    },
    isVerified: {
      type: 'boolean',
      description: 'true: only the accounts with a confirmed email, false: only the others.',
    },
    deleted: {
      type: 'boolean',
      description:
        'true lists only deleted accounts. Without it, or with false, the accounts that are not deleted.',
    },
    sortBy: {
      type: 'string',
      enum: USERS_LIST_SORT_FIELDS,
      description:
        'createdAt (the sign-up, unless given) or lastLoginAt. Equal values go by id; accounts that ' +
        'never logged in come last in either order.',
    },
    sortOrder: {
      type: 'string',
      enum: USERS_LIST_SORT_ORDERS,
      description: 'desc (the newest first, unless given) or asc.',
    },
  },
} as const;

const nullableDateTime = { anyOf: [dateTime, { type: 'null' }] } as const;

// a row of the admin table: every field is there, null when the account has none
const usersListItemSchema = {
  $id: 'usersListItemSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'number' },
    email: {
      type: 'string',
      description: 'The email; the word hidden for root to an admin, with its name and picture.',
    },
    name: nullableString,
    role: { type: 'string', enum: USERS_LIST_ROLES },
    authProvider: { type: 'string', enum: USERS_LIST_PROVIDERS },
    isVerified: { type: 'boolean' },
    locale: nullableString,
    avatarUrls: avatarUrlsField,
    avatarIsDefault: avatarIsDefaultField,
    createdAt: dateTime,
    updatedAt: dateTime,
    lastLoginAt: {
      ...nullableDateTime,
      description: 'The last login, null for an account that never logged in.',
    },
    deletedAt: {
      ...nullableDateTime,
      description: 'When the account was deleted, null for a live one.',
    },
  },
  required: [
    'id',
    'email',
    'name',
    'role',
    'authProvider',
    'isVerified',
    'locale',
    'avatarUrls',
    'avatarIsDefault',
    'createdAt',
    'updatedAt',
    'lastLoginAt',
    'deletedAt',
  ],
} as const;

const usersListResponseSchema = {
  $id: 'usersListResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    items: { type: 'array', items: { $ref: 'usersListItemSchema#' } },
    limit: { type: 'number' },
    nextCursor: {
      anyOf: [{ type: 'string', minLength: 1, pattern: '^[A-Za-z0-9_-]+$' }, { type: 'null' }],
      description: 'The cursor of the next page, null on the last one.',
    },
    total: {
      'x-money': 'none',
      type: 'number',
      description: 'How many accounts the filters find, on all pages.',
    },
  },
  required: ['items', 'limit', 'nextCursor', 'total'],
} as const;

// the answer of a removal by a moderator: the count of the removals of the account and its limit
const usersAvatarRemovalResponseSchema = {
  $id: 'usersAvatarRemovalResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    removed: { type: 'boolean', description: 'false when the account had no avatar.' },
    avatarRemovals: {
      type: 'number',
      description: 'The removals by a moderator the account has, this one counted.',
    },
    avatarRemovalsLimit: {
      type: 'number',
      description:
        'The removals the rules allow (avatarRemovalsLimit, root sets it); past it the page tells the admin ' +
        'to take the account to root.',
    },
  },
  required: ['removed', 'avatarRemovals', 'avatarRemovalsLimit'],
} as const;

// the fields of the update, shared by the json body and the form
const profileNameField = {
  type: 'string',
  maxLength: PROFILE_TEXT_MAX_LENGTH,
  description: `Display name, up to ${PROFILE_TEXT_MAX_LENGTH} characters. Spaces around it are cut; an empty value removes the name.`,
} as const;

const profileLocaleField = {
  type: 'string',
  maxLength: PROFILE_TEXT_MAX_LENGTH,
  description:
    'Locale of the user, a language the shop answers in (GET /api/shop-settings, ' +
    'enabledLocales), case and a region ignored: uk-UA and UK both read as uk. Up to ' +
    `${PROFILE_TEXT_MAX_LENGTH} characters (LOCALE_TOO_LONG above it), the wrong shape or a ` +
    'language the shop does not answer in is LOCALE_INVALID. An empty value removes the locale.',
} as const;

// empty removes the phone; a non-empty one is an international number and nothing else
const profilePhoneField = {
  type: 'string',
  maxLength: 16,
  pattern: `^(${PHONE_PATTERN})?$`,
  description:
    'Phone in the international format: a plus sign and 8 to 15 digits, the first one not zero, ' +
    'for example +380501234567. No spaces, brackets or dashes. An empty value removes the phone.',
} as const;

// the json body; a file cannot travel in json, the avatar goes in the form below
const usersUpdateMeBodySchema = {
  $id: 'usersUpdateMeBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    name: profileNameField,
    locale: profileLocaleField,
    phone: profilePhoneField,
    avatar: {
      type: 'string',
      maxLength: 0,
      description:
        'Only the empty value: it removes the avatar, the profile shows the drawn letter again. ' +
        'A new picture goes as a file in the form.',
    },
  },
} as const;

// the same update as a multipart form with an avatar file. A request is never validated against
// this schema (a form skips validation, the service holds the rules): it is here for the docs
const usersUpdateMeFormSchema = {
  $id: 'usersUpdateMeFormSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    name: profileNameField,
    locale: profileLocaleField,
    phone: profilePhoneField,
    avatar: {
      type: 'string',
      format: 'binary',
      description: `Avatar image: a jpeg, png or webp file by its content, up to ${MAX_UPLOAD_SIZE_BYTES / 1_000_000} MB. One file only. An empty text field avatar instead of a file removes the avatar (AVATAR_NOT_A_FILE for text that is not empty).`,
    },
  },
} as const;

// the own account goes: a local one confirms with the password, the open orders with a flag
const usersDeleteMeBodySchema = {
  $id: 'usersDeleteMeBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    password: {
      type: 'string',
      maxLength: 256,
      description:
        'The password of a local account, required for it; an account of a provider of accounts ' +
        '(a login elsewhere) has none and sends nothing here. Spaces at the start and the end are dropped.',
    },
    confirmOpenOrders: {
      type: 'boolean',
      description:
        'true deletes the account although it has orders waiting for payment, paid or shipped, ' +
        'a delivered one it may still withdraw from, or one with a statement open, after the ' +
        'user saw them in the ACCOUNT_HAS_OPEN_ORDERS answer.',
    },
    deleteReviews: {
      type: 'boolean',
      description:
        'true deletes the reviews of the account with it, in the same step (the ratings of the ' +
        'products are counted again); without it the reviews stay under the name Guest.',
    },
  },
} as const;

// PUT /api/users/:userId/block
const usersBlockBodySchema = {
  $id: 'usersBlockBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    reason: {
      type: 'string',
      enum: ['payment_fraud', 'dispute_abuse', 'return_abuse', 'chat_abuse', 'terms_breach'],
      description:
        'payment_fraud: fraud with payments; dispute_abuse: abuse of payment disputes; ' +
        'return_abuse: abuse of returns; chat_abuse: insults in the chat; terms_breach: a breach of ' +
        'the terms of the shop.',
    },
    note: {
      type: 'string',
      maxLength: 500,
      description: 'The words of root, mailed to the person with the reason.',
    },
  },
  required: ['reason'],
} as const;

// POST /api/users/me/email
const usersEmailChangeBodySchema = {
  $id: 'usersEmailChangeBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    newEmail: { type: 'string', format: 'email', maxLength: 254 },
    code: {
      type: 'string',
      minLength: 6,
      maxLength: 6,
      description:
        'The code of the app of the second step: an admin and root type it with every change, a ' +
        'trusted browser too; a customer sends none.',
    },
  },
  required: ['newEmail'],
} as const;

const usersDeleteByIdBodySchema = {
  $id: 'usersDeleteByIdBodySchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    deleteReviews: {
      type: 'boolean',
      description:
        'true deletes the reviews of the account with it, when the person asked root to, in the same step (the ratings of the ' +
        'products are counted again); without it the reviews stay under the name Guest.',
    },
  },
} as const;

const usersDeleteMeResponseSchema = {
  $id: 'usersDeleteMeResponseSchema',
  type: 'null',
} as const;

const usersUpdateMeResponseSchema = {
  $id: 'usersUpdateMeResponseSchema',
  allOf: [{ $ref: 'usersUserResponseSchema#' }],
} as const;

// a part of the export: whatever fields the rows have, as they are
const exportRows = (description: string) => ({
  type: 'array',
  description,
  items: { type: 'object', additionalProperties: true },
});

// one line of the journal of a subscription in the export: the fields agreed by name, no more
// (the schema drops any other field from the answer)
const exportNewsletterEventSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    event: {
      type: 'string',
      description:
        'What happened: requested, confirmed, subscribed, locale_changed, locale_reset, ' +
        'unsubscribed, complaint, restored, bounced, account_deleted, removed_by_admin, expired.',
    },
    place: {
      type: 'string',
      description:
        'Where: form, registration, profile, manage_page, mail_client, webhook, admin or system.',
    },
    createdAt: { type: 'string', description: 'When, in UTC.' },
    ip: { type: ['string', 'null'], description: 'The address the request came from.' },
    userAgent: { type: ['string', 'null'], description: 'The browser of the request.' },
    privacyVersion: {
      type: ['integer', 'null'],
      description: 'The version of the privacy policy in force when a consent was given.',
    },
    campaignId: {
      type: ['integer', 'null'],
      description: 'The campaign whose mail an unsubscribe came from.',
    },
  },
  required: ['event', 'place', 'createdAt', 'ip', 'userAgent', 'privacyVersion', 'campaignId'],
} as const;

const exportNewsletterSubscriptionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: {
      type: 'string',
      description: 'active, paused_complaint, stopped_bounce or ended.',
    },
    source: {
      type: 'string',
      description: 'account (from the profile or the registration) or form.',
    },
    locale: { type: ['string', 'null'], description: 'The language of the mails; null for none.' },
    createdAt: { type: 'string', description: 'When the subscription was asked for, in UTC.' },
    confirmedAt: { type: ['string', 'null'], description: 'When it came into force, in UTC.' },
    endedAt: { type: ['string', 'null'], description: 'When it ended or was stopped, in UTC.' },
    endReason: {
      type: ['string', 'null'],
      description:
        'Why: unsubscribed, account_deleted, removed_by_admin, expired, not_me or bounced.',
    },
    events: {
      type: 'array',
      description: 'The journal of the subscription, the oldest line first.',
      items: exportNewsletterEventSchema,
    },
  },
  required: [
    'status',
    'source',
    'locale',
    'createdAt',
    'confirmedAt',
    'endedAt',
    'endReason',
    'events',
  ],
} as const;

// one movement of the money of the person in the export: the fields agreed by name, no more (the
// schema drops any other field from the answer)
const exportMoneyLineSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    orderId: {
      type: ['integer', 'null'],
      description: 'The order the money is of; null when the order is gone.',
    },
    event: {
      type: 'string',
      description:
        'What moved the money: money.payment, money.late_payment, money.refund (a compensation of ' +
        'the shop among them), money.refund_failed, money.outside, money.received (money the person ' +
        'gave the shop back outside the app), money.correction (a sum of it written wrong, corrected), ' +
        'money.dispute_withdrawn, money.dispute_reinstated.',
    },
    part: {
      type: 'string',
      description:
        'The part of the movement: goods, delivery, deduction (kept for the way back), way_back ' +
        '(the cost of sending the goods back, given back), covered (money the person already had ' +
        'back another way), whole.',
    },
    amount: {
      type: 'string',
      description: 'The sum: above 0 to the shop, below 0 to the person.',
    },
    currency: {
      type: ['string', 'null'],
      description: 'The currency; null is the currency of the shop.',
    },
    createdAt: { type: 'string', description: 'When it was written, in UTC.' },
    state: {
      type: ['string', 'null'],
      description: 'Where a refund stands: in_transit or sent; null for anything else.',
    },
    bankReference: {
      type: ['string', 'null'],
      description: 'The number the bank gives to follow a refund.',
    },
  },
  required: [
    'orderId',
    'event',
    'part',
    'amount',
    'currency',
    'createdAt',
    'state',
    'bankReference',
  ],
} as const;

// one tax document of an order of the person in the export (docs/taxes.md): the fields agreed by
// name, no more (the schema drops any other field from the answer)
const exportTaxDocumentSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    orderId: { type: 'integer', description: 'The order the document is of.' },
    kind: {
      type: 'string',
      enum: ['invoice', 'credit_note', 'receipt', 'return_receipt'],
      description:
        'An invoice, a credit note (money that went back), or the fiscal receipt of one of them.',
    },
    number: {
      type: ['string', 'null'],
      description: 'The series and the number of an invoice or a credit note; null for a receipt.',
    },
    createdAt: { type: 'string', description: 'When it was made, in UTC.' },
    gross: { type: 'string', description: 'The sum with the tax, below 0 for a credit note.' },
    currency: { type: 'string' },
    buyer: {
      type: 'object',
      additionalProperties: true,
      description:
        'The copy of the buyer the document keeps (the name and the address of the delivery); an ' +
        'empty object once its term in the privacy policy ended.',
    },
  },
  required: ['orderId', 'kind', 'number', 'createdAt', 'gross', 'currency', 'buyer'],
} as const;

const usersExportResponseSchema = {
  $id: 'usersExportResponseSchema',
  type: 'object',
  additionalProperties: false,
  properties: {
    exportedAt: { type: 'string', format: 'date-time' },
    profile: {
      type: 'object',
      additionalProperties: true,
      description:
        'id, email, name, locale, phone, avatarUrl, role, authProvider, isVerified, createdAt, updatedAt, and the block of the account when root blocked it: blockedAt, blockReason (a reason of the list), blockNote (the words root wrote to the person); all three null for an account that is not blocked.',
    },
    orders: exportRows(
      'The orders with their status, total, dates, items (productId, variantId, name, quantity, prices: the name and the prices the order was confirmed with), the delivery (method, recipient, address, note, price), the sends (carrier, tracking number and link, dates) and the returns: the statements of withdrawal or return made on the order (id, extendsId, statedAt, source, basis, reason, description, contact name and email, ip and userAgent of a statement the person made while not emptied (none for one an admin made; for a form without a code only when the shop took it for the buyer: money went back for it or its email is the one of the account, never when root closed it as not of the buyer; the description of a statement an admin made is a note of the shop and is not given), proof: the parcel the person told of, closedAt, items: productId, variantId, name, quantity, money, amount, deliveryShare, shippingDeduction (the cost of the way back taken off), refundedAt, refusal: why the money was refused (the reason the goods were not accepted, the code root closed the row with, or not_arrived), outside: the way and the note of money sent outside the app). The money of a statement comes from the money journal; the way back given back is a line of it (part way_back). What became of the goods, what the shop paid to carry them back, the ids of the provider, the admins who acted and the notes of root on a lowered amount are not given.',
    ),
    favorites: exportRows(
      'The favorite variants: productId, variantId, name (of the variant), createdAt.',
    ),
    reviews: exportRows('The reviews: id, productId, rating, comment, createdAt, updatedAt.'),
    reviewVotes: exportRows('The votes on reviews of others: reviewId, action, createdAt.'),
    chats: exportRows(
      'The chats: id, type, status, createdAt, messages (senderType, content, createdAt).',
    ),
    accountLog: exportRows(
      'What happened to the access of the account, the newest first: createdAt, ipAddress, userAgent, ' +
        'event (a login and how, a failed one, a logout, a session closed, the password changed or ' +
        'reset, the second step of the login), meta (what changed, or null).',
    ),
    sessions: exportRows('The open sessions: device, lastUsedAt, expiresAt.'),
    twoFactor: {
      type: ['object', 'null'],
      description:
        'The second step of the login of an admin or root: when it was set up, and the browsers it ' +
        'trusts (the name, the dates); never the secret or the codes. Null without it.',
      additionalProperties: false,
      properties: {
        enabledAt: { type: 'string', format: 'date-time' },
        devices: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              label: { type: 'string' },
              createdAt: { type: 'string', format: 'date-time' },
              lastUsedAt: { type: 'string', format: 'date-time' },
              expiresAt: { type: 'string', format: 'date-time' },
            },
            required: ['label', 'createdAt', 'lastUsedAt', 'expiresAt'],
          },
        },
      },
      required: ['enabledAt', 'devices'],
    },
    legalAcceptances: exportRows(
      'The consents to the terms and the contract: documentId, kind, version, title, orderId (the ' +
        'versions an order was confirmed with), ip, userAgent, event (where the person agreed), createdAt.',
    ),
    newsletterSubscriptions: {
      type: 'array',
      description:
        'The subscriptions to the newsletter that the person confirmed, the oldest first, those ' +
        'that ended included (a request that was never confirmed is not given): status, source, ' +
        'locale, createdAt, confirmedAt, endedAt, endReason and events, the journal of each (event, ' +
        'place, createdAt, ip, userAgent, privacyVersion, campaignId). They are the ones on the ' +
        'address of the account, the ones the account made and, for a deleted account, the ones ' +
        'of the form that its deletion ended. An empty list for an account with none, and for an ' +
        'account that never proved its address. No token, hash or other secret of the server is ' +
        'part of it.',
      items: exportNewsletterSubscriptionSchema,
    },
    money: {
      type: 'array',
      description:
        'Every movement of the money of the person, the oldest first (the money journal): the ' +
        'payments of the orders, the refunds and their failures, money sent outside the app, the ' +
        'way back paid back, what the bank took and gave back for a dispute. What a send or a ' +
        'parcel back cost the shop, the keys of the requests, the ids of the provider, the notes ' +
        'and who did it are not given.',
      items: exportMoneyLineSchema,
    },
    taxDocuments: {
      type: 'array',
      description:
        'The tax documents of the orders of the person, the oldest first: the invoices, the ' +
        'credit notes and their fiscal receipts, each with its number, when it was made, its sum ' +
        'and the copy of the buyer it keeps. The seller, the lines and what the fiscal service ' +
        'answered are of the shop and are not given.',
      items: exportTaxDocumentSchema,
    },
  },
  required: [
    'exportedAt',
    'profile',
    'orders',
    'favorites',
    'reviews',
    'reviewVotes',
    'chats',
    'accountLog',
    'sessions',
    'twoFactor',
    'legalAcceptances',
    'newsletterSubscriptions',
    'money',
    'taxDocuments',
  ],
} as const;

export const usersDtoSchemas = [
  usersExportResponseSchema,
  usersAvatarRemovalResponseSchema,
  usersListQuerySchema,
  usersListItemSchema,
  usersListResponseSchema,
  usersGetByIdParamsSchema,
  usersGetByIdQuerySchema,
  usersUserResponseSchema,
  usersUserReviewResponseSchema,
  usersGetByIdResponseSchema,
  usersUpdateMeBodySchema,
  usersUpdateMeFormSchema,
  usersUpdateMeResponseSchema,
  usersDeleteMeBodySchema,
  usersDeleteByIdBodySchema,
  usersEmailChangeBodySchema,
  usersBlockBodySchema,
  usersDeleteMeResponseSchema,
];
