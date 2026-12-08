import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { isDeletedEmail } from '@helpers/deletedEmail.js';
import { failureOf } from '@helpers/failureOf.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { returnCodeOf, SEND_BACK_DAYS } from '@helpers/returns.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { withdrawalLinkOf } from '@helpers/withdrawalCode.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import { buildReturnReceivedTemplate } from '@services/email/templates/returns/returnReceived.template.js';

import type { ReturnMailLogger } from './sendReturnByShopEmail.helper.js';

// frontend page of an order (WEB_PAGE_ORDER)
const orderPage = (orderId: number) => webPageUrl(env.WEB_PAGE_ORDER, { id: orderId });

// the statement with what the mail shows; it is sent after the statement is kept, as the system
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
        source: true,
        contactName: true,
        contactEmail: true,
      },
    });
    if (!row) return null;

    const items = await tx.orderReturnItem.findMany({
      where: { returnId },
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
      select: {
        returnShippingPaidBy: true,
        user: { select: { name: true, email: true, deletedAt: true, locale: true } },
      },
    });

    // the address the goods go back to is the one of the contract in force now
    const contract = await tx.legalDocument.findFirst({
      where: { kind: 'contract' },
      orderBy: { version: 'desc' },
      select: { returnAddress: true },
    });

    return { ...row, items, order, returnAddress: contract?.returnAddress ?? null };
  });
}

// mails the buyer that their withdrawal was registered, with the date and time of it (the notice the
// law asks for) and what comes next: for a paid order that was not sent, that the goods stay with
// the shop and the money follows; for a sent one, where to send the goods, by when and who pays. A
// failure is logged with the statement id and not the address, and tried again for the one it did
// not reach (only: the contact of the statement or the owner of the account, both when not given)
export type ReturnReceivedTo = 'contact' | 'owner';

// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnReceivedEmail(
  returnId: number,
  log: ReturnMailLogger,
  only?: ReturnReceivedTo,
): Promise<void> {
  await whileOwed({ kind: 'return.received', args: only ? [returnId, only] : [returnId] }, () =>
    sendReturnReceivedEmailOnce(returnId, log, only),
  );
}

async function sendReturnReceivedEmailOnce(
  returnId: number,
  log: ReturnMailLogger,
  only?: ReturnReceivedTo,
): Promise<void> {
  // the confirmation that the statement was received is owed on a durable medium without delay
  // (Directive 2011/83/EU, art. 11(3)): tried again later by the worker of the money
  // (services/email/mailDuty.ts), for each person apart
  const again = async (err: unknown, to?: ReturnReceivedTo) => {
    await queueDutyMail(
      { kind: 'return.received', args: to ? [returnId, to] : [returnId] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return received mail was not sent');
  };

  try {
    const row = await loadReturn(returnId);

    if (!row) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }

    // the goods that came back at once belong to an order that was not sent
    const beforeShipment = row.items.every((item) => item.goods !== 'expected');

    // the same item named by its parts once, in the language of the mail
    const unitsIn = (locale: string) => {
      const units = new Map<string, number>();
      for (const item of row.items) {
        const name = itemNameOf(item.orderItem, locale);
        units.set(name, (units.get(name) ?? 0) + item.quantity);
      }
      return [...units].map(([name, quantity]) => ({ name, quantity }));
    };

    // a statement of the public form: the account of the order may be gone, so the buyer is greeted by
    // the name they gave, the mail links no order, and with the code it links the page of the parcel
    const publicForm = row.source === 'form_code' || row.source === 'form_manual';

    const manualCheck = row.source === 'form_manual';

    // the bounce is watched of the mail to the person who made the statement only: the copy to the
    // account of the order carries no statement, so its delivery takes no bounce of the contact off
    // (item 8 of the last round of the logic)
    const mailTo = async (
      to: string,
      userName: string | null | undefined,
      locale: string | null,
      watched: boolean,
    ) => {
      const { subject, text, html } = buildReturnReceivedTemplate({
        appName: shopSettings().shopName,
        orderId: row.orderId,
        code: returnCodeOf(row.basis, row.orderId, row.number),
        timeZone: env.SHOP_TIME_ZONE,
        locale: mailLocaleOf(locale),
        ...(publicForm
          ? {
              publicForm: true,
              manualCheck,
              ...(row.source === 'form_code'
                ? { proofUrl: withdrawalLinkOf(row.orderId, row.id) }
                : {}),
            }
          : {
              orderUrl: orderPage(row.orderId),
              // the account may be gone when the parcel is sent: the page of the code needs none
              ...(row.source === 'account'
                ? { proofUrl: withdrawalLinkOf(row.orderId, row.id) }
                : {}),
            }),
        items: unitsIn(mailLocaleOf(locale)),
        statedAt: row.statedAt,
        beforeShipment,
        returnAddress: row.returnAddress,
        sendBy: new Date(row.statedAt.getTime() + SEND_BACK_DAYS * 86_400_000),
        shippingPaidBy: row.order?.returnShippingPaidBy ?? null,
        supportEmail: shopSettings().emailReplyTo,
        ...(userName ? { userName } : {}),
        logoUrl: shopSettings().logoUrl,
      });

      await sendEmail({
        mail: 'returnReceived',
        about: watched ? { returnId: row.id } : null,
        to,
        subject,
        text,
        html,
      });
    };

    // a statement of the form is greeted by the name given there, the other by the account; a form
    // has no account to read a language from: its mail goes in the shop's language
    // the address of a deleted account leads nowhere: no mail to it
    if (only !== 'owner' && !isDeletedEmail(row.contactEmail)) {
      try {
        await mailTo(
          row.contactEmail,
          publicForm ? row.contactName : row.order?.user?.name,
          publicForm ? null : (row.order?.user?.locale ?? null),
          true,
        );
      } catch (err) {
        await again(err, 'contact');
      }
    }

    // A statement of the form may come from a third person: without the code with the order number
    // and the name of its recipient, with it from a mail of the order sent on or a box shared. The
    // account of the order, while it lives, is told as well
    const owner = row.order?.user;
    if (
      only !== 'contact' &&
      publicForm &&
      owner &&
      !owner.deletedAt &&
      owner.email.toLowerCase() !== row.contactEmail.toLowerCase()
    ) {
      try {
        await mailTo(owner.email, owner.name, owner.locale, false);
      } catch (err) {
        await again(err, 'owner');
      }
    }
  } catch (err) {
    // the statement could not be read: each of the mails is tried again apart (the one of the owner
    // goes only when the statement calls for it)
    if (only) {
      await again(err, only);
    } else {
      await again(err, 'contact');
      await again(err, 'owner');
    }
  }
}
