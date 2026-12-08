import { Prisma } from '@prisma/client';

import { getPgMessage, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeReturnAuditLog } from '@db/returnLog.helper.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
} from '@utils/errors.js';

import { readReturnCard } from './helpers/returnCard.helper.js';

import type { CorrectMoneyReceivedDto, ReturnDto } from 'types/dto/returns.dto.js';

// Root, or an admin root allowed to handle the money, corrects the sums of rows of a line of money
// the buyer gave back outside the app that a person wrote wrong, or the sum of a line of its delivery
// or its way back (correct_money_received, db/05): the
// money journal gets one line money.correction of the difference that names the line, the
// statement counts it; its journal gets the step with that line, the admin log who did it. No mail.
// The answer is the card of the statement

const REFUSALS: Record<string, () => Error> = {
  MONEY_RECEIVED_NOT_FOUND: () => new NotFoundError('MONEY_RECEIVED_NOT_FOUND'),
  MONEY_RECEIVED_INVALID: () => new BadRequestError('MONEY_RECEIVED_INVALID'),
  MONEY_RECEIVED_NOTE_REQUIRED: () => new BadRequestError('MONEY_RECEIVED_NOTE_REQUIRED'),
  MONEY_RECEIVED_EXCEEDS: () => new ConflictError('MONEY_RECEIVED_EXCEEDS'),
  MONEY_RECEIVED_UNCHANGED: () => new ConflictError('MONEY_RECEIVED_UNCHANGED'),
  MONEY_RECEIVED_UNITS_TAKEN: () => new ConflictError('MONEY_RECEIVED_UNITS_TAKEN'),
  MONEY_RECEIVED_FORBIDDEN: () => new ForbiddenError('MONEY_RECEIVED_FORBIDDEN'),
};

export async function correctMoneyReceived({
  actorId,
  actorRole,
  returnId,
  moneyLogId,
  items,
  amount,
  note,
}: CorrectMoneyReceivedDto): Promise<ReturnDto> {
  assertAdminActor(actorId, actorRole);
  if (actorRole !== 'ADMIN' && actorRole !== 'ROOT') throw new ForbiddenError('FORBIDDEN_ROLE');

  try {
    return await tx(async (db) => {
      await setUserContext(db, { userId: actorId, role: actorRole });
      await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

      // the line is one of the statement of the path
      const line = await db.moneyLog.findFirst({
        where: { id: moneyLogId, returnId, event: 'money.received' },
        select: { id: true },
      });
      if (!line) throw new NotFoundError('MONEY_RECEIVED_NOT_FOUND');

      const [row] = await db.$queryRaw<{ corrected: { orderId: number } }[]>(Prisma.sql`
        select cartlify.correct_money_received(
          ${moneyLogId}::int, ${items === undefined ? null : JSON.stringify(items)}::jsonb,
          ${amount ?? null}::numeric, ${note}::text
        ) as corrected
      `);

      await writeReturnAuditLog(db, {
        actorId,
        actorRole,
        orderId: row!.corrected.orderId,
        returnId,
        event: 'return.money_received_correct',
      });

      const card = await readReturnCard(db, returnId, actorRole);
      if (!card) throw new InternalError({ reason: 'RETURN_NOT_FOUND_AFTER_MONEY_CORRECTION' });
      return card;
    });
  } catch (err) {
    const refusal = REFUSALS[String(getPgMessage(err) ?? '')];
    throw refusal ? refusal() : err;
  }
}
