import { Prisma } from '@prisma/client';

import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeReturnAuditLog } from '@db/returnLog.helper.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { InternalError, NotFoundError } from '@utils/errors.js';

import { readReturnCard } from './helpers/returnCard.helper.js';
import { returnErrorOf } from './helpers/returnErrors.helper.js';

import type { ReturnDto, SetReturnShipmentCostDto } from 'types/dto/returns.dto.js';

// An admin or root writes, or corrects, what the shop paid for a parcel back. The time of the parcel
// stays, so the cost goes to the period the parcel was sent in. Or corrects what the buyer paid the
// carrier for the parcel back to the shop (the sum of the receipt), while no money of the way back
// went (set_return_parcel_buyer_paid, db/05). The parcel has to be one of the statement in the path.
// The answer is the card
export async function setReturnShipmentCost({
  actorId,
  actorRole,
  returnId,
  shipmentId,
  cost,
  buyerPaid,
}: SetReturnShipmentCostDto): Promise<ReturnDto> {
  assertAdminActor(actorId, actorRole);

  try {
    return await tx(async (db) => {
      await setUserContext(db, { userId: actorId, role: actorRole });

      // the parcel has to be one of this statement
      const mine = await db.orderShipment.count({ where: { id: shipmentId, returnId } });
      if (!mine) throw new NotFoundError('RETURN_SHIPMENT_NOT_FOUND');

      if (buyerPaid !== undefined) {
        const [set] = await db.$queryRaw<{ done: { orderId: number } }[]>(
          Prisma.sql`
            select cartlify.set_return_parcel_buyer_paid(${shipmentId}::int, ${buyerPaid}::numeric) as done
          `,
        );
        if (!set) throw new InternalError({ reason: 'RETURN_PARCEL_BUYER_PAID_NOT_SET' });
        await writeReturnAuditLog(db, {
          actorId,
          actorRole,
          orderId: set.done.orderId,
          returnId,
          event: 'return.buyer_paid',
        });
        return (await readReturnCard(db, returnId, actorRole))!;
      }

      await db.$queryRaw(Prisma.sql`
        select cartlify.set_return_shipment_cost(${shipmentId}::int, ${cost}::numeric) as done
      `);

      const card = await readReturnCard(db, returnId, actorRole);
      if (!card) throw new InternalError({ reason: 'RETURN_NOT_FOUND_AFTER_SHIPMENT_COST' });

      await writeReturnAuditLog(db, {
        actorId,
        actorRole,
        orderId: card.orderId,
        returnId,
        event: 'return.shipment_cost',
      });

      return card;
    });
  } catch (err) {
    throw returnErrorOf(err);
  }
}
