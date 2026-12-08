import { Prisma } from '@prisma/client';

import { getPgMessage, tx } from '@db/client.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { setUserContext } from '@db/dbContext.service.js';
import { utcTime } from '../../admin/services/helpers/accountingSql.helper.js';
import { NotFoundError } from '@utils/errors.js';

import { readAdminOrder } from './helpers/adminOrder.helper.js';

import type { OrderResponseDto } from 'types/dto/orders.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

// The mails of the buyers that did not arrive (decision 8 of the final check,
// src/services/email/buyerMails.ts): each mail apart, of the orders and of their statements, for
// the admins (the alert buyer_mails_bounced names this list), and the step of an admin who reached
// the buyer of an order another way

type Actor = { actorId: UserId; actorRole: Role };

export type BouncedMailItem = {
  orderId: number;
  returnId: number | null;
  mail: string;
  at: string;
  reason: string | null;
};

// every mail kept on an order or a statement: t.id the case of the alert (order-<id>-<kind>,
// return-<id>-<kind>), t."orderId", t."returnId", t.mail, t.at (utc), t.reason
export const BOUNCED_MAILS = Prisma.sql`(
    select 'order-' || o.id || '-' || (e.value ->> 'mail') as id, o.id as "orderId",
           null::int as "returnId", e.value ->> 'mail' as mail,
           ((e.value ->> 'at')::timestamptz at time zone 'UTC') as at, e.value ->> 'reason' as reason
    from cartlify.orders as o
    cross join lateral jsonb_array_elements(o."bouncedMails") as e
    where o."bouncedMails" <> '[]'::jsonb
    union all
    select 'return-' || r.id || '-' || (e.value ->> 'mail'), r."orderId", r.id, e.value ->> 'mail',
           ((e.value ->> 'at')::timestamptz at time zone 'UTC'), e.value ->> 'reason'
    from cartlify.returns as r
    cross join lateral jsonb_array_elements(r."bouncedMails") as e
    where r."bouncedMails" <> '[]'::jsonb
  )`;

// GET /api/orders/bounced-mails: the oldest first, of an order (with its statements) and since a
// time when asked
export async function listBouncedMails(
  actor: Actor,
  query: { orderId?: number; from?: string; page: number; limit: number },
): Promise<{ items: BouncedMailItem[]; total: number; page: number; limit: number }> {
  const where = Prisma.sql`where true
    ${query.orderId ? Prisma.sql`and t."orderId" = ${query.orderId}` : Prisma.empty}
    ${query.from ? Prisma.sql`and t.at >= ${utcTime(new Date(query.from))}` : Prisma.empty}`;

  return tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    const [counted] = await db.$queryRaw<{ total: bigint }[]>`
      select count(*) as total from ${BOUNCED_MAILS} as t ${where}`;
    const rows = await db.$queryRaw<
      { orderId: number; returnId: number | null; mail: string; at: Date; reason: string | null }[]
    >`
      select t."orderId", t."returnId", t.mail, t.at, t.reason
      from ${BOUNCED_MAILS} as t ${where}
      order by t.at asc, t."orderId" asc, t."returnId" asc nulls first, t.mail asc
      limit ${query.limit} offset ${(query.page - 1) * query.limit}`;

    return {
      items: rows.map((row) => ({ ...row, at: row.at.toISOString() })),
      total: Number(counted?.total ?? 0),
      page: query.page,
      limit: query.limit,
    };
  });
}

// DELETE /api/orders/:orderId/bounced-mails: the admin reached the buyer another way; the order and
// its statements forget the mails that did not arrive, a line of the admin log names them (none when
// there was nothing)
export async function clearBouncedMails(
  actor: Actor & { orderId: number },
): Promise<OrderResponseDto> {
  await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    let gone: unknown[];
    try {
      const [row] = await db.$queryRaw<{ gone: unknown[] }[]>`
        select cartlify.clear_bounced_mails(${actor.orderId}::int) as gone`;
      gone = row?.gone ?? [];
    } catch (err) {
      if (getPgMessage(err) === 'ORDER_NOT_FOUND') throw new NotFoundError('ORDER_NOT_FOUND');
      throw err;
    }
    if (!gone.length) return;
    await writeAdminAuditLog(db, {
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      entityType: 'order',
      entityId: actor.orderId,
      action: 'OTHER',
      event: 'order.mails_reached',
      changes: [{ field: 'bouncedMails', old: gone, new: [] }],
    });
  });

  return readAdminOrder(actor, actor.orderId);
}
