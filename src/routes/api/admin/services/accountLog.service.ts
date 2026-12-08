import { Prisma } from '@prisma/client';

import { ACCOUNT_EVENTS } from '@config/journalEvents.js';
import { hiddenAccount, hiddenText } from '@helpers/rootHidden.js';

import {
  type ColumnFilter,
  columnFiltersSql,
  filterValuesOf,
  type JournalArgs,
  journalArgsOf,
  journalCsv,
  type JournalDef,
  type JournalQuery,
  listJournal,
  rootNotPickedSql,
} from './helpers/journal.helper.js';

import type {
  AdminAccountLogItemDto,
  AdminAccountLogQueryDto,
  GetAdminAccountLogResponseDto,
} from 'types/dto/admin.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// the account log for admin and root (GET /api/admin/account-log): what happened to the access of an
// account (a login and how, a failed one, a logout, the sessions, the password, the second step),
// from which address and browser; the failed logins of an hour on unknown emails are one line
// without an account. A person reads their own lines in their export; this is the journal of the
// shop. An admin sees the same lines as root with the same filters, but none of root (when root
// logs in is not told, decision 2 of the fourth check); what an admin may not see of root is hidden
// in a line all the same, should one reach it

export type AccountLogArgs = JournalArgs & {
  // the values of the filters of the other columns, by their names
  filterValues: Record<string, unknown>;
  userId?: number | undefined;
  roles?: Role[] | undefined;
  // a part of the email of the login, whatever the case
  email?: string | undefined;
};

type LoginRow = {
  id: number;
  createdAt: Date;
  userId: number | null;
  email: string | null;
  role: Role | null;
  ipAddress: string | null;
  userAgent: string | null;
  event: string;
  count: number;
  meta: Record<string, unknown>[] | null;
  userName: string | null;
  userRoleNow: Role | null;
  userDeleted: boolean | null;
};

const col = (column: string) => Prisma.raw(`l."${column}"`);

const ACCOUNT_SORTS = {
  id: { sql: Prisma.sql`l.id`, kind: 'number' },
  createdAt: { sql: col('createdAt'), kind: 'date' },
  userId: { sql: col('userId'), kind: 'number' },
  email: { sql: col('email'), kind: 'text' },
  role: { sql: Prisma.sql`l.role::text`, kind: 'text' },
  ipAddress: { sql: col('ipAddress'), kind: 'text' },
  userAgent: { sql: col('userAgent'), kind: 'text' },
  event: { sql: col('event'), kind: 'text' },
  count: { sql: col('count'), kind: 'number' },
} as const;

type LoginItem = Partial<AdminAccountLogItemDto> & Record<string, unknown>;

const ACCOUNT_DEF: JournalDef<LoginRow, LoginItem> = {
  fileName: 'account-log',
  // a line whose account is root's: an admin does not see its address and browser
  rootLine: Prisma.sql`(l.role = 'ROOT'::cartlify."Role" OR u.role = 'ROOT'::cartlify."Role")`,
  from: Prisma.sql`cartlify.account_log AS l LEFT JOIN cartlify.users AS u ON u.id = l."userId"`,
  select: Prisma.sql`
    l.id, l."createdAt", l."userId", l.email, l.role::text AS role, l."ipAddress", l."userAgent",
    l.event, l.count, l.meta, u.name AS "userName", u.role AS "userRoleNow",
    CASE WHEN u.id IS NULL THEN NULL ELSE (u."deletedAt" IS NOT NULL) END AS "userDeleted"`,
  createdAt: col('createdAt'),
  event: col('event'),
  columns: [
    'id',
    'createdAt',
    'userId',
    'user',
    'email',
    'role',
    'ipAddress',
    'userAgent',
    'event',
    'count',
    'meta',
  ],
  sorts: ACCOUNT_SORTS,
  events: ACCOUNT_EVENTS,
  reason: 'ADMIN_ACCOUNT_LOG_UNEXPECTED',
  itemOf: (row, viewer) => {
    // root, whoever it is now: an admin sees the role and nothing else
    const hide = viewer !== 'ROOT' && (row.role === 'ROOT' || row.userRoleNow === 'ROOT');
    // the count of the failed logins on unknown emails names no account
    const account = row.userId === null || row.userRoleNow === null ? null : row.userRoleNow;

    return {
      id: row.id,
      createdAt: hide ? null : row.createdAt.toISOString(),
      userId: row.userId === null ? null : (row.userId as UserId),
      user:
        account === null
          ? null
          : hide
            ? {
                ...hiddenAccount(row.userId!, row.userName, row.email ?? ''),
                deleted: row.userDeleted === true,
              }
            : {
                id: row.userId as UserId,
                name: row.userName,
                // the email of a deleted account is the one it was given when it was deleted
                email: row.email,
                role: account,
                deleted: row.userDeleted === true,
              },
      email: hide ? hiddenText(row.email) : row.email,
      role: row.role,
      ipAddress: hide ? hiddenText(row.ipAddress) : row.ipAddress,
      userAgent: hide ? hiddenText(row.userAgent) : row.userAgent,
      event: row.event,
      count: row.count,
      // the changes of a line of root (a browser forgotten, a session) are root's
      meta: hide && row.meta !== null ? [] : row.meta,
    } as LoginItem;
  },
  csv: {
    id: [{ header: 'id', kind: 'number', value: (row) => row.id as number }],
    createdAt: [
      { header: 'createdAt', kind: 'text', value: (row) => row.createdAt as string | null },
    ],
    userId: [{ header: 'userId', kind: 'number', value: (row) => row.userId as number | null }],
    user: [
      {
        header: 'userName',
        kind: 'text',
        value: (row) => (row.user as { name: string | null } | null)?.name ?? null,
      },
      {
        header: 'userDeleted',
        kind: 'text',
        value: (row) => {
          const user = row.user as { deleted: boolean } | null;
          return user ? String(user.deleted) : null;
        },
      },
    ],
    email: [{ header: 'email', kind: 'text', value: (row) => row.email as string | null }],
    role: [{ header: 'role', kind: 'text', value: (row) => row.role as string | null }],
    ipAddress: [
      { header: 'ipAddress', kind: 'text', value: (row) => row.ipAddress as string | null },
    ],
    userAgent: [
      { header: 'userAgent', kind: 'text', value: (row) => row.userAgent as string | null },
    ],
    event: [{ header: 'event', kind: 'text', value: (row) => row.event as string }],
    count: [{ header: 'count', kind: 'number', value: (row) => row.count as number }],
    meta: [
      {
        header: 'meta',
        kind: 'text',
        value: (row) => (row.meta === null ? null : JSON.stringify(row.meta)),
      },
    ],
  },
};

export function accountLogArgsOf(
  query: AdminAccountLogQueryDto,
  actor: { id: UserId; role: Role },
): AccountLogArgs {
  return {
    ...journalArgsOf(ACCOUNT_DEF, query as JournalQuery, actor),
    userId: query.userId,
    roles: query.roles ? ([...new Set(query.roles.split(','))] as Role[]) : undefined,
    email: query.email?.trim() || undefined,
    filterValues: filterValuesOf(ACCOUNT_FILTERS, query as Record<string, unknown>),
  };
}

// the text of a pattern is looked for as the text it is
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

// the filters of the other columns, each by the name of its parameter
export const ACCOUNT_FILTERS: Record<string, ColumnFilter> = {
  ip: { kind: 'text', sql: Prisma.sql`l."ipAddress"`, rootHidden: true },
  userAgent: { kind: 'contains', sql: Prisma.sql`l."userAgent"`, rootHidden: true },
};

function filtersOf(args: AccountLogArgs): Prisma.Sql[] {
  const parts: Prisma.Sql[] = [];
  if (args.userId !== undefined) parts.push(Prisma.sql`l."userId" = ${args.userId}`);
  if (args.roles) parts.push(Prisma.sql`l.role = ANY(${args.roles}::cartlify."Role"[])`);
  if (args.email !== undefined) parts.push(Prisma.sql`l.email ILIKE ${likePattern(args.email)}`);

  parts.push(...columnFiltersSql(ACCOUNT_DEF, ACCOUNT_FILTERS, args.filterValues, args.actorRole));
  // a filter of a person picks none of the lines of root for an admin (journal.helper.ts)
  parts.push(...rootNotPickedSql(args.actorRole, args.email !== undefined, ACCOUNT_DEF.rootLine!));
  // the lines of root are no lines for an admin at all (decision 2 of the fourth check): a line
  // without its time would still stand between the lines with theirs (a wrong code, a logout told
  // when root came in). A line of no account (login.failed_unknown: no role, no person) is no line
  // of root: NULL is not root
  if (args.actorRole !== 'ROOT') {
    parts.push(Prisma.sql`NOT COALESCE(${ACCOUNT_DEF.rootLine!}, false)`);
  }
  return parts;
}

export const listAccountLog = (args: AccountLogArgs) =>
  listJournal(ACCOUNT_DEF, args, filtersOf(args)) as Promise<GetAdminAccountLogResponseDto>;

export const accountLogCsv = (args: AccountLogArgs) =>
  journalCsv(ACCOUNT_DEF, args, filtersOf(args));
