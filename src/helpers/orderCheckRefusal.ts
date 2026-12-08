import { getPgCode, getPgMessage } from '@db/client.js';
import { ConflictError, isAppError } from '@utils/errors.js';

// The routes of the orders that change something: a check of the database (23514) that their
// service did not turn into a code of its own is a refusal of the request, not a failure of the
// server. A check the tables of the orders get later then answers 409 ORDER_CHECK_FAILED with the
// name of the check (`details.check`: the constraint, or the code a function of the database raised
// as a check) instead of 500, and the line of the log tells which code the service still lacks
const ORDER_WRITE = /^\/api\/orders(\/|\?|$)/;
const CHECK_NAME = /violates check constraint "([^"]+)"/;
const RAISED_CODE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

export function orderCheckRefusalOf(
  error: unknown,
  request: { method: string; url: string },
): ConflictError | null {
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  if (!ORDER_WRITE.test(request.url)) return null;

  // an error of our own that is a refusal already stays as it is; a failure of the server carries
  // the error of the database as its cause
  const raw = isAppError(error) ? (error.statusCode >= 500 ? error.cause : undefined) : error;
  if (raw === undefined || getPgCode(raw) !== '23514') return null;

  const message = getPgMessage(raw) ?? '';
  const check = CHECK_NAME.exec(message)?.[1] ?? (RAISED_CODE.test(message) ? message : 'unknown');

  return new ConflictError('ORDER_CHECK_FAILED', { check }, raw);
}
