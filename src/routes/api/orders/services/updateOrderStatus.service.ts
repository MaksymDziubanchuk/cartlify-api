import { Prisma } from '@prisma/client';
import { tx, isRetryableTxError, getPgMessage } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { takeReturnSteps, writeReturnAuditLog } from '@db/returnLog.helper.js';
import { failureOf } from '@helpers/failureOf.js';
import { holdReasonsOf, type OrderHoldReason } from '@helpers/orderHolds.js';
import { giveMoneyBack } from '@routes/api/returns/services/refundReturn.service.js';
import {
  ConflictError,
  ForbiddenError,
  BadRequestError,
  InternalError,
  NotFoundError,
  ResourceBusyError,
  isAppError,
} from '@utils/errors.js';
import {
  buildShipmentData,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';
import { boxDataOf, itemsToSendOf } from './helpers/parcelItems.helper.js';
import { parcelHoldingBackDelivery } from './helpers/parcelCases.helper.js';
import { sendOrderNoticeEmail } from './helpers/sendOrderNoticeEmail.helper.js';
import {
  sendOrderStatusEmail,
  type OrderStatusMailLogger,
} from './helpers/sendOrderStatusEmail.helper.js';
import {
  STEP_PARCEL_SELECT,
  assertParcelsHoldAll,
  assertParcelsLaidOut,
  assertStepBack,
  moveCarrierParcels,
  parcelsToSend,
  recordSentParcels,
  takeBackParcels,
} from './helpers/statusParcels.helper.js';

import type { AuditEvent, WrittenEvent } from '@config/journalEvents.js';
import type { UpdateOrderStatusDto, OrderResponseDto, OrderStatus } from 'types/dto/orders.dto.js';

// the statuses an admin takes an order to, each with the statuses it may come from: the steps go on
// (paid, shipped, delivered) and one step back (delivered to shipped, shipped to paid). The database
// holds the same steps (trg_orders_update_columns)
const STEP_STATUSES = ['paid', 'shipped', 'delivered'] as const;
type StepStatus = (typeof STEP_STATUSES)[number];

const ALLOWED_FROM: Record<StepStatus, OrderStatus[]> = {
  paid: ['shipped'],
  shipped: ['paid', 'delivered'],
  delivered: ['shipped'],
};

const isStepStatus = (status: OrderStatus): status is StepStatus =>
  (STEP_STATUSES as readonly string[]).includes(status);

// the event of the line of a step: what the step is for the method of the order (a manual order goes
// to a carrier and is delivered, a pickup is ready and collected), and whether it came from the
// route of many
type StepEvents = Record<string, { one: AuditEvent; bulk: AuditEvent }>;
const STEP_EVENTS: Record<'manual' | 'pickup', StepEvents> = {
  manual: {
    'paid>shipped': { one: 'order.ship', bulk: 'order.ship_bulk' },
    'shipped>delivered': { one: 'order.deliver', bulk: 'order.deliver_bulk' },
    'shipped>paid': { one: 'order.ship_back', bulk: 'order.ship_back_bulk' },
    'delivered>shipped': { one: 'order.deliver_back', bulk: 'order.deliver_back_bulk' },
  },
  pickup: {
    'paid>shipped': { one: 'order.pickup_ready', bulk: 'order.pickup_ready_bulk' },
    'shipped>delivered': { one: 'order.pickup_collected', bulk: 'order.pickup_collected_bulk' },
    'shipped>paid': { one: 'order.pickup_ready_back', bulk: 'order.pickup_ready_back_bulk' },
    'delivered>shipped': {
      one: 'order.pickup_collected_back',
      bulk: 'order.pickup_collected_back_bulk',
    },
  },
};

// an admin moves an order one step. Shipping a manual order records its parcels (who carries each,
// the number, the link, each only if known; the boxes and what is in them, one box of every unit for
// the one parcel given without them) and what the shop pays the carrier for each, a line of the money
// journal in the same transaction (none while it is not known); an order of a carrier of the delivery
// provider is sent by hand with the parcels made for it before, which then count as taken
// (PARCELS_REQUIRED without them); a pickup is shipped when it is ready to be collected and has no
// send. An order something holds (orders.holds: a dispute, a refund by
// hand root has not decided on, a warning or a review of the provider) is not sent: the guard of
// orders refuses it and the admin is told the reasons. A step back of a manual order takes the send
// back, and the admin says whether the cost of it stays owed (the carrier was used) or was a
// mistake (the journal corrects it to nothing); the goods the open statements wait for are on the
// shelf again, so they are taken in with the step and their money goes back after the commit.
// Every step goes to the admin log in the name of the
// admin with what it did; the buyer is mailed after the commit unless the account is deleted. The
// step goes only from the status the page saw (`from`): an order in another status now is 409
// ORDER_STATUS_CHANGED with the status it is in, before any other refusal of the step, so a page
// out of date (another admin moved the order, a second request of the same step, a double click)
// changes nothing and mails nobody
export async function updateOrderStatus(
  {
    actorId,
    actorRole,
    orderId,
    status,
    from,
    shipments,
    keepShippingCost,
    deliveredAt,
    bulk,
  }: UpdateOrderStatusDto,
  log: OrderStatusMailLogger,
): Promise<OrderResponseDto> {
  // enforce admin/root only
  if (actorRole !== 'ADMIN' && actorRole !== 'ROOT') throw new ForbiddenError('FORBIDDEN_ROLE');

  // a cancel is a statement of return (POST /api/returns), no step of the status
  if (!isStepStatus(status)) throw new BadRequestError('STATUS_INVALID');

  // what a request may carry: a send with the step to shipped, the choice with the step back to paid
  if (shipments !== undefined && status !== 'shipped')
    throw new BadRequestError('SHIPMENT_NOT_ALLOWED');
  if (keepShippingCost !== undefined && status !== 'paid') {
    throw new BadRequestError('KEEP_SHIPPING_COST_NOT_ALLOWED');
  }
  // the moment the carrier delivered comes with the step to delivered only; the database checks it
  if (deliveredAt !== undefined && status !== 'delivered') {
    throw new BadRequestError('DELIVERED_AT_NOT_ALLOWED');
  }
  const sends =
    shipments !== undefined
      ? shipments.map((one) => ({
          data: buildShipmentData(one),
          boxes: one.boxes?.map(boxDataOf) ?? null,
        }))
      : null;

  const orderIdRaw = Number(orderId);

  try {
    const { back } = await tx(
      async (db) => {
        // set rls session context
        await setUserContext(db, { userId: actorId, role: actorRole });

        // bound lock wait
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        // an admin sees every order: a missing one is not found, an order whose status does not
        // allow the step is a conflict with the reason, never "not found"
        const current = await db.order.findUnique({
          where: { id: orderIdRaw },
          select: {
            status: true,
            delivery: { select: { method: true } },
            // the parcels on their way, and the parcels of the provider made and not taken yet
            shipments: {
              where: {
                returnId: null,
                rolledBackAt: null,
                state: { notIn: ['void_pending', 'voided'] },
              },
              orderBy: { id: 'asc' },
              select: STEP_PARCEL_SELECT,
            },
          },
        });
        if (!current) throw new NotFoundError('ORDER_NOT_FOUND', { orderId: orderIdRaw });

        // the step goes only from the status the page of the admin saw, before any other refusal of
        // the step: a page out of date (another admin moved the order meanwhile, a page loaded
        // before the order was delivered) changes nothing and is told the status now
        if (current.status !== from) {
          throw new ConflictError('ORDER_STATUS_CHANGED', {
            orderId: orderIdRaw,
            status: current.status,
          });
        }

        if (!ALLOWED_FROM[status].includes(current.status)) {
          throw new ConflictError('ORDER_STATUS_TRANSITION_INVALID', {
            status: current.status,
            requested: status,
          });
        }

        // a pickup has no carrier to record; the parcels of a carrier of the provider are made by
        // the app (POST /api/orders/{orderId}/parcels), never written here
        const pickup = current.delivery?.method === 'pickup';
        const carrierOrder = current.delivery?.method === 'carrier';
        if (sends && (pickup || carrierOrder)) throw new BadRequestError('SHIPMENT_NOT_ALLOWED');

        // a step back of an order that has parcels on their way: the cost of them stays owed or not,
        // the admin says which
        // The parcels of a carrier of the provider are not taken back: their labels live at the
        // carrier, so a step back only says the carrier has not taken them yet (made again), and
        // their cost stays; a parcel the carrier moved further on (delivered, going back, back,
        // lost) keeps the order sent (PARCEL_STATE_INVALID)
        const onTheirWay = carrierOrder
          ? []
          : current.shipments.filter((one) => one.state !== 'created');
        if (status === 'paid') {
          assertStepBack(current.shipments, {
            pickup,
            carrierOrder,
            onTheirWay,
            keepShippingCost,
          });
        }

        // what travels: the units less those statements brought back before; the live parcels of
        // a carrier must hold them all to be sent by hand, the ones only made and the ones the
        // carrier took already (its events came for some of them, or for all while something held
        // the order: the events move an order only when they come)
        const items =
          status === 'shipped' && current.status === 'paid' && !pickup
            ? await itemsToSendOf(db, orderIdRaw)
            : [];
        if (status === 'shipped' && current.status === 'paid' && carrierOrder) {
          await assertParcelsHoldAll(db, orderIdRaw, current.shipments);
        }

        // delivered by hand only as an event of the carrier delivers it: a parcel going back, back
        // at the shop or lost with a unit no statement holds keeps the order sent, the admin tells
        // what became of it first (the alerts parcels_coming_back and parcels_lost)
        if (status === 'delivered' && carrierOrder) {
          const back = await parcelHoldingBackDelivery(db, orderIdRaw);
          if (back) {
            throw new ConflictError('PARCEL_STATE_INVALID', {
              shipmentId: back.id,
              state: back.state,
            });
          }
        }

        const parcels = parcelsToSend(sends, items);
        if (status === 'shipped' && current.status === 'paid' && !pickup && !carrierOrder) {
          assertParcelsLaidOut(parcels, items);
        }

        // the step only from the status the page saw, the one it was read in: of two requests that
        // both read it so (two admins at once), the update of the second waits for the row and
        // finds the status the first one gave it, so it changes nothing; rls holds the same rule
        const moved = await db.order.updateMany({
          where: { id: orderIdRaw, status: from },
          data: {
            status,
            ...(deliveredAt !== undefined ? { deliveredAt: new Date(deliveredAt) } : {}),
          },
        });
        if (moved.count !== 1) {
          // the status the other request committed: a statement of its own sees it
          const now = await db.order.findUnique({
            where: { id: orderIdRaw },
            select: { status: true },
          });
          throw new ConflictError('ORDER_STATUS_CHANGED', {
            orderId: orderIdRaw,
            status: now?.status ?? null,
          });
        }

        const changes: { field: string; old: unknown; new: unknown }[] = [
          { field: 'status', old: current.status, new: status },
          // the moment the admin gave for the delivery, the one of the carrier
          ...(deliveredAt !== undefined
            ? [{ field: 'deliveredAt', old: null, new: new Date(deliveredAt).toISOString() }]
            : []),
        ];

        if (status === 'shipped' && current.status === 'paid' && !pickup && !carrierOrder) {
          changes.push(...(await recordSentParcels(db, orderIdRaw, parcels)));
        }

        if (carrierOrder) {
          changes.push(
            ...(await moveCarrierParcels(
              db,
              current.shipments,
              current.status,
              status,
              deliveredAt !== undefined ? new Date(deliveredAt) : undefined,
            )),
          );
        }

        if (status === 'paid' && onTheirWay.length) {
          changes.push(...(await takeBackParcels(db, onTheirWay, keepShippingCost)));
        }

        // the goods are on the shelf again: what the open statements wait for comes back at once
        const back =
          status === 'paid' ? await goodsBackOnShelf(db, actorId, actorRole, orderIdRaw) : [];

        await writeAdminAuditLog(db, {
          actorId,
          actorRole,
          entityType: 'order',
          entityId: orderIdRaw,
          action: 'ORDER_STATUS_CHANGE',
          event: STEP_EVENTS[pickup ? 'pickup' : 'manual'][`${current.status}>${status}`]![
            bulk ? 'bulk' : 'one'
          ] as WrittenEvent<AuditEvent>,
          changes,
        });

        return { back };
      },
      {
        // keep default isolation and retry only transient lock/conflict errors
        maxRetries: 3,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 1500,
        timeout: 10_000,
      },
    );

    // the statements whose goods came back with the step back: their money goes back now, in the
    // name of the admin; a refund that cannot start is logged, the rows wait for the admin
    for (const returnId of back) {
      try {
        await giveMoneyBack({ returnId, actor: { id: actorId, role: actorRole }, log });
      } catch (err) {
        log.error({ ...failureOf(err), returnId }, 'return refund was not started');
      }
    }

    // the answer is read after the step, in a transaction of its own
    const result = await readOrder(actorId, actorRole, orderIdRaw);

    // the status is committed; the mail never undoes it, a failure is only logged
    if (status === 'shipped' && from === 'paid')
      await sendOrderStatusEmail(orderIdRaw, 'shipped', log);
    else if (status === 'delivered') await sendOrderStatusEmail(orderIdRaw, 'delivered', log);
    else if (status === 'paid') {
      // a step back that put every unit on the shelf cancelled the order: its statements tell the
      // buyer, the order is no paid one whose details changed
      if (result.status === 'paid') await sendOrderNoticeEmail(orderIdRaw, 'details_changed', log);
    } else await sendOrderNoticeEmail(orderIdRaw, 'delivery_corrected', log);

    return result;
  } catch (err) {
    if (isAppError(err)) throw err;

    // something holds the order from its sending, or a pickup ready from its hand-over (the guard
    // of orders, db/05): the admin is told why
    if (getPgMessage(err) === 'ORDER_ON_HOLD') {
      throw new ConflictError('ORDER_ON_HOLD', {
        orderId: orderIdRaw,
        holds: await holdReasonsOfOrder(actorId, actorRole, orderIdRaw),
      });
    }

    // a parcel of the delivery provider the carrier took holds units the send by hand names (an
    // order of a carrier made manual while that parcel waited for its void, taken after all)
    if (getPgMessage(err) === 'SHIPMENT_BOX_ITEMS_EXCEED') {
      throw new ConflictError('PARCELS_EXIST', { orderId: orderIdRaw });
    }

    // a parcel the buyer refused is on its way back (the guard of orders, db/05)
    if (getPgMessage(err) === 'ORDER_HAS_OPEN_REFUSAL') {
      throw new ConflictError('ORDER_HAS_OPEN_REFUSAL', { orderId: orderIdRaw });
    }

    // the moment of the delivery the admin gave is before the send or of the future (db/05)
    if (getPgMessage(err) === 'ORDER_DELIVERED_AT_INVALID') {
      throw new BadRequestError('ORDER_DELIVERED_AT_INVALID', { orderId: orderIdRaw });
    }

    if (isRetryableTxError(err)) {
      throw new ResourceBusyError();
    }

    throw new InternalError({ reason: 'ORDERS_UPDATE_STATUS_UNEXPECTED' }, err);
  }
}

// the step back put the goods on the shelf: the open statements of the order that waited for them
// take them in at once (return_goods_back_on_step_back, db/05), each with a line of the admin log
// that names its steps; the ids of those statements
async function goodsBackOnShelf(
  db: Prisma.TransactionClient,
  actorId: UpdateOrderStatusDto['actorId'],
  actorRole: UpdateOrderStatusDto['actorRole'],
  orderId: number,
): Promise<number[]> {
  const [row] = await db.$queryRaw<{ ids: number[] }[]>`
    select cartlify.return_goods_back_on_step_back(${orderId}::int) as ids
  `;
  const ids = row?.ids ?? [];
  if (!ids.length) return ids;

  const steps = await takeReturnSteps(db);
  for (const returnId of ids) {
    await writeReturnAuditLog(db, {
      actorId,
      actorRole,
      orderId,
      returnId,
      event: 'return.receive',
      steps: steps.filter((step) => step.returnId === returnId),
    });
  }
  return ids;
}

// the reasons that hold the order, each once, read after the guard refused the step
async function holdReasonsOfOrder(
  actorId: UpdateOrderStatusDto['actorId'],
  actorRole: UpdateOrderStatusDto['actorRole'],
  orderId: number,
) {
  return tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: actorRole });

    const order = await db.order.findUnique({
      where: { id: orderId },
      select: { holds: true, status: true },
    });

    // a pickup ready at the shop holds nothing in its list: the reasons that would hold it were it
    // waiting, the ones the guard asked (order_pickup_holds, db/05)
    if (order?.status === 'shipped') {
      const [row] = await db.$queryRaw<{ reasons: OrderHoldReason[] }[]>`
        select cartlify.order_pickup_holds(${orderId}::int) as reasons
      `;
      return row?.reasons ?? [];
    }

    return holdReasonsOf(order?.holds);
  });
}

// the order as the admin sees it: with its sends and weight
async function readOrder(
  actorId: UpdateOrderStatusDto['actorId'],
  actorRole: UpdateOrderStatusDto['actorRole'],
  orderId: number,
): Promise<OrderResponseDto> {
  return tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: actorRole });

    const order = await readOrderResponse(db, orderId);
    if (!order) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_STATUS_UPDATE' });

    return mapOrderRowToResponse(order, await orderContextOf(db, [order], 'admin'), 'admin');
  });
}
