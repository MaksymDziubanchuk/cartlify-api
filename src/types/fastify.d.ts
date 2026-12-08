import 'fastify';
import type { User } from './user.ts';

// extend fastify request fields
declare module 'fastify' {
  interface FastifyContextConfig {
    rawBody?: boolean;
    // false lets a route that changes data skip the csrf token check
    csrf?: boolean;
    // documentation only: id of the schema of a multipart form the route takes besides its
    // json body; the swagger lists both, validation keeps the json schema of the route.
    // A route without a json body schema takes only the form, the swagger lists only it
    formBodySchema?: string;
    // documentation only: a list over several orders or statements, where what a buyer sees in the
    // card of one is money of the shop, null for an admin without the right of the money (the
    // prices of the variants aside); the swagger names it (x-money-list)
    moneyList?: boolean;
  }

  interface FastifyRequest {
    user?: User;
    startTime?: number;
    rawBody?: string | Buffer;
    // the refresh token the guard issued in this request when it renewed the session;
    // the one in the cookie is spent then
    issuedRefreshToken?: string;
    // when the access token of the request runs out (ms), for a socket that must not outlive it
    accessTokenExpiresAt?: number;
    // the session of the request: of its access token, or the one the guard renewed
    sessionId?: string;
  }
}
