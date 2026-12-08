import { STATUS_CODES } from 'node:http';
import type { FastifyRequest, FastifyReply, FastifyInstance, FastifyError } from 'fastify';
import { AccessTokenExpiredError, isAppError, ApiErrorResponse } from '@utils/errors.js';
import { maskUrlSecrets } from '@helpers/maskUrlSecrets.js';
import { readActorRole } from '@db/actorRole.helper.js';
import { getPgCode } from '@db/client.js';
import { textsRefusalOf } from '@helpers/texts.js';
import { orderCheckRefusalOf } from '@helpers/orderCheckRefusal.js';

// the swagger contract: message is the standard http phrase of the status, for every error;
// a status without a phrase gets the one of its class
function httpPhrase(statusCode: number): string {
  return STATUS_CODES[statusCode] ?? (statusCode < 500 ? 'Bad Request' : 'Internal Server Error');
}

// the codes our error classes use for these statuses, so an error from fastify or a plugin
// carries the same code as our own error with that status
const STATUS_ERROR_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  429: 'RATE_LIMITED',
  503: 'SERVICE_UNAVAILABLE',
};

// errorCode for an error that is not ours: from its status, for example PAYLOAD_TOO_LARGE
// or UNSUPPORTED_MEDIA_TYPE; any other server failure stays INTERNAL_ERROR
function statusErrorCode(statusCode: number): string {
  const known = STATUS_ERROR_CODES[statusCode];
  if (known) return known;
  if (statusCode >= 500) return 'INTERNAL_ERROR';

  const phrase = STATUS_CODES[statusCode];
  return phrase
    ? phrase
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
    : 'BAD_REQUEST';
}

// plugin errors whose own code tells the client more than the status does
const PLUGIN_ERROR_CODES: Record<string, string> = {
  // no csrf token, a wrong one or no secret cookie: the page takes a new token
  // from GET /api/auth/csrf and repeats the request
  FST_CSRF_MISSING_SECRET: 'CSRF_TOKEN_INVALID',
  FST_CSRF_INVALID_TOKEN: 'CSRF_TOKEN_INVALID',
};

// an error status must be 4xx or 5xx; anything else on an error is a server fault,
// the same rule fastify itself follows
function errorStatus(error: FastifyError): number {
  const raw = error.statusCode;
  return typeof raw === 'number' && raw >= 400 && raw <= 599 ? raw : 500;
}

// one entry per failed rule of a request schema, so a client can mark the wrong field
type ValidationDetail = { in: string; field: string; message: string };

function validationDetails(error: FastifyError): ValidationDetail[] {
  const where = error.validationContext ?? 'request';

  return (error.validation ?? []).map((issue) => {
    const params = issue.params as Record<string, unknown>;

    // '/scope/minPrice' -> 'scope.minPrice'; a missing field has no path of its own;
    // unknown fields never get here, fastify strips them (ajv removeAdditional)
    const path = issue.instancePath.replace(/^\//, '').replaceAll('/', '.');
    const missing = typeof params?.missingProperty === 'string' ? params.missingProperty : '';
    const field = [path, missing].filter(Boolean).join('.');

    return { in: where, field, message: issue.message ?? 'is invalid' };
  });
}

// the rights of the database refused the request (42501), and the access token names a role the
// account no longer has: root changed it, the token holds the old one until it runs out. That is
// no server fault, the page renews the session (a role change closes the sessions: a new login).
// The role is read only on such a refusal; a refusal with the role as it is stays a server error
async function staleRoleRefusal(error: FastifyError, req: FastifyRequest) {
  if (errorStatus(error) < 500) return null;
  if (getPgCode(error) !== '42501' && getPgCode(isAppError(error) ? error.cause : null) !== '42501') {
    return null;
  }

  const user = req.user;
  if (!user || user.role === 'GUEST') return null;

  const role = await readActorRole(Number(user.id)).catch(() => undefined);
  if (role === undefined || role === user.role) return null;

  return new AccessTokenExpiredError();
}

// normalize errors to a stable api shape
export default function errorNormalizer(app: FastifyInstance) {
  app.setErrorHandler(async (raised: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    // a text written while the language of the shop changed meets the guard of the database
    // (src/helpers/texts.ts); the cause of an error of ours is asked too
    const textsRefusal =
      textsRefusalOf(raised) ?? (isAppError(raised) ? textsRefusalOf(raised.cause) : null);
    // a check of the database an order service gave no code of its own (src/helpers/orderCheckRefusal.ts):
    // the page gets a conflict, the log a warning that names the check
    const checkRefusal = textsRefusal ? null : orderCheckRefusalOf(raised, req);
    if (checkRefusal) {
      req.log.warn(
        { check: checkRefusal.details, url: maskUrlSecrets(req.url) },
        'a check of the database refused an order request without a code of its own',
      );
    }
    const error = (textsRefusal ??
      checkRefusal ??
      (await staleRoleRefusal(raised, req)) ??
      raised) as FastifyError;

    // a request that failed its route schema (body, query, params or headers)
    const isValidation = !isAppError(error) && Array.isArray(error.validation);

    const statusCode = errorStatus(error);

    const payload: ApiErrorResponse = {
      code: statusCode,
      errorCode: isAppError(error)
        ? error.errorCode
        : isValidation
          ? 'VALIDATION_ERROR'
          : (PLUGIN_ERROR_CODES[error.code] ?? statusErrorCode(statusCode)),
      message: httpPhrase(statusCode),
      reqId: req.id,
      ...(isAppError(error) && error.expose && error.details !== undefined
        ? { details: error.details }
        : {}),
      ...(isValidation ? { details: validationDetails(error) } : {}),
    };

    if (statusCode >= 500) {
      // a server failure: the raw error with its stack; pino adds an Error cause to err.message
      // and err.stack itself, a cause of another kind is logged next to it
      const cause = isAppError(error) ? error.cause : undefined;
      const extra = cause !== undefined && !(cause instanceof Error) ? { cause } : {};

      req.log.error({ err: error, ...extra }, 'request failed');
    } else {
      // a client error is expected traffic: one short info line without a stack;
      // the query may carry tokens, their values are hidden. Details kept from the client
      // (a busy error: attempts, database codes) are for this line
      const logOnlyDetails =
        isAppError(error) && !error.expose && error.details !== undefined
          ? { details: error.details }
          : {};

      req.log.info(
        {
          statusCode,
          errorCode: payload.errorCode,
          method: req.method,
          url: maskUrlSecrets(req.url),
          ...(isValidation ? { details: payload.details } : {}),
          ...logOnlyDetails,
        },
        'request rejected',
      );
    }

    // include stack only in dev for 5xx
    if (process.env.NODE_ENV !== 'production' && statusCode >= 500 && error.stack) {
      (payload as ApiErrorResponse & { stack?: string }).stack = error.stack;
    }

    return reply.status(statusCode).send(payload);
  });
}

// the router of fastify refuses a path parameter that is no valid url component (FST_ERR_BAD_URL)
// or is longer than it reads (FST_ERR_MAX_PARAM_LENGTH) before any route: without this answer it
// sends its own body, in no shape of the swagger contract. Its third case, a failed async
// constraint, the app has none of: should one come, it is a server failure
const FRAMEWORK_REFUSALS: Record<string, { statusCode: number; errorCode: string }> = {
  FST_ERR_BAD_URL: { statusCode: 400, errorCode: 'BAD_URL' },
  FST_ERR_MAX_PARAM_LENGTH: { statusCode: 414, errorCode: 'URI_TOO_LONG' },
};

export function frameworkErrorReply(error: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  const refusal = FRAMEWORK_REFUSALS[error.code];
  const { statusCode, errorCode } = refusal ?? { statusCode: 500, errorCode: 'INTERNAL_ERROR' };

  if (refusal) {
    req.log.info(
      { statusCode, errorCode, method: req.method, url: maskUrlSecrets(req.url) },
      'request rejected',
    );
  } else {
    req.log.error({ err: error }, 'request failed');
  }
  return reply.status(statusCode).send({
    code: statusCode,
    errorCode,
    message: httpPhrase(statusCode),
    reqId: req.id,
  } satisfies ApiErrorResponse);
}
