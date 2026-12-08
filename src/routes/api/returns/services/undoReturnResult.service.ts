import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeReturnAuditLog } from '@db/returnLog.helper.js';
import { InternalError, NotFoundError } from '@utils/errors.js';

import { readReturnCard } from './helpers/returnCard.helper.js';
import { returnErrorOf } from './helpers/returnErrors.helper.js';

import type { ReturnDto, UndoReturnResultDto } from 'types/dto/returns.dto.js';

// root takes back a result of the goods of a row set by mistake: the row waits for its goods again,
// the units taken to the shelf leave it through their batches, money refused with the goods is owed
// again. Only while nothing followed the result (no money of the row moved, the units still there):
// the database checks it all (undo_return_result)
export async function undoReturnResult({
  actorId,
  actorRole,
  returnId,
  itemId,
}: UndoReturnResultDto): Promise<ReturnDto> {
  try {
    return await tx(async (db) => {
      await setUserContext(db, { userId: actorId, role: actorRole });

      // the row is one of the statement of the address
      const row = await db.orderReturnItem.findFirst({
        where: { id: itemId, returnId },
        select: { id: true },
      });
      if (!row) throw new NotFoundError('RETURN_ITEM_NOT_FOUND', { returnId, itemId });

      await db.$executeRaw`select cartlify.undo_return_result(${itemId}::int)`;

      const card = await readReturnCard(db, returnId, actorRole);
      if (!card) throw new InternalError({ reason: 'RETURN_NOT_FOUND_AFTER_UNDO' });

      await writeReturnAuditLog(db, {
        actorId,
        actorRole,
        orderId: card.orderId,
        returnId,
        event: 'return.result_undo',
      });

      return card;
    });
  } catch (err) {
    throw returnErrorOf(err);
  }
}
