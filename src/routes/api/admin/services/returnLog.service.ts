import { Prisma } from '@prisma/client';

import { RETURN_LOG_EVENTS } from '@config/journalEvents.js';
import { returnCodeOf } from '@helpers/returns.js';
import { HIDDEN_ID, hiddenAccount, hiddenText } from '@helpers/rootHidden.js';

import {
  type ColumnFilter,
  columnFiltersSql,
  filterValuesOf,
  groupJournal,
  groupJournalCsv,
  type GroupsArgs,
  groupsArgsOf,
  type GroupsDef,
  type GroupsQuery,
  type JournalArgs,
  journalArgsOf,
  journalCsv,
  type JournalDef,
  type JournalQuery,
  listJournal,
  rootNotPickedSql,
  timeGroupKeys,
} from './helpers/journal.helper.js';

import type {
  AdminReturnLogItemDto,
  AdminReturnLogQueryDto,
  GetAdminReturnLogResponseDto,
} from 'types/dto/admin.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// the journal of the statements for admin and root (GET /api/admin/return-log): a line for every
// step of a statement of return, whoever took it, with the statement, its code and its order, the
// step and what it was, who took it (none for the system), and the address and the browser of a
// buyer. The journal engine gives it its sorts, its period, its events and columns
// (journal.helper.ts); the lines group by their keys (GET /api/admin/return-log/groups). The
// policies let every admin read it (return_log_select). An admin sees the same lines as root with
// the same filters, and not who root is

export type ReturnLogArgs = JournalArgs & {
  // the values of the filters, by the names of RETURN_FILTERS
  filterValues: Record<string, unknown>;
};

type ReturnRow = {
  id: number;
  createdAt: Date;
  actorId: number | null;
  actorRole: Role | null;
  actorName: string | null;
  actorEmail: string | null;
  actorRoleNow: Role | null;
  actorDeleted: boolean | null;
  returnId: number;
  orderId: number;
  basis: string;
  number: number;
  event: string;
  ip: string | null;
  userAgent: string | null;
  meta: unknown;
};

const l = (column: string) => Prisma.raw(`l."${column}"`);
const ORDER_ID = Prisma.sql`r."orderId"`;

// a line root wrote, or whose account is root's now: what an admin does not see of it
const ROOT_ACTOR = Prisma.sql`(l."actorRole" = 'ROOT'::cartlify."Role" OR a.role = 'ROOT'::cartlify."Role")`;

const RETURN_SORTS = {
  id: { sql: Prisma.sql`l.id`, kind: 'number' },
  createdAt: { sql: l('createdAt'), kind: 'date' },
  actorId: { sql: l('actorId'), kind: 'number' },
  actorRole: { sql: Prisma.sql`l."actorRole"::text`, kind: 'text' },
  returnId: { sql: l('returnId'), kind: 'number' },
  orderId: { sql: ORDER_ID, kind: 'number' },
  event: { sql: l('event'), kind: 'text' },
  ip: { sql: l('ip'), kind: 'text' },
  userAgent: { sql: l('userAgent'), kind: 'text' },
} as const;

type ReturnItem = Partial<AdminReturnLogItemDto> & Record<string, unknown>;

const text = (key: keyof AdminReturnLogItemDto) => [
  { header: key, kind: 'text' as const, value: (row: ReturnItem) => row[key] as string | null },
];
const number = (key: keyof AdminReturnLogItemDto) => [
  { header: key, kind: 'number' as const, value: (row: ReturnItem) => row[key] as number | null },
];

const RETURN_DEF: JournalDef<ReturnRow, ReturnItem> = {
  fileName: 'return-log',
  from: Prisma.sql`cartlify.return_log AS l
    JOIN cartlify.returns AS r ON r.id = l."returnId"
    LEFT JOIN cartlify.users AS a ON a.id = l."actorId"`,
  select: Prisma.sql`
    l.id, l."createdAt", l."actorId", l."actorRole", a.name AS "actorName",
    a.email AS "actorEmail", a.role AS "actorRoleNow", (a."deletedAt" IS NOT NULL) AS "actorDeleted",
    l."returnId", r."orderId", r.basis::text AS basis, r.number, l.event, l.ip, l."userAgent",
    l.meta`,
  createdAt: l('createdAt'),
  event: l('event'),
  columns: [
    'id',
    'createdAt',
    'actorId',
    'actor',
    'actorRole',
    'returnId',
    'code',
    'orderId',
    'event',
    'ip',
    'userAgent',
    'changes',
  ],
  sorts: RETURN_SORTS,
  events: RETURN_LOG_EVENTS,
  reason: 'ADMIN_RETURN_LOG_UNEXPECTED',
  rootLine: ROOT_ACTOR,
  itemOf: (row, viewer) => {
    // root, whoever it is now: an admin sees the role of it and nothing else
    const isRoot = row.actorRole === 'ROOT' || row.actorRoleNow === 'ROOT';
    const hideActor = viewer !== 'ROOT' && isRoot;

    // a deleted account keeps its lines, not its address; the system has no account
    const email = row.actorDeleted ? null : row.actorEmail;

    return {
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      actorId: row.actorId === null ? null : hideActor ? HIDDEN_ID : (row.actorId as UserId),
      actor:
        row.actorId === null || row.actorRoleNow === null
          ? null
          : hideActor
            ? hiddenAccount(row.actorName, email)
            : {
                id: row.actorId as UserId,
                name: row.actorName,
                email,
                role: row.actorRoleNow,
              },
      actorRole: row.actorRole,
      returnId: row.returnId,
      code: returnCodeOf(row.basis, row.orderId, row.number),
      orderId: row.orderId,
      event: row.event,
      ip: hideActor ? hiddenText(row.ip) : row.ip,
      userAgent: hideActor ? hiddenText(row.userAgent) : row.userAgent,
      changes: row.meta as never[],
    };
  },
  csv: {
    id: number('id'),
    createdAt: text('createdAt'),
    actorId: number('actorId'),
    actor: [
      { header: 'actorName', kind: 'text', value: (row) => row.actor?.name ?? null },
      { header: 'actorEmail', kind: 'text', value: (row) => row.actor?.email ?? null },
    ],
    actorRole: text('actorRole'),
    returnId: number('returnId'),
    code: text('code'),
    orderId: number('orderId'),
    event: text('event'),
    ip: text('ip'),
    userAgent: text('userAgent'),
    changes: [{ header: 'changes', kind: 'text', value: (row) => JSON.stringify(row.changes) }],
  },
};

// the filters of the columns, each by the name of its parameter
export const RETURN_FILTERS: Record<string, ColumnFilter> = {
  returnId: { kind: 'id', sql: l('returnId') },
  orderId: { kind: 'id', sql: ORDER_ID },
  actorId: { kind: 'id', sql: l('actorId') },
  actorRole: { kind: 'enum', sql: l('actorRole'), type: 'Role' },
  ip: { kind: 'text', sql: l('ip'), rootHidden: true },
  userAgent: { kind: 'contains', sql: l('userAgent'), rootHidden: true },
};

export function returnLogArgsOf(
  query: AdminReturnLogQueryDto,
  actor: { id: UserId; role: Role },
): ReturnLogArgs {
  return {
    ...journalArgsOf(RETURN_DEF, query as JournalQuery, actor),
    filterValues: filterValuesOf(RETURN_FILTERS, query as Record<string, unknown>),
  };
}

// the keys the lines group by; root is one group of the hidden id for an admin
export const RETURN_GROUPS: GroupsDef = {
  fileName: 'return-log-groups',
  reason: 'RETURN_LOG_GROUPS_FAILED',
  keys: {
    event: { sql: () => l('event'), kind: 'text' },
    actorRole: { sql: () => Prisma.sql`l."actorRole"::text`, kind: 'text' },
    actorId: {
      sql: (viewer) =>
        viewer === 'ROOT'
          ? l('actorId')
          : Prisma.sql`CASE WHEN ${ROOT_ACTOR} THEN ${HIDDEN_ID} ELSE l."actorId" END`,
      kind: 'number',
    },
    returnId: { sql: () => l('returnId'), kind: 'number' },
    orderId: { sql: () => ORDER_ID, kind: 'number' },
    ...timeGroupKeys(l('createdAt')),
  },
  sums: {},
};

// a filter of a person picks none of the lines of root for an admin (journal.helper.ts)
const filtersOf = (args: ReturnLogArgs): Prisma.Sql[] => [
  ...columnFiltersSql(RETURN_DEF, RETURN_FILTERS, args.filterValues, args.actorRole),
  ...rootNotPickedSql(
    args.actorRole,
    args.filterValues.actorId !== undefined || args.filterValues.actorRole !== undefined,
    ROOT_ACTOR,
  ),
];

export const listReturnLog = (args: ReturnLogArgs) =>
  listJournal(RETURN_DEF, args, filtersOf(args)) as Promise<GetAdminReturnLogResponseDto>;

export const returnLogCsv = (args: ReturnLogArgs) => journalCsv(RETURN_DEF, args, filtersOf(args));

export const returnGroupsArgsOf = (query: GroupsQuery) => groupsArgsOf(RETURN_GROUPS, query);

export const listReturnGroups = (args: ReturnLogArgs, groups: GroupsArgs) =>
  groupJournal(RETURN_DEF, RETURN_GROUPS, args, groups, filtersOf(args));

export const returnGroupsCsv = (args: ReturnLogArgs, groups: GroupsArgs) =>
  groupJournalCsv(RETURN_DEF, RETURN_GROUPS, args, groups, filtersOf(args));
