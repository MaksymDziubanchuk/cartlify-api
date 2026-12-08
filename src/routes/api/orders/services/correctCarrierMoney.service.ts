import { Prisma } from '@prisma/client';

import { getPgMessage, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@utils/errors.js';

import { findById } from './findById.service.js';

import type { CorrectCarrierMoneyDto, OrderResponseDto } from 'types/dto/orders.dto.js';

// Root, or an admin root allowed to handle the money, corrects the sum of money a carrier paid the
// shop that a person wrote wrong (correct_money_received, db/05): one line money.correction of the
// difference that names the line, money of the shop, no cost of the send; the journal of the
// admins gets the line of the actor with it. The answer is the order

const REFUSALS: Record<string, () => Error> = {
  MONEY_RECEIVED_NOT_FOUND: () => new NotFoundError('MONEY_RECEIVED_NOT_FOUND'),
  MONEY_RECEIVED_INVALID: () => new BadRequestError('MONEY_RECEIVED_INVALID'),
  MONEY_RECEIVED_NOTE_REQUIRED: () => new BadRequestError('MONEY_RECEIVED_NOTE_REQUIRED'),
  MONEY_RECEIVED_UNCHANGED: () => new ConflictError('MONEY_RECEIVED_UNCHANGED'),
  MONEY_RECEIVED_FORBIDDEN: () => new ForbiddenError('MONEY_RECEIVED_FORBIDDEN'),
};

export async function correctCarrierMoney({
  actorId,
  actorRole,
  orderId,
  moneyLogId,
  amount,
  note,
}: CorrectCarrierMoneyDto): Promise<OrderResponseDto> {
  assertAdminActor(actorId, actorRole);
  if (actorRole !== 'ADMIN' && actorRole !== 'ROOT') throw new ForbiddenError('FORBIDDEN_ROLE');

  try {
    await tx(async (db) => {
      await setUserContext(db, { userId: actorId, role: actorRole });
      await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

      // the line is money a carrier paid for a send of the order of the path
      const line = await db.moneyLog.findFirst({
        where: { id: moneyLogId, orderId, event: 'money.received', purpose: 'shipping' },
        select: { id: true, orderShipmentId: true },
      });
      if (!line) throw new NotFoundError('MONEY_RECEIVED_NOT_FOUND');

      const [row] = await db.$queryRaw<{ corrected: { id: number } }[]>(Prisma.sql`
        select cartlify.correct_money_received(
          ${moneyLogId}::int, null::jsonb, ${amount}::numeric, ${note}::text
        ) as corrected
      `);

      await writeAdminAuditLog(db, {
        actorId,
        actorRole,
        entityType: 'order',
        entityId: orderId,
        action: 'OTHER',
        event: 'order.carrier_money_correct',
        changes: [
          { field: 'shipmentId', old: null, new: line.orderShipmentId },
          { field: 'moneyLogId', old: null, new: row!.corrected.id },
          { field: 'coversId', old: null, new: moneyLogId },
          // the note is a field of its own: the anonymizer of the dev copy blanks the notes by name
          { field: 'note', old: null, new: note },
        ],
      });
    });
  } catch (err) {
    const refusal = REFUSALS[String(getPgMessage(err) ?? '')];
    throw refusal ? refusal() : err;
  }

  return findById({ actorId, actorRole, orderId });
}
