import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { buildOrderReceiptTemplate } from '@services/email/templates/orders/orderReceipt.template.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';

// The mail of a fiscal receipt the fiscal service registered (docs/taxes.md), to the buyer of the
// order. The receipt is kept before the mail goes; a mail that fails is logged with the order id and
// not the address, and tried again by the worker of the money for about a week (the buyer is owed
// the receipt: services/email/mailDuty.ts). A deleted account gets none: its address is not the
// person's any more

type Log = { error: (obj: unknown, msg?: string) => void };

export type ReceiptMailArgs = {
  orderId: number;
  kind: 'sale' | 'return' | 'correction';
  number: string | null;
  url: string | null;
  text: string | null;
  gross: number;
  currency: string;
};

// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReceiptEmail(args: ReceiptMailArgs, log: Log): Promise<void> {
  await whileOwed({ kind: 'order.receipt', args: [args] }, () => sendReceiptEmailOnce(args, log));
}

async function sendReceiptEmailOnce(args: ReceiptMailArgs, log: Log): Promise<void> {
  try {
    const buyer = await tx(async (db) => {
      await setAdminContext(db);
      const order = await db.order.findUnique({
        where: { id: args.orderId },
        select: { user: { select: { email: true, name: true, locale: true, deletedAt: true } } },
      });
      return order?.user ?? null;
    });
    if (!buyer || buyer.deletedAt) return;

    const { subject, text, html } = buildOrderReceiptTemplate({
      appName: shopSettings().shopName,
      orderId: args.orderId,
      orderUrl: webPageUrl(env.WEB_PAGE_ORDER, { id: args.orderId }),
      kind: args.kind,
      number: args.number,
      checkUrl: args.url,
      lawText: args.text,
      amount: args.gross,
      currency: args.currency,
      supportEmail: shopSettings().emailReplyTo,
      ...(buyer.name ? { userName: buyer.name } : {}),
      logoUrl: shopSettings().logoUrl,
      locale: mailLocaleOf(buyer.locale),
    });

    await sendEmail({
      mail: 'orderReceipt',
      about: { orderId: args.orderId },
      to: buyer.email,
      subject,
      text,
      html,
    });
  } catch (err) {
    await queueDutyMail(
      { kind: 'order.receipt', args: [args] },
      { entityType: 'order', entityId: args.orderId },
      log,
    );
    log.error({ err, orderId: args.orderId }, 'receipt mail was not sent');
  }
}
