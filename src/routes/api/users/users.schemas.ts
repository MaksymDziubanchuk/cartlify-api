import type { FastifySchema } from 'fastify';

import env from '@config/env.js';
import { MAX_UPLOAD_SIZE_BYTES } from '@config/limits.js';
import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurity } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';

// the biggest avatar file in megabytes, for the texts of the docs
const MAX_AVATAR_MB = MAX_UPLOAD_SIZE_BYTES / 1_000_000;

const userReviewExample = {
  id: 1,
  productId: 10,
  rating: 5,
  userId: 1,
  createdAt: '2026-01-01T10:00:00.000Z',
  comment: 'Great product.',
  upVotes: 3,
  downVotes: 0,
  // the author does not vote for an own review
  userVote: null,
  updatedAt: '2026-01-01T10:00:00.000Z',
};

const userResponseExample = {
  id: 1,
  email: 'user@example.com',
  role: 'USER',
  isVerified: true,
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
  name: 'Example User',
  avatarUrls: {
    url32: 'https://example.com/avatars/user-32.webp',
    url64: 'https://example.com/avatars/user-64.webp',
    url128: 'https://example.com/avatars/user-128.webp',
    url256: 'https://example.com/avatars/user-256.webp',
  },
  avatarIsDefault: false,
  canManageNewsletters: false,
  canManageMoney: false,
  locale: 'en',
  phone: '+10000000000',
  reviews: [userReviewExample],
  supportChats: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      createdAt: '2026-01-01T10:00:00.000Z',
      closedAt: '2026-01-01T10:15:00.000Z',
    },
  ],
};

const publicUserResponseExample = {
  id: 1,
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
  name: 'Example User',
  avatarUrls: {
    url32: 'https://example.com/avatars/user-32.webp',
    url64: 'https://example.com/avatars/user-64.webp',
    url128: 'https://example.com/avatars/user-128.webp',
    url256: 'https://example.com/avatars/user-256.webp',
  },
  avatarIsDefault: false,
};

const updateMeBodyExample = {
  name: 'Updated User',
  locale: 'en',
  phone: '+10000000000',
};

// what an admin or root reads: the whole profile, the open chat with an admin, the checked lists
const adminUserResponseExample = {
  ...publicUserResponseExample,
  email: 'user@example.com',
  role: 'USER',
  authProvider: 'LOCAL',
  isVerified: true,
  locale: 'en',
  phone: '+10000000000',
  openChatThreadId: '6f1c2a3e-8a0b-4c5d-9e7f-1a2b3c4d5e6f',
  avatarRemovals: 0,
  avatarRemovalsLimit: 5,
  reviewRemovals: 1,
  reviewRemovalsLimit: 5,
  returns: { total: 2, open: 1, list: { path: '/api/returns', query: { userId: '7' } } },
  period: { from: '2025-12-02T10:00:00.000Z', to: '2026-01-01T10:00:00.000Z' },
  orders: [
    {
      id: 12,
      status: 'paid',
      returnStatus: 'none',
      total: 25.5,
      createdAt: '2025-12-20T10:00:00.000Z',
      updatedAt: '2025-12-20T10:05:00.000Z',
    },
  ],
  accountLog: [
    {
      id: 40,
      createdAt: '2025-12-31T09:00:00.000Z',
      ipAddress: '192.0.2.10',
      userAgent: 'Mozilla/5.0',
      event: 'login.password',
    },
  ],
};

const userIdParamsExample = {
  userId: '1',
};

const adminUserQueryExample = {
  include: 'orders,accountLog',
  from: '2025-12-02T10:00:00.000Z',
  to: '2026-01-01T10:00:00.000Z',
};

const deleteUserResponseExample = {
  message: 'user deleted',
};

// the users who confirmed no email yet, the ones longest away first
const usersListQueryExample = {
  isVerified: 'false',
  role: 'USER',
  sortBy: 'lastLoginAt',
  sortOrder: 'asc',
  limit: '20',
};

// the letter an account without a picture gets, drawn by the file storage
const drawnAvatarUrl = (size: number) => `https://example.com/avatars/letter-B-EF6C00-${size}.png`;

const usersListResponseExample = {
  items: [
    {
      id: 7,
      email: 'anna@example.com',
      name: 'Anna',
      role: 'USER',
      authProvider: 'LOCAL',
      isVerified: false,
      locale: 'uk',
      avatarUrls: userResponseExample.avatarUrls,
      avatarIsDefault: false,
      createdAt: '2025-11-02T10:00:00.000Z',
      updatedAt: '2025-11-02T10:00:00.000Z',
      lastLoginAt: '2025-11-03T08:30:00.000Z',
      deletedAt: null,
    },
    {
      id: 9,
      email: 'bohdan@example.com',
      name: null,
      role: 'USER',
      authProvider: 'LOCAL',
      isVerified: false,
      locale: null,
      avatarUrls: {
        url32: drawnAvatarUrl(32),
        url64: drawnAvatarUrl(64),
        url128: drawnAvatarUrl(128),
        url256: drawnAvatarUrl(256),
      },
      avatarIsDefault: true,
      createdAt: '2025-12-01T10:00:00.000Z',
      updatedAt: '2025-12-01T10:00:00.000Z',
      lastLoginAt: null,
      deletedAt: null,
    },
  ],
  limit: 20,
  nextCursor: null,
  total: 2,
};

// Schema for the admin table of users
const getUsersSchema = {
  operationId: 'getUsers',
  summary: 'List users',
  description:
    'Admin or root only: the accounts of every role, root accounts too, a page at a time. ' +
    'Every field of a row is there, null when the account has none; `lastLoginAt` is the last ' +
    'login, null for an account that never logged in, `total` counts the accounts of the filters ' +
    'on all pages. The filters go together: a part of the email (`email`), roles, providers, ' +
    'the email confirmation and the deleted accounts (left out unless `deleted=true`, which lists ' +
    'only them). The order is the sign-up (`sortBy=createdAt`, unless given) or the last login ' +
    '(`sortBy=lastLoginAt`), the newest first unless `sortOrder=asc`; equal values go by id, ' +
    'accounts that never logged in come last in either order. The whole profile of one account ' +
    'is GET /api/users/{userId}.',

  querystring: {
    $ref: 'usersListQuerySchema#',
    examples: [usersListQueryExample],
  },

  response: {
    200: {
      description: 'A page of the accounts the filters find.',
      $ref: 'usersListResponseSchema#',
      examples: [usersListResponseExample],
    },

    400: {
      description:
        'Invalid query: a limit outside 1-100, an unknown role, provider or order, an email check ' +
        'that is not true or false (VALIDATION_ERROR); a cursor the list did not give, or one of ' +
        'another order (CURSOR_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'Only an admin or root reads the list of users, a guest or a user cannot (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading users.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for current authenticated user lookup
const getMeSchema = {
  operationId: 'getCurrentUser',
  summary: 'Get current user',
  description: 'Returns the currently authenticated user profile.',

  response: {
    200: {
      description: 'Current user profile was returned successfully.',
      $ref: 'usersUserResponseSchema#',
      examples: [userResponseExample],
    },

    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'A guest has no profile: only a signed-in user reads it (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading current user.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the export of the data of the signed-in person
const getMeExportSchema = {
  operationId: 'exportCurrentUser',
  summary: 'Export my data',
  description:
    'Everything the shop keeps of the signed-in person, read with the rights of the person, as one JSON file ' +
    '(content-disposition attachment): the profile, the orders (each item names its product and its variant, ' +
    'with the name and the prices the order was confirmed with, the sends, and the statements of withdrawal ' +
    'or return made on the order with their rows), the favorites (variants, each with its ' +
    'product), the reviews and votes, the chats, the account log (the logins and what happened to the access), the open sessions, the consents to the ' +
    'terms and the contract and the subscriptions to the newsletter on the address of the account with ' +
    'their journal. What the cleanups of the retention terms have emptied is not given. At most ' +
    env.LIMIT_EXPORT_PER_USER +
    ' a user an hour.',

  response: {
    200: {
      description: 'The data of the person.',
      $ref: 'usersExportResponseSchema#',
    },
    404: {
      description: 'The account was deleted (USER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description: 'Too many exports in the last hour (RATE_LIMITED, `details.limit` export).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the export of the data of another person, for root
const getUserExportSchema = {
  operationId: 'exportUserById',
  summary: 'Export the data of a user',
  description:
    'The same data as `GET /api/users/me/export` (one JSON file, content-disposition attachment), of ' +
    'the user with this id, for root. It also works for an account that was deleted: what is still ' +
    'kept of the person (the orders, the statements of withdrawal or return) is given, what the ' +
    'cleanups of the retention terms have emptied is not; the subscriptions to the newsletter of such ' +
    'an account are given too, found by the id of the account (those it made and those of the form ' +
    'that its deletion ended), the confirmed ones only. The person is checked outside the app ' +
    '(the email of the statement, the phone of the recipient, the number of an order). The request ' +
    'leaves a line in the journal of the admins (OTHER, `user.export`).',

  params: {
    $ref: 'usersGetByIdParamsSchema#',
    examples: [userIdParamsExample],
  },

  response: {
    200: {
      description: 'The data of the person.',
      $ref: 'usersExportResponseSchema#',
    },
    400: {
      description: 'The id must be a whole number from 1 to 2147483647.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root can export the data of another person (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`USER_NOT_FOUND`: there is no user with this id.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for current authenticated user update
const patchMeSchema = {
  operationId: 'updateCurrentUser',
  summary: 'Update current user',
  description:
    'Updates the currently authenticated user profile. Takes a JSON body, or a multipart form ' +
    'when the request carries an avatar file. The name and the locale are up to 100 characters; ' +
    'the phone is an international number such as +380501234567, with no spaces, brackets or ' +
    'dashes, in a JSON body and in a form alike; an empty value removes the name, the locale ' +
    `or the phone. An avatar file is up to ${MAX_AVATAR_MB} MB, a jpeg, png or webp image by ` +
    'its content; it replaces the avatar only when the profile is written, a refused request ' +
    'changes nothing, the avatar included.',

  body: {
    $ref: 'usersUpdateMeBodySchema#',
    examples: [updateMeBodyExample],
  },

  response: {
    200: {
      description: 'Current user profile was updated successfully.',
      $ref: 'usersUpdateMeResponseSchema#',
      examples: [
        {
          ...userResponseExample,
          name: 'Updated User',
          updatedAt: '2026-01-02T10:00:00.000Z',
        },
      ],
    },

    400: {
      description:
        'Invalid current user update request: nothing to change (NO_FIELDS_TO_UPDATE), a name or ' +
        'locale over 100 characters (VALIDATION_ERROR, NAME_TOO_LONG, LOCALE_TOO_LONG), a locale ' +
        'of the wrong shape or one the shop does not answer in, uk-UA and UK both read as uk ' +
        '(LOCALE_INVALID), a wrong phone (PHONE_INVALID), two avatar files (AVATAR_MULTIPLE), an empty avatar ' +
        '(AVATAR_STREAM_ERROR), a text field avatar that is not empty (AVATAR_NOT_A_FILE: only an ' +
        'empty one removes the avatar), a file that is not a jpeg, png or webp image by its content, ' +
        'whatever type the form names (IMAGE_TYPE_NOT_ALLOWED), or an image the file storage cannot ' +
        'read (IMAGE_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'A guest has no profile to update (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'The account is deleted (USER_NOT_FOUND): its access token works for a few minutes after the deletion, the profile can no longer change.',
      $ref: 'errorResponseSchema#',
    },
    413: {
      description:
        `The avatar file is over ${MAX_AVATAR_MB} MB (PAYLOAD_TOO_LARGE). Nothing was changed: ` +
        'the page tells the user to pick a smaller image and sends the form again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while updating current user.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for public user lookup by id
const getUserByIdSchema = {
  operationId: 'getUserById',
  summary: 'Get user by id',
  description:
    'Returns the profile of any user by id. A user gets the public profile: name, avatar and dates, ' +
    'no email, role, phone or reviews (a user reads those for themselves in GET /api/users/me); ' +
    '`include`, `from` and `to` are ignored for a user. ' +
    'An admin or root gets the whole profile but the password, the provider id and the id of the ' +
    'avatar file, the open chat of the user with an admin (`openChatThreadId`), how many times a ' +
    'moderator removed the avatar and the reviews of the account against the limits of the rules ' +
    '(`avatarRemovals`, `reviewRemovals` and their limits), how many statements of withdrawal ' +
    'and of return the orders of the user have, all and open, with the request to the list that ' +
    'shows them (`returns`), the period of the ' +
    'lists and the lists `include` names, of that period, newest first; `consents` are the ' +
    'versions of the terms and of the contract the user accepted and the ones each order was ' +
    'confirmed with, the text of each by GET /api/legal/documents/:documentId. ' +
    'The period is the last 30 days unless `from` or `to` comes, and at most 60 days long. ' +
    'A deleted account is USER_NOT_FOUND for a user; an admin or root reads it with `deletedAt`.',

  params: {
    $ref: 'usersGetByIdParamsSchema#',
    examples: [userIdParamsExample],
  },

  querystring: {
    $ref: 'usersGetByIdQuerySchema#',
    examples: [adminUserQueryExample],
  },

  response: {
    200: {
      description:
        'The profile was returned: the public one for a user, the whole one for an admin.',
      $ref: 'usersGetByIdResponseSchema#',
      examples: [publicUserResponseExample, adminUserResponseExample],
    },

    400: {
      description:
        'Invalid request: the user id is not a whole number from 1 to 2147483647, `include` names ' +
        'an unknown list or a date is not a date (VALIDATION_ERROR); for an admin or root the ' +
        'period ends before it starts (PROFILE_PERIOD_INVALID) or is longer than 60 days ' +
        '(PROFILE_PERIOD_TOO_LONG, `details.maxDays`).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'A guest cannot read profiles: only a signed-in user, admin or root can (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'User was not found (USER_NOT_FOUND), also a deleted account when the reader is not an admin or root.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading user profile.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// what a deletion does, the same for a root and for the user
const ACCOUNT_DELETION =
  'The row stays, emptied and marked with `deletedAt`: the email becomes ' +
  'deleted+<id>@<domain of the site>, with nothing of the old address in it (a person who ' +
  'writes after the deletion is found by an order), the name becomes Guest, the password, ' +
  'provider link, avatar (also the file), locale and phone are removed, the role stays. The ' +
  'account can no ' +
  'longer change its own row, and other users get USER_NOT_FOUND for its profile. ' +
  'An order waiting for payment is cancelled, its stock goes back and its payment page is closed; ' +
  'a payment that still comes for it is refunded in full. The cart goes. Paid, shipped and ' +
  'delivered orders and their statements of withdrawal and return (the buyer reaches them through ' +
  'the mails and the public form of withdrawal), favorites, reviews, login logs and chat ' +
  'messages stay; open chats are closed. Every refresh ' +
  'token is removed: an access token cannot be taken back, it works until it expires and the ' +
  'session cannot be renewed after that. The person gets a mail at the old address with the ' +
  'orders still on their way and what happened to the cancelled ones; a mail that fails is only ' +
  'logged. ACCOUNT_ORDERS_CHANGED (409): a payment or the end of a reservation changed a waiting ' +
  'order at that moment, nothing was changed, repeat the request.';

const avatarRemovalResponseExample = {
  removed: true,
  avatarRemovals: 3,
  avatarRemovalsLimit: 5,
};

// Schema for the removal of the avatar of another account by a moderator
const deleteUserAvatarSchema = {
  operationId: 'deleteUserAvatar',
  summary: 'Remove the avatar of a user (moderation)',
  description:
    'Admin or root only: takes the avatar of another account away, for a picture that breaks ' +
    'the rules. An admin takes it from a user account, root from any account; the own avatar goes ' +
    'through PATCH /api/users/me with an empty avatar. The profile shows the drawn letter again, ' +
    'the file of this environment goes from the file storage after the change, the removal goes to the ' +
    'journal of the admins, and the person gets a mail with the number of the removal and the ' +
    'limit the rules allow. `avatarRemovals` counts the removals by a moderator of the account, ' +
    'this one included; past `avatarRemovalsLimit` the page tells the admin to take the account ' +
    'to root, who alone deletes accounts (DELETE /api/users/{userId}). An account without an ' +
    'avatar answers `removed: false` and nothing is counted or mailed. A failed file deletion or ' +
    'mail is only logged.',

  params: {
    $ref: 'usersGetByIdParamsSchema#',
    examples: [userIdParamsExample],
  },

  response: {
    200: {
      description: 'The avatar is removed, or the account had none.',
      $ref: 'usersAvatarRemovalResponseSchema#',
      examples: [avatarRemovalResponseExample],
    },

    400: {
      description:
        'The user id is not a whole number from 1 to 2147483647 (VALIDATION_ERROR, USER_ID_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'A guest or a user (INSUFFICIENT_ROLE); an admin and the avatar of an admin or root ' +
        '(USER_AVATAR_REMOVE_FORBIDDEN); no csrf token (CSRF_TOKEN_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'There is no user with this id (USER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while removing the avatar.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for privileged user deletion
const deleteUserByIdSchema = {
  operationId: 'deleteUserById',
  summary: 'Delete user by id',
  description:
    'Deletes a user account by id. Restricted to root, no confirmation asked; `deleteReviews` ' +
    'takes the reviews of the account with it when the person asked for it (no body: they stay). ' +
    ACCOUNT_DELETION,

  params: {
    $ref: 'usersGetByIdParamsSchema#',
    examples: [userIdParamsExample],
  },
  body: { $ref: 'usersDeleteByIdBodySchema#', examples: [{ deleteReviews: true }] },

  response: {
    200: {
      description: 'User was deleted successfully.',
      $ref: 'messageResponseSchema#',
      examples: [deleteUserResponseExample],
    },

    400: {
      description:
        'Invalid user deletion request: the id must be a whole number from 1 to 2147483647.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root can delete users (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`USER_NOT_FOUND`: there is no user with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'A root cannot delete their own account (ROOT_CANNOT_DELETE_SELF) nor the account of ' +
        'another root (USER_IS_ROOT: only the owner of the database removes it), or a waiting order ' +
        'changed at that moment (ACCOUNT_ORDERS_CHANGED, repeat the request).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description:
        'INTERNAL_ERROR: an unexpected server error while deleting user, for example a server ' +
        'without SITE_DOMAIN to build the new address on (the reason is in the server log only).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for a user deleting their own account
const deleteMeSchema = {
  operationId: 'deleteCurrentUser',
  summary: 'Delete current user',
  description:
    'Deletes the account of the signed-in user, only a user (an admin is demoted by root first). ' +
    'A local account sends its password. An account of a provider of accounts has none: ' +
    'the session of this browser must have been opened by a login at most 10 minutes ago (a login ' +
    'on another device does not count), otherwise RECENT_LOGIN_REQUIRED (403) asks ' +
    'the page to log out, send the person through the provider again and repeat the request. ' +
    'With an order waiting for payment, paid or shipped, a delivered one the person may still ' +
    'withdraw from, or one with a statement of withdrawal or return open, the first request ' +
    'answers ACCOUNT_HAS_OPEN_ORDERS (409) with details.orders [{ orderId, status, total, ' +
    'reasons }] (reasons: PAYMENT_WAITING, IN_PROGRESS, WITHDRAWAL_OPEN, RETURN_OPEN) and ' +
    'changes nothing; the page shows them and repeats with confirmOpenOrders: true. Send the body {} or ' +
    'no body at all without a Content-Type header: a Content-Type: application/json with an empty ' +
    'body is refused with 400 BAD_REQUEST before the route runs. On success the ' +
    `answer clears the auth cookies of this browser. ${ACCOUNT_DELETION}`,

  body: {
    $ref: 'usersDeleteMeBodySchema#',
    examples: [{ password: 'secret123', confirmOpenOrders: true, deleteReviews: true }],
  },

  response: {
    204: {
      description: 'The account is deleted, the auth cookies are cleared.',
      $ref: 'usersDeleteMeResponseSchema#',
    },

    400: {
      description:
        'The body does not match the schema (VALIDATION_ERROR), a local account sent no ' +
        'password (PASSWORD_REQUIRED), or a Content-Type: application/json came with an empty ' +
        'body (BAD_REQUEST).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The access cookie is invalid or expired and cannot be renewed (LOGIN_REQUIRED), or root made ' +
        'the account an admin meanwhile (ACCESS_TOKEN_EXPIRED: renew the session; an admin is demoted ' +
        'by root first).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'Only a user deletes their own account (INSUFFICIENT_ROLE), the password is wrong ' +
        '(PASSWORD_INVALID), or the last login of an oauth account is older than 10 minutes ' +
        '(RECENT_LOGIN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'The account is already deleted: its access cookie lives a few minutes on (USER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The account has orders waiting for payment, paid or shipped, a delivered one it may ' +
        'still withdraw from, or one with a statement open (ACCOUNT_HAS_OPEN_ORDERS, ' +
        'details.orders lists them with the reasons; repeat with confirmOpenOrders: true), or a ' +
        'waiting order changed at that moment (ACCOUNT_ORDERS_CHANGED, repeat the request).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description:
        'INTERNAL_ERROR: an unexpected server error while deleting the account, for example a ' +
        'server without SITE_DOMAIN to build the new address on (the reason is in the server log only).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Group user routes under the users Swagger tag
const postMeEmailSchema = {
  operationId: 'changeCurrentUserEmail',
  summary: 'Ask to change the email of the account',
  description:
    'The signed-in person asks to move the account to another address: from a fresh login only (the ' +
    'session of this browser, still open, opened by a login at most 10 minutes ago), ' +
    'RECENT_LOGIN_REQUIRED (403) otherwise. An admin and root send the code of the app of their ' +
    'second step (`code`) with the request, whatever the browser: a trusted one opened the session ' +
    'without it. The new address gets a link (`WEB_PAGE_EMAIL_CHANGE`, `#token=`) the page posts ' +
    'to POST /api/auth/email/confirm; until then the account keeps its email. A new request closes ' +
    'the links before it. While the link "this is not me" of a change before is open (7 days) no ' +
    'other change is taken: a second one would close the way back of the first. A blocked account ' +
    'changes nothing. A line `email.change_request` in the journal of the account.',
  body: { $ref: 'usersEmailChangeBodySchema#', examples: [{ newEmail: 'new@example.com' }] },
  response: {
    200: { description: 'The link went to the new address.', $ref: 'messageResponseSchema#' },
    400: {
      description:
        'Invalid request: no address or not an email (VALIDATION_ERROR, EMAIL_REQUIRED, ' +
        'INVALID_EMAIL); the address the account has (EMAIL_SAME); `TWO_FACTOR_CODE_REQUIRED`: an ' +
        'admin or root sent no code.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'Authentication required; `TWO_FACTOR_CODE_INVALID`: the code of an admin or root is wrong ' +
        '(it counts toward the pause of this session).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`RECENT_LOGIN_REQUIRED`: log in again, then repeat the request; `ACCOUNT_BLOCKED`: root ' +
        'blocked the account, its email stays.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'The account is gone (USER_NOT_FOUND); `TWO_FACTOR_NOT_FOUND`: the admin or root has no ' +
        'second step.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`EMAIL_ALREADY_IN_USE`: another account has the address, or it is kept for someone (the ' +
        'address before a change of another account while its link "this is not me" is open, the ' +
        'address of a blocked account that was deleted); `EMAIL_CHANGE_UNDO_OPEN`: the link "this ' +
        'is not me" of the change before is still open.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description:
        'Too many requests; `TWO_FACTOR_PAUSED`: 5 wrong codes in a row paused these steps of the ' +
        'session for 15 minutes.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const putUserBlockSchema = {
  operationId: 'blockUser',
  summary: 'Block an account',
  description:
    'Root blocks the account of a buyer with a reason of the list and a note: no session opens for ' +
    'it any more (a login of any kind and a renewal answer 403 ACCOUNT_BLOCKED), every open one ' +
    'ends, it places no new order (ACCOUNT_BLOCKED at the confirmation), and its address takes no ' +
    'new registration; its orders, statements and money already open go on to their end. The ' +
    'person is mailed the reason and the note. A line `user.block` in the admin log; the card of ' +
    'the account shows `blockedAt`, `blockReason`, `blockNote`.',
  params: { $ref: 'usersGetByIdParamsSchema#', examples: [userIdParamsExample] },
  body: {
    $ref: 'usersBlockBodySchema#',
    examples: [{ reason: 'payment_fraud', note: 'Stolen cards.' }],
  },
  response: {
    200: { description: 'The account is blocked.', $ref: 'messageResponseSchema#' },
    400: {
      description:
        'An id that is not a whole number from 1 to 2147483647, or a wrong body (VALIDATION_ERROR); an admin or root is no account to block (USER_NOT_BLOCKABLE).',
      $ref: 'errorResponseSchema#',
    },
    403: { description: 'Root only.', $ref: 'errorResponseSchema#' },
    404: {
      description: 'No such account, or it is deleted (USER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The account is blocked already (USER_ALREADY_BLOCKED), or not blocked (USER_NOT_BLOCKED).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const deleteUserBlockSchema = {
  operationId: 'unblockUser',
  summary: 'Let a blocked account in again',
  description:
    'Root takes the block of an account away: it logs in and orders again. A line `user.unblock` ' +
    'in the admin log.',
  params: { $ref: 'usersGetByIdParamsSchema#', examples: [userIdParamsExample] },
  response: {
    200: { description: 'The account is not blocked any more.', $ref: 'messageResponseSchema#' },
    400: {
      description:
        'An id that is not a whole number from 1 to 2147483647, or a wrong body (VALIDATION_ERROR); an admin or root is no account to block (USER_NOT_BLOCKABLE).',
      $ref: 'errorResponseSchema#',
    },
    403: { description: 'Root only.', $ref: 'errorResponseSchema#' },
    404: {
      description: 'No such account, or it is deleted (USER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The account is blocked already (USER_ALREADY_BLOCKED), or not blocked (USER_NOT_BLOCKED).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const taggedUsersSchema = withOpenApiTag(
  {
    getUsersSchema,
    getMeSchema,
    getMeExportSchema,
    getUserExportSchema,
    patchMeSchema,
    getUserByIdSchema,
    deleteUserByIdSchema,
    deleteUserAvatarSchema,
    deleteMeSchema,
    postMeEmailSchema,
    putUserBlockSchema,
    deleteUserBlockSchema,
  },
  'users',
);

// Add access token security to all user routes
export const usersSchema = withOpenApiSecurity(
  taggedUsersSchema,
  openApiSecurity.accessTokenCookie,
);
