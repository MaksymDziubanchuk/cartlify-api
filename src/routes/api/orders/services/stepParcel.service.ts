import { Prisma } from '@prisma/client';

import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { getPgMessage, isRetryableTxError, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { holdReasonsOf } from '@helpers/orderHolds.js';
import { movedBy } from '@routes/api/delivery/services/deliveryEvents.service.js';
import {
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
  ResourceBusyError,
  isAppError,
} from '@utils/errors.js';

import {
  cardFor,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';
import { sendOrderMoveMails } from './helpers/orderMoveMails.helper.js';
import type { OrderStatusMailLogger } from './helpers/sendOrderStatusEmail.helper.js';

import type { OrderResponseDto, StepParcelDto } from 'types/dto/orders.dto.js';

// An admin steps a parcel to the buyer (decision 6 of the final check of the logic): a parcel of
// the delivery provider only made to sent, when the carrier took it and says nothing of it (A2 of
// the final check), at the moment of the database, never while something holds the order from its
// sending (ORDER_ON_HOLD with the reasons, item 1 of the last round of the logic; the database
// refuses it too, the event of the carrier is a fact and goes); a parcel of the delivery provider
// on its way back the carrier says nothing more of to back at the shop or lost (item 5), marked as
// the admin's (stateByHand) for a later end the carrier tells to write over, any admin (no sum is
// written), and such an end back to the way back (a mark by mistake, item 3 after the last round of
// the logic) while no statement made since the parcel went has a result on its units (the database
// refuses it: PARCEL_STATEMENT_SETTLED); sent to delivered (a send by hand, or a parcel of
// the delivery provider the carrier says nothing more of), at the moment the carrier delivered it
// (now when none is given; never of the future nor before the send: PARCEL_DELIVERED_AT_INVALID),
// marked as the admin's (stateByHand); and such a delivery back to sent (one the carrier told is
// a fact: PARCEL_STATE_INVALID, as a parcel in any other state). A later event of the carrier moves
// the parcel on over the step of the admin (deliveryEvents.service.ts). The order follows its
// parcels in the database (follow_order_parcels): shipped once the first is gone, delivered once all
// are, at the latest delivery, and shipped again when one is on its way again. The step
// goes only from the state the page saw (`from`): a parcel in another state now is 409
// PARCEL_STATE_CHANGED with the state it is in, before any other refusal of the step, so a page
// out of date (another admin stepped it, a double click, an event of the carrier) changes nothing
// and mails nobody. The step goes to the admin log in the name of the admin; the buyer is mailed
// after the commit when the order moved: shipped, delivered, or told to ignore that mail
export async function stepParcel(
  { actorId, actorRole, orderId, shipmentId, from, state, deliveredAt }: StepParcelDto,
  log: OrderStatusMailLogger,
): Promise<OrderResponseDto> {
  if (from === state) throw new BadRequestError('PARCEL_STEP_INVALID');
  if (deliveredAt !== undefined && state !== 'delivered') {
    throw new BadRequestError('DELIVERED_AT_NOT_ALLOWED');
  }
  const id = Number(orderId);

  let moved: ReturnType<typeof movedBy>;
  try {
    moved = await tx(
      async (db) => {
        await setUserContext(db, { userId: actorId, role: actorRole });
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        // the steps of an order and the events of its carrier go one after another (an order an
        // admin may not change, a cancelled one, is not locked: it is read as it is)
        await db.$queryRaw`select id from cartlify.orders where id = ${id}::int for update`;
        const order = await db.order.findUnique({
          where: { id },
          select: { status: true, holds: true },
        });
        if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId: id });

        const parcel = await db.orderShipment.findFirst({
          where: { id: shipmentId, orderId: id, returnId: null, direction: 'to_buyer' },
          select: { state: true, stateByHand: true, providerParcelId: true },
        });
        if (!parcel) throw new NotFoundError('SHIPMENT_NOT_FOUND', { orderId: id, shipmentId });

        if (parcel.state !== from) {
          throw new ConflictError('PARCEL_STATE_CHANGED', { shipmentId, state: parcel.state });
        }
        // to delivered from sent only (a parcel the carrier has not taken, going back, back, lost,
        // voided is the carrier's); to sent a parcel of the delivery provider only made (the carrier
        // took it), and a delivery an admin marked; to back or lost a parcel on its way back; to
        // its way back an end back or lost an admin marked
        const sending = state === 'sent' && parcel.state === 'created';
        const ending = state === 'returned' || state === 'lost';
        const steps =
          state === 'delivered'
            ? parcel.state === 'sent'
            : ending
              ? parcel.state === 'returning'
              : state === 'returning'
                ? (parcel.state === 'returned' || parcel.state === 'lost') && parcel.stateByHand
                : (sending && parcel.providerParcelId !== null) ||
                  (parcel.state === 'delivered' && parcel.stateByHand);
        if (!steps) {
          throw new ConflictError('PARCEL_STATE_INVALID', { shipmentId, state: parcel.state });
        }
        const holds = sending ? holdReasonsOf(order.holds) : [];
        if (holds.length) throw new ConflictError('ORDER_ON_HOLD', { orderId: id, holds });

        const given = deliveredAt !== undefined ? new Date(deliveredAt) : null;
        if (sending) {
          // sent at the moment of the database, in milliseconds as the column keeps it
          await db.$executeRaw`
            update cartlify.order_shipments
            set state = 'sent'::cartlify."ParcelState",
              "shippedAt" = date_trunc('milliseconds', now() at time zone 'UTC')
            where id = ${shipmentId}::int
          `;
        } else {
          await db.orderShipment.update({
            where: { id: shipmentId },
            data:
              state === 'delivered'
                ? { state: 'delivered', stateByHand: true, deliveredAt: given }
                : ending
                  ? { state, stateByHand: true }
                  : state === 'returning'
                    ? { state: 'returning', stateByHand: false }
                    : { state: 'sent', stateByHand: false },
          });
        }

        // the order followed its parcels (follow_order_parcels, the trigger of the parcels)
        const after = await db.order.findUniqueOrThrow({
          where: { id },
          select: { status: true },
        });

        await writeAdminAuditLog(db, {
          actorId,
          actorRole,
          entityType: 'order',
          entityId: id,
          action: 'ORDER_SHIPMENT_CHANGE',
          event:
            state === 'delivered'
              ? 'order.parcel_deliver'
              : state === 'returned'
                ? 'order.parcel_return'
                : state === 'lost'
                  ? 'order.parcel_lose'
                  : state === 'returning'
                    ? 'order.parcel_end_undo'
                    : sending
                      ? 'order.parcel_send'
                      : 'order.parcel_deliver_back',
          changes: [
            { field: 'parcelId', old: null, new: shipmentId },
            { field: 'state', old: from, new: state },
            ...(given ? [{ field: 'deliveredAt', old: null, new: given.toISOString() }] : []),
            ...(after.status !== order.status
              ? [{ field: 'status', old: order.status, new: after.status }]
              : []),
          ],
        });

        return movedBy(order.status, after.status);
      },
      {
        maxRetries: 3,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 1500,
        timeout: 10_000,
      },
    );
  } catch (err) {
    if (isAppError(err)) throw err;

    // the moment the admin gave is of the future or before the send (db/05)
    if (getPgMessage(err) === 'PARCEL_DELIVERED_AT_INVALID') {
      throw new BadRequestError('PARCEL_DELIVERED_AT_INVALID', { shipmentId });
    }

    // a statement has a result on the units of the parcel: its end stays (db/05)
    if (getPgMessage(err) === 'PARCEL_STATEMENT_SETTLED') {
      throw new ConflictError('PARCEL_STATEMENT_SETTLED', { shipmentId });
    }

    if (isRetryableTxError(err)) throw new ResourceBusyError();

    throw new InternalError({ reason: 'PARCEL_STEP_UNEXPECTED' }, err);
  }

  // the answer is read after the step, in a transaction of its own
  const card = await tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: actorRole });
    const row = await readOrderResponse(db, id);
    if (!row) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_PARCEL_STEP' });
    return mapOrderRowToResponse(row, await orderContextOf(db, [row], 'admin'), 'admin');
  });

  // the step is committed; the mails of the moves of the order go now, a failure is only logged
  if (moved.shipped || moved.delivered || moved.undelivered) await sendOrderMoveMails(id, log);

  return cardFor({ actorId, actorRole }, card);
}
