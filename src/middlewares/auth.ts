import type { FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';

import env from '@config/env.js';
import { verifyAccessToken, getTtl } from '@utils/jwt.js';
import { AccessTokenExpiredError, AppError, UnauthorizedError } from '@utils/errors.js';
import { isUuid } from '@db/dbContext.service.js';
import {
  setAccessTokenCookie,
  setRefreshTokenCookie,
  setGuestIdCookie,
  clearAccessTokenCookie,
  clearRefreshTokenCookie,
  shouldClearRefreshCookieOnRefreshError,
} from '@routes/api/auth/services/helpers/authCookies.helper.js';

import { refreshAccessTokenByRefreshToken } from '@routes/api/auth/services/helpers/resignAccessToken.helper.js';
import { staffTokenHolds } from '@db/actorRole.helper.js';

type SilentRefreshResult = { ok: true } | { ok: false; reason: 'invalid' };

// refresh access token silently
async function trySilentRefresh(
  req: FastifyRequest,
  reply: FastifyReply,
  refreshToken: string,
): Promise<SilentRefreshResult> {
  try {
    // rotate tokens by refresh
    const {
      accessToken,
      refreshToken: newRefreshToken,
      user,
      rememberMe,
      refreshMaxAgeSec,
      sessionId,
    } = await refreshAccessTokenByRefreshToken({ refreshToken });

    const accessTtl = getTtl(rememberMe, 'access');

    // set new auth cookies; a session another tab renewed a moment ago keeps the refresh cookie
    // that tab set
    setAccessTokenCookie(reply, accessToken, accessTtl as number);
    if (newRefreshToken) setRefreshTokenCookie(reply, newRefreshToken, refreshMaxAgeSec);

    // attach user to request
    req.user = { id: user.id, role: user.role };
    req.sessionId = sessionId;
    if (newRefreshToken) req.issuedRefreshToken = newRefreshToken;
    return { ok: true };
  } catch (err) {
    // clear cookies on invalid refresh
    if (shouldClearRefreshCookieOnRefreshError(err)) {
      clearRefreshTokenCookie(reply);
      clearAccessTokenCookie(reply);
      return { ok: false, reason: 'invalid' };
    }

    throw new AppError({
      statusCode: 503,
      errorCode: 'AUTH_TEMPORARILY_UNAVAILABLE',
      message: 'Service Unavailable',
    });
  }
}

async function ensureGuest(req: FastifyRequest, reply: FastifyReply) {
  const cookies = (req.cookies as Record<string, string | undefined>) ?? {};
  let guestId = cookies?.guestId;

  // issue guest id cookie when there is none or it is not a uuid,
  // guest ids are uuid columns in the db and a broken one would fail every guest request
  if (!isUuid(guestId)) {
    guestId = randomUUID();

    setGuestIdCookie(reply, guestId, env.GUEST_ID_TTL);
  }

  // attach guest to request
  req.user = { id: guestId, role: 'GUEST' };
}

// puts the user and the session of a valid access token on the request; false when the token is
// not one, or when it is the token of an admin or root the database no longer holds
// (staffTokenHolds: root took the role or reset the second step, the account is deleted, the
// session was closed). One read of the database for each request of the staff, none for a
// customer; when the database cannot answer, 503 and the cookies stay
async function userOfAccessToken(req: FastifyRequest, accessToken: string): Promise<boolean> {
  let token: ReturnType<typeof verifyAccessToken>;
  try {
    token = verifyAccessToken(accessToken);
  } catch {
    return false;
  }
  if (token.type !== 'access') return false;

  if (token.role === 'ADMIN' || token.role === 'ROOT') {
    let holds: boolean;
    try {
      holds = await staffTokenHolds({
        userId: token.userId,
        role: token.role,
        sessionId: token.sessionId,
      });
    } catch (err) {
      throw new AppError({
        statusCode: 503,
        errorCode: 'AUTH_TEMPORARILY_UNAVAILABLE',
        message: 'Service Unavailable',
        cause: err,
      });
    }
    if (!holds) return false;
  }

  req.user = { id: token.userId, role: token.role };
  req.sessionId = token.sessionId;
  req.accessTokenExpiresAt = token.exp * 1000;
  return true;
}

// hangs only on api routes; it does not look at req.url: the router matches /%61pi/... and the
// absolute form to the same routes, and a request left without a user failed with 500
export default async function authGuard(req: FastifyRequest, reply: FastifyReply) {
  const cookies = (req.cookies as Record<string, string | undefined>) ?? {};

  // read auth cookies
  const accessToken = cookies?.accessToken;
  const refreshToken = cookies?.refreshToken;

  if (accessToken) {
    if (await userOfAccessToken(req, accessToken)) return;

    // drop invalid access cookie
    clearAccessTokenCookie(reply);

    if (refreshToken) {
      // fallback to silent refresh
      const res = await trySilentRefresh(req, reply, refreshToken);
      if (res.ok) return;
    }

    throw new UnauthorizedError('LOGIN_REQUIRED');
  }

  if (refreshToken) {
    // try refresh without access cookie
    const res = await trySilentRefresh(req, reply, refreshToken);

    if (res.ok) return;

    throw new UnauthorizedError('LOGIN_REQUIRED');
  }

  // fallback to guest context
  await ensureGuest(req, reply);
}

// the guard of the chat socket: the answer of a handshake becomes the socket, the cookies of a
// session renewed here would never reach the browser, and its next request would bring the spent
// refresh token and close every session of the user. Without a valid access token a signed-in
// user gets 401 ACCESS_TOKEN_EXPIRED, renews the session with POST /api/auth/refresh and connects
// again; without any session cookie the visitor is a guest
export async function authGuardWithoutRefresh(req: FastifyRequest, reply: FastifyReply) {
  const cookies = (req.cookies as Record<string, string | undefined>) ?? {};

  if (cookies.accessToken && (await userOfAccessToken(req, cookies.accessToken))) return;

  if (cookies.accessToken || cookies.refreshToken) throw new AccessTokenExpiredError();

  await ensureGuest(req, reply);
}
