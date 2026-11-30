import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeReturnAuditLog } from '@db/returnLog.helper.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { InternalError } from '@utils/errors.js';

import { readReturnCard } from './helpers/returnCard.helper.js';
import { returnErrorOf } from './helpers/returnErrors.helper.js';

import type { AcceptReturnDto, ReturnDto } from 'types/dto/returns.dto.js';

// an admin or a root accepts a statement of the form without the code as the buyer's, once, after
// checking it outside the app (a letter to the email of the statement, the order): only then its
// goods and its money are handled, and the form may take another statement for the units left
export async function acceptReturn({
  actorId,
  actorRole,
  returnId,
}: AcceptReturnDto): Promise<ReturnDto> {
  assertAdminActor(actorId, actorRole);

  try {
    return await tx(async (db) => {
      await setUserContext(db, { userId: actorId, role: actorRole });
      await db.$executeRaw`select cartlify.accept_return(${returnId}::int)`;

      const card = await readReturnCard(db, returnId, actorRole);
      if (!card) throw new InternalError({ reason: 'RETURN_NOT_FOUND_AFTER_ACCEPT' });

      await writeReturnAuditLog(db, {
        actorId,
        actorRole,
        orderId: card.orderId,
        returnId,
        event: 'return.accept',
      });

      return card;
    });
  } catch (err) {
    throw returnErrorOf(err);
  }
}
