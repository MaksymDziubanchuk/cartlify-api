import { Prisma, type ParcelState } from '@prisma/client';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { getPgMessage, tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { failureCodeOf, failureOf } from '@helpers/failureOf.js';
import { deliveryProvider, type DeliveryEvent } from '@providers/delivery/index.js';
import { ForbiddenError, ServiceUnavailableError, UnauthorizedError } from '@utils/errors.js';

import type { FastifyBaseLogger } from 'fastify';

import { sendOrderMoveMails } from '../../orders/services/helpers/orderMoveMails.helper.js';
import { writeSystemStatementLog } from '@routes/api/returns/services/helpers/systemStatementLog.helper.js';
import { sendReturnByShopEmail } from '../../returns/services/helpers/sendReturnByShopEmail.helper.js';
import {
  asAutomation,
  writeSystemFailure,
  writeSystemLog,
  writeSystemRejection,
} from '@db/systemLog.helper.js';

// What the events of the delivery provider do (decisions 9, 19, 22, 36 of the delivery, 12 and 16
// of the check of the logic, 6 of the final check): a parcel moves forward only (made, sent,
// delivered; back to the shop, back, lost), never back and never after its void, but a parcel an
// admin ended by hand (stateByHand: delivered, back, lost), which the same end of the carrier takes
// over and an event of the carrier later than the step of the admin (stateByHandAt) moves on: a
// delivery to anything further, an end back or lost to another end; a parcel an admin marked sent (the carrier took it and said
// nothing) moves on by the events further on, the moment of its send the admin's; the order follows its live parcels in the database
// (follow_order_parcels, the trigger of the parcels): shipped once the first is gone, delivered when
// every one is over, at the latest delivery of those delivered. A parcel the database does not
// know, a repeat, an event of a voided parcel, change nothing. The creation of a parcel is
// synchronous: its own events (created, failed) repeat what the app knows. Everything runs as the
// system; the mails go after the commit. An order something holds is not moved (the parcel is, it
// is a fact): the admin is told by the alert parcels_ahead_of_order, and the order follows once
// nothing holds it. A parcel that goes back, for whatever reason, opens the statement of the refusal
// itself, with the moment of the event (decision 16 of the delivery, 13 of the check of the logic);
// one back with no event of its way back, or lost, waits for the admin (the alerts
// parcels_coming_back and parcels_lost)

type EventLog = Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;

// how far a state is: an event moves a parcel only to a state further on (a parcel going back
// that the carrier delivers after all is delivered); a parcel that ended (delivered, back, lost)
// stays as it ended
const RANK: Record<ParcelState, number> = {
  created: 0,
  void_pending: 0,
  sent: 1,
  returning: 2,
  delivered: 4,
  returned: 4,
  lost: 4,
  voided: 9,
};

// the states a parcel ends in
const OVER: ParcelState[] = ['delivered', 'returned', 'lost'];

const STATE_OF: Record<
  Exclude<DeliveryEvent['kind'], 'created' | 'failed' | 'problem'>,
  ParcelState
> = {
  collected: 'sent',
  delivered: 'delivered',
  returning: 'returning',
  returned: 'returned',
  lost: 'lost',
};

// the moment of an event as the columns keep it: utc without a zone
// now, in milliseconds as the columns keep the times: a moment of the provider ahead of the clock
// of the database is cut to it, and now() in microseconds would be rounded up when written, a
// fraction of a millisecond in the future the guards of the orders refuse (ORDER_DELIVERED_AT_INVALID)
const NOW_MS = Prisma.sql`date_trunc('milliseconds', now() at time zone 'UTC')`;

const atOf = (event: DeliveryEvent) =>
  Prisma.sql`(${event.at.toISOString()}::timestamptz at time zone 'UTC')`;

type Outcome = {
  orderId: number;
  shipped: boolean;
  delivered: boolean;
  // a delivered order a parcel of which the carrier moved on: shipped again
  undelivered: boolean;
  // the moment the buyer refused the parcel, as the provider tells it
  refusedAt: Date | null;
} | null;

// a problem of a live parcel that has not ended: it keeps its state, the mark (the latest code, the
// moment it was written and the time the carrier gave it) holds it before the admin in the alert
// parcels_problem until the carrier tells that it moves on. The same problem told again (the
// webhook repeats its events) changes nothing
async function markProblem(
  db: Prisma.TransactionClient,
  event: DeliveryEvent,
  parcel: { id: number; orderId: number },
  now: {
    state: ParcelState;
    problemCode: string | null;
    problemEventAt: Date | null;
    problemClearedAt: Date | null;
  },
): Promise<void> {
  if (OVER.includes(now.state)) return;
  const code = (event.code ?? 'unknown').slice(0, 40);
  if (now.problemCode === code) return;
  // a problem the carrier saw before the one marked, told later, is no news (the fourth check);
  // nor one older than the event that ended the last mark (the parcel moved on since)
  if (now.problemEventAt !== null && event.at < now.problemEventAt) return;
  if (now.problemClearedAt !== null && event.at < now.problemClearedAt) return;
  await db.$executeRaw`
    update cartlify.order_shipments
    set "problemAt" = ${NOW_MS}, "problemEventAt" = ${atOf(event)}, "problemCode" = ${code},
      "updatedAt" = (now() at time zone 'UTC')
    where id = ${parcel.id}::int
  `;
  await writeSystemLog(db, {
    entityType: 'order',
    entityId: parcel.orderId,
    action: 'ORDER_SHIPMENT_CHANGE',
    event: 'delivery.parcel_problem',
    changes: [
      { field: 'parcelId', old: null, new: parcel.id },
      { field: 'problemCode', old: null, new: code },
    ],
  });
}

async function applyOne(db: Prisma.TransactionClient, event: DeliveryEvent): Promise<Outcome> {
  if (event.kind === 'created' || event.kind === 'failed') return null;

  const parcel = await db.orderShipment.findUnique({
    where: { providerParcelId: event.parcelId },
    select: { id: true, orderId: true, returnId: true },
  });
  // a parcel of a statement: not the events' to move
  if (!parcel || parcel.returnId !== null) return null;

  // the events of an order go one after another; the status the order had before the event
  const [order] = await db.$queryRaw<{ status: string }[]>`
    select status::text as status from cartlify.orders where id = ${parcel.orderId} for update
  `;

  const now = await db.orderShipment.findUniqueOrThrow({
    where: { id: parcel.id },
    select: {
      state: true,
      deliveredAt: true,
      stateByHand: true,
      stateByHandAt: true,
      revivedAt: true,
      problemEventAt: true,
      problemCode: true,
      problemClearedAt: true,
    },
  });

  // a voided parcel the carrier has after all (the void did not happen, or the box went to the
  // courier anyway), whatever it tells of it, a problem too: it stays voided and moves no order, the
  // mark holds it before the admin in the alert parcels_ahead_of_order (written once)
  if (now.state === 'voided') {
    if (now.revivedAt === null) {
      await db.$executeRaw`
        update cartlify.order_shipments set "revivedAt" = ${NOW_MS} where id = ${parcel.id}::int
      `;
    }
    return null;
  }

  if (event.kind === 'problem') {
    await markProblem(db, event, parcel, now);
    return null;
  }

  const next = STATE_OF[event.kind];

  // the parcel goes on in the state it has (held at the customs, then on its way again): an event
  // of that state later than the problem by the clock of the carrier ends the mark, whenever the
  // provider told either; an older one tells nothing new
  if (next === now.state && now.problemEventAt !== null && event.at > now.problemEventAt) {
    await db.$executeRaw`
      update cartlify.order_shipments
      set "problemAt" = null, "problemEventAt" = null, "problemCode" = null,
        "problemClearedAt" = ${atOf(event)}, "updatedAt" = (now() at time zone 'UTC')
      where id = ${parcel.id}::int
    `;
    return null;
  }

  // a parcel an admin ended by hand (one rule for every end, item 3 after the last round of the
  // logic): the same end of the carrier takes it over (a delivery dates it anew, the mark gone); a
  // different one only when it is later by the clock of the carrier than the step of the admin (an
  // event that waited at the provider tells what the admin knew better since; one with no time of
  // its own is dated when it came, as the provider reads it). A delivery by hand moves on by any later
  // event; an end back or lost only by another end (its way back tells nothing new)
  const byHand = OVER.includes(now.state) && now.stateByHand;
  const later = now.stateByHandAt === null || event.at > now.stateByHandAt;
  if (byHand) {
    if (now.state !== 'delivered' && !OVER.includes(next)) return null;
    if (next !== now.state && !later) return null;
  } else if (RANK[next] <= RANK[now.state]) return null;

  // the moment the carrier took it: the event that tells it, or the first one after it, never of
  // the future (a clock of the provider ahead) and never before the order was paid (a date of the
  // provider that is none: the send is counted in the period of this moment); the moment it was
  // delivered the same way, never before its send (the period of withdrawal counts from it). The
  // time of the change is the database's, as the times of the order it is compared with
  // (parcelCases.helper.ts); the trigger of the parcel keeps the moment of the delivery while it
  // stands delivered, and marks a parcel taken while it waited for its void (revivedAt, db/05)
  await db.$executeRaw`
    update cartlify.order_shipments
    set state = ${next}::cartlify."ParcelState",
      "shippedAt" = coalesce(
        "shippedAt",
        greatest(
          least(${atOf(event)}, ${NOW_MS}),
          (select o."paidAt" from cartlify.orders as o where o.id = order_shipments."orderId")
        )
      ),
      "deliveredAt" = case when ${next}::cartlify."ParcelState" = 'delivered'::cartlify."ParcelState"
        then greatest(
          least(${atOf(event)}, ${NOW_MS}),
          coalesce(
            "shippedAt",
            (select o."paidAt" from cartlify.orders as o where o.id = order_shipments."orderId")
          )
        )
      end,
      "problemAt" = null,
      "problemEventAt" = null,
      "problemCode" = null,
      "problemClearedAt" = case when "problemEventAt" is not null
        then greatest(coalesce("problemClearedAt", ${atOf(event)}), ${atOf(event)})
        else "problemClearedAt" end,
      "stateByHand" = false,
      "updatedAt" = (now() at time zone 'UTC')
    where id = ${parcel.id}::int
  `;

  // a parcel that goes back, for whatever reason (not collected in time, refused at the door, a
  // wrong address), is a refusal (decision 13 of the check of the logic): the statement of the
  // system takes the whole parcel at the moment of the event. The provider tells the last state it
  // saw, so a parcel may be back at the shop with no event of its way back: the same refusal (one
  // that was on its way back has its statement already)
  // (one an admin marked back or lost was on its way back: its statement is there already)
  const refusedAt =
    event.kind === 'returning' ||
    (event.kind === 'returned' &&
      now.state !== 'returning' &&
      !(byHand && now.state !== 'delivered'))
      ? event.at
      : null;

  // the order followed its parcels in the database (follow_order_parcels): the status it has now
  const after = await db.order.findUniqueOrThrow({
    where: { id: parcel.orderId },
    select: { status: true },
  });
  const moved = movedBy(order?.status, after.status);
  await writeSystemLog(db, {
    entityType: 'order',
    entityId: parcel.orderId,
    action: 'ORDER_SHIPMENT_CHANGE',
    event: 'parcel.state_change',
    changes: [
      { field: 'parcelId', old: null, new: parcel.id },
      { field: 'state', old: now.state, new: next },
      ...(byHand ? [{ field: 'stateByHand', old: true, new: false }] : []),
      ...(order?.status !== after.status
        ? [{ field: 'status', old: order?.status ?? null, new: after.status }]
        : []),
    ],
  });
  return { orderId: parcel.orderId, ...moved, refusedAt };
}

// what a move of the order from one status to another tells the buyer: shipped (from paid), delivered,
// or shipped again (a delivered order a parcel of which is on its way again)
export const movedBy = (before: string | undefined, after: string) => ({
  shipped: before === 'paid' && (after === 'shipped' || after === 'delivered'),
  delivered: before !== 'delivered' && after === 'delivered',
  undelivered: before === 'delivered' && after === 'shipped',
});

// Once a statement holds the units of a parcel that did not reach the buyer, the order may be
// delivered by the parcels that did: looked at again in the transaction of a statement of an admin
// (follow_order_parcels; no event of the carrier comes any more), a step of the statement in its
// journal (log_return_order_moved, the caller); the caller mails the buyer after the commit. Nothing
// for an order with no parcel of the provider
export async function settleOrderByParcels(
  db: Prisma.TransactionClient,
  orderId: number,
): Promise<{ shipped: boolean; delivered: boolean } | null> {
  const parcels = await db.orderShipment.count({
    where: { orderId, returnId: null, providerParcelId: { not: null } },
  });
  if (!parcels) return null;
  const [before] = await db.$queryRaw<{ status: string }[]>`
    select status::text as status from cartlify.orders where id = ${orderId} for update
  `;
  const [after] = await db.$queryRaw<{ status: string | null }[]>`
    select cartlify.follow_order_parcels(${orderId}::int)::text as status
  `;
  if (!after?.status) return { shipped: false, delivered: false };
  const { shipped, delivered } = movedBy(before?.status, after.status);
  return { shipped, delivered };
}

// the statement of the system for a parcel that goes back (a refusal): the units of the parcels coming back
// that no statement holds, with the moment of the event (never after the moment of the database),
// in a transaction of its own once the parcel is kept; none when a statement holds them all (the
// buyer withdrew while it was on its way). A failure is logged: the alert parcels_coming_back keeps
// the parcel before the admin. The buyer is mailed that the shop registered a return
export async function statementOfRefusal(orderId: number, at: Date, log: EventLog): Promise<void> {
  let returnId: number | null;
  try {
    returnId = await tx(async (db) => {
      await setAdminContext(db);
      const order = await db.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { userId: true, status: true },
      });
      // a cancelled order takes no statement: the parcel it sent anyway is the alert's
      if (order.status !== 'paid' && order.status !== 'shipped') return null;
      // the answers go to the buyer of the order: their name, or their email when they gave none
      const buyer = await db.user.findUniqueOrThrow({
        where: { id: order.userId },
        select: { name: true, email: true },
      });
      const [made] = await db.$queryRaw<{ id: number }[]>(Prisma.sql`
        select cartlify.create_return(
          ${orderId}::int,
          null::jsonb,
          'system'::cartlify."ReturnSource",
          'withdrawal'::cartlify."ReturnBasis",
          'refused'::cartlify."ReturnReason",
          null::text,
          ${(buyer.name?.trim() || buyer.email).slice(0, 200)}::text,
          ${buyer.email}::text,
          -- the moment of the event, never of the future and never before the parcel going back was
          -- sent (a clock of the carrier behind the one of the shop)
          greatest(
            least(
              (${at.toISOString()}::timestamptz AT TIME ZONE 'UTC'),
              (now() AT TIME ZONE 'UTC')::timestamp(3)
            ),
            (
              select max(sh."shippedAt")
              from cartlify.order_shipments as sh
              where sh."orderId" = ${orderId}::int and sh."returnId" is null
                and sh.state in ('returning'::cartlify."ParcelState", 'returned'::cartlify."ParcelState")
            )
          ),
          null::int,
          ${shopSettings().withdrawalGraceDays}::int,
          ${env.SHOP_TIME_ZONE}::text
        ) as id
      `);
      if (!made) return null;
      // the statement is the work of the system: its line of the system log (the one of the parcel
      // is in the step before)
      await writeSystemStatementLog(db, orderId, made.id);
      return made.id;
    });
  } catch (err) {
    if (getPgMessage(err) === 'RETURN_ITEMS_REQUIRED') return;
    log.error(
      { ...failureOf(err), refusal: getPgMessage(err), orderId },
      'the statement of a refused parcel was not made',
    );
    return;
  }
  if (returnId !== null) await sendReturnByShopEmail(returnId, log);
}

// a request of the webhook: checked by the provider (its secret), its events applied one by one;
// the answer is the json body the provider waits for
// the events of the provider of the delivery: the automation of the delivery, its steps write the
// system log; a request with another secret and a body that is no event are counted there as refused
export function handleDeliveryWebhook(
  request: { headers: Readonly<Record<string, string | string[] | undefined>>; body: unknown },
  log: EventLog,
): Promise<Record<string, unknown>> {
  return asAutomation('delivery.webhook', async () => {
    try {
      return await handleDeliveryRequest(request, log);
    } catch (err) {
      // a refusal of the request is no failure of the work; the provider posts the events again
      if (!(err instanceof UnauthorizedError || err instanceof ForbiddenError)) {
        await writeSystemFailure(
          {
            entityType: 'other',
            entityId: null,
            action: 'OTHER',
            event: 'webhook.failed',
            changes: [],
          },
          failureCodeOf(err),
        ).catch((logErr: unknown) =>
          log.warn(
            { code: failureCodeOf(logErr) },
            'the failure was not written to the system log',
          ),
        );
      }
      throw err;
    }
  });
}

async function handleDeliveryRequest(
  request: { headers: Readonly<Record<string, string | string[] | undefined>>; body: unknown },
  log: EventLog,
): Promise<Record<string, unknown>> {
  const check = deliveryProvider.webhook.check({ headers: request.headers });
  if (check.verdict === 'missing') throw new UnauthorizedError('DELIVERY_WEBHOOK_SECRET_MISSING');
  if (check.verdict === 'unavailable') {
    // a fault of the server: the provider tries again later
    log.warn({ reason: check.reason }, 'delivery webhook cannot be checked');
    throw new ServiceUnavailableError('DELIVERY_WEBHOOK_UNAVAILABLE');
  }
  if (check.verdict === 'invalid') {
    log.warn({ reason: check.reason }, 'delivery webhook with another secret');
    await writeSystemRejection(
      'delivery.webhook',
      'webhook.signature_invalid',
      'DELIVERY_WEBHOOK_SECRET_INVALID',
    );
    throw new ForbiddenError('DELIVERY_WEBHOOK_SECRET_INVALID');
  }

  // a body of the provider that is no event the app knows (a kind it has added, a test of the
  // webhook) is left alone and answered as taken: any other answer and it posts the body again
  const events = deliveryProvider.webhook.readEvents(request.body);
  if (events === null) {
    log.info({}, 'delivery webhook: a body that is no event was left alone');
    await writeSystemRejection('delivery.webhook', 'webhook.event_skipped', 'NO_EVENT');
    return { ...deliveryProvider.webhook.answer };
  }

  await applyDeliveryEvents(events, log);
  return { ...deliveryProvider.webhook.answer };
}

// the events of one request of the provider, one transaction each
export async function applyDeliveryEvents(
  events: readonly DeliveryEvent[],
  log: EventLog,
): Promise<void> {
  for (const event of events) {
    const outcome = await tx(async (db) => {
      await setAdminContext(db);
      return applyOne(db, event);
    });
    if (!outcome) continue;

    // the step is committed; the mails of the moves of the order (shipped, delivered, a delivery
    // on its way again) go now, a failure is only logged
    await sendOrderMoveMails(outcome.orderId, log);
    if (outcome.refusedAt) await statementOfRefusal(outcome.orderId, outcome.refusedAt, log);
  }
}
