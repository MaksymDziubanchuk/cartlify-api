import type { FastifySchema } from 'fastify';

import env from '@config/env.js';
import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';
import type { IdentityProvider } from '@providers/identity/index.js';

// the name of a provider as the operation ids take it, the first letter in capitals
const capitalized = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

const authRegisterResponseExample = {
  id: 1,
  email: 'user@example.com',
  role: 'USER',
  isVerified: false,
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
};

const authLoginResponseExample = {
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
};

// what the widget of the captcha gives the page once the visitor has solved it
const captchaTokenExample = 'XXXX.DUMMY.TOKEN.XXXX';

const registerBodyExample = {
  email: 'user@example.com',
  password: 'password123',
  name: 'Example User',
  captchaToken: captchaTokenExample,
};

const loginBodyExample = {
  email: 'user@example.com',
  password: 'password123',
  rememberMe: true,
};

const oauthCallbackQueryExample = {
  code: 'oauth_authorization_code',
  state: 'oauth_state_value',
};

const resendVerifyBodyExample = {
  email: 'user@example.com',
  captchaToken: captchaTokenExample,
};

const verifyEmailBodyExample = {
  token: 'verification-token-example',
  newsletter: true,
};

const passwordForgotBodyExample = {
  email: 'user@example.com',
  captchaToken: captchaTokenExample,
};

const passwordResetBodyExample = {
  token: 'password-reset-token-example',
  newPassword: 'newPassword123',
};

const logoutBodyExample = {
  allDevices: false,
};

const messageResponseExample = {
  message: 'Operation completed successfully.',
};

// Schema for user registration
// the mails of a reset and of a verification share their limits (src/plugins/requestLimits.ts)
const MAIL_LIMIT_TEXT =
  '`RATE_LIMITED` with `details.limit: mail`: more than ' +
  env.LIMIT_MAIL_PER_EMAIL +
  ' to an address in 3 minutes (a reset and a verification count together; counted after the ' +
  'captcha, so an answer of the captcha that is refused spends none), ' +
  'or more than ' +
  env.LIMIT_MAIL_PER_ADDRESS +
  ' from one address in 15 minutes (counted before the captcha); the same answer for an address ' +
  'with an account or without one. ' +
  '`retry-after` and `details.retryAfterSeconds` tell the wait.';

// the three routes that send a mail or open an account for anybody ask for the captcha
// (src/middlewares/requireCaptcha.ts); the refusals are named for each of them by the swagger plugin
const CAPTCHA_TEXT =
  ' The body carries `captchaToken`, the answer of the widget of the captcha the visitor solved: ' +
  'it is checked after the body is validated and before anything is done, so a refused one creates ' +
  'nothing and sends no mail.';

const setRegisterSchema = {
  operationId: 'registerUser',
  summary: 'Register user',
  description:
    'Creates a new user account and sets authentication cookies. ' +
    'The password is 6 to 64 characters: Latin letters, digits, spaces and ASCII symbols. ' +
    'The name is optional, up to 100 characters. `locale` is optional too, and never refused: a ' +
    'language the shop answers in is saved and the confirmation mail goes in it, anything else ' +
    'is only dropped and the language of the request (`Accept-Language`) is saved instead; with ' +
    "neither, the mail goes in the shop's own language. While a version of the terms " +
    'or of the contract is in force (GET /api/legal/documents/current), the person accepts ' +
    'every one of them with the registration: `acceptedDocumentIds` names them. `newsletter: true` ' +
    '(the box "Subscribe to the newsletter") is not stored: it only puts `newsletter=1` in the link ' +
    'of the confirmation mail, a hint for the page that confirms the email.' +
    CAPTCHA_TEXT,

  body: {
    $ref: 'authRegisterBodySchema#',
    examples: [registerBodyExample],
  },

  response: {
    201: {
      description: 'User was registered successfully.',
      $ref: 'authRegisterResponseSchema#',
      examples: [authRegisterResponseExample],
    },

    400: {
      description:
        'Invalid registration request. VALIDATION_ERROR with field password ' +
        'when the password is shorter than 6 or longer than 64 characters or has non-ASCII characters; ' +
        'PASSWORD_TOO_SHORT when fewer than 6 characters are left after dropping the edge spaces; ' +
        'LEGAL_ACCEPTANCE_REQUIRED when a version in force is not named (`details.kinds` the ' +
        'kinds missing, `details.current` the versions in force `{ id, kind, version, title }`).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`LEGAL_DOCUMENT_NOT_FOUND`: a version named is not there (`details.documentIds`).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`EMAIL_ALREADY_IN_USE`: an account with this email exists, the email has the shape the ' +
        'shop gives a deleted account (`deleted+<number>@<domain of the site>`), or the address is ' +
        'kept for someone (the one before a change of the email of another account while its link ' +
        '"this is not me" is open, the one of a blocked account that was deleted). ' +
        '`LEGAL_VERSION_OUTDATED`: a ' +
        'version named is no longer in force (`details.current` the versions in force ' +
        '`{ id, kind, version, title }`).',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description:
        '`RATE_LIMITED` with `details.limit: register`: more than ' +
        env.LIMIT_REGISTER_PER_ADDRESS +
        ' registrations from one address in an hour (counted before the captcha), or more than ' +
        env.LIMIT_REGISTER_PER_EMAIL +
        ' registrations of one email in 3 minutes (asked after the captcha, so an answer of the ' +
        'captcha that is refused takes no place; only a registration that ends in 201 counts, one ' +
        'refused for any other reason, or whose mail did not go, leaves the count as it was, and ' +
        'requests at the same time cannot all pass; the ways to write one mailbox, a `+tag` and the ' +
        'dots of a Gmail name, count as one; the registrations count apart from the mails of a reset ' +
        'and of a verification); `retry-after` and `details.retryAfterSeconds` tell the wait.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while registering user.',
      $ref: 'errorResponseSchema#',
    },
    502: {
      description:
        '`VERIFY_EMAIL_SEND_FAILED`: the account is created, but the mail with the link did not go; ' +
        'POST /api/auth/verify/resend sends a new one.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for user login
const setLoginSchema = {
  operationId: 'loginUser',
  summary: 'Login user',
  description:
    'Authenticates user by email and password and sets authentication cookies. A customer who ' +
    'did not accept a version of the terms or of the contract in force (one root published ' +
    'since the last consent) is not let in: the answer names the versions, the page shows a ' +
    'checkbox for each and logs in again with their ids in acceptedDocumentIds. An admin or root ' +
    'is asked nothing. The confirmation of an order checks the same for a session that stays open.',

  body: {
    $ref: 'authLoginBodySchema#',
    examples: [loginBodyExample],
  },

  response: {
    200: {
      description: 'User was authenticated successfully.',
      $ref: 'authLoginResponseSchema#',
      examples: [authLoginResponseExample],
    },
    202: {
      description:
        'The password is right and the account is an admin or root: the second step is next, its ticket ' +
        'is in an httpOnly cookie for 10 minutes (no session yet, nothing of the guest moves). `setup`: ' +
        'POST /api/auth/two-factor/setup; `code`: POST /api/auth/two-factor/verify. An admin on a ' +
        'browser it trusts gets 200 at once.',
      $ref: 'authTwoFactorRequiredResponseSchema#',
      examples: [{ twoFactor: 'code', canTrustDevice: true }],
    },

    400: {
      description: 'Invalid login request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: '`INVALID_CREDENTIALS`: the email or the password is wrong.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`LEGAL_DOCUMENT_NOT_FOUND`: a version in acceptedDocumentIds is not there (`details.documentIds`).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`LEGAL_ACCEPTANCE_REQUIRED`: the customer did not accept a version in force; ' +
        '`details.kinds` the kinds missing, `details.current` the versions in force ' +
        '`{ id, kind, version, title }` (the text of each: GET /api/legal/documents/:documentId); ' +
        'log in again with them in acceptedDocumentIds. `LEGAL_VERSION_OUTDATED`: a version sent ' +
        'is no longer in force (`details.current`). Asked only after the password is right.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`EMAIL_NOT_VERIFIED`: the email is not verified yet, POST /api/auth/verify/resend sends the link again. ' +
        '`AUTH_PROVIDER_MISMATCH`: the account signs in through its OAuth provider, not with a password. ' +
        '`ACCOUNT_BLOCKED`: root blocked the account, no session opens for it.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description:
        '`LOGIN_PAUSED`: ' +
        env.LOGIN_FAILURES_BEFORE_PAUSE +
        ' wrong passwords paused the login of the account, the right password too: for a minute, doubling with each next wrong password up to 15 minutes. ' +
        '`RATE_LIMITED` with `details.limit: login`: more than ' +
        env.LIMIT_LOGIN_PER_ADDRESS +
        ' logins from one address or ' +
        env.LIMIT_LOGIN_PER_EMAIL +
        ' of one email in 10 minutes. ' +
        'Both give the wait in `retry-after` and `details.retryAfterSeconds`.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while logging in.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// the query of the start of a login by a provider: the versions of the terms and of the contract
// the person accepted on the page of the shop, which an account the login makes takes
const oauthStartQuerystring = {
  type: 'object',
  properties: {
    acceptedDocumentIds: {
      type: 'string',
      pattern: '^[1-9][0-9]{0,9}(,[1-9][0-9]{0,9}){0,9}$',
      description:
        'Ids of the versions of the terms and of the contract in force the person accepted ' +
        '(GET /api/legal/documents/current), through commas, at most 10.',
      examples: ['17,12'],
    },
    newsletter: {
      type: 'boolean',
      description:
        'The box "Subscribe to the newsletter" of the page, ticked (true). A login that makes a ' +
        'new account then subscribes it to the newsletter; a login to an account the shop has ' +
        'ignores it. It travels in the signed state of the login to the callback.',
      examples: [true],
    },
  },
} as const;

const oauthStartConsent =
  ' A login that makes a new account needs the consent to every version of the terms and of the ' +
  'contract in force, as a registration does: the page sends their ids in acceptedDocumentIds, ' +
  'and the callback makes no account without them. A login to an account of a customer needs ' +
  'the versions that came in force since its last consent, as a login with a password does; ' +
  'an admin or root is asked nothing.';

// the start of a login with an account at a provider (src/providers/identity), one route for each
const oauthStartSchemaOf = (provider: IdentityProvider) =>
  ({
    operationId: `start${capitalized(provider.name)}OAuth`,
    summary: `Start ${provider.label} OAuth`,
    tags: ['auth'],
    description:
      `Redirects the user to the ${provider.label} OAuth authorization page.` + oauthStartConsent,

    querystring: oauthStartQuerystring,

    response: {
      302: {
        description: `Redirect to the ${provider.label} OAuth authorization page.`,
        type: 'null',
      },

      401: {
        description: `The ${provider.label} OAuth start request is not authorized.`,
        $ref: 'errorResponseSchema#',
      },
      404: {
        description:
          '`OAUTH_PROVIDER_DISABLED`: the shop offers no login with ' +
          `${provider.label} (the server has no id of its app).`,
        $ref: 'errorResponseSchema#',
      },
      409: {
        description: '`ALREADY_AUTHENTICATED`: the browser is signed in already; log out first.',
        $ref: 'errorResponseSchema#',
      },
      429: {
        description: `Too many ${provider.label} OAuth start requests.`,
        $ref: 'errorResponseSchema#',
      },
      500: {
        description: `Unexpected server error while starting ${provider.label} OAuth.`,
        $ref: 'errorResponseSchema#',
      },
    },
  }) satisfies FastifySchema;

// the callback of a login with an account at a provider, where the provider sends the browser back
const oauthCallbackSchemaOf = (provider: IdentityProvider) =>
  ({
    operationId: `handle${capitalized(provider.name)}OAuthCallback`,
    summary: `Handle ${provider.label} OAuth callback`,
    tags: ['auth'],
    description:
      `Handles the ${provider.label} OAuth callback and sends the browser back to the frontend page ` +
      'WEB_ORIGIN/auth/callback. On success it creates or finds the user and sets the authentication cookies. ' +
      'On failure the redirect carries ?error=<errorCode>: OAUTH_ACCESS_DENIED (the user declined), ' +
      `OAUTH_CALLBACK_ERROR (${provider.label} reported another error), ALREADY_AUTHENTICATED, ` +
      'ACCOUNT_BLOCKED (root blocked the account), ' +
      'EMAIL_ALREADY_IN_USE (a first login whose address is kept for someone: the one before a ' +
      'change of the email of another account, the one of a blocked account that was deleted), ' +
      `OAUTH_PROVIDER_DISABLED (the shop offers no login with ${provider.label} any more), ` +
      'LEGAL_ACCEPTANCE_REQUIRED, LEGAL_VERSION_OUTDATED, LEGAL_DOCUMENT_NOT_FOUND (the start did not ' +
      'name the versions of the terms and of the contract in force the account has to accept, all of ' +
      'them for a new account: nobody is logged in and no account is made, the page shows the ' +
      'versions in force and starts the login again with them), ' +
      'OAUTH_EMAIL_NOT_VERIFIED, OAUTH_STATE_GUEST_MISMATCH (the login was started in another browser: ' +
      'the callback has to reach the browser whose guestId cookie is in the state), other OAUTH_* codes ' +
      'for a broken or expired state or a failed token exchange, OAUTH_PROVIDER_UNAVAILABLE when the provider ' +
      'is out of reach or gives no answer in 5 seconds (try again), OAUTH_LOGIN_FAILED for a server failure. ' +
      'An admin or root goes on to the second step: no cookies of a session, the ticket in an httpOnly ' +
      'cookie and ?twoFactor=setup|code (as the 202 of POST /api/auth/login).',

    querystring: {
      $ref: 'authOAuthCallbackQuerySchema#',
      examples: [oauthCallbackQueryExample],
    },

    response: {
      302: {
        description:
          'Redirect to the frontend page WEB_ORIGIN/auth/callback, with ?error=<errorCode> on failure, ' +
          '?twoFactor=setup|code when an admin or root goes on to the second step.',
        type: 'null',
      },

      400: {
        description:
          'The callback query is neither a code with a state nor a provider error (VALIDATION_ERROR).',
        $ref: 'errorResponseSchema#',
      },
      429: {
        description: `Too many ${provider.label} OAuth callback requests.`,
        $ref: 'errorResponseSchema#',
      },
      500: {
        description:
          'The server has no frontend address to send the browser to (WEB_ORIGIN is not set).',
        $ref: 'errorResponseSchema#',
      },
    },
  }) satisfies FastifySchema;

// Schema for resending verification email
const setVerifyResendSchema = {
  operationId: 'resendVerificationEmail',
  summary: 'Resend verification email',
  description:
    'Sends a new email verification link to the provided email address; earlier links stop working. ' +
    'The answer is the same for an unknown or already verified email, so it does not tell which emails have accounts.' +
    CAPTCHA_TEXT,

  body: {
    $ref: 'authResendVerifyBodySchema#',
    examples: [resendVerifyBodyExample],
  },

  response: {
    200: {
      description: 'Verification email was sent successfully.',
      $ref: 'messageResponseSchema#',
      examples: [messageResponseExample],
    },

    400: {
      description: 'Invalid resend verification request.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description: MAIL_LIMIT_TEXT,
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Resend verification request is not authorized.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while resending verification email.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for email verification
const authVerifyEmailSchema = {
  operationId: 'verifyUserEmail',
  summary: 'Verify email',
  description:
    'Verifies user email by the token of the link from the mail. The link opens a page of the frontend ' +
    '(`WEB_PAGE_VERIFY_EMAIL`) with the token after the `#` of the address (`#token=<token>`, and `newsletter=1` ' +
    'when the box of the newsletter was ticked at the registration), which no server and no log sees; the page ' +
    'reads it and posts it here, so opening a link verifies nobody (a mail scanner opens every link). ' +
    'A link works once and only the newest one does. ' +
    'The page sends the choice of the box "Subscribe to the newsletter" with the token (`newsletter`): when true ' +
    'and the email is confirmed, the account is subscribed (place registration), and the answer is the same ' +
    'whatever the state of the address was. A subscription that cannot be made does not undo the confirmation.',

  body: {
    $ref: 'authVerifyEmailBodySchema#',
    examples: [verifyEmailBodyExample],
  },

  response: {
    200: {
      description: 'Email was verified successfully.',
      $ref: 'messageResponseSchema#',
      examples: [messageResponseExample],
    },

    400: {
      description:
        '`VERIFY_TOKEN_INVALID_OR_EXPIRED`: the link is wrong, used, expired or not the newest one. ' +
        '`TOKEN_REQUIRED`: the body has no token.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description: 'Too many email verification attempts.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while verifying email.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for password reset request
const setPasswordForgotSchema = {
  operationId: 'requestPasswordReset',
  summary: 'Request password reset',
  description:
    'Creates a password reset request for the provided email address and mails the link. ' +
    'The sessions of the account stay: they end only when the password is actually reset.' +
    CAPTCHA_TEXT,

  body: {
    $ref: 'authPasswordForgotBodySchema#',
    examples: [passwordForgotBodyExample],
  },

  response: {
    200: {
      description: 'Password reset request was accepted.',
      $ref: 'messageResponseSchema#',
      examples: [messageResponseExample],
    },

    400: {
      description: 'Invalid password reset request.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description: MAIL_LIMIT_TEXT,
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while requesting password reset.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for password reset completion
const setPasswordResetSchema = {
  operationId: 'resetPassword',
  summary: 'Reset password',
  description:
    'Resets user password by the token of the link from the mail, confirms the email of the account ' +
    '(the link came to that mailbox) and ends every session of the account. The link opens a page of the frontend (`WEB_PAGE_PASSWORD_RESET`) with the token after ' +
    'the `#` of the address (`#token=<token>`), which no server and no log sees; the page reads it ' +
    'and posts it here in the body with the new password, so the token is in no address of a ' +
    'request. A link works once and only the newest one does. ' +
    'The new password is 6 to 64 characters: Latin letters, digits, spaces and ASCII symbols.',

  body: {
    $ref: 'authPasswordResetBodySchema#',
    examples: [passwordResetBodyExample],
  },

  response: {
    200: {
      description: 'Password was reset successfully.',
      $ref: 'messageResponseSchema#',
      examples: [messageResponseExample],
    },

    400: {
      description:
        'Invalid password reset request. VALIDATION_ERROR with field newPassword ' +
        'when the password is shorter than 6 or longer than 64 characters or has non-ASCII characters, ' +
        'and with field token when the body has none (a token in the query is not read) or it is shorter ' +
        'than 10 characters; ' +
        'PASSWORD_TOO_SHORT when fewer than 6 characters are left after dropping the edge spaces; ' +
        '`RESET_TOKEN_INVALID_OR_EXPIRED`: the link is wrong, used or expired; ' +
        '`TOKEN_REQUIRED`, `NEW_PASSWORD_REQUIRED`: the token or the password is empty (spaces only).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while resetting password.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for user logout
const setLogoutSchema = {
  operationId: 'logoutUser',
  summary: 'Logout user',
  description:
    'Ends the session of this browser and clears the authentication cookies. ' +
    'With allDevices every session of the signed-in user ends. ' +
    'Works with an expired access cookie too: the refresh cookie identifies the session.',
  security: openApiSecurity.authCookies,

  body: {
    $ref: 'authLogoutBodySchema#',
    examples: [logoutBodyExample],
  },

  response: {
    204: {
      description: 'User was logged out successfully.',
      $ref: 'authLogoutResponseSchema#',
    },

    400: {
      description: 'Invalid logout request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to log out.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while logging out.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for access token refresh
const setRefreshSchema = {
  operationId: 'refreshAuthTokens',
  summary: 'Refresh access token',
  description:
    'Rotates the refresh token and sets new accessToken and refreshToken cookies. ' +
    'Both tokens travel in httpOnly cookies only, the response has no body. ' +
    'Works with an expired access cookie: the refresh cookie alone is the credential.',
  security: openApiSecurity.refreshTokenCookie,

  response: {
    204: {
      description: 'Tokens were rotated, new accessToken and refreshToken cookies are set.',
      $ref: 'authRefreshResponseSchema#',
    },

    400: {
      description: 'There is no refresh token cookie (REFRESH_TOKEN_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description:
        'The refresh cookie opens no session; both auth cookies are cleared, the page logs in again. ' +
        '`REFRESH_TOKEN_INVALID`: not a refresh token of this server, or its time is over. ' +
        '`REFRESH_TOKEN_EXPIRED`: the session reached its deadline. ' +
        '`REFRESH_TOKEN_REVOKED`: the session was ended on purpose (a logout, a reset or a change of the password, ' +
        'a role change, a closed session); the other sessions go on. ' +
        '`REFRESH_TOKEN_ROW_NOT_FOUND`, `REFRESH_USER_NOT_FOUND`: the session or the account is gone. ' +
        '`REFRESH_TOKEN_USER_MISMATCH`, `REFRESH_TOKEN_WRONG_TYPE`, `REFRESH_PAYLOAD_USER_ID_INVALID`, ' +
        '`REFRESH_PAYLOAD_JWT_ID_INVALID`, `REFRESH_GUEST_TOKEN_FORBIDDEN`, `REFRESH_GUEST_USER_FORBIDDEN`: ' +
        'the token does not belong to a session of an account. ' +
        '`REFRESH_TWO_FACTOR_REQUIRED`: an admin or root without the second step of the login (a session ' +
        'from before it, or root reset it): the session ends, the next login sets the second step up.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'Refresh token was already used by a renewal more than 30 seconds ago (REFRESH_TOKEN_REUSE_DETECTED: ' +
        'it was copied, every session of the account ends; within 30 seconds, while its session goes ' +
        'on, it is another tab of the same browser: 204 with a new access cookie and no refresh cookie) ' +
        'or does not match the stored one (REFRESH_TOKEN_HASH_MISMATCH); both auth cookies are cleared. ' +
        'Root blocked the account (ACCOUNT_BLOCKED): its sessions ended, no new one opens.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while refreshing authentication tokens.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const sessionsResponseExample = {
  items: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      device: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      lastUsedAt: '2026-10-23T09:00:00.000Z',
      expiresAt: '2026-11-22T09:00:00.000Z',
      current: true,
    },
  ],
};

// Schema for the sessions of the signed-in user
const getSessionsSchema = {
  operationId: 'getSessions',
  summary: 'List sessions',
  description:
    'The open sessions of the signed-in user, the newest renewal first: the browser that opened each, ' +
    'when it was renewed last, its deadline, and which one is this browser. A session keeps its id ' +
    'across its renewals.',
  security: openApiSecurity.authCookies,

  response: {
    200: {
      description: 'The open sessions.',
      $ref: 'authSessionsResponseSchema#',
      examples: [sessionsResponseExample],
    },
  },
} satisfies FastifySchema;

// Schema for ending one session
const deleteSessionSchema = {
  operationId: 'closeSession',
  summary: 'End a session',
  description:
    'Ends one session of the signed-in user: its refresh cookie gives 401 REFRESH_TOKEN_REVOKED, the other ' +
    'sessions go on. Ending the session of this browser clears its cookies, like a logout.',
  security: openApiSecurity.authCookies,

  params: { $ref: 'authSessionIdParamsSchema#' },

  response: {
    204: {
      description: 'The session ended.',
      $ref: 'authLogoutResponseSchema#',
    },
    404: {
      description: 'No open session of this user has the id (SESSION_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for changing the password
const setPasswordChangeSchema = {
  operationId: 'changePassword',
  summary: 'Change password',
  description:
    'Changes the password of a local account, the current one given. The other sessions end ' +
    '(REFRESH_TOKEN_REVOKED), the session of this browser goes on, open reset links close, and the owner ' +
    'gets a mail about the change. At most ' +
    env.LIMIT_PASSWORD_CHANGE_PER_USER +
    ' requests a user in 15 minutes.',
  security: openApiSecurity.authCookies,

  body: { $ref: 'authPasswordChangeBodySchema#' },

  response: {
    204: {
      description: 'The password changed.',
      $ref: 'authLogoutResponseSchema#',
    },
    400: {
      description:
        'The new password is shorter than 6 signs without its edge spaces (PASSWORD_TOO_SHORT), or empty ' +
        '(NEW_PASSWORD_REQUIRED).',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current password is wrong (PASSWORD_INVALID); nothing changes.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'The account was deleted (USER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The account signs in through a provider of accounts and has no password here (PASSWORD_NOT_SET).',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description:
        'Too many changes of the password in 15 minutes (RATE_LIMITED, `details.limit` passwordChange).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const csrfTokenResponseExample = {
  csrfToken: 'csrf-token-example',
};

// Schema for the csrf token
const setCsrfTokenSchema = {
  operationId: 'getCsrfToken',
  summary: 'Get CSRF token',
  description:
    'Gives the page a CSRF token and keeps its secret in an httpOnly cookie (csrf, __Host-csrf in production). ' +
    'Every POST, PUT, PATCH and DELETE has to send the token in the x-csrf-token header, ' +
    'otherwise it is refused with 403 CSRF_TOKEN_INVALID. The token stays valid as long as the cookie: ' +
    'take it once when the page loads and again after a CSRF_TOKEN_INVALID answer. ' +
    'Swagger UI takes it by itself before such a request.',

  response: {
    200: {
      description: 'CSRF token for the x-csrf-token header; the secret cookie is set when missing.',
      $ref: 'authCsrfTokenResponseSchema#',
      examples: [csrfTokenResponseExample],
    },

    429: {
      description: 'Too many requests.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while issuing the CSRF token.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const setEmailConfirmSchema = {
  operationId: 'confirmEmailChange',
  summary: 'Confirm a new email of an account',
  description:
    'The link sent to the new address (`WEB_PAGE_EMAIL_CHANGE`, `#token=`), posted by its page: the ' +
    'new address is the email of the account, every session of the account ends, and the address ' +
    'before it is mailed that the email changed with the link "this is not me" ' +
    '(`WEB_PAGE_EMAIL_UNDO`), which brings it back for 7 days. Every link mailed to the address ' +
    'before closes (a reset of the password, a verification); the subscription to the newsletters ' +
    'of the account and the contact of its open statements of return move to the new address. A ' +
    'link works once. A line `email.change` in the journal of the account.',
  body: {
    $ref: 'authEmailLinkBodySchema#',
    examples: [{ token: 'a-token-of-the-link-from-the-mail' }],
  },
  response: {
    200: { description: 'The email of the account changed.', $ref: 'messageResponseSchema#' },
    400: {
      description:
        'VALIDATION_ERROR: no token in the body or a token too short; TOKEN_REQUIRED: an empty one; ' +
        'EMAIL_CHANGE_TOKEN_INVALID_OR_EXPIRED: the link is wrong, used or expired.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`ACCOUNT_BLOCKED`: root blocked the account since the link was mailed, its email stays.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`EMAIL_ALREADY_IN_USE`: another account took the address meanwhile, or it is kept for ' +
        'someone; `EMAIL_CHANGE_UNDO_OPEN`: the link "this is not me" of the change before is ' +
        'still open.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const setEmailUndoSchema = {
  operationId: 'undoEmailChange',
  summary: 'Bring back the email before a change',
  description:
    'The link "this is not me" sent to the address before a change (`WEB_PAGE_EMAIL_UNDO`, ' +
    '`#token=`), posted by its page within 7 days: the address before is the email of the account ' +
    'again and every session of the account ends (the person then resets the password by the link ' +
    'of POST /api/auth/password/forgot when it was taken too). While the link is open the address ' +
    'is kept for the account: no registration and no other account takes it. The subscription to ' +
    'the newsletters and the contact of the open statements of return come back with the address. ' +
    'A link works once. A line `email.change_undo` in the journal of the account.',
  body: {
    $ref: 'authEmailLinkBodySchema#',
    examples: [{ token: 'a-token-of-the-link-from-the-mail' }],
  },
  response: {
    200: {
      description: 'The email of the account is the one before the change again.',
      $ref: 'messageResponseSchema#',
    },
    400: {
      description:
        'VALIDATION_ERROR: no token in the body or a token too short; TOKEN_REQUIRED: an empty one; ' +
        'EMAIL_CHANGE_TOKEN_INVALID_OR_EXPIRED: the link is wrong, used or expired.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: '`ACCOUNT_BLOCKED`: root blocked the account, its email stays.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description: 'Another account took the address meanwhile (EMAIL_ALREADY_IN_USE).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Group auth routes under the auth Swagger tag
export const authSchema = {
  ...withOpenApiTag(
    {
      setLoginSchema,
      setRegisterSchema,
      setVerifyResendSchema,
      authVerifyEmailSchema,
      setPasswordForgotSchema,
      setPasswordResetSchema,
      setEmailConfirmSchema,
      setEmailUndoSchema,
      setLogoutSchema,
      setRefreshSchema,
      getSessionsSchema,
      deleteSessionSchema,
      setPasswordChangeSchema,
      setCsrfTokenSchema,
    },
    'auth',
  ),
  oauthStartSchemaOf,
  oauthCallbackSchemaOf,
};
