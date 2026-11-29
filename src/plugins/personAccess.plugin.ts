import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { prisma } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import type { Role } from 'types/user.js';

// The access log (db/05: log_person_access_card, log_person_access_list): who of the admins and
// root saw the data of which person. Each route an admin or root reads declares in its config what
// it shows (personalData): a card of a person (one line a day for the admin and the person, what
// was seen added to it), a list or a search (one line a day for the admin, the list and its filter,
// the people of its pages added), or nothing of a person (none, with why). The line is written once
// the answer is made, before it goes: an answer whose line cannot be written is not given (the
// journal is the proof). People without an account are not written.
//
// The people of an answer are read from it: every userId in it, the buyers of every orderId in it
// (read from the orders), the account of a line about an account (entityType user, entityId), and
// what the route names besides (the account of its path, the account of the chat of its path, the
// accounts the list is of)

export type PersonalData =
  | {
      kind: 'card' | 'list';
      // what is seen: profile, order, return, chat, account_log, ... (lower case)
      place: string;
      // the parameter of the path that is the account itself (a profile)
      personParam?: string;
      // the items of the answer are accounts themselves (the list of the users, of the admins)
      itemsAreAccounts?: boolean;
    }
  | { kind: 'none'; why: string };

declare module 'fastify' {
  interface FastifyContextConfig {
    personalData?: PersonalData;
  }
}

// the routes as they were registered, for the check that each one an admin or root reads says what
// it shows (tests/integration/api/system/personAccess.test.ts)
export type DeclaredRoute = {
  method: string;
  url: string;
  roles: readonly string[] | null;
  personalData: PersonalData | null;
};

const declared: DeclaredRoute[] = [];
export const declaredRoutes = (): readonly DeclaredRoute[] => declared;

// the paging, the order and the shape of a list are no filter: the next page is the same list
const NOT_FILTER = new Set([
  'page',
  'limit',
  'cursor',
  'sort',
  'sortBy',
  'order',
  'columns',
  'format',
]);
// the text typed to find a person: kept apart from the filter (db/05, the text searched)
const SEARCH_KEYS = new Set([
  'q',
  'search',
  'text',
  'email',
  'phone',
  'name',
  'customer',
  'recipient',
]);
// a value of a filter is short (an id, a state, a date); a longer one, or one with an at sign, is a
// text typed by a person and goes with the text searched
const FILTER_VALUE_MAX = 64;

type Found = { users: Set<number>; orders: Set<number> };

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

function walk(value: unknown, found: Found, depth = 0): void {
  if (depth > 12 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const one of value) walk(one, found, depth + 1);
    return;
  }
  const row = value as Record<string, unknown>;
  for (const [key, one] of Object.entries(row)) {
    if (key === 'userId' && isId(one)) found.users.add(one);
    else if (key === 'orderId' && isId(one)) found.orders.add(one);
    else walk(one, found, depth + 1);
  }
  if (row.entityType === 'user' && isId(row.entityId)) found.users.add(row.entityId);
  if (row.entityType === 'order' && isId(row.entityId)) found.orders.add(row.entityId);
}

// one row of a csv: the fields by the commas outside the quotes, a doubled quote is a quote
function csvFields(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      fields.push(field);
      field = '';
    } else field += ch;
  }
  fields.push(field);
  return fields;
}

// a csv file of a journal (format=csv): the rows as objects by the header, so its userId and
// orderId columns name the people of the file as the json of a page does
function csvRows(text: string): Record<string, unknown>[] | null {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.length);
  if (lines.length < 1) return null;
  const header = csvFields(lines[0]!);
  if (!header.includes('userId') && !header.includes('orderId')) return [];
  return lines.slice(1).map((line) => {
    const values = csvFields(line);
    return Object.fromEntries(
      header.map((name, at) => {
        const value = values[at] ?? '';
        return [name, /^\d+$/.test(value) ? Number(value) : value];
      }),
    );
  });
}

const parsed = (payload: unknown): unknown => {
  if (typeof payload !== 'string') return null;
  try {
    return JSON.parse(payload);
  } catch {
    return csvRows(payload);
  }
};

// the integer parameters of the path, the first the thing of a card (an order, a statement)
const idParamsOf = (req: FastifyRequest): Record<string, number> =>
  Object.fromEntries(
    Object.entries((req.params ?? {}) as Record<string, unknown>)
      .map(([key, value]) => [key, Number(value)] as const)
      .filter(([, value]) => isId(value)),
  );

async function peopleOf(
  req: FastifyRequest,
  spec: Extract<PersonalData, { kind: 'card' | 'list' }>,
  body: unknown,
): Promise<number[]> {
  const found: Found = { users: new Set(), orders: new Set() };
  walk(body, found);
  for (const [key, value] of Object.entries(idParamsOf(req))) {
    if (key === spec.personParam || key === 'userId') found.users.add(value);
    if (key === 'orderId') found.orders.add(value);
  }
  if (spec.itemsAreAccounts) {
    const items = (body as { items?: unknown } | null)?.items;
    if (Array.isArray(items)) {
      for (const item of items) {
        const id = (item as { id?: unknown } | null)?.id;
        if (isId(id)) found.users.add(id);
      }
    }
  }

  const threadId = (req.params as { threadId?: unknown } | undefined)?.threadId;
  if (typeof threadId === 'string' && /^[0-9a-f-]{36}$/i.test(threadId)) {
    const thread = await prisma.$transaction(async (db) => {
      await setAdminContext(db);
      return db.chatThread.findUnique({ where: { id: threadId }, select: { userId: true } });
    });
    if (thread?.userId) found.users.add(thread.userId);
  }

  if (found.orders.size) {
    const rows = await prisma.$transaction(async (db) => {
      await setAdminContext(db);
      return db.order.findMany({
        where: { id: { in: [...found.orders] } },
        select: { userId: true },
      });
    });
    for (const row of rows) found.users.add(row.userId);
  }
  return [...found.users];
}

// the filter of a list without the page and the order, and the text searched apart
function filterOf(req: FastifyRequest) {
  const filter: Record<string, unknown> = {};
  const searched: string[] = [];
  const query = (req.query ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(query).sort()) {
    if (NOT_FILTER.has(key)) continue;
    const value = query[key];
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (SEARCH_KEYS.has(key) || text.includes('@') || text.length > FILTER_VALUE_MAX) {
      searched.push(`${key}=${text}`);
    } else filter[key] = value;
  }
  const search = searched.length ? searched.join('&').slice(0, 500) : null;
  const key = createHash('sha256')
    .update(JSON.stringify({ path: req.routeOptions.url, filter, search }))
    .digest('hex');
  return { filter, search, key };
}

const today = () => new Date().toISOString().slice(0, 10);
const secondsToEndOfDay = () => {
  const now = new Date();
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(60, Math.ceil((end - now.getTime()) / 1000));
};

// a card already written today: the database would add nothing, the mark of redis spares the
// call; without redis the database still keeps the line once. The mark is set once the line is
// written, so a write that failed is tried again
async function seenToday(key: string): Promise<boolean> {
  if (!isRedisReady()) return false;
  try {
    const redis = await getRedis();
    return (await redis.exists(redisKeys.personAccessSeenPrefix + key)) === 1;
  } catch {
    return false;
  }
}

async function markSeen(keys: string[]): Promise<void> {
  if (!isRedisReady() || !keys.length) return;
  try {
    const redis = await getRedis();
    for (const key of keys) {
      await redis.set(redisKeys.personAccessSeenPrefix + key, '1', { EX: secondsToEndOfDay() });
    }
  } catch {
    // the next view writes through the database, which keeps the line once
  }
}

// the cards of people an admin or root saw, each once a day (the mark of redis spares the call)
async function writeCards(
  actor: { id: number; role: Role },
  seen: { person: number; place: string }[],
  itemId: number | null,
): Promise<void> {
  const fresh: { person: number; place: string; key: string }[] = [];
  for (const { person, place } of seen) {
    const key = `${actor.id}:${today()}:${person}:${place}:${itemId ?? ''}`;
    if (!(await seenToday(key))) fresh.push({ person, place, key });
  }
  if (!fresh.length) return;
  await prisma.$transaction(async (db) => {
    await setUserContext(db, { userId: actor.id, role: actor.role });
    for (const { person, place } of fresh) {
      await db.$executeRaw`
        select cartlify.log_person_access_card(${person}::int, ${place}, ${itemId}::int)
      `;
    }
  });
  await markSeen(fresh.map((one) => one.key));
}

// what the staff see outside a route: an admin or root who joins a chat of a person on the socket
// reads what the person writes there, the card of the chat as the route of the chat writes it
export async function writeCardAccess(
  actor: { id: number; role: Role },
  personId: number,
  place: string,
): Promise<void> {
  if (actor.role !== 'ADMIN' && actor.role !== 'ROOT') return;
  if (personId === actor.id) return;
  await writeCards(actor, [{ person: personId, place }], null);
}

async function writeAccess(
  req: FastifyRequest,
  spec: Extract<PersonalData, { kind: 'card' | 'list' }>,
  payload: unknown,
): Promise<void> {
  const actor = req.user!;
  // the own data of an admin or root is no access to the data of a person
  const people = (await peopleOf(req, spec, parsed(payload))).filter(
    (id) => id !== Number(actor.id),
  );

  if (spec.kind === 'card') {
    const params = idParamsOf(req);
    const itemId =
      Object.entries(params).find(([key]) => key !== spec.personParam && key !== 'userId')?.[1] ??
      null;
    // what of the card was seen: the card, and each list it opened (include=orders,accountLog)
    const include = (req.query as { include?: unknown } | undefined)?.include;
    const places = [
      spec.place,
      ...(typeof include === 'string'
        ? include
            .split(',')
            .map((one) => `${spec.place}.${one.trim()}`)
            .filter((one) => !one.endsWith('.'))
        : []),
    ];
    await writeCards(
      { id: Number(actor.id), role: actor.role as Role },
      people.flatMap((person) => places.map((place) => ({ person, place }))),
      itemId,
    );
    return;
  }

  const { filter, search, key } = filterOf(req);
  await prisma.$transaction(async (db) => {
    await setUserContext(db, { userId: actor.id, role: actor.role as Role });
    await db.$executeRaw`
      select cartlify.log_person_access_list(
        ${spec.place}, ${JSON.stringify(filter)}::jsonb, ${search}, ${key}, ${people}::int[]
      )
    `;
  });
}

const hooksOf = (route: { onRequest?: unknown; preValidation?: unknown; preHandler?: unknown }) =>
  [route.onRequest, route.preValidation, route.preHandler].flat().filter(Boolean);

const rolesOf = (route: Parameters<typeof hooksOf>[0]): readonly string[] | null => {
  for (const hook of hooksOf(route)) {
    const roles = (hook as { allowedRoles?: unknown } | null)?.allowedRoles;
    if (typeof hook === 'function' && Array.isArray(roles)) return roles as string[];
  }
  return null;
};

// the hook of a route that shows a person: the line goes before the answer
const accessHook = async (
  req: FastifyRequest,
  reply: { statusCode: number },
  payload: unknown,
): Promise<unknown> => {
  const spec = req.routeOptions.config?.personalData;
  if (!spec || spec.kind === 'none') return payload;
  const role = req.user?.role;
  if ((role !== 'ADMIN' && role !== 'ROOT') || !req.user?.id) return payload;
  if (reply.statusCode !== 200) return payload;

  await writeAccess(req, spec, payload);
  return payload;
};

const personAccessPlugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook('onRoute', (route) => {
    const spec = route.config?.personalData ?? null;
    for (const method of [route.method].flat()) {
      declared.push({
        method: String(method),
        url: route.url,
        roles: rolesOf(route),
        personalData: spec,
      });
    }
    // only a route that shows a person gets the hook: the replies of the others stay as they were
    if (spec && spec.kind !== 'none') {
      route.onSend = [route.onSend ?? [], accessHook].flat() as NonNullable<typeof route.onSend>;
    }
  });
};

export default fp(personAccessPlugin, { name: 'person-access-plugin' });
