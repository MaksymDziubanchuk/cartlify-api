import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { buildOrderCompensationSentTemplate } from '@services/email/templates/orders/orderCompensationSent.template.js';
import { buildOrderPaymentRefundedTemplate } from '@services/email/templates/orders/orderPaymentRefunded.template.js';
import { buildOrderPaymentRefundFailedTemplate } from '@services/email/templates/orders/orderPaymentRefundFailed.template.js';
import { buildOrderPaymentRefundOutsideTemplate } from '@services/email/templates/orders/orderPaymentRefundOutside.template.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';

import type { RefundFailure } from '@providers/payments/types.js';
import type { PayOrderRefundReason } from './orderPaymentTx.helper.js';

// The mails of the refund of a payment the order could not take, to the buyer: the money is sent,
// the refund failed, root sent the money another way; and the mail of a compensation root gave. The state is kept before each of them goes,
// so a mail that fails is only logged, with the order id and not the address. A deleted account
// gets none: its address is not the person's any more

export type PaymentRefundMailLogger = {
  error: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
};

type PaymentRefundMailArgs = {
  orderId: number;
  // the buyer the refund is recorded for: the owner of the order, or the one of the payment page
  // when the order is gone
  userId: number;
  amount: string;
  currency: string;
};

// frontend page of an order (WEB_PAGE_ORDER)
const orderPage = (orderId: number) => webPageUrl(env.WEB_PAGE_ORDER, { id: orderId });

// the buyer to write to, none when the account is gone
async function buyerOf(userId: number) {
  const user = await tx(async (tx) => {
    await setAdminContext(tx);
    return tx.user.findUnique({
      where: { id: userId },
      select: { email: true, name: true, locale: true, deletedAt: true },
    });
  });

  return user && !user.deletedAt ? user : null;
}

// what the three mails have in common: the shop, the order, the language of the buyer
const common = (
  args: PaymentRefundMailArgs,
  user: { name: string | null; locale: string | null },
) => ({
  // the name of the shop the mail is from
  appName: shopSettings().shopName,
  orderId: args.orderId,
  orderUrl: orderPage(args.orderId),
  amount: args.amount,
  currency: args.currency,
  ...(user.name ? { userName: user.name } : {}),
  logoUrl: shopSettings().logoUrl,
  locale: mailLocaleOf(user.locale),
});

// the money of the payment is sent: the return page of the provider said paid, without the mail the
// buyer waits for an order that never comes
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendPaymentRefundedEmail(
  args: PaymentRefundMailArgs & { reason: PayOrderRefundReason },
  log: PaymentRefundMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'payment.refunded', args: [args] }, () =>
    sendPaymentRefundedEmailOnce(args, log),
  );
}

async function sendPaymentRefundedEmailOnce(
  args: PaymentRefundMailArgs & { reason: PayOrderRefundReason },
  log: PaymentRefundMailLogger,
): Promise<void> {
  try {
    const user = await buyerOf(args.userId);
    if (!user) return;

    const { subject, text, html } = buildOrderPaymentRefundedTemplate({
      ...common(args, user),
      reason: args.reason,
    });

    await sendEmail({
      mail: 'orderPaymentRefunded',
      about: { orderId: args.orderId },
      to: user.email,
      subject,
      text,
      html,
    });
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'payment.refunded', args: [args] },
      { entityType: 'order', entityId: args.orderId },
      log,
    );
    log.error({ err, orderId: args.orderId }, 'payment refunded mail was not sent');
  }
}

// the refund failed, also after the money was sent: the shop writes about another way
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendPaymentRefundFailedEmail(
  args: PaymentRefundMailArgs & { failure: RefundFailure; sentBack: boolean },
  log: PaymentRefundMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'payment.refund_failed', args: [args] }, () =>
    sendPaymentRefundFailedEmailOnce(args, log),
  );
}

async function sendPaymentRefundFailedEmailOnce(
  args: PaymentRefundMailArgs & { failure: RefundFailure; sentBack: boolean },
  log: PaymentRefundMailLogger,
): Promise<void> {
  try {
    const user = await buyerOf(args.userId);
    if (!user) return;

    const { subject, text, html } = buildOrderPaymentRefundFailedTemplate({
      ...common(args, user),
      failure: args.failure,
      sentBack: args.sentBack,
      supportEmail: shopSettings().emailReplyTo,
    });

    await sendEmail({
      mail: 'orderPaymentRefundFailed',
      about: { orderId: args.orderId },
      to: user.email,
      subject,
      text,
      html,
    });
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'payment.refund_failed', args: [args] },
      { entityType: 'order', entityId: args.orderId },
      log,
    );
    log.error({ err, orderId: args.orderId }, 'payment refund failed mail was not sent');
  }
}

// the provider sent the compensation root gave by the button of the app; its failure is not mailed
// (root sends it another way, or not)
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendCompensationSentEmail(
  args: PaymentRefundMailArgs,
  log: PaymentRefundMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'payment.compensation', args: [args] }, () =>
    sendCompensationSentEmailOnce(args, log),
  );
}

async function sendCompensationSentEmailOnce(
  args: PaymentRefundMailArgs,
  log: PaymentRefundMailLogger,
): Promise<void> {
  try {
    const user = await buyerOf(args.userId);
    if (!user) return;

    const { subject, text, html } = buildOrderCompensationSentTemplate({
      ...common(args, user),
      supportEmail: shopSettings().emailReplyTo,
    });

    await sendEmail({
      mail: 'orderCompensationSent',
      about: { orderId: args.orderId },
      to: user.email,
      subject,
      text,
      html,
    });
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'payment.compensation', args: [args] },
      { entityType: 'order', entityId: args.orderId },
      log,
    );
    log.error({ err, orderId: args.orderId }, 'compensation mail was not sent');
  }
}

// root sent the money another way, on the day it really went
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendPaymentRefundOutsideEmail(
  args: PaymentRefundMailArgs & { method: string; sentOn: Date },
  log: PaymentRefundMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'payment.refund_outside', args: [args] }, () =>
    sendPaymentRefundOutsideEmailOnce(args, log),
  );
}

async function sendPaymentRefundOutsideEmailOnce(
  args: PaymentRefundMailArgs & { method: string; sentOn: Date },
  log: PaymentRefundMailLogger,
): Promise<void> {
  try {
    const user = await buyerOf(args.userId);
    if (!user) return;

    const { subject, text, html } = buildOrderPaymentRefundOutsideTemplate({
      ...common(args, user),
      method: args.method,
      sentOn: args.sentOn,
      timeZone: env.SHOP_TIME_ZONE,
      supportEmail: shopSettings().emailReplyTo,
    });

    await sendEmail({
      mail: 'orderPaymentRefundOutside',
      about: { orderId: args.orderId },
      to: user.email,
      subject,
      text,
      html,
    });
  } catch (err) {
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'payment.refund_outside', args: [args] },
      { entityType: 'order', entityId: args.orderId },
      log,
    );
    log.error({ err, orderId: args.orderId }, 'payment refund outside mail was not sent');
  }
}
