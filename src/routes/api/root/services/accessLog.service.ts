import { Prisma } from '@prisma/client';

import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { decodeCursor, encodeCursor } from '@helpers/codeCursor.js';
import { BadRequestError } from '@utils/errors.js';

import type { GetAccessLogQueryDto, GetAccessLogResponseDto } from 'types/dto/root.dto.js';
import type { UserId } from 'types/ids.js';

// The access log for root (GET /api/root/access-log): who of the admins and root saw the data of
// which person, and where. A person is found in the cards of them and in every list whose pages
// showed them (personIds); the newest lines first, a page after another by the id

type Row = {
  id: number;
  day: Date;
  createdAt: Date;
  kind: 'card' | 'list';
  actorId: number;
  actorRole: string;
  actorName: string | null;
  actorEmail: string;
  personId: number | null;
  personName: string | null;
  personEmail: string | null;
  items: { place: string; id: number | null; at: string }[];
  place: string | null;
  filter: Record<string, unknown> | null;
  search: string | null;
  personIds: number[];
};

const DEFAULT_LIMIT = 20;

export async function getAccessLog(args: {
  actorId: UserId;
  query: GetAccessLogQueryDto;
}): Promise<GetAccessLogResponseDto> {
  const { query } = args;
  const limit = query.limit ?? DEFAULT_LIMIT;
  const before = query.cursor ? decodeCursor(query.cursor).id : undefined;
  if (query.from && query.to && query.from > query.to) {
    throw new BadRequestError('INVALID_STATS_PERIOD');
  }

  const where: Prisma.Sql[] = [Prisma.sql`true`];
  if (query.personId !== undefined) {
    where.push(
      Prisma.sql`(l."personId" = ${query.personId} OR ${query.personId}::int = ANY (l."personIds"))`,
    );
  }
  if (query.actorId !== undefined) where.push(Prisma.sql`l."actorId" = ${query.actorId}`);
  if (query.kind !== undefined)
    where.push(Prisma.sql`l.kind = ${query.kind}::cartlify."AccessKind"`);
  if (query.from !== undefined) where.push(Prisma.sql`l.day >= ${query.from}::date`);
  if (query.to !== undefined) where.push(Prisma.sql`l.day <= ${query.to}::date`);
  if (before !== undefined) where.push(Prisma.sql`l.id < ${before}`);

  const rows = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: 'ROOT' });
    return db.$queryRaw<Row[]>(Prisma.sql`
      select l.id, l.day, l."createdAt", l.kind::text as kind, l."actorId", l."actorRole"::text as "actorRole",
        a.name as "actorName", a.email as "actorEmail",
        l."personId", p.name as "personName", p.email as "personEmail",
        l.items, l.place, l.filter, l.search, l."personIds"
      from cartlify.person_access_log as l
      join cartlify.users as a on a.id = l."actorId"
      left join cartlify.users as p on p.id = l."personId"
      where ${Prisma.join(where, ' and ')}
      order by l.id desc
      limit ${limit + 1}
    `);
  });

  const page = rows.slice(0, limit);
  const last = page.at(-1);

  return {
    items: page.map((row) => ({
      id: row.id,
      day: row.day.toISOString().slice(0, 10),
      createdAt: row.createdAt.toISOString(),
      kind: row.kind,
      actor: {
        id: row.actorId as UserId,
        name: row.actorName,
        email: row.actorEmail,
        role: row.actorRole,
      },
      person:
        row.personId === null
          ? null
          : { id: row.personId as UserId, name: row.personName, email: row.personEmail },
      items: row.items,
      place: row.place,
      filter: row.filter,
      search: row.search,
      personIds: row.personIds,
    })),
    limit,
    nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id, v: null }) : null,
  };
}
