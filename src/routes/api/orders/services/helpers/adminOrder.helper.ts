import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { NotFoundError } from '@utils/errors.js';

import type { OrderResponseDto } from 'types/dto/orders.dto.js';
import type { Role } from 'types/user.js';
import type { UserId } from 'types/ids.js';

import { cardFor, mapOrderRowToResponse, orderContextOf } from './ordersMapper.helper.js';
import { readOrderResponse } from './orderRead.helper.js';

// the order as an admin gets it, in a transaction of its own: for an answer read after the changes
export async function readAdminOrder(
  actor: { actorId: UserId; actorRole: Role },
  orderId: number,
): Promise<OrderResponseDto> {
  const card = await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    const row = await readOrderResponse(db, orderId);
    if (!row) throw new NotFoundError('ORDER_NOT_FOUND', { orderId });
    return mapOrderRowToResponse(row, await orderContextOf(db, [row], 'admin'), 'admin');
  });
  return cardFor(actor, card);
}
