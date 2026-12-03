import { Prisma } from '@prisma/client';
import { undoneTx, isRetryableTxError } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import {
  ForbiddenError,
  InternalError,
  NotFoundError,
  ResourceBusyError,
  isAppError,
} from '@utils/errors.js';
import {
  deliverySuggestionOf,
  dropHiddenVariantItems,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';

import type { GetCurrentOrderDto, OrderResponseDto } from 'types/dto/orders.dto.js';

export async function getCurrent({
  actorId,
  actorRole,
}: GetCurrentOrderDto): Promise<OrderResponseDto> {
  // enforce user-only cart reads
  if (actorRole !== 'USER') throw new ForbiddenError('FORBIDDEN_ROLE');

  try {
    return await undoneTx(
      async (db) => {
        // set rls session context
        await setUserContext(db, { userId: actorId, role: actorRole });

        // bound lock wait
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        // find current open order
        const current = await db.order.findFirst({
          where: { userId: actorId as any, confirmed: false, status: 'pending' },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });

        if (!current) throw new NotFoundError('CURRENT_ORDER_NOT_FOUND');

        // show the cart without the items of variants a buyer does not see and at current variant
        // prices (totals follow by db triggers); the read is undone, nothing of it is kept: the
        // confirmation brings the cart there itself and compares the sum the page showed
        await dropHiddenVariantItems(db, Number(actorId), [current.id]);
        await db.$executeRaw`select cartlify.refresh_order_prices(${current.id}::int)`;

        const order = await readOrderResponse(db, current.id);

        if (!order) throw new NotFoundError('CURRENT_ORDER_NOT_FOUND');

        const response = mapOrderRowToResponse(order, await orderContextOf(db, [order]));

        // the delivery of the last order of the buyer, to start from
        const suggestion = await deliverySuggestionOf(db, Number(actorId));
        return suggestion ? { ...response, deliverySuggestion: suggestion } : response;
      },
      {
        // keep default isolation and retry only transient lock/conflict errors
        maxRetries: 3,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 1500,
        timeout: 10_000,
      },
    );
  } catch (err) {
    if (isAppError(err)) throw err;

    // map lock/tx contention errors to a stable 409 for clients
    if (isRetryableTxError(err)) {
      throw new ResourceBusyError();
    }

    throw new InternalError({ reason: 'ORDERS_CURRENT_GET_UNEXPECTED' }, err);
  }
}
