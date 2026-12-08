import { Prisma } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { redisKeys } from '@redis/keys.js';
import { readRunCursor, writeRunCursor } from '@redis/runCursor.js';
import { statementOfRefusal } from '@routes/api/delivery/services/deliveryEvents.service.js';
import { sendWaitingStatements } from '@routes/api/payments/services/helpers/statementsByThemselves.helper.js';

import { NOT_HELD, NO_OPEN_STATEMENT, PICKUP_REFUSAL_DUE } from './helpers/pickupRefusal.helper.js';
import { sendOrderNoticeEmail } from './helpers/sendOrderNoticeEmail.helper.js';

type PickupLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

// at most this many orders of each step a run
const BATCH = 20;

const utcTime = (date: Date) => Prisma.sql`(${date.toISOString()}::timestamptz at time zone 'UTC')`;

// A pickup nobody collects (decision 14 of the check of the logic): the days of the shop
// (pickupKeepDays) after it is ready the buyer is reminded by mail; as many days after the reminder
// the system registers the refusal of the whole order, at that moment, the same way as a parcel that
// goes back (statementOfRefusal): the goods are on the shelf, they come back at once, and all the
// money goes back by itself (statementsByThemselves.helper.ts), nothing kept; the shop is told at
// once with the reminder (the alert pickup_refusal_soon: a pickup handed over and not marked
// collected is marked before its refusal). The reminder is what
// makes the refusal fair: it is marked only once its mail went (a mail that failed is sent by the
// next run; two servers at the same minute may send it twice), and no refusal comes without it. The
// refusal takes every unit of the order back, so the order is cancelled with it and its count is
// gone: no second refusal follows. A run takes a few orders and goes on after the last one of the
// run before (runCursor.ts). A pickup held from its hand-over counts anew once the hold goes: while
// it is held its moment of readiness is the time of the run (restart_held_pickups). The worker of
// the money runs it; `now` is the time of the run. The answer counts the reminders and the refusals
export async function followPickups(
  log: PickupLog,
  now = new Date(),
  { perRun = BATCH }: { perRun?: number } = {},
): Promise<{ reminded: number; refused: number }> {
  const days = shopSettings().pickupKeepDays;
  const before = new Date(now.getTime() - days * 86_400_000);

  const remindAfter = await readRunCursor(redisKeys.pickupRemindCursor);
  const refuseAfter = await readRunCursor(redisKeys.pickupRefuseCursor);

  const due = await tx(async (db) => {
    await setAdminContext(db);
    await db.$queryRaw`select cartlify.restart_held_pickups(${utcTime(now)}) as moved`;
    const remind = await db.$queryRaw<{ id: number }[]>`
      select t.id from cartlify.orders as t
      where t.status = 'shipped'::cartlify."OrderStatus"
        and t."pickupReadyAt" <= ${utcTime(before)} and t."pickupRemindedAt" is null
        and ${NO_OPEN_STATEMENT} and ${NOT_HELD}
      order by t.id <= ${remindAfter}::int, t.id
      limit ${perRun}::int
    `;
    const refuse = await db.$queryRaw<{ id: number }[]>`
      select t.id from cartlify.orders as t
      where ${PICKUP_REFUSAL_DUE} and t."pickupRemindedAt" <= ${utcTime(before)}
      order by t.id <= ${refuseAfter}::int, t.id
      limit ${perRun}::int
    `;
    return { remind: remind.map((row) => row.id), refuse: refuse.map((row) => row.id) };
  });

  let reminded = 0;
  for (const orderId of due.remind) {
    // the mail first: a reminder that did not go is no reminder, the next run sends it
    if (!(await sendOrderNoticeEmail(orderId, 'pickup_reminder', log))) continue;
    const marked = await tx(async (db) => {
      await setAdminContext(db);
      const [row] = await db.$queryRaw<{ marked: boolean }[]>`
        select cartlify.mark_pickup_reminded(${orderId}::int, ${utcTime(now)}) as marked
      `;
      return row?.marked === true;
    });
    if (marked) reminded += 1;
  }
  const lastReminded = due.remind.at(-1);
  if (lastReminded) await writeRunCursor(redisKeys.pickupRemindCursor, lastReminded);

  for (const orderId of due.refuse) {
    await statementOfRefusal(orderId, now, log);
    // the goods are back on the shelf: the money of the statement goes by itself at once
    await sendWaitingStatements(orderId, log);
  }
  const lastRefused = due.refuse.at(-1);
  if (lastRefused) await writeRunCursor(redisKeys.pickupRefuseCursor, lastRefused);

  return { reminded, refused: due.refuse.length };
}
