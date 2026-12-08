import { seesShopMoney } from '@db/moneyManager.helper.js';
import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeReturnAuditLog } from '@db/returnLog.helper.js';
import { failureOf } from '@helpers/failureOf.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { InternalError } from '@utils/errors.js';

import { readReturnCard } from './helpers/returnCard.helper.js';
import { nothingToSendNow, returnErrorOf } from './helpers/returnErrors.helper.js';
import { sendReturnAcceptedEmail } from './helpers/sendReturnAcceptedEmail.helper.js';
import { refundReturn } from './refundReturn.service.js';

import type { AcceptReturnDto, ReturnDto } from 'types/dto/returns.dto.js';

// an admin or a root accepts a statement of the form without the code as the buyer's, once, after
// checking it outside the app (a letter to the email of the statement, the order): only then its
// goods and its money are handled, and the form may take another statement for the units left. The
// goods still on the shelf (an order not sent) come back in the same step (accept_return, db/05) and
// their money goes back right after, in the three steps of a refund; a refund that cannot be started
// is logged and the card answers with the rows waiting. The person of the form is mailed that the
// statement is accepted and what comes next (for sent goods, the last day to send them is counted
// from the acceptance), before the money; a mail that fails is only logged
export async function acceptReturn({
  actorId,
  actorRole,
  returnId,
  log,
}: AcceptReturnDto): Promise<ReturnDto> {
  assertAdminActor(actorId, actorRole);

  let accepted: { card: ReturnDto; waiting: number };
  try {
    accepted = await tx(async (db) => {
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

      const waiting = await db.orderReturnItem.count({ where: { returnId, goods: 'expected' } });
      return { card, waiting };
    });
  } catch (err) {
    throw returnErrorOf(err);
  }

  await sendReturnAcceptedEmail(returnId, log);

  // the goods came back at once: their money goes back now; after an admin without the right of the
  // money it waits for root or an admin with the right (as in createReturn)
  if (!accepted.waiting && (await seesShopMoney({ actorId: Number(actorId), actorRole }))) {
    try {
      return await refundReturn({ actorId, actorRole, returnId, log });
    } catch (err) {
      // nothing to send now (a dispute, money that waits for root) is no failure
      log[nothingToSendNow(err) ? 'info' : 'error'](
        { ...failureOf(err), returnId },
        'return refund was not started',
      );
    }
  }

  return accepted.card;
}
