import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { failureOf } from '@helpers/failureOf.js';
import { redisKeys } from '@redis/keys.js';
import { readRunCursor, writeRunCursor } from '@redis/runCursor.js';

import { sendOrderNoticeEmail } from './sendOrderNoticeEmail.helper.js';
import { sendOrderStatusEmail, type OrderStatusMailLogger } from './sendOrderStatusEmail.helper.js';

// The mails of the moves of an order by its parcels (decision 6 of the final check of the logic):
// whatever moved it - a step of a parcel, an event of the carrier, a send recorded, a hold that went,
// a statement that settled what the parcels waited for - the database writes the mail the buyer is
// owed with the move (orders.statusMails, follow_order_parcels in db/05): shipped, delivered, or a
// notice to ignore the last mail when a delivered order is on its way again. Money the buyer gave
// back outside the app that stands an order by its parcels again owes no mail (the goods are with
// the buyer: follow_money_received takes the mails off in its transaction). The services send them
// right after their commit; the worker of the money sends what is left (a move no service of a
// request made). Each mail is taken off the list before it goes, so two senders never send it twice;
// a mail that fails is only logged, as the mail of any step

type MoveMail = 'shipped' | 'delivered' | 'delivery_corrected';

// takes the mails the order is owed off it, in one statement: the ones taken are this sender's
async function takeMoveMails(orderId: number): Promise<MoveMail[]> {
  return tx(async (db) => {
    await setAdminContext(db);
    const rows = await db.$queryRaw<{ mails: MoveMail[] }[]>`
      with owed as (
        select id, "statusMails" as mails from cartlify.orders
        where id = ${orderId}::int and "statusMails" <> '[]'::jsonb
        for update
      )
      update cartlify.orders as o
      set "statusMails" = '[]'::jsonb
      from owed
      where o.id = owed.id
      returning owed.mails
    `;
    return rows[0]?.mails ?? [];
  });
}

// the mails the moves of the order owe its buyer, sent now after the commit of the step that moved it
export async function sendOrderMoveMails(
  orderId: number,
  log: OrderStatusMailLogger,
): Promise<number> {
  let mails: MoveMail[];
  try {
    mails = await takeMoveMails(orderId);
  } catch (err) {
    // the worker sends them later
    log.warn({ ...failureOf(err), orderId }, 'the mails of the moves of an order were not taken');
    return 0;
  }
  for (const mail of mails) {
    if (mail === 'delivery_corrected') await sendOrderNoticeEmail(orderId, mail, log);
    else await sendOrderStatusEmail(orderId, mail, log);
  }
  return mails.length;
}

// at most this many orders a run
const BATCH = 50;

// the worker of the money: the mails of the moves no service of a request sent (a move of a hold
// that went in an event of the provider, a statement settled by the system); the count of the mails.
// A run goes on after the order the run before ended with (runCursor.ts): an order whose mails cannot
// be taken keeps no other from its turn
export async function sendOwedMoveMails(log: OrderStatusMailLogger): Promise<number> {
  const after = await readRunCursor(redisKeys.moveMailsCursor);
  const ids = await tx(async (db) => {
    await setAdminContext(db);
    const rows = await db.$queryRaw<{ id: number }[]>`
      select id from cartlify.orders
      where "statusMails" <> '[]'::jsonb
        and status in ('paid', 'shipped', 'delivered')
      order by id <= ${after}::int, id
      limit ${BATCH}::int
    `;
    return rows.map((row) => row.id);
  });
  const last = ids.at(-1);
  if (last !== undefined) await writeRunCursor(redisKeys.moveMailsCursor, last);
  let sent = 0;
  for (const orderId of ids) sent += await sendOrderMoveMails(orderId, log);
  return sent;
}

// the same for the order of a statement: a step of the statement settled what the parcels waited for
export async function sendReturnMoveMails(
  returnId: number,
  log: OrderStatusMailLogger,
): Promise<number> {
  const orderId = await tx(async (db) => {
    await setAdminContext(db);
    const row = await db.orderReturn.findUnique({
      where: { id: returnId },
      select: { orderId: true },
    });
    return row?.orderId ?? null;
  });
  return orderId === null ? 0 : sendOrderMoveMails(orderId, log);
}

// the same for the order of a payment: an event of the provider about it (a refund, a dispute, a
// warning, a review) took a hold away or settled a statement
export async function sendPaymentMoveMails(
  paymentId: string,
  log: OrderStatusMailLogger,
): Promise<number> {
  const orderId = await tx(async (db) => {
    await setAdminContext(db);
    const row = await db.order.findFirst({ where: { paymentId }, select: { id: true } });
    return row?.id ?? null;
  });
  return orderId === null ? 0 : sendOrderMoveMails(orderId, log);
}
