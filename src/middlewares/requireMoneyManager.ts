import type { FastifyRequest } from 'fastify';

import { isMoneyManager } from '@db/moneyManager.helper.js';
import { ForbiddenError } from '@utils/errors.js';

// The guard of every route of the money that root alone had (money sent outside the app, rows closed
// without money, the decisions on refunds made by hand and on the money of a bank, the holds root lets
// go): a preHandler after authGuard and requireRole(['ADMIN', 'ROOT']). Root passes. An admin passes
// only when root allowed the account, and that is asked of the database at every request, never read
// from the token (a token holds the role, not the right), so a right root took away stops at once, in
// a session that is open too. Anyone else, and an admin without the right, get 403
// MONEY_MANAGER_REQUIRED, which the swagger names for every route that has the guard
// (src/plugins/openapi.plugin.ts). The functions of the database check the same right again
export default async function requireMoneyManager(req: FastifyRequest): Promise<void> {
  const user = req.user;

  if (user?.role === 'ROOT') return;

  if (user?.role === 'ADMIN' && typeof user.id === 'number' && Number.isInteger(user.id)) {
    if (await isMoneyManager({ userId: user.id, role: 'ADMIN' })) return;
  }

  throw new ForbiddenError('MONEY_MANAGER_REQUIRED');
}

// The guards of the routes that change the money of the shop and other things in one request (a
// product, a variant, a send): the request is the right's only when it carries the money (a price, a
// sale, a tax group, a cost), and then it goes the way requireMoneyManager goes. The swagger names
// the refusal for every route with such a guard (src/plugins/openapi.plugin.ts). A form is no body
// to such a guard: a route that takes one checks the money among its parts itself
export const moneyGuards = new WeakSet<(req: FastifyRequest) => Promise<void>>();

// the keys of the body each such guard counts: the swagger names them on the route (x-money-guard),
// and the guard test of the money fields holds every field of the money of the shop a route takes to
// one of them (tests/integration/api/system/moneyFields.test.ts)
export const moneyGuardKeys = new WeakMap<
  (req: FastifyRequest) => Promise<void>,
  readonly string[]
>();

type BodyCheck = ((body: unknown) => boolean) & { keys?: readonly string[] };

export function requireMoneyManagerWhen(
  carriesMoney: BodyCheck,
): (req: FastifyRequest) => Promise<void> {
  const guard = async (req: FastifyRequest) => {
    if (carriesMoney(req.body)) await requireMoneyManager(req);
  };
  moneyGuards.add(guard);
  moneyGuardKeys.set(guard, carriesMoney.keys ?? []);
  return guard;
}

// whether a body names one of the keys at any depth (a list of items, a sale inside a variant),
// with a value that changes something (counts: a value that keeps things as they are does not)
export const namesAnyOf = (
  keys: readonly string[],
  counts: (key: string, value: unknown) => boolean = () => true,
): BodyCheck => {
  const check: BodyCheck = (body: unknown): boolean => {
    if (Array.isArray(body)) return body.some(check);
    if (!body || typeof body !== 'object') return false;
    return Object.entries(body).some(
      ([key, value]) => (keys.includes(key) && counts(key, value)) || check(value),
    );
  };
  check.keys = keys;
  return check;
};
