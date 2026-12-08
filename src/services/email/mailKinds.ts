import type { OrderNoticeKind } from '@routes/api/orders/services/helpers/orderNotices.helper.js';

// How the shop sends each mail (decision 8 of the final check), the one list of it (the test
// tests/unit/services/email/mailKinds.test.ts lets no template go without a place):
// - once: one try, a failure is only logged (the notices of a step, the links a person asks for
//   again, the mails of the staff);
// - retried: tried again until it went (the queue of the mails owed, services/email/mailDuty.ts; the
//   mail of the payment has its own mark on the order, paidMailAt);
// - tracked: tried again, and its bounce is watched: the provider took it and the mailbox gave it
//   back for good. The mail carries its kind and its order or statement (the tags, buyerMails.ts),
//   the Event Webhook of the provider brings them back, and the order or the statement keeps the
//   bounce (bouncedMails) for the admins (the alert buyer_mails_bounced);
// - newsletter: a mail of a campaign, whose recipients are a table of their own (a bounce stops the
//   subscription there).
// The kind of a mail is the name of its template; a notice of an order is orderNotice.<its kind>
export type MailDelivery = 'once' | 'retried' | 'tracked' | 'newsletter';

type NoticeKey = `orderNotice.${OrderNoticeKind}`;

export const MAIL_DELIVERY = {
  // the money and the documents of an order
  orderPaid: 'tracked',
  orderReceipt: 'tracked',
  orderPaymentRefunded: 'tracked',
  orderPaymentRefundFailed: 'tracked',
  orderPaymentRefundOutside: 'tracked',
  orderCompensationSent: 'tracked',
  orderCancelledRefunded: 'tracked',
  orderCancelledByBank: 'tracked',
  // the statements of return
  returnReceived: 'tracked',
  returnAccepted: 'tracked',
  returnByShop: 'tracked',
  returnChanged: 'tracked',
  returnSplit: 'tracked',
  returnSentBack: 'tracked',
  returnRefunded: 'tracked',
  returnRefundFailed: 'tracked',
  returnReimbursed: 'tracked',
  returnClosed: 'tracked',
  // a pickup: the system refuses it unless it is collected, the buyer must know (the reminder is
  // tried again by the pass of the pickups, which counts the days of the refusal from the reminder
  // that went)
  'orderNotice.pickup_ready': 'tracked',
  'orderNotice.pickup_reminder': 'tracked',
  // the account
  accountBlocked: 'retried',
  accountDeleted: 'retried',
  passwordChanged: 'retried',
  emailChange: 'retried',
  twoFactorNotice: 'retried',
  // once
  orderShipped: 'once',
  orderDelivered: 'once',
  'orderNotice.delivery_corrected': 'once',
  'orderNotice.delivery_data_changed': 'once',
  'orderNotice.details_changed': 'once',
  'orderNotice.shipment_changed': 'once',
  orderPaymentCheck: 'once',
  avatarRemoved: 'once',
  reviewRemoved: 'once',
  verifyEmail: 'once',
  resetPassword: 'once',
  subscriptionConfirm: 'once',
  subscriptionAlready: 'once',
  alertMail: 'once',
  campaign: 'newsletter',
} as const satisfies Record<string, MailDelivery> & Record<NoticeKey, MailDelivery>;

export type MailKind = keyof typeof MAIL_DELIVERY;

// the kinds whose bounce is watched
export type TrackedMail = {
  [K in MailKind]: (typeof MAIL_DELIVERY)[K] extends 'tracked' ? K : never;
}[MailKind];

export const isTrackedMail = (kind: string): kind is TrackedMail =>
  Object.hasOwn(MAIL_DELIVERY, kind) && MAIL_DELIVERY[kind as MailKind] === 'tracked';

// what a mail whose bounce is watched belongs to: its order, or its statement of return
export type MailAbout = { orderId: number } | { returnId: number };
