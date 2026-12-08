import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { isDeletedEmail } from '@helpers/deletedEmail.js';
import { failureOf } from '@helpers/failureOf.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { returnCodeOf, SEND_BACK_DAYS } from '@helpers/returns.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import { buildReturnAcceptedTemplate } from '@services/email/templates/returns/returnAccepted.template.js';

import type { ReturnMailLogger } from './sendReturnByShopEmail.helper.js';

const DAY = 86_400_000;

// the statement with what the mail shows, read after the commit as the system
function loadReturn(returnId: number) {
  return tx(async (tx) => {
    await setAdminContext(tx);

    // a query reads at most two relations side by side, so the rows, the order and the contract
    // are read apart
    const row = await tx.orderReturn.findUnique({
      where: { id: returnId },
      select: {
        id: true,
        orderId: true,
        number: true,
        basis: true,
        statedAt: true,
        acceptedAt: true,
        contactName: true,
        contactEmail: true,
      },
    });
    if (!row) return null;

    // the units given up to a statement of the buyer are not this one's any more
    const items = await tx.orderReturnItem.findMany({
      where: { returnId, money: { not: 'refused' } },
      orderBy: { id: 'asc' },
      select: {
        quantity: true,
        goods: true,
        orderItem: {
          select: { productName: true, variantId: true, product: { select: { name: true } } },
        },
      },
    });

    const order = await tx.order.findUnique({
      where: { id: row.orderId },
      select: { returnShippingPaidBy: true },
    });

    // the address the goods go back to is the one of the contract in force now
    const contract = await tx.legalDocument.findFirst({
      where: { kind: 'contract' },
      orderBy: { version: 'desc' },
      select: { returnAddress: true },
    });

    return {
      ...row,
      items,
      shippingPaidBy: order?.returnShippingPaidBy ?? null,
      returnAddress: contract?.returnAddress ?? null,
    };
  });
}

// mails the person of a statement of the form without the code that an admin accepted it as the
// buyer's, and what comes next: for goods that came back at once (the order was not sent), that they
// stay with the shop and the money follows; for sent goods, where to send them, by when (the days
// count from the acceptance: until then the person was asked to send nothing), who pays the carrier
// and to write the carrier and the number to the shop. To the email of the form, in the shop's
// language, greeted by the name of the form, with no link. A failure is logged with the statement id
// and not the address, and tried again by the worker of the money (the days to send the goods count
// from it: services/email/mailDuty.ts)
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnAcceptedEmail(
  returnId: number,
  log: ReturnMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'return.accepted', args: [returnId] }, () =>
    sendReturnAcceptedEmailOnce(returnId, log),
  );
}

async function sendReturnAcceptedEmailOnce(returnId: number, log: ReturnMailLogger): Promise<void> {
  try {
    const row = await loadReturn(returnId);

    if (!row?.acceptedAt) {
      log.warn({ returnId }, 'return accepted mail skipped: the statement is gone');
      return;
    }
    // the address of a deleted account leads nowhere: no mail
    if (isDeletedEmail(row.contactEmail)) return;

    // a form has no account to read a language from
    const locale = mailLocaleOf(null);
    // the same item named by its parts once
    const units = new Map<string, number>();
    for (const item of row.items) {
      const name = itemNameOf(item.orderItem, locale);
      units.set(name, (units.get(name) ?? 0) + item.quantity);
    }

    const { subject, text, html } = buildReturnAcceptedTemplate({
      appName: shopSettings().shopName,
      orderId: row.orderId,
      code: returnCodeOf(row.basis, row.orderId, row.number),
      timeZone: env.SHOP_TIME_ZONE,
      locale,
      items: [...units].map(([name, quantity]) => ({ name, quantity })),
      statedAt: row.statedAt,
      beforeShipment: row.items.every((item) => item.goods !== 'expected'),
      returnAddress: row.returnAddress,
      sendBy: new Date(row.acceptedAt.getTime() + SEND_BACK_DAYS * DAY),
      shippingPaidBy: row.shippingPaidBy,
      supportEmail: shopSettings().emailReplyTo,
      ...(row.contactName ? { userName: row.contactName } : {}),
      logoUrl: shopSettings().logoUrl,
    });

    await sendEmail({
      mail: 'returnAccepted',
      about: { returnId },
      to: row.contactEmail,
      subject,
      text,
      html,
    });
  } catch (err) {
    await queueDutyMail(
      { kind: 'return.accepted', args: [returnId] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return accepted mail was not sent');
  }
}
