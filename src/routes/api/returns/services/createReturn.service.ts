import { seesShopMoney } from '@db/moneyManager.helper.js';
import { Prisma } from '@prisma/client';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeReturnAuditLog } from '@db/returnLog.helper.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { failureOf } from '@helpers/failureOf.js';
import { ConflictError, BadRequestError, InternalError, NotFoundError } from '@utils/errors.js';

import { readReturnCard } from './helpers/returnCard.helper.js';
import { nothingToSendNow, returnErrorOf } from './helpers/returnErrors.helper.js';
import { sendReturnByShopEmail } from './helpers/sendReturnByShopEmail.helper.js';
import { settleOrderByParcels } from '../../delivery/services/deliveryEvents.service.js';
import { sendOrderMoveMails } from '../../orders/services/helpers/orderMoveMails.helper.js';
import { refundReturn } from './refundReturn.service.js';

import type { CreateReturnDto, ReturnDto } from 'types/dto/returns.dto.js';

// an admin or a root makes a statement for the items of a paid, shipped or delivered order: a
// withdrawal the buyer made outside the shop (a parcel refused at the door), or a return outside
// the withdrawal (a defect, a wrong item, damage, goodwill, a cancel by the shop). The database makes
// it and checks all of it (create_return, db/05); the name and the email the answers go to are the
// buyer's. The buyer is mailed that the shop registered a return, once the statement is kept.
// The reasons shop_cancel (a paid order that was not sent, or the units still on the shelf of one the
// carrier took a part of) and refused (a parcel the buyer refused) are the cancels of the order:
// shop_cancel takes the goods back to the stock and cancels the order in the database when it is
// all of it; a refusal waits for the parcel and then for its money. Any statement whose goods are on
// the shelf (a paid order not sent, a pickup not collected) takes them back at once, whatever its
// basis and reason, and its money goes back at once, in the three steps of a refund. A refund that
// cannot be started is logged and the card answers with the rows waiting: the admin gives the money
// back by hand
export async function createReturn({
  actorId,
  actorRole,
  orderId,
  items,
  basis,
  reason,
  description,
  statedAt,
  extendsId,
  contactEmail,
  contactName,
  log,
}: CreateReturnDto): Promise<ReturnDto> {
  assertAdminActor(actorId, actorRole);

  // a moment is a time of the past; the database refuses one of the future
  const stated = statedAt === undefined ? null : new Date(statedAt);
  if (stated !== null && Number.isNaN(stated.getTime())) {
    throw new BadRequestError('RETURN_STATED_AT_INVALID');
  }

  let card: ReturnDto;
  // what the statement moved the order to by its parcels, mailed after the commit
  let settled = null as { shipped: boolean; delivered: boolean } | null;
  // the goods were on the shelf and came back at once: nothing of the statement waits for them
  let atOnce = false;
  try {
    card = await tx(async (db) => {
      await setUserContext(db, { userId: actorId, role: actorRole });

      // the answers go to the buyer of the order: their name, or their email when they gave none
      const order = await db.order.findUnique({
        where: { id: orderId },
        select: { userId: true },
      });
      if (!order) throw new NotFoundError('RETURN_ORDER_NOT_FOUND');
      const buyer = await db.user.findUniqueOrThrow({
        where: { id: order.userId },
        select: { name: true, email: true, deletedAt: true },
      });
      // the mails of a statement go to the account of the order while it lives: another address
      // would send the goods and the sums of the order to somebody else and leave the owner knowing
      // nothing; another name would greet them as somebody else. The contact is for a buyer whose
      // account is gone
      if ((contactEmail?.trim() || contactName?.trim()) && !buyer.deletedAt) {
        throw new ConflictError('RETURN_CONTACT_NOT_ALLOWED');
      }

      const [made] = await db.$queryRaw<{ id: number }[]>(Prisma.sql`
        select cartlify.create_return(
          ${orderId}::int,
          ${JSON.stringify(items)}::jsonb,
          'admin'::cartlify."ReturnSource",
          ${basis}::cartlify."ReturnBasis",
          ${reason ?? null}::cartlify."ReturnReason",
          ${description ?? null}::text,
          ${(contactName?.trim() || buyer.name?.trim() || buyer.email).slice(0, 200)}::text,
          ${contactEmail?.trim().toLowerCase() || buyer.email}::text,
          (${stated ? stated.toISOString() : null}::timestamptz AT TIME ZONE 'UTC'),
          ${extendsId ?? null}::int,
          ${shopSettings().withdrawalGraceDays}::int,
          ${env.SHOP_TIME_ZONE}::text
        ) as id
      `);
      if (!made) throw new InternalError({ reason: 'RETURN_NOT_MADE' });

      atOnce =
        (await db.orderReturnItem.count({ where: { returnId: made.id, goods: 'expected' } })) === 0;

      // a statement that holds the units of a parcel lost or back at the shop lets the order of a
      // carrier be delivered by the parcels that reached the buyer: no event of the carrier comes
      // for it, so the statement moves it, a step of the statement as the ones of the database
      const placed = await db.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { status: true },
      });
      settled = await settleOrderByParcels(db, orderId);
      if (settled?.shipped || settled?.delivered) {
        await db.$executeRaw`
          select cartlify.log_return_order_moved(
            ${made.id}::int, ${placed.status}::cartlify."OrderStatus"
          )
        `;
      }

      const read = await readReturnCard(db, made.id, actorRole);
      if (!read) throw new InternalError({ reason: 'RETURN_NOT_FOUND_AFTER_CREATE' });

      await writeReturnAuditLog(db, {
        actorId,
        actorRole,
        orderId,
        returnId: made.id,
        event: 'return.create',
      });

      return read;
    });
  } catch (err) {
    throw returnErrorOf(err);
  }

  // after the commit: a mail that fails is only logged, the statement stands
  await sendReturnByShopEmail(card.id, log);

  // the order the statement sent on or delivered by its parcels: the buyer is told, as by an event
  // of the carrier (orderMoveMails.helper.ts)
  await sendOrderMoveMails(orderId, log);

  // the goods came back at once: their money goes back at once. An admin without the right of the
  // money makes the statement and takes the goods in, the money waits for root or an admin with the
  // right: its rows are marked so in the database (POST /api/returns/:returnId/refund takes the mark
  // off; the alert returns_money_to_send), CLAUDE.md, the right of the money, 3
  if (atOnce && (await seesShopMoney({ actorId: Number(actorId), actorRole }))) {
    try {
      return await refundReturn({ actorId, actorRole, returnId: card.id, log });
    } catch (err) {
      // nothing to send now (a dispute, money that waits for root) is no failure
      log[nothingToSendNow(err) ? 'info' : 'error'](
        { ...failureOf(err), returnId: card.id },
        'return refund was not started',
      );
    }
  }

  return card;
}
