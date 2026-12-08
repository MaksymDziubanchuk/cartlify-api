// OpenAPI general project information. The name of the shop (shopName) can change at runtime
// (root, PUT /api/root/shop-settings); the title of this document is fixed instead, read once
// when the server starts the swagger plugin, before the current data of the shop is loaded
export const openApiInfo = {
    title: 'Cartlify REST API',
    description: 'REST API documentation for Cartlify.',
    version: '1.0.0',
} as const;

// OpenAPI server list: the documentation calls the server it is served from; another server
// would be another origin, its cookies and cors would not let Swagger UI requests through
export const openApiServers = [
    {
        url: '/',
        description: 'The server this documentation is served from',
    },
] as const;

// OpenAPI route groups shown in Swagger UI
export const openApiTags = [
    { name: 'system', description: 'System health and readiness' },
    { name: 'auth', description: 'Registration, login, logout, refresh and OAuth flows' },
    { name: 'users', description: 'User profile and account operations' },
    {
        name: 'products',
        description:
            'Product catalog and cards, variants, gallery, prices and sales, stock and product reviews',
    },
    { name: 'categories', description: 'Product categories' },
    { name: 'parties', description: 'Manufacturers and persons responsible in the EU' },
    { name: 'documents', description: 'Instructions and certificates of products (PDF files)' },
    { name: 'attributes', description: 'Groups, characteristics and values that describe variants' },
    { name: 'orders', description: 'Cart and order operations' },
    { name: 'returns', description: 'Statements of withdrawal and of return, and the goods that come back' },
    {
      name: 'withdrawals',
      description: 'The public form of withdrawal and the proof of a parcel by the code of a mail',
    },
    { name: 'payments', description: 'Checkout sessions and payment webhooks' },
    { name: 'favorites', description: 'Favorite variants of a user' },
    { name: 'reviews', description: 'Review votes and review actions' },
    { name: 'chat', description: 'Bot, user and admin chat operations' },
    {
        name: 'admin',
        description:
            'Admin dashboard: statistics, accounting reports, stock, journals and alerts',
    },
    { name: 'root', description: 'Root-only administrator management' },
    {
      name: 'legal',
      description: 'The terms and the contract of the shop and the consents of the customers',
    },
    {
      name: 'delivery',
      description: 'How the shop gets an order to its buyer: methods, prices, countries',
    },
    {
      name: 'shop-settings',
      description:
        'The data of the shop a guest or a buyer is shown: the brand, the logo, the languages, ' +
        'the seller',
    },
    {
      name: 'newsletters',
      description:
        'Subscription to the newsletters: the public form, the links of the mails (confirm, ' +
        'manage, one-click unsubscribe) and the profile of a signed-in user',
    },
    {
      name: 'mail',
      description:
        'The webhook the mail provider reports the bounces, drops and complaints of the mails to: ' +
        'the newsletters and the mails of the buyers',
    },
] as const;

// Cookie-based security schemes used by Swagger authorization UI
export const openApiSecuritySchemes = {
    accessTokenCookie: {
        type: 'apiKey',
        in: 'cookie',
        name: 'accessToken',
        description:
            'JWT access token stored in an HTTP-only cookie. When it is missing, over or not valid ' +
            'and the refresh cookie is valid, a request of any method (a GET too) to a route that ' +
            'reads the session renews it: the refresh token is replaced and the answer sets the ' +
            'new cookies. Of these routes only the chat socket does not renew it. A GET an admin or ' +
            'root reads the data of people with is kept in the journal of views ' +
            '(GET /api/root/access-log).',
    },

    refreshTokenCookie: {
        type: 'apiKey',
        in: 'cookie',
        name: 'refreshToken',
        description: 'JWT refresh token stored in an HTTP-only cookie.',
    },

    guestIdCookie: {
        type: 'apiKey',
        in: 'cookie',
        name: 'guestId',
        description:
            'Guest session identifier stored in an HTTP-only cookie. A request of any method (a GET ' +
            'too) to a route that reads the session, with no session cookies and without this ' +
            'cookie (or with one that is not a uuid), gets a new one in the answer.',
    },

    csrfTokenHeader: {
        type: 'apiKey',
        in: 'header',
        name: 'x-csrf-token',
        description:
            'CSRF token from GET /api/auth/csrf, required by every POST, PUT, PATCH and DELETE. ' +
            'Swagger UI adds it by itself.',
    },
} as const;

// Reusable OpenAPI security presets for route schemas
export const openApiSecurity = {
    accessTokenCookie: [{ accessTokenCookie: [] }],
    refreshTokenCookie: [{ refreshTokenCookie: [] }],
    authCookies: [{ accessTokenCookie: [] }, { refreshTokenCookie: [] }],
    guestIdCookie: [{ guestIdCookie: [] }],
    userOrGuestCookie: [{ accessTokenCookie: [] }, { guestIdCookie: [] }],
} as const;