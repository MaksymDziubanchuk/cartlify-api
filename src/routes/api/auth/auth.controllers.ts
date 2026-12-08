import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ControllerRouter } from 'types/controller.js';
import type { MessageResponseDto } from 'types/common.js';
import type { User } from 'types/user.js';
import type {
  LoginBodyDto,
  LoginDto,
  LoginResponseDto,
  OAuthCallbackDto,
  OAuthCallbackQueryDto,
  OAuthCallbackSuccessQueryDto,
  OAuthStartDto,
  OAuthStartQueryDto,
  OAuthStartResponseDto,
  RegisterBodyDto,
  RegisterResponseDto,
  RegisterDto,
  ResendVerifyBodyDto,
  ResendVerifyDto,
  VerifyEmailDto,
  VerifyEmailBodyDto,
  PasswordForgotBodyDto,
  PasswordForgotDto,
  PasswordResetBodyDto,
  PasswordResetDto,
  LogoutBodyDto,
  LogoutDto,
  PasswordChangeBodyDto,
  SessionIdParamsDto,
  SessionsResponseDto,
  RefreshDto,
  CsrfTokenResponseDto,
  TwoFactorRequiredResponseDto,
} from 'types/dto/auth.dto.js';

import type { IdentityProvider } from '@providers/identity/index.js';

import { authServices } from './auth.services.js';
import { documentIdsOfQuery } from './services/helpers/oauthConsent.helper.js';
import {
  setTwoFactorTicketCookie,
  trustedDeviceCookieOf,
  type TwoFactorTicket,
} from './services/helpers/twoFactorTicket.helper.js';
import { requestLocaleOf } from '@helpers/locale.js';
import pickDefined from '@helpers/parameterNormalize.js';
import { isUuid } from '@db/dbContext.service.js';
import {
  AlreadyAuthenticatedError,
  BadRequestError,
  InternalError,
  UnauthorizedError,
  isAppError,
} from '@utils/errors.js';
import env from '@config/env.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { requestContextOf } from '@helpers/requestContext.js';
import { clearLoginFailures, recordLoginFailure } from '../../../plugins/requestLimits.js';
import { assertEmail } from '@helpers/validateEmail.js';
import { getTtl, verifyRefreshToken } from '@utils/jwt.js';
import {
  clearGuestIdCookie,
  setAccessTokenCookie,
  setRefreshTokenCookie,
  clearAuthCookies,
  markAuthCookiesNoStore,
  shouldClearRefreshCookieOnRefreshError,
} from '@routes/api/auth/services/helpers/authCookies.helper.js';
import {
  confirmEmailChange,
  undoEmailChange,
} from '@routes/api/users/services/emailChange.service.js';

const postRegister: ControllerRouter<{}, RegisterBodyDto, {}, RegisterResponseDto> = async (
  req,
  reply,
) => {
  const { email, password, name, locale, acceptedDocumentIds, newsletter } = req.body;
  const { id, role } = req.user as User;
  // build register dto
  const args = pickDefined<RegisterDto>(
    {
      email,
      password,
      userId: id,
      role,
    },
    {
      name,
      locale,
      acceptedDocumentIds,
      newsletter,
      requestLocale: requestLocaleOf(req.headers['accept-language']) ?? undefined,
    },
  );
  // create user in service
  const result = await authServices.register(args);
  return reply.code(201).send(result);
};

const postLogin: ControllerRouter<
  {},
  LoginBodyDto,
  {},
  LoginResponseDto | TwoFactorRequiredResponseDto
> = async (req, reply) => {
  const { email, password, rememberMe, acceptedDocumentIds } = req.body;
  const ip = req.ip;
  const userAgent = req.headers['user-agent'];
  const { id, role } = req.user as User;
  // build login dto
  const args = pickDefined<LoginDto>(
    {
      email,
      password,
      userId: id,
      role,
    },
    {
      rememberMe,
      ip,
      userAgent,
      acceptedDocumentIds,
    },
  );

  // authenticate and get tokens; a wrong password counts toward the pause of the account
  // (src/plugins/requestLimits.ts), the right one starts the count over
  let login: Awaited<ReturnType<typeof authServices.login>>;
  try {
    login = await authServices.login({
      ...args,
      trustedDevice: trustedDeviceCookieOf(req.cookies ?? {}),
    });
  } catch (err) {
    if (isAppError(err) && err.errorCode === 'INVALID_CREDENTIALS') recordLoginFailure(email);
    throw err;
  }
  clearLoginFailures(email);

  // an admin or root: the ticket goes to its cookie, the page asks for the code or the setup
  if ('secondStep' in login) {
    const { twoFactor, canTrustDevice, ticket } = login.secondStep;
    setTwoFactorTicketCookie(reply, ticket);
    return reply.code(202).send({ twoFactor, canTrustDevice });
  }

  const { result, refreshToken, accessToken } = login.session;

  const refreshTtl = rememberMe ? getTtl(rememberMe, 'refresh') : getTtl(false, 'refresh');
  const accessTtl = rememberMe ? getTtl(rememberMe, 'access') : getTtl(false, 'access');

  if (!refreshTtl || !accessTtl) {
    throw new InternalError({ reason: 'AUTH_TTL_INVALID' });
  }
  // set auth cookies
  clearGuestIdCookie(reply);
  setAccessTokenCookie(reply, accessToken, accessTtl as number);
  setRefreshTokenCookie(reply, refreshToken, refreshTtl as number);

  return result;
};

const postVerifyResend: ControllerRouter<{}, ResendVerifyBodyDto, {}, MessageResponseDto> = async (
  req,
  reply,
) => {
  const { email } = req.body;

  // validate email for resend
  assertEmail(email);

  const args = pickDefined<ResendVerifyDto>(
    {
      email,
    },
    {},
  );
  // resend verify email
  const result = await authServices.resendVerify(args, req.log);
  return reply.code(200).send(result);
};

// the start of a login with a provider: the browser of a guest goes to the provider
const oauthStartOf =
  (
    provider: IdentityProvider,
  ): ControllerRouter<{}, {}, OAuthStartQueryDto, OAuthStartResponseDto> =>
  async (req, reply) => {
    const { id, role } = req.user as User;

    // allow oauth start for guest
    if (role !== 'GUEST') {
      throw new AlreadyAuthenticatedError();
    }

    const ip = req.ip;
    const userAgent = req.headers['user-agent'];

    // the versions of the terms and of the contract the page sent: a new account takes them
    const acceptedDocumentIds = documentIdsOfQuery(req.query.acceptedDocumentIds);
    const args = pickDefined<OAuthStartDto>(
      { guestId: id, role },
      { ip, userAgent, acceptedDocumentIds, newsletter: req.query.newsletter },
    );

    const { url } = await authServices.oauthStart(provider, args);
    reply.code(302).redirect(url);
    return;
  };

// the codes a provider sends when the user declines: the standard one, and the ones some
// providers have for a cancelled login and for refused access
const OAUTH_DECLINED_ERRORS = new Set([
  'access_denied',
  'user_cancelled_login',
  'user_cancelled_authorize',
]);

// the provider sends the browser to the api, and whatever happens it goes back to the frontend:
// with the auth cookies on success, with ?error=<errorCode> otherwise
async function finishOAuthLogin(
  req: FastifyRequest,
  reply: FastifyReply,
  login: () => Promise<
    | { accessToken: string; refreshToken: string }
    | { secondStep: { twoFactor: string; ticket: TwoFactorTicket } }
  >,
): Promise<void> {
  let error: string | undefined;

  try {
    // the provider reports a refused or failed login in the query
    const providerError = (req.query as { error?: unknown }).error;
    if (typeof providerError === 'string') {
      throw OAUTH_DECLINED_ERRORS.has(providerError)
        ? new UnauthorizedError('OAUTH_ACCESS_DENIED')
        : new BadRequestError('OAUTH_CALLBACK_ERROR', { providerError });
    }

    const outcome = await login();

    // an admin or root: the ticket goes to its cookie, the page asks for the code or the setup
    if ('secondStep' in outcome) {
      setTwoFactorTicketCookie(reply, outcome.secondStep.ticket);
      return finishRedirect(reply, { twoFactor: outcome.secondStep.twoFactor });
    }
    const { accessToken, refreshToken } = outcome;

    // derive ttl from refresh
    const { rememberMe } = verifyRefreshToken(refreshToken);

    // set oauth auth cookies
    clearGuestIdCookie(reply);
    setAccessTokenCookie(reply, accessToken, getTtl(rememberMe, 'access') as number);
    setRefreshTokenCookie(reply, refreshToken, getTtl(rememberMe, 'refresh') as number);
  } catch (err) {
    // the page gets the reason of a refused login; a server failure stays in the log
    if (isAppError(err) && err.statusCode < 500) {
      error = err.errorCode;
      req.log.info({ errorCode: error }, 'oauth login rejected');
    } else if (isAppError(err) && err.errorCode === 'OAUTH_PROVIDER_UNAVAILABLE') {
      // the provider is out of reach or silent: the page tells the person to try again
      error = err.errorCode;
      req.log.warn({ errorCode: error, details: err.details }, 'oauth provider unavailable');
    } else {
      error = 'OAUTH_LOGIN_FAILED';
      req.log.error({ err }, 'oauth login failed');
    }
  }

  finishRedirect(reply, error ? { error } : {});
}

// the frontend page that finishes an oauth login (WEB_PAGE_OAUTH_CALLBACK): ?error=<errorCode> on a
// refusal, ?twoFactor=setup|code when an admin or root goes on to the second step
function finishRedirect(reply: FastifyReply, query: Record<string, string>): void {
  reply
    .code(302)
    .redirect(webPageUrl(env.WEB_PAGE_OAUTH_CALLBACK, Object.keys(query).length ? { query } : {}));
}

// the provider sends the browser back with the code of the login
const oauthCallbackOf =
  (provider: IdentityProvider): ControllerRouter<{}, {}, OAuthCallbackQueryDto, void> =>
  async (req, reply) => {
    const ip = req.ip;
    const userAgent = req.headers['user-agent'];

    await finishOAuthLogin(req, reply, async () => {
      const { code, state } = req.query as OAuthCallbackSuccessQueryDto;
      // the guest of this browser, it has to be the one who started the login
      const { id: guestId, role } = req.user as User;

      const args = pickDefined<OAuthCallbackDto>(
        { code, state, guestId, role, log: req.log },
        {
          ip,
          userAgent,
          requestLocale: requestLocaleOf(req.headers['accept-language']) ?? undefined,
        },
      );

      return authServices.oauthCallback(provider, {
        ...args,
        trustedDevice: trustedDeviceCookieOf(req.cookies ?? {}),
      });
    });
  };

const postVerifyEmail: ControllerRouter<{}, VerifyEmailBodyDto, {}, MessageResponseDto> = async (
  req,
  reply,
) => {
  const { token, newsletter } = req.body;
  // the route reads no session: the guest of the browser comes from its cookie
  const guestCookie = req.cookies?.guestId;
  const { ip, userAgent } = requestContextOf(req);
  const args = pickDefined<VerifyEmailDto>(
    {
      token,
    },
    { guestId: isUuid(guestCookie) ? guestCookie : undefined, newsletter, ip, userAgent },
  );
  // verify email by token; the choice of the newsletter subscribes the account once it is verified
  const result = await authServices.verifyEmail(args, req.log);
  return reply.code(200).send(result);
};

const postPasswordForgot: ControllerRouter<
  {},
  PasswordForgotBodyDto,
  {},
  MessageResponseDto
> = async (req, reply) => {
  const email = req.body?.email;
  const args = pickDefined<PasswordForgotDto>({ email }, {});
  // request password reset
  const result = await authServices.passwordForgot(args, req.log);

  // revoke auth cookies
  clearAuthCookies(reply);
  return reply.code(200).send(result);
};

const postPasswordReset: ControllerRouter<
  {},
  PasswordResetBodyDto,
  {},
  MessageResponseDto
> = async (req, reply) => {
  const { token, newPassword } = req.body;
  const args = pickDefined<PasswordResetDto>({ token, newPassword }, {});
  // reset password by token
  const result = await authServices.passwordReset(args);
  return reply.code(200).send(result);
};

const postLogout: ControllerRouter<{}, LogoutBodyDto, {}, void> = async (req, reply) => {
  // the guard may have renewed the session in this request: the cookie then holds a spent token
  const refreshToken = req.issuedRefreshToken ?? req.cookies?.refreshToken;
  const allDevices = req.body?.allDevices;
  const { id, role } = req.user as User;
  const args = pickDefined<LogoutDto>({ userId: Number(id), role }, { refreshToken, allDevices });

  // logout and clear cookies
  await authServices.logout(args);

  clearAuthCookies(reply);
  return reply.code(204).send();
};

// the refresh cookie of this browser: the guard may have renewed the session in this request
const refreshTokenOf = (req: FastifyRequest) => req.issuedRefreshToken ?? req.cookies?.refreshToken;

const getSessions: ControllerRouter<{}, {}, {}, SessionsResponseDto> = async (req, reply) => {
  const { id, role } = req.user as User;

  const result = await authServices.listSessions(
    pickDefined<Parameters<typeof authServices.listSessions>[0]>(
      { userId: Number(id), role },
      { refreshToken: refreshTokenOf(req) },
    ),
  );

  return reply.code(200).send(result);
};

const deleteSession: ControllerRouter<SessionIdParamsDto, {}, {}, void> = async (req, reply) => {
  const { id, role } = req.user as User;

  const { current } = await authServices.closeSession(
    pickDefined<Parameters<typeof authServices.closeSession>[0]>(
      { userId: Number(id), role, sessionId: req.params.sessionId },
      { refreshToken: refreshTokenOf(req) },
    ),
  );

  // the session of this browser ended: its cookies go, like at a logout
  if (current) clearAuthCookies(reply);
  return reply.code(204).send();
};

const postPasswordChange: ControllerRouter<{}, PasswordChangeBodyDto, {}, void> = async (
  req,
  reply,
) => {
  const { id, role } = req.user as User;

  await authServices.changePassword(
    pickDefined<Parameters<typeof authServices.changePassword>[0]>(
      {
        userId: Number(id),
        role,
        currentPassword: req.body.currentPassword,
        newPassword: req.body.newPassword,
        log: req.log,
      },
      { refreshToken: refreshTokenOf(req) },
    ),
  );

  return reply.code(204).send();
};

// the route runs without authGuard: with an expired access cookie the guard would rotate
// the refresh token itself, and the rotation here would then present an already used one
const postRefresh: ControllerRouter<{}, {}, {}, void> = async (req, reply) => {
  const refreshToken = req.cookies?.refreshToken;
  if (!refreshToken) throw new BadRequestError('REFRESH_TOKEN_REQUIRED');

  const args = pickDefined<RefreshDto>(
    {
      refreshToken,
    },
    {},
  );

  try {
    // rotate tokens from refresh cookie
    const {
      accessToken,
      refreshToken: newRefreshToken,
      refreshMaxAgeSec,
      rememberMe,
    } = await authServices.refresh(args);

    // both tokens go to httpOnly cookies only, page scripts never see them; a session another
    // tab renewed a moment ago keeps the refresh cookie that tab set
    setAccessTokenCookie(reply, accessToken, getTtl(rememberMe, 'access') as number);
    if (newRefreshToken) setRefreshTokenCookie(reply, newRefreshToken, refreshMaxAgeSec);
  } catch (err) {
    // an invalid, expired or reused refresh token will not work again: drop both cookies
    if (shouldClearRefreshCookieOnRefreshError(err)) clearAuthCookies(reply);
    throw err;
  }

  return reply.code(204).send();
};

// the secret goes to an httpOnly cookie (made once, kept after), the token to the page;
// csrf.plugin.ts checks the pair on every request that changes data
const getCsrfToken: ControllerRouter<{}, {}, {}, CsrfTokenResponseDto> = async (_req, reply) => {
  markAuthCookiesNoStore(reply);

  return { csrfToken: reply.generateCsrf() };
};

// the links of a change of the email
const postEmailConfirm: ControllerRouter<{}, { token: string }, {}, MessageResponseDto> = async (
  req,
  reply,
) => reply.code(200).send(await confirmEmailChange({ token: req.body.token, log: req.log }));

const postEmailUndo: ControllerRouter<{}, { token: string }, {}, MessageResponseDto> = async (
  req,
  reply,
) => reply.code(200).send(await undoEmailChange({ token: req.body.token }));

export const authController = {
  postEmailConfirm,
  postEmailUndo,
  postLogin,
  postRegister,
  oauthStartOf,
  oauthCallbackOf,
  postVerifyResend,
  postVerifyEmail,
  postPasswordForgot,
  postPasswordReset,
  postLogout,
  getSessions,
  deleteSession,
  postPasswordChange,
  postRefresh,
  getCsrfToken,
};
