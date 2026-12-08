import { Prisma } from '@prisma/client';

import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { getPgMessage, isRetryableTxError, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { holdReasonsOf } from '@helpers/orderHolds.js';
import {
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
  ResourceBusyError,
  isAppError,
} from '@utils/errors.js';

import {
  buildShipmentData,
  cardFor,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';
import { boxDataOf, itemsLeftToSendOf } from './helpers/parcelItems.helper.js';
import { sendOrderMoveMails } from './helpers/orderMoveMails.helper.js';
import type { OrderStatusMailLogger } from './helpers/sendOrderStatusEmail.helper.js';
import {
  assertParcelsLaidOut,
  parcelsToSend,
  recordSentParcels,
} from './helpers/statusParcels.helper.js';

import type { OrderResponseDto, RecordSendDto } from 'types/dto/orders.dto.js';

// An admin records the send by hand of a paid manual order (decision 6 of the final check of the
// logic): its parcels (who carries each, the number, the link, each only if known; the boxes and
// what is in them, one box of every unit for the one parcel given without them) and what the shop
// pays the carrier for each, a line of the money journal in the same transaction (none while it is
// not known). The order follows its parcels to shipped in the database (follow_order_parcels): the
// send is the step. A shipped manual order whose units no live parcel holds yet (made manual after
// the carrier took a parcel of it: item 3 of the last round of the logic) sends them the same way,
// and is delivered only with them. A pickup has no send, the parcels of a carrier are made by the
// app (SHIPMENT_NOT_ALLOWED); an order with nothing left to send (sent already, a second request of
// the same send, not paid) is ORDER_STATUS_NOT_ALLOWED with its status; an order something holds (a
// dispute, a refund by hand root has not decided on, a warning or a review of the provider) is not
// sent (ORDER_ON_HOLD, with the reasons; the database refuses it too). The send goes to the admin
// log in the name of the admin; the buyer is mailed after the commit unless the account is deleted
export async function recordSend(
  { actorId, actorRole, orderId, shipments }: RecordSendDto,
  log: OrderStatusMailLogger,
): Promise<OrderResponseDto> {
  const sends =
    shipments !== undefined
      ? shipments.map((one) => ({
          data: buildShipmentData(one),
          boxes: one.boxes?.map(boxDataOf) ?? null,
        }))
      : null;
  const id = Number(orderId);

  try {
    await tx(
      async (db) => {
        await setUserContext(db, { userId: actorId, role: actorRole });
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        // the sends of an order go one after another: a second request waits for the first and
        // finds nothing left to send (an order an admin may not change, not paid, is not locked: it
        // is read as it is)
        await db.$queryRaw`select id from cartlify.orders where id = ${id}::int for update`;
        const order = await db.order.findUnique({
          where: { id },
          select: { status: true, holds: true, delivery: { select: { method: true } } },
        });
        if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId: id });

        if (order.status !== 'paid' && order.status !== 'shipped') {
          throw new ConflictError('ORDER_STATUS_NOT_ALLOWED', { status: order.status });
        }
        if (order.delivery?.method !== 'manual') throw new BadRequestError('SHIPMENT_NOT_ALLOWED');
        // what travels and no live parcel holds yet: the units less those statements brought back
        // before, laid out in the parcels given
        const items = await itemsLeftToSendOf(db, id);
        if (!items.length) {
          throw new ConflictError('ORDER_STATUS_NOT_ALLOWED', { status: order.status });
        }
        const holds = holdReasonsOf(order.holds);
        if (holds.length) throw new ConflictError('ORDER_ON_HOLD', { orderId: id, holds });

        const parcels = parcelsToSend(sends, items);
        assertParcelsLaidOut(parcels, items);

        const changes = await recordSentParcels(db, id, parcels);

        // the order followed its parcels (follow_order_parcels, the trigger of the parcels)
        const now = await db.order.findUniqueOrThrow({ where: { id }, select: { status: true } });
        if (now.status !== 'shipped') {
          throw new InternalError({ reason: 'ORDER_NOT_SHIPPED_BY_SEND', status: now.status });
        }

        await writeAdminAuditLog(db, {
          actorId,
          actorRole,
          entityType: 'order',
          entityId: id,
          // the rest of a shipped order moves no status
          action: order.status === 'paid' ? 'ORDER_STATUS_CHANGE' : 'ORDER_SHIPMENT_CHANGE',
          event: 'order.ship',
          changes: [
            ...(order.status === 'paid' ? [{ field: 'status', old: 'paid', new: 'shipped' }] : []),
            ...changes,
          ],
        });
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

    // a parcel of the delivery provider the carrier took holds units the send names (an order of a
    // carrier made manual while that parcel waited for its void, taken after all)
    if (getPgMessage(err) === 'SHIPMENT_BOX_ITEMS_EXCEED') {
      throw new ConflictError('PARCELS_EXIST', { orderId: id });
    }

    if (isRetryableTxError(err)) throw new ResourceBusyError();

    throw new InternalError({ reason: 'ORDER_SEND_UNEXPECTED' }, err);
  }

  // the answer is read after the send, in a transaction of its own
  const card = await tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: actorRole });
    const row = await readOrderResponse(db, id);
    if (!row) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_SEND' });
    return mapOrderRowToResponse(row, await orderContextOf(db, [row], 'admin'), 'admin');
  });

  // the send is committed; the mail of the move of the order goes now, a failure is only logged
  await sendOrderMoveMails(id, log);

  return cardFor({ actorId, actorRole }, card);
}
