import type { FastifySchema } from 'fastify';

import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurity } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';

const rootAdminExample = {
  id: 2,
  email: 'admin@example.com',
  role: 'ADMIN',
  isVerified: true,
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
  name: 'Admin User',
  avatarUrls: {
    url32: 'https://example.com/avatars/admin-32.webp',
    url64: 'https://example.com/avatars/admin-64.webp',
    url128: 'https://example.com/avatars/admin-128.webp',
    url256: 'https://example.com/avatars/admin-256.webp',
  },
  avatarIsDefault: false,
  canManageNewsletters: false,
  canManageMoney: false,
  locale: 'en',
  phone: '+10000000000',
};

const rootAdminsGetQueryExample = {
  limit: 20,
  search: 'admin@example.com',
};

const rootAdminsGetResponseExample = {
  items: [{ ...rootAdminExample, deletedAt: null }],
  limit: 20,
  nextCursor: null,
  total: 1,
};

const rootAdminsAddBodyExample = {
  userId: 2,
};

const rootAdminsUpdateParamsExample = {
  adminId: '2',
};

const rootAdminsUpdateBodyExample = {
  canManageNewsletters: true,
  canManageMoney: true,
};

const rootAdminsDeleteParamsExample = {
  adminId: '2',
};

const rootAdminsDeleteResponseExample = {
  message: 'admin removed',
};

// Schema for root admin list lookup
const getRootAdminsSchema = {
  operationId: 'getRootAdmins',
  summary: 'Get root admins',
  description:
    'Returns a paginated list of users with the ADMIN role. This operation is restricted to root users.',

  querystring: {
    $ref: 'rootAdminsGetQuerySchema#',
    examples: [rootAdminsGetQueryExample],
  },

  response: {
    200: {
      description: 'Admin users were returned successfully.',
      $ref: 'rootAdminsGetResponseSchema#',
      examples: [rootAdminsGetResponseExample],
    },

    400: {
      description: 'Invalid root admins query parameters.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read admin users.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root users can read admin users.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading admin users.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for promoting user to admin
const postRootAdminSchema = {
  operationId: 'createRootAdmin',
  summary: 'Create root admin',
  description:
    'Promotes an existing user to ADMIN role. This operation is restricted to root users.',

  body: {
    $ref: 'rootAdminsAddBodySchema#',
    examples: [rootAdminsAddBodyExample],
  },

  response: {
    201: {
      description: 'User was promoted to admin successfully.',
      $ref: 'rootAdminsAddResponseSchema#',
      examples: [rootAdminExample],
    },

    400: {
      description: 'Invalid admin promotion request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to promote an admin.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root users can promote admins.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`USER_NOT_FOUND`: there is no user with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`USER_ALREADY_ADMIN`: the user is an admin already. `USER_IS_ROOT`: the user is root. ' +
        '`USER_NOT_VERIFIED`: the email of the account is not verified yet, the role waits for it.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while promoting admin.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for giving an admin the right to run the newsletters or taking it away
const patchRootAdminSchema = {
  operationId: 'updateRootAdmin',
  summary: 'Give or take the rights of an admin: the newsletters, the money',
  description:
    'Gives an admin the right to run the newsletters (subscribers, the list of blocked ' +
    'addresses, newsletters) with `canManageNewsletters: true`, or takes it away with `false`. ' +
    'Root always has the right; a user cannot have it. The change works at once, also in a ' +
    'session that is open: the server reads the right from the database at every request, and ' +
    'the admin sees it as `canManageNewsletters` in GET /api/users/me. The right goes away when ' +
    'the person stops being an admin and does not come back when root makes them an admin again. ' +
    'The right to handle the money the way root does (money sent outside the app, rows of a ' +
    'statement closed without money, the decisions on refunds made by hand and on the money of a ' +
    'bank, the holds root lets go) is given and taken the same way with `canManageMoney`, and ' +
    'the admin sees it as `canManageMoney`; the body names one right or both. ' +
    'The same value again changes nothing and writes no line to the admin log; a real change ' +
    'writes one for each right (`newsletter.manager_granted` or `newsletter.manager_revoked`, ' +
    '`payment.manager_granted` or `payment.manager_revoked`). Answers with ' +
    'the admin as the list of admins shows one. This operation is restricted to root users.',

  params: {
    $ref: 'rootAdminsUpdateParamsSchema#',
    examples: [rootAdminsUpdateParamsExample],
  },

  body: {
    $ref: 'rootAdminsUpdateBodySchema#',
    examples: [rootAdminsUpdateBodyExample],
  },

  response: {
    200: {
      description:
        'The right is as asked (it changed, or it was so already); the admin is returned.',
      $ref: 'rootAdminsItemSchema#',
      examples: [
        { ...rootAdminExample, canManageNewsletters: true, canManageMoney: true, deletedAt: null },
      ],
    },

    400: {
      description:
        'Invalid request: the body names neither `canManageNewsletters` nor `canManageMoney`, or one of them is not a boolean.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to change the right of an admin.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root users can change the right of an admin.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`USER_NOT_FOUND`: there is no account with this id, or the admin was deleted and cannot be given the right (taking it away from a deleted admin works).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`USER_NOT_ADMIN`: the account is not an admin (a user, or root, who needs no right).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while changing the right of an admin.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for demoting admin to user
const deleteRootAdminSchema = {
  operationId: 'deleteRootAdmin',
  summary: 'Delete root admin',
  description:
    'Demotes an ADMIN user back to USER role. This operation is restricted to root users.',

  params: {
    $ref: 'rootAdminsDeleteParamsSchema#',
    examples: [rootAdminsDeleteParamsExample],
  },

  response: {
    200: {
      description: 'Admin user was demoted successfully.',
      $ref: 'rootAdminsDeleteResponseSchema#',
      examples: [rootAdminsDeleteResponseExample],
    },

    400: {
      description: 'Invalid admin deletion request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to demote an admin.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root users can demote admins.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`USER_NOT_FOUND`: there is no user with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The user is not an admin (USER_NOT_ADMIN), or is root, who cannot be demoted (ROOT_CANNOT_BE_DEMOTED).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while demoting admin.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Group root routes under the root Swagger tag
const deleteRootAdminTwoFactorSchema = {
  operationId: 'resetAdminTwoFactor',
  summary: 'Reset the second step of the login of an admin',
  description:
    'For an admin who lost the phone and the recovery codes: the authenticator app, the recovery ' +
    'codes and the trusted browsers of the admin go, every session of the admin ends, and the next ' +
    'login sets the app up again. The admin gets a mail; the admin journal gets two_factor.reset. ' +
    'Root cannot reset another root, a root is reset in the database by hand (docs/two-factor.md).',

  params: {
    $ref: 'rootAdminsDeleteParamsSchema#',
    examples: [rootAdminsDeleteParamsExample],
  },

  response: {
    204: {
      description: 'The second step of the admin was reset.',
      type: 'null',
    },
    404: {
      description:
        '`USER_NOT_FOUND`: there is no account with this id, or it was deleted. ' +
        '`TWO_FACTOR_NOT_FOUND`: the admin has not set the second step up.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description: '`USER_NOT_ADMIN`: the account is not an admin (root is not reset here).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the erasure of the data of a person without an account
const postRootPersonErasureSchema = {
  operationId: 'erasePersonData',
  summary: 'Erase the data of a person without an account on their word',
  description:
    'A person without an account (a guest, a person whose account is deleted, a person who wrote ' +
    'the public form of withdrawal from an address of no account) asks the shop to erase what it ' +
    'keeps of them before the terms of the privacy policy end. Root names them by one key: the ' +
    'email of the contact of their statements of return (`email`, the case does not count), the number of one statement ' +
    '(`returnId`) or a chat of theirs (`chatId`). The closed statements found are made anonymous ' +
    'the way the cleanup of the terms makes them (docs/returns.md, "What stays where, and for how ' +
    'long"): the name and the email of the contact made up, the words of the buyer, the link and ' +
    'the number of the parcel, the notes, the address and the browser of the requests. A statement ' +
    'still open keeps its data while it is worked (its mails go to the contact): it is counted in ' +
    '`openReturns`, and root erases it again once it is closed. The chats handed over to the ' +
    'statements found (open or closed), the chat named, and every other chat of the same guest go with their ' +
    'messages, with the favorites of the guest; a chat handed over to a statement still open stays ' +
    'with it (`openChats`) until root asks again once it is closed. What the law keeps stays: the lines of the money ' +
    'journal (their notes made up) and the tax documents with their buyer. The answer counts what ' +
    'went; a second request erases nothing more. The admin journal gets `person.erase` with the ' +
    'kind of the key and the counts, never the email. This operation is restricted to root users.',

  body: {
    $ref: 'rootPersonErasureBodySchema#',
    examples: [{ email: 'anna@example.com' }],
  },

  response: {
    200: {
      description: 'What was erased.',
      $ref: 'rootPersonErasureResponseSchema#',
      examples: [{ returns: 2, openReturns: 0, chats: 1, favorites: 3, openChats: 0 }],
    },
    400: {
      description:
        '`PERSON_ERASE_KEY_INVALID`: the body names no key or more than one (the schema says so as `VALIDATION_ERROR` first).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: '`PERSON_ERASE_FORBIDDEN`: the account is no root with an account of its own.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`RETURN_NOT_FOUND`: there is no statement with this number. `CHAT_NOT_FOUND`: there is no chat with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`PERSON_HAS_ACCOUNT`: the email is of a live account, the contact of the statement is the email of a live account, or the chat is of a live account: the data of a person with an account goes with the deletion of the account (DELETE /api/users/me, or root: DELETE /api/users/{userId}).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while erasing the data.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the access log
const getRootAccessLogSchema = {
  operationId: 'getRootAccessLog',
  summary: 'Get the access log',
  description:
    'Who of the admins and root saw the data of which person, and where: one line a day for an ' +
    'admin and a person (a card: the profile, an order, a statement, a chat, the account log of ' +
    'them, each in `items` with its time) or for an admin, a list and its filter (the people of ' +
    'every page seen in `personIds`, the text searched in `search`). `personId` finds a ' +
    'person in their cards and in every list that showed them. People without an account are not ' +
    'written. Only root reads it, the newest lines first.',
  querystring: {
    $ref: 'rootAccessLogQuerySchema#',
    examples: [{ personId: 42, from: '2026-11-01', to: '2026-11-28', limit: 20 }],
  },
  response: {
    200: {
      description: 'The lines of the page.',
      $ref: 'rootAccessLogResponseSchema#',
      examples: [
        {
          items: [
            {
              id: 7,
              day: '2026-11-28',
              createdAt: '2026-11-28T09:15:00.000Z',
              kind: 'card',
              actor: { id: 2, name: 'Admin User', email: 'admin@example.com', role: 'ADMIN' },
              person: { id: 42, name: 'Anna', email: 'anna@example.com' },
              items: [
                { place: 'profile', id: null, at: '2026-11-28T09:15:00.000' },
                { place: 'order', id: 501, at: '2026-11-28T09:16:30.000' },
              ],
              place: null,
              filter: null,
              search: null,
              personIds: [],
            },
          ],
          limit: 20,
          nextCursor: null,
        },
      ],
    },
    400: {
      description:
        'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
        '(INVALID_STATS_PERIOD), a cursor that is none (CURSOR_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the access log.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only root reads the access log (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the access log.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const taggedRootAdminsSchema = withOpenApiTag(
  {
    getRootAccessLogSchema,
    getRootAdminsSchema,
    postRootAdminSchema,
    patchRootAdminSchema,
    deleteRootAdminSchema,
    deleteRootAdminTwoFactorSchema,
    postRootPersonErasureSchema,
  },
  'root',
);

// Add access token security to all root routes
export const rootAdminsSchemas = withOpenApiSecurity(
  taggedRootAdminsSchema,
  openApiSecurity.accessTokenCookie,
);
