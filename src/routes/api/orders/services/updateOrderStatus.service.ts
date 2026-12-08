import { seesShopMoney } from '@db/moneyManager.helper.js';
import { Prisma } from '@prisma/client';
import { tx, isRetryableTxError, getPgMessage } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { takeReturnSteps, writeReturnAuditLog } from '@db/returnLog.helper.js';
import { failureOf } from '@helpers/failureOf.js';
import { holdReasonsOf, type OrderHoldReason } from '@helpers/orderHolds.js';
import { giveMoneyBack } from '@routes/api/returns/services/refundReturn.service.js';
import { nothingToSendNow } from '@routes/api/returns/services/helpers/returnErrors.helper.js';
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
  cardFor,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';
import { sendOrderNoticeEmail } from './helpers/sendOrderNoticeEmail.helper.js';
import {
  sendOrderStatusEmail,
  type OrderStatusMailLogger,
} from './helpers/sendOrderStatusEmail.helper.js';

import type { AuditEvent, WrittenEvent } from '@config/journalEvents.js';
import type { UpdateOrderStatusDto, OrderResponseDto, OrderStatus } from 'types/dto/orders.dto.js';

// the statuses an admin takes a pickup to, each with the statuses it may come from: ready to be
// collected (shipped), collected (delivered), and one step back of each. The database holds the
// same steps (trg_orders_update_columns). An order sent by parcels has no step of its own: it
// follows the state of its parcels (follow_order_parcels, db/05), an admin records its send and
// steps its parcels (recordSend.service.ts, stepParcel.service.ts)
const STEP_STATUSES = ['paid', 'shipped', 'delivered'] as const;
type StepStatus = (typeof STEP_STATUSES)[number];

const ALLOWED_FROM: Record<StepStatus, OrderStatus[]> = {
  paid: ['shipped'],
  shipped: ['paid', 'delivered'],
  delivered: ['shipped'],
};

const isStepStatus = (status: OrderStatus): status is StepStatus =>
  (STEP_STATUSES as readonly string[]).includes(status);

// the event of the line of a step, and whether it came from the route of many
const STEP_EVENTS: Record<string, { one: AuditEvent; bulk: AuditEvent }> = {
  'paid>shipped': { one: 'order.pickup_ready', bulk: 'order.pickup_ready_bulk' },
  'shipped>delivered': { one: 'order.pickup_collected', bulk: 'order.pickup_collected_bulk' },
  'shipped>paid': { one: 'order.pickup_ready_back', bulk: 'order.pickup_ready_back_bulk' },
  'delivered>shipped': {
    one: 'order.pickup_collected_back',
    bulk: 'order.pickup_collected_back_bulk',
  },
};

// an admin moves a pickup one step: ready to be collected, collected (at the moment given, now when
// none), and one step back of each. A pickup something would hold were it waiting (a dispute, a
// refund by hand root has not decided on, a warning or a review of the provider) is not made ready
// nor handed over: the guard of orders refuses it and the admin is told the reasons. A step back
// to paid puts the goods on the shelf again: the open statements that waited for them take them
// in with the step and their money goes back after the commit. Every step goes to the admin log in
// the name of the admin; the buyer is mailed after the commit unless the account is deleted. The
// step goes only from the status the page saw (`from`): an order in another status now is 409
// ORDER_STATUS_CHANGED with the status it is in, before any other refusal of the step, so a page
// out of date (another admin moved the order, a second request of the same step, a double click)
// changes nothing and mails nobody. An order sent by parcels is 409 ORDER_STATUS_FOLLOWS_PARCELS
export async function updateOrderStatus(
  { actorId, actorRole, orderId, status, from, deliveredAt, bulk }: UpdateOrderStatusDto,
  log: OrderStatusMailLogger,
): Promise<OrderResponseDto> {
  // enforce admin/root only
  if (actorRole !== 'ADMIN' && actorRole !== 'ROOT') throw new ForbiddenError('FORBIDDEN_ROLE');

  // a cancel is a statement of return (POST /api/returns), no step of the status
  if (!isStepStatus(status)) throw new BadRequestError('STATUS_INVALID');

  // the moment the buyer collected it comes with the step to delivered only; the database checks it
  if (deliveredAt !== undefined && status !== 'delivered') {
    throw new BadRequestError('DELIVERED_AT_NOT_ALLOWED');
  }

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
          select: { status: true, delivery: { select: { method: true } } },
        });
        if (!current) throw new NotFoundError('ORDER_NOT_FOUND', { orderId: orderIdRaw });

        // an order sent by parcels follows them: its send and its parcels are stepped
        if (current.delivery?.method !== 'pickup') {
          throw new ConflictError('ORDER_STATUS_FOLLOWS_PARCELS', { orderId: orderIdRaw });
        }

        // the step goes only from the status the page of the admin saw, before any other refusal of
        // the step: a page out of date (another admin moved the order meanwhile, a page loaded
        // before the order was collected) changes nothing and is told the status now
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
          // the moment the admin gave for the hand-over
          ...(deliveredAt !== undefined
            ? [{ field: 'deliveredAt', old: null, new: new Date(deliveredAt).toISOString() }]
            : []),
        ];

        // the goods are on the shelf again: what the open statements wait for comes back at once
        const back =
          status === 'paid' ? await goodsBackOnShelf(db, actorId, actorRole, orderIdRaw) : [];

        await writeAdminAuditLog(db, {
          actorId,
          actorRole,
          entityType: 'order',
          entityId: orderIdRaw,
          action: 'ORDER_STATUS_CHANGE',
          event: STEP_EVENTS[`${current.status}>${status}`]![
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
    // name of the admin; a refund that cannot start is logged, the rows wait for the admin. After an
    // admin without the right of the money the money waits for root or an admin with the right (as
    // in createReturn)
    const moneyGoes =
      back.length > 0 && (await seesShopMoney({ actorId: Number(actorId), actorRole }));
    for (const returnId of moneyGoes ? back : []) {
      try {
        await giveMoneyBack({ returnId, actor: { id: actorId, role: actorRole }, log });
      } catch (err) {
        // a transfer that cannot go now waits for its time, a failure is an error
        const fields = { ...failureOf(err), returnId };
        if (!nothingToSendNow(err)) log.error(fields, 'return refund was not started');
        else if (log.info) log.info(fields, 'return refund was not started');
        else log.warn(fields, 'return refund was not started');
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

    // something would hold the pickup were it waiting (the guard of orders, db/05): the admin is
    // told why
    if (getPgMessage(err) === 'ORDER_ON_HOLD') {
      throw new ConflictError('ORDER_ON_HOLD', {
        orderId: orderIdRaw,
        holds: await pickupHoldsOf(actorId, actorRole, orderIdRaw),
      });
    }

    // the moment of the hand-over the admin gave is before the payment or of the future (db/05)
    if (getPgMessage(err) === 'ORDER_DELIVERED_AT_INVALID') {
      throw new BadRequestError('ORDER_DELIVERED_AT_INVALID', { orderId: orderIdRaw });
    }

    // a refusal of the pickup is open (the guard of orders, db/05)
    if (getPgMessage(err) === 'ORDER_HAS_OPEN_REFUSAL') {
      throw new ConflictError('ORDER_HAS_OPEN_REFUSAL', { orderId: orderIdRaw });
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

// the reasons that hold the pickup, each once, read after the guard refused the step: a pickup
// waiting has them in its list; one ready at the shop holds nothing in its list, the reasons are the
// ones that would hold it were it waiting, the ones the guard asked (order_pickup_holds, db/05)
async function pickupHoldsOf(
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
  const card = await tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: actorRole });

    const order = await readOrderResponse(db, orderId);
    if (!order) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_STATUS_UPDATE' });

    return mapOrderRowToResponse(order, await orderContextOf(db, [order], 'admin'), 'admin');
  });
  return cardFor({ actorId, actorRole }, card);
}
