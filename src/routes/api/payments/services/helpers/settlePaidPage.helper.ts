import { getPaymentProvider, shopCurrency } from '@providers/payments/index.js';
import { isRedisReady } from '@redis/client.js';
import { writeAutomationSignal } from '@db/systemLog.helper.js';
import {
  cancelOrderReservationExpiry,
  deleteOrderPaymentPageLink,
} from '@routes/api/orders/services/helpers/orderTimeoutQueue.helper.js';

import { followOpenReviewOf } from '../paymentChecks.service.js';
import { settleHandRefund } from './handRefunds.helper.js';
import { isLatePayment } from './latePayments.helper.js';
import { refundLatePayment } from './orderPaymentRefund.helper.js';
import { payOrder } from './orderPaymentTx.helper.js';
import { sendOrderPaidEmail } from './sendOrderPaidEmail.helper.js';

import type { PaidPage, PaymentProviderName } from '@providers/payments/types.js';
import type { PaymentRefundMailLogger } from './paymentRefundMails.helper.js';

// the page was settled before: the payment is one the order could not take and its money goes
// back (or went back), the order never takes it
export type SettledPaidPage = { skipped?: 'REFUNDED' };

// nothing waits for a paid order: its reservation timers and the link of its page go. A leftover
// timer is harmless (it touches only a waiting order), so redis, down or dropping the connection
// in the middle, never fails a payment that is recorded: the error answer would make the provider
// deliver the event again, that delivery is a repeated one and the buyer would never get the mail
async function dropPaidOrderTimers(orderId: number, log: PaymentRefundMailLogger): Promise<void> {
  if (!isRedisReady()) return;

  try {
    await cancelOrderReservationExpiry(orderId);
    await deleteOrderPaymentPageLink(orderId);
  } catch (err) {
    log.warn(
      { orderId, err: { code: (err as { code?: unknown })?.code } },
      'paid order cleanup in redis failed, its timers stay until they run out',
    );
  }
}

// what the provider told of the payment before it was recorded found no order (its events come in
// any order, also after the server was stopped): an open review holds the order now, and a refund
// made by hand in the dashboard is written and followed as its event would be. A provider out of
// reach throws: the event comes again, the same payment, and asks once more
async function followWhatCameBefore(
  provider: PaymentProviderName,
  page: PaidPage,
  log: PaymentRefundMailLogger,
): Promise<void> {
  await followOpenReviewOf(provider, page.paymentId, log);

  for (const refund of await getPaymentProvider(provider).listRefunds(page.paymentId)) {
    // a refund of the app has its own line from its transfer
    if (refund.transferKey !== null) continue;
    await settleHandRefund(
      {
        provider,
        refundId: refund.refundId,
        paymentId: page.paymentId,
        amount: refund.amount,
        currency: page.currency,
        answer: refund,
      },
      log,
    );
  }
}

// The money of a payment page is taken: the one step for the payment event of the provider and for
// the reservation timer that found the page paid while its event did not come (the data of the page
// read from the provider either way). The database decides what the payment means for the order
// (pay_order): paid now (the timers go, the buyer is mailed once), the same payment again (what a
// failed cleanup left goes now), or the order cannot take the money and it goes back (a late
// payment). A payment recorded as late is never offered to the order again: a later delivery of
// its event must not sell the order, also when the stock came back meanwhile. Then what the provider
// told of the payment before it was recorded (an open review, a refund made by hand) is read from
// it. A technical failure throws, so the event is delivered again or the timer runs again
export async function settlePaidPage(
  provider: PaymentProviderName,
  page: PaidPage,
  log: PaymentRefundMailLogger,
): Promise<SettledPaidPage> {
  if (await isLatePayment(page.paymentId)) return { skipped: 'REFUNDED' };

  // the order is in the currency of the shop: money in another one is not its payment, it goes back
  const sameCurrency = page.currency.toLowerCase() === shopCurrency();
  if (!sameCurrency) {
    log.error(
      { paymentId: page.paymentId, orderId: page.orderId, currency: page.currency },
      'a payment came in another currency than the one of the shop',
    );
    // the admins are told where they look: the page of the provider charges in another currency
    await writeAutomationSignal(
      {
        entityType: 'order',
        entityId: page.orderId,
        action: 'PAYMENT_CHANGE',
        changes: [{ field: 'currency', old: shopCurrency(), new: page.currency.toLowerCase() }],
      },
      'PAYMENT_CURRENCY_FOREIGN',
    ).catch((err: unknown) =>
      log.error({ err, orderId: page.orderId }, 'the failure was not written to the system log'),
    );
  }

  const result = !sameCurrency
    ? 'AMOUNT_MISMATCH'
    : await payOrder({
        provider,
        paymentId: page.paymentId,
        orderId: page.orderId,
        paidAmount: page.amount,
        currency: page.currency,
        itemsMark: page.itemsMark,
      });

  if (result === 'PAID') {
    await dropPaidOrderTimers(page.orderId, log);

    // the payment is committed; the mail never fails the payment, a failure is only logged. A
    // repeated delivery answers ALREADY_PAID_SAME_PAYMENT, so the buyer gets one mail
    await sendOrderPaidEmail(page.orderId, log);
    await followWhatCameBefore(provider, page, log);
    return {};
  }

  // another delivery of the event at the same moment recorded the payment as late and sends it back
  if (result === 'PAYMENT_LATE') return { skipped: 'REFUNDED' };

  if (result === 'ALREADY_PAID_SAME_PAYMENT') {
    await dropPaidOrderTimers(page.orderId, log);
    // the step below again, after the provider was out of reach for it
    await followWhatCameBefore(provider, page, log);
    return {};
  }

  // every other answer means the order cannot take this money, so it goes back in full: paid by
  // another payment, cannot be paid, the amount or the items differ from the page, out of stock, the order is gone
  await refundLatePayment(
    {
      provider,
      paymentId: page.paymentId,
      orderId: page.orderId,
      fallbackUserId: page.userId,
      reason: result,
      amount: page.amount,
      currency: page.currency,
    },
    log,
  );
  return {};
}
