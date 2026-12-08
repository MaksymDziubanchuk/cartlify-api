import type { FastifyBaseLogger } from 'fastify';

import { getPgMessage, tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { ConflictError, NotFoundError } from '@utils/errors.js';

import { closePaymentPage } from './cancelOrderPayment.service.js';
import {
  cancelOrderReservationExpiry,
  deleteOrderPaymentPageLink,
} from './helpers/orderTimeoutQueue.helper.js';

import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

type ReserveCancelArgs = {
  actorId: UserId;
  actorRole: Role;
  orderId: number;
  log: FastifyBaseLogger;
};

export type ReserveCancelResult = { orderId: number; status: 'unconfirmed' };

// an admin cancels the reserve of an order that waits for its payment (a variant or a product of it
// was taken out of sale): its payment page closes first, as when the buyer gives the payment up (a
// page left open would take money the shop then gives back, paying the fee), then the order goes
// back to the cart of the buyer and its units are free. A page that took the money already keeps
// the order (ORDER_ALREADY_PAID), one the provider cannot be asked to close changes nothing
// (PAYMENT_PROVIDER_UNAVAILABLE). The buyer gets no mail: the order was never paid. A line in the
// admin log
export async function cancelReserve(args: ReserveCancelArgs): Promise<ReserveCancelResult> {
  const waiting = async (db: Parameters<Parameters<typeof tx>[0]>[0]) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    const order = await db.order.findUnique({
      where: { id: args.orderId },
      select: { status: true },
    });
    if (!order) throw new NotFoundError('ORDER_NOT_FOUND');
    if (order.status !== 'waiting') {
      throw new ConflictError('ORDER_STATUS_NOT_WAITING', { status: order.status });
    }
  };

  // the order must wait for its payment before its page is touched; the function of the database
  // checks it again under the lock
  await tx(waiting);
  await closePaymentPage(args.orderId);

  await tx(async (db) => {
    await waiting(db);

    // the system function serves the system context only (admin without an id); a payment that got
    // in first stops it
    await setAdminContext(db);
    try {
      await db.$executeRaw`select cartlify.unconfirm_order(${args.orderId}::int)`;
    } catch (err) {
      const code = getPgMessage(err);
      if (code === 'ORDER_STATUS_NOT_WAITING' || code === 'ORDER_NOT_CONFIRMED') {
        throw new ConflictError('ORDER_STATUS_NOT_WAITING');
      }
      throw err;
    }

    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    await writeAdminAuditLog(db, {
      actorId: args.actorId,
      actorRole: args.actorRole,
      entityType: 'order',
      entityId: args.orderId,
      action: 'ORDER_STATUS_CHANGE',
      event: 'order.reserve_cancel',
      changes: [{ field: 'status', old: 'waiting', new: 'unconfirmed' }],
    });
  });

  // the reservation timers and the page link have nothing left to do; a leftover is harmless, the
  // timer touches only a waiting order
  try {
    await cancelOrderReservationExpiry(args.orderId);
    await deleteOrderPaymentPageLink(args.orderId);
  } catch (err) {
    args.log.warn(
      { err, orderId: args.orderId },
      'reservation timers of a cancelled reserve were not removed',
    );
  }

  return { orderId: args.orderId, status: 'unconfirmed' };
}
