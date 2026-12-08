import { Prisma } from '@prisma/client';

import { SYSTEM_EVENTS } from '@config/journalEvents.js';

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
} from './helpers/journal.helper.js';

import type {
  AdminSystemLogItemDto,
  AdminSystemLogQueryDto,
  GetAdminSystemLogResponseDto,
} from 'types/dto/admin.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// the system log for admin and root (GET /api/admin/system-log): what the automation of the app did
// by itself (the webhooks of the providers, the workers, the tasks), why, what failed and what was
// refused from outside (counted an hour on one line). No line names a person or an address. An admin
// reads the sum of a refund made by hand empty (money of the shop) and no line about the account of
// root (a mail to root that did not go would tell when root came in: decision 2 of the fourth check)

export type SystemLogArgs = JournalArgs & {
  filterValues: Record<string, unknown>;
  entityType?: string | undefined;
  entityId?: number | undefined;
  outcome?: string | undefined;
};

type SystemRow = {
  id: number;
  createdAt: Date;
  source: string;
  entityType: string;
  entityId: number | null;
  action: string;
  event: string;
  meta: Record<string, unknown>[] | null;
  outcome: string;
  errorCode: string | null;
  count: number;
};

const col = (column: string) => Prisma.raw(`l."${column}"`);

const SYSTEM_SORTS = {
  id: { sql: Prisma.sql`l.id`, kind: 'number' },
  createdAt: { sql: col('createdAt'), kind: 'date' },
  source: { sql: col('source'), kind: 'text' },
  entityType: { sql: Prisma.sql`l."entityType"::text`, kind: 'text' },
  entityId: { sql: col('entityId'), kind: 'number' },
  action: { sql: Prisma.sql`l.action::text`, kind: 'text' },
  event: { sql: col('event'), kind: 'text' },
  outcome: { sql: Prisma.sql`l.outcome::text`, kind: 'text' },
  errorCode: { sql: col('errorCode'), kind: 'text' },
  count: { sql: col('count'), kind: 'number' },
} as const;

type SystemItem = Partial<AdminSystemLogItemDto> & Record<string, unknown>;

const text = (key: keyof SystemItem) => [
  {
    header: String(key),
    kind: 'text' as const,
    value: (row: SystemItem) => row[key] as string | null,
  },
];
const number = (key: keyof SystemItem) => [
  {
    header: String(key),
    kind: 'number' as const,
    value: (row: SystemItem) => row[key] as number | null,
  },
];

const SYSTEM_DEF: JournalDef<SystemRow, SystemItem> = {
  fileName: 'system-log',
  from: Prisma.sql`cartlify.system_log AS l`,
  select: Prisma.sql`
    l.id, l."createdAt", l.source, l."entityType"::text AS "entityType", l."entityId",
    l.action::text AS action, l.event, l.meta, l.outcome::text AS outcome, l."errorCode", l.count`,
  createdAt: col('createdAt'),
  event: col('event'),
  columns: [
    'id',
    'createdAt',
    'source',
    'entityType',
    'entityId',
    'action',
    'event',
    'meta',
    'outcome',
    'errorCode',
    'count',
  ],
  sorts: SYSTEM_SORTS,
  events: SYSTEM_EVENTS,
  reason: 'ADMIN_SYSTEM_LOG_UNEXPECTED',
  // the sum of a refund made by hand in the dashboard of the provider
  moneyFields: () => ['amount'],
  itemOf: (row) =>
    ({
      id: row.id,
      createdAt: row.createdAt.toISOString(),
      source: row.source,
      entityType: row.entityType,
      entityId: row.entityId,
      action: row.action,
      event: row.event,
      meta: row.meta,
      outcome: row.outcome,
      errorCode: row.errorCode,
      count: row.count,
    }) as SystemItem,
  csv: {
    id: number('id'),
    createdAt: text('createdAt'),
    source: text('source'),
    entityType: text('entityType'),
    entityId: number('entityId'),
    action: text('action'),
    event: text('event'),
    meta: [
      {
        header: 'meta',
        kind: 'text',
        value: (row) => (row.meta == null ? null : JSON.stringify(row.meta)),
      },
    ],
    outcome: text('outcome'),
    errorCode: text('errorCode'),
    count: number('count'),
  },
};

// the filters of the other columns, each by the name of its parameter
export const SYSTEM_FILTERS: Record<string, ColumnFilter> = {
  source: { kind: 'text', sql: Prisma.sql`l.source` },
  errorCode: { kind: 'text', sql: Prisma.sql`l."errorCode"` },
};

export function systemLogArgsOf(
  query: AdminSystemLogQueryDto,
  actor: { id: UserId; role: Role },
): SystemLogArgs {
  return {
    ...journalArgsOf(SYSTEM_DEF, query as JournalQuery, actor),
    entityType: query.entityType,
    entityId: query.entityId,
    outcome: query.outcome,
    filterValues: filterValuesOf(SYSTEM_FILTERS, query as Record<string, unknown>),
  };
}

function filtersOf(args: SystemLogArgs): Prisma.Sql[] {
  const parts: Prisma.Sql[] = [];
  if (args.entityType !== undefined) {
    parts.push(Prisma.sql`l."entityType" = ${args.entityType}::cartlify."AuditEntityType"`);
  }
  if (args.entityId !== undefined) parts.push(Prisma.sql`l."entityId" = ${args.entityId}`);
  if (args.outcome !== undefined) {
    parts.push(Prisma.sql`l.outcome = ${args.outcome}::cartlify."SystemOutcome"`);
  }
  parts.push(...columnFiltersSql(SYSTEM_DEF, SYSTEM_FILTERS, args.filterValues, args.actorRole));
  if (args.actorRole !== 'ROOT') {
    parts.push(Prisma.sql`NOT (l."entityType" = 'user'::cartlify."AuditEntityType" AND EXISTS (
      SELECT 1 FROM cartlify.users AS r WHERE r.id = l."entityId" AND r.role = 'ROOT'::cartlify."Role"
    ))`);
  }
  return parts;
}

export const listSystemLog = (args: SystemLogArgs) =>
  listJournal(SYSTEM_DEF, args, filtersOf(args)) as Promise<GetAdminSystemLogResponseDto>;

export const systemLogCsv = (args: SystemLogArgs) => journalCsv(SYSTEM_DEF, args, filtersOf(args));
