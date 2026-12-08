import { AuthProvider, Prisma } from '@prisma/client';

import { assertLimit } from '@helpers/assertLimit.js';
import { decodeCursor, encodeCursor } from '@helpers/codeCursor.js';
import { BadRequestError } from '@utils/errors.js';

import type { FindUsersDto, UsersListSortBy, UsersListSortOrder } from 'types/dto/users.dto.js';

// the admin table of users: GET /api/users. The rows of the filters, ordered by the sign-up time
// or the last login; equal values go by id, accounts that never logged in come last in either order

export const USERS_LIST_DEFAULT_LIMIT = 20;
export const USERS_LIST_ROLES = ['USER', 'ADMIN', 'ROOT'] as const;
export const USERS_LIST_PROVIDERS = Object.values(AuthProvider);
export const USERS_LIST_SORT_FIELDS = ['createdAt', 'lastLoginAt'] as const;
export const USERS_LIST_SORT_ORDERS = ['desc', 'asc'] as const;

// the place after the last row of a page: the row only, as the cursors of the journals. The value
// of its sort is read from the row (the time of a login of root is no part of what an admin sees)
type UsersListCursor = { id: number };

export type UsersListQuery = {
  limit: number;
  email: string | null;
  // who reads the list: an admin finds no root by its email
  viewer?: string;
  roles: string[] | null;
  providers: string[] | null;
  isVerified: boolean | null;
  deleted: boolean;
  sortBy: UsersListSortBy;
  sortOrder: UsersListSortOrder;
  cursor: UsersListCursor | null;
};

export type UsersListRow = {
  id: number;
  email: string;
  name: string | null;
  role: 'USER' | 'ADMIN' | 'ROOT';
  authProvider: AuthProvider;
  isVerified: boolean;
  locale: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAt: Date | null;
  deletedAt: Date | null;
};

// a cursor holds the order it was given for: a page of another order would start at a wrong place
const orderKey = (sortBy: UsersListSortBy, sortOrder: UsersListSortOrder) =>
  `${sortBy}:${sortOrder}`;

const namesOf = (value: string | undefined) =>
  value ? [...new Set(value.split(',').map((name) => name.trim()))] : null;

function readCursor(
  cursor: string,
  sortBy: UsersListSortBy,
  sortOrder: UsersListSortOrder,
): UsersListCursor {
  const payload = decodeCursor(cursor) as ReturnType<typeof decodeCursor> & { s?: unknown };
  if (payload.s !== orderKey(sortBy, sortOrder)) throw new BadRequestError('CURSOR_INVALID');

  return { id: payload.id };
}

export function normalizeUsersListQuery(dto: FindUsersDto): UsersListQuery {
  const sortBy = dto.sortBy ?? 'createdAt';
  const sortOrder = dto.sortOrder ?? 'desc';
  const email = dto.email?.trim();

  return {
    limit: assertLimit(dto.limit ?? USERS_LIST_DEFAULT_LIMIT),
    email: email ? email : null,
    roles: namesOf(dto.role),
    providers: namesOf(dto.authProvider),
    isVerified: dto.isVerified ?? null,
    deleted: dto.deleted === true,
    sortBy,
    sortOrder,
    cursor: dto.cursor ? readCursor(dto.cursor, sortBy, sortOrder) : null,
  };
}

// a part of a text for like: its _ and % are the characters themselves, not wildcards
export const likePattern = (part: string) => `%${part.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

// the filters, the same for a page and for the total
function filtersOf(q: UsersListQuery): Prisma.Sql[] {
  const parts = [
    q.deleted ? Prisma.sql`u."deletedAt" IS NOT NULL` : Prisma.sql`u."deletedAt" IS NULL`,
  ];

  // emails are stored in lower case; the trigram index serves ilike
  if (q.email) parts.push(Prisma.sql`u.email ILIKE ${likePattern(q.email)} ESCAPE '\\'`);
  // the email of root is no part of what an admin sees, so it finds no root for an admin
  if (q.email && q.viewer === 'ADMIN') parts.push(Prisma.sql`u.role <> 'ROOT'::cartlify."Role"`);
  if (q.roles) parts.push(Prisma.sql`u.role::text = ANY(${q.roles}::text[])`);
  if (q.providers) parts.push(Prisma.sql`u."authProvider"::text = ANY(${q.providers}::text[])`);
  if (q.isVerified !== null) parts.push(Prisma.sql`u."isVerified" = ${q.isVerified}`);

  return parts;
}

// the last login a row is sorted by: for an admin root never logged in (its place among the logins
// would tell when it came in, the fourth check)
const lastLoginOf = (q: UsersListQuery, alias: string): Prisma.Sql =>
  q.viewer === 'ROOT'
    ? Prisma.raw(`${alias}."lastLoginAt"`)
    : Prisma.raw(
        `(CASE WHEN ${alias}.role = 'ROOT'::cartlify."Role" THEN NULL ELSE ${alias}."lastLoginAt" END)`,
      );

// the rows after the cursor in the order of the list
function afterCursor(q: UsersListQuery): Prisma.Sql | null {
  if (!q.cursor) return null;

  const { id } = q.cursor;
  const op = Prisma.raw(q.sortOrder === 'asc' ? '>' : '<');
  // the value of the row the cursor names
  const at = (column: Prisma.Sql) =>
    Prisma.sql`(SELECT c.${column} FROM cartlify.users AS c WHERE c.id = ${id})`;

  if (q.sortBy === 'createdAt') {
    const v = at(Prisma.raw('"createdAt"'));
    return Prisma.sql`(u."createdAt" ${op} ${v} OR (u."createdAt" = ${v} AND u.id ${op} ${id}))`;
  }

  // the accounts that never logged in come after every login, in the order of their ids
  const v = Prisma.sql`(SELECT ${lastLoginOf(q, 'c')} FROM cartlify.users AS c WHERE c.id = ${id})`;
  const mine = lastLoginOf(q, 'u');
  return Prisma.sql`(CASE WHEN ${v} IS NULL
    THEN (${mine} IS NULL AND u.id ${op} ${id})
    ELSE (
      ${mine} ${op} ${v}
      OR (${mine} = ${v} AND u.id ${op} ${id})
      OR ${mine} IS NULL
    ) END)`;
}

function orderOf(q: UsersListQuery): Prisma.Sql {
  const dir = Prisma.raw(q.sortOrder === 'asc' ? 'ASC' : 'DESC');

  return q.sortBy === 'createdAt'
    ? Prisma.sql`u."createdAt" ${dir}, u.id ${dir}`
    : Prisma.sql`${lastLoginOf(q, 'u')} ${dir} NULLS LAST, u.id ${dir}`;
}

// one page and one row more, which tells there is a next page
export function buildUsersPageQuery(q: UsersListQuery): Prisma.Sql {
  const cursor = afterCursor(q);
  const where = Prisma.join(cursor ? [...filtersOf(q), cursor] : filtersOf(q), ' AND ');

  return Prisma.sql`
    SELECT
      u.id,
      u.email,
      u.name,
      u.role::text AS role,
      u."authProvider"::text AS "authProvider",
      u."isVerified",
      u.locale,
      u."avatarUrl",
      u."createdAt",
      u."updatedAt",
      u."lastLoginAt",
      u."deletedAt"
    FROM cartlify.users u
    WHERE ${where}
    ORDER BY ${orderOf(q)}
    LIMIT ${q.limit + 1}
  `;
}

export function buildUsersCountQuery(q: UsersListQuery): Prisma.Sql {
  return Prisma.sql`
    SELECT count(*)::int AS total
    FROM cartlify.users u
    WHERE ${Prisma.join(filtersOf(q), ' AND ')}
  `;
}

export function usersListNextCursor(q: UsersListQuery, last: UsersListRow): string {
  const payload = { id: last.id, v: null, s: orderKey(q.sortBy, q.sortOrder) };

  return encodeCursor(payload);
}
