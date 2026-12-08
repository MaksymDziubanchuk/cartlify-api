import { IDENTITY_PROVIDER_NAMES } from '@providers/identity/names.js';

// The events of the journals: admin_audit_log, system_log, return_log, product_price_change_logs,
// account_log, legal_acceptances, stock_log and money_log. An event says what made the line, finer than an action or a
// role: the route that wrote it, or the condition it was written under. Two lines of the same
// action from two routes have two events. The database keeps the shape (domain.name, lower case,
// db/06); this file is the list the app writes from and the journals can be filtered by. A line
// from before the events has legacy.unknown (the logs that began with their events have none).

export const LEGACY_EVENT = 'legacy.unknown';

export const AUDIT_EVENTS = [
  // products
  'product.create',
  'product.update',
  'product.update_batch',
  'product.category_change',
  'product.restore',
  'product.delete',
  'product.price_bulk',
  // the sale of a product: by its own route, by the route of many, together with a price, or ended
  // by the database when a price went down to the sale price
  'product.sale_set',
  'product.sale_remove',
  'product.sale_set_bulk',
  'product.sale_set_with_price',
  'product.sale_remove_with_price',
  'product.sale_end_by_price',
  // the gallery of a product: pictures added, a picture taken out (the variants that showed it lose it)
  'product.gallery_add',
  'product.gallery_remove',
  // a variant of a product: made, changed (by its own route, or by a route of many), taken out of
  // sale, put back
  'variant.create',
  'variant.update',
  'variant.update_batch',
  'variant.delete',
  'variant.restore',
  // the stock: one line for a whole delivery or write-off (the line of each variant is in the stock log)
  'stock.delivery',
  'stock.write_off',
  // root corrected the cost or the last good day of a batch written wrong
  'stock.batch_correct',
  // reviews
  'review.delete',
  // categories
  'category.create',
  'category.update',
  'category.delete',
  'category.reparent_on_delete',
  'category.image_set',
  'category.image_remove',
  // the characteristics a category asks for, written whole
  'category.attributes_set',
  // the directory of the manufacturers and of the persons responsible in the EU
  'party.create',
  'party.update',
  'party.delete',
  // the directory of the documents (PDF files of instructions and certificates)
  'document.create',
  'document.update',
  'document.delete',
  // the directory of characteristics: groups, characteristics, the values of a choice; a reorder is
  // a line for each row that moved
  'attribute_group.create',
  'attribute_group.update',
  'attribute_group.delete',
  'attribute_group.reorder',
  'attribute.create',
  'attribute.update',
  'attribute.delete',
  'attribute.reorder',
  'attribute_option.create',
  'attribute_option.update',
  'attribute_option.delete',
  'attribute_option.reorder',
  // one value put in the place of another in every variant that has it (one line with how many changed)
  'attribute_option.replace',
  // orders: a send by hand recorded (the order follows its parcels), a parcel of a carrier an admin
  // marked sent, a parcel an admin marked delivered and such a delivery taken back, a parcel on its
  // way back an admin marked back at the shop or lost and such an end taken back; a pickup is ready and collected, one at a time or in
  // bulk, and a step back of each
  'order.ship',
  'order.parcel_send',
  'order.parcel_deliver',
  'order.parcel_deliver_back',
  'order.parcel_return',
  'order.parcel_lose',
  'order.parcel_end_undo',
  'order.pickup_ready',
  'order.pickup_ready_bulk',
  'order.pickup_collected',
  'order.pickup_collected_bulk',
  'order.pickup_ready_back',
  'order.pickup_ready_back_bulk',
  'order.pickup_collected_back',
  'order.pickup_collected_back_bulk',
  // the parcels of an order of a carrier of the delivery provider: made (one order, or many at once),
  // sent to be voided to be made again, and voided after the admin cancelled one in the dashboard of
  // the carrier
  'order.parcel_create',
  'order.parcel_create_bulk',
  'order.parcel_void',
  'order.parcel_void_confirm',
  'order.unkept_parcel_confirm',
  // an admin reached the buyer another way about the mails of the order and of its statements that
  // did not arrive: the order and its statements forget them (the line names them)
  'order.mails_reached',
  // an admin ended the reserve of an order that waits for its payment (its variant out of sale)
  'order.reserve_cancel',
  // a fiscal receipt the admin registered by hand at the fiscal service, confirmed with its number
  'order.receipt_confirm',
  // root sent the money of a refund that failed (of a payment the order could not take, or made by
  // hand in the dashboard of the provider) another way; the line names the lines of the money
  // journal (the work of the system on the money is in the money journal only)
  'payment.refund_outside',
  // root gave an admin the right to handle the money the way root does, or took it away (the line is
  // about the account of the admin)
  'payment.manager_granted',
  'payment.manager_revoked',
  // root said what money given back by hand in the dashboard of the provider, or taken by a bank for
  // a lost dispute, was for: the items and the delivery of the order, the rest a compensation or a
  // loss (with the reason and the rows of statements it paid at once); the line names the line of
  // the money journal
  'payment.money_decision',
  // root gave the buyer a compensation by the button of the app, with the reason; the line names the
  // line of the money journal
  'payment.compensation',
  // root recorded money the buyer gave back outside the app for rows of a statement, or money a
  // carrier paid the shop for a send, and the correction of either sum written wrong; the line
  // names the line of the money journal
  'return.money_received',
  'order.carrier_money',
  'return.money_received_correct',
  'order.carrier_money_correct',
  // root decided on what holds a paid order from its sending and is root's to let go (a refund made
  // by hand of part of it, an early warning of fraud): send it, or cancel it (the statement of the
  // cancel with it), with the reason
  'order.hold_decide',
  // what an admin or root did with a statement of withdrawal or of return: made it, took its goods
  // in, confirmed the proof of the buyer, started a transfer of its money (also the one the system
  // makes for their decision), sent money outside the app, closed rows without a refund. A line
  // names the order, the statement and the steps it made in the journal of the statements
  // (returnLogIds, RETURN_LOG_EVENTS), where everything else of it is
  'return.create',
  'return.receive',
  // root took back a result of the goods set by mistake: the row waits for its goods again
  'return.result_undo',
  'return.proof_confirm',
  'return.accept',
  // units of a statement went into a new statement of their own, sent in a parcel of their own
  'return.split',
  'return.refund',
  'return.refund_outside',
  // root lowered what a row of a statement gives back (a line for each row)
  'return.amount_lower',
  'return.close',
  // a parcel of a statement recorded (back to the shop, or goods not accepted sent back to the
  // buyer), its cost written
  'return.shipment_record',
  'return.shipment_cost',
  'return.buyer_paid',
  // a change of a send (the details mailed to the buyer, or the cost the shop pays the carrier), of
  // the delivery data
  'order.shipment_tracking_change',
  'order.shipment_cost_change',
  'order.delivery_change',
  // accounts
  'user.avatar_remove',
  'user.delete',
  // root blocked an account with a reason of the list, and let it in again
  'user.block',
  'user.unblock',
  'user.export',
  'user.role_grant',
  'user.role_revoke',
  // the second step of the login of an admin reset by root (the line is about the account; what an
  // account does to its own second step is in the account log)
  'two_factor.reset',
  // root erased the data of a person without an account on their word (the line names the kind of
  // the key and how much went, never the email)
  'person.erase',
  // root: the settings of the shop, its logo, a version of a legal document published, a country the
  // shop sells to set or taken away, the classes of the products copied from one country to
  // another, a tax group made, renamed or deleted
  'shop_settings.update',
  'shop_settings.logo',
  'legal.document_publish',
  // root gave a version of a legal document a language more
  'legal.document_add_locale',
  'tax.country_set',
  'tax.country_delete',
  'tax.exceptions_copy',
  'tax.group_create',
  'tax.group_rename',
  'tax.group_delete',
  // a chat of the support closed by an admin or root, with how it ended (the line names the chat
  // and its customer in the changes)
  'chat.close',
  // the newsletters: root gave an admin the right to run them or took it away (the line is about the
  // account of the admin); a newsletter (a campaign) made, changed, deleted, copied, planned,
  // cancelled before it started, stopped while it went, and a test mail of it sent to an admin; a
  // subscriber deleted by an admin with the data of the subscription; an address blocked for the
  // public form of the newsletters, or taken off the list
  'newsletter.manager_granted',
  'newsletter.manager_revoked',
  'newsletter.campaign_created',
  'newsletter.campaign_updated',
  'newsletter.campaign_deleted',
  'newsletter.campaign_copied',
  'newsletter.campaign_scheduled',
  'newsletter.campaign_cancelled',
  'newsletter.campaign_stopped',
  'newsletter.campaign_test_sent',
  'newsletter.subscriber_erased',
  'newsletter.block_added',
  'newsletter.block_removed',
  LEGACY_EVENT,
] as const;

export const PRICE_LOG_EVENTS = [
  // a new price of one variant, of many in one request, of a selection (the bulk change)
  'price.set',
  'price.set_batch',
  'price.bulk',
  // the way from the price down to the sale price, and back when the sale is taken off
  'price.sale_start',
  'price.sale_end',
  LEGACY_EVENT,
] as const;

// a login with a password, or with an account at a provider of accounts (src/providers/identity)
export const LOGIN_EVENTS = [
  'login.password',
  ...IDENTITY_PROVIDER_NAMES.map((name) => `login.${name}` as const),
] as const;

// the account log: what happened to the access of an account
export const ACCOUNT_EVENTS = [
  ...LOGIN_EVENTS,
  // a wrong password of an account; the failed logins of an hour on emails no account has, counted
  // on one line without the email
  'login.failed_password',
  'login.failed_unknown',
  // the logout of this browser, a session closed from the list of the sessions, all the sessions
  // closed by the account, and a renewed token that came back (a theft: all the sessions close)
  'auth.logout',
  'session.close',
  'session.close_all',
  'session.theft',
  // the password changed, a link to reset it asked for, the password reset by the link
  'password.change',
  'password.reset_request',
  'password.reset',
  // a change of the email asked for (the link sent to the new address), confirmed by that link, and
  // brought back by the link "this is not me" sent to the address before it
  'email.change_request',
  'email.change',
  'email.change_undo',
  // the second step of the login of an admin or root: set up, moved to a new app, a login with a
  // recovery code, a new set of recovery codes, a trusted browser forgotten, a wrong code
  'two_factor.enable',
  'two_factor.replace',
  'two_factor.recovery_login',
  'two_factor.recovery_renew',
  'two_factor.device_forget',
  'two_factor.failed_code',
  LEGACY_EVENT,
] as const;

// the system log: what did a thing by itself - the webhooks of the providers of the payments, of
// the delivery and of the mail, the workers, the tasks run by a command
export const SYSTEM_SOURCES = [
  'payment.webhook',
  'delivery.webhook',
  'mail.webhook',
  'worker.order_timeout',
  'worker.money_refund',
  'worker.parcel_void',
  'worker.receipts',
  'job.newsletter_run',
  'job.journals_cleanup',
  'worker.chat_auto_close',
] as const;

// what the automation did (the system log)
export const SYSTEM_EVENTS = [
  // a payment: taken for its order, or a late one the order could not take (its money goes back);
  // the page of a waiting order closed without the money; a refund settled by what the provider
  // says, a refund made by hand at the provider taken in, the number of the bank kept; a dispute of
  // the bank followed, the draft of the evidence put; a warning of a fraud; a review of the provider
  // opened or closed
  'payment.order_paid',
  'payment.late_payment',
  'payment.page_closed',
  'payment.refund_settled',
  'payment.hand_refund',
  // a refund made by hand of all of a payment shared among the goods by the system, when it paid
  // rows of statements: the line names the refund in the money journal and the steps of the statements
  'payment.hand_refund_shared',
  'payment.bank_reference',
  'payment.dispute_synced',
  'payment.dispute_drafted',
  'payment.fraud_warning',
  'payment.review_opened',
  'payment.review_closed',
  // the reservation of a waiting order ran out: the order is a cart again
  'order.reservation_expired',
  // a change of the tax of the shop itself (vatPayer) took effect once no order waited for its
  // payment any more (applyWaitingVatPayer)
  'shop_settings.vat_payer_applied',
  // a statement of return the system made by itself: a parcel the carrier says the buyer refused,
  // a dispute the bank decided for the buyer, the whole payment given back by hand at the
  // provider. The line names the steps it made in the journal of the statements (returnLogIds)
  'return.system_create',
  // a transfer of the money of a statement the automation started by itself (after a dispute)
  'return.refund',
  // a parcel: its state from the delivery provider, a label the carrier never took voided
  'parcel.state_change',
  // the carrier reported a problem of a parcel that is none of its states (with its code)
  'delivery.parcel_problem',
  'parcel.void',
  // a receipt of a tax document: sent, confirmed, refused, failed
  'receipt.state_change',
  // a batch of the events of the mails of the newsletters that changed something (the subscribers
  // it stopped are in the journal of the subscriptions); a run of the newsletters
  'newsletter.mail_events',
  'newsletter.run',
  // a run of the terms of the journals
  'task.run',
  // a chat of the support the customer gave no answer in: warned that it closes soon, then closed
  'chat.close_warning',
  'chat.auto_close',
  // a request from outside refused: a wrong signature, an event of nothing of the shop
  'webhook.signature_invalid',
  'webhook.event_skipped',
  // a mail the shop owes a person (the confirmation of a payment or of a statement, a mail about
  // money given back) that nothing sends any more: its tries ended, or it could not be queued
  'mail.failed',
  // a mail of a buyer whose bounce is watched did not arrive (the provider reported a bounce or a
  // drop: the order or the statement keeps it), or one of its kind arrived after it (forgotten)
  'mail.bounced',
  'mail.bounce_cleared',
  // a failure of the automation: the work did not happen and goes again later, or gave up
  'webhook.failed',
  'worker.failed',
  'task.failed',
] as const;

export const CONSENT_EVENTS = [
  // the agreement of a new account made with the registration
  'consent.register',
  // the agreement a login asks for when a version came in force
  'consent.login',
  // the same through a provider: an account that this login creates, an account that was there
  'consent.oauth_signup',
  'consent.oauth_login',
  // the agreement a signed-in customer gives by itself
  'consent.accept',
  // the versions an order is confirmed with
  'consent.order',
  LEGACY_EVENT,
] as const;

// the journal of the statements of return (db/05, log_return_step): the steps of a statement,
// whoever took them. A line is written by the function of the database that takes the step, in its
// transaction, and for each statement the step touches
export const RETURN_LOG_EVENTS = [
  // the statement made (where it came from, the basis, the reason, the items); an open statement of
  // the form without the code gave units up to a new one, and the new one has them; a statement of
  // that form accepted by an admin
  'return.create',
  'return.units_taken',
  'return.units_added',
  'return.accept',
  // the buyer told of the parcel back, an admin confirmed it (with what the buyer paid for it); a
  // parcel recorded (back to the shop, or goods not accepted sent back to the buyer), what the shop
  // paid for it, what the buyer paid for it corrected
  'return.proof_provide',
  'return.proof_confirm',
  'return.shipment_record',
  'return.shipment_cost',
  'return.buyer_paid',
  // what became of the goods, also of the ones that came back to the shelf at once
  'return.receive',
  // root took back a result of the goods set by mistake
  'return.result_undo',
  // units went into a new statement, and the new statement was made of them
  'return.split',
  'return.split_from',
  // root lowered the sum of a row; a transfer started, its money sent, or failed (also after it was
  // sent); rows or the delivery paid by money the buyer already has (given back by hand, taken by
  // the bank); money sent outside the app, money the buyer gave back outside it
  'return.amount_lower',
  'return.refund',
  'return.refund_settled',
  'return.refund_failed',
  'return.money_covered',
  'return.refund_outside',
  'return.money_received',
  'return.money_received_correct',
  // rows closed without money; the statement over, and open again; the status of the order changed
  // by a step of the statement
  'return.close',
  'return.finish',
  'return.reopen',
  'return.order_status',
] as const;

export const STOCK_LOG_EVENTS = [
  // goods taken in, with a delivery id
  'stock.delivery',
  // units written off, with a write-off id
  'stock.write_off',
  // the units a paid order took at its payment, with the order (the work of the system, no actor)
  'stock.sale',
  // the units that came back with a statement of return, with the order and the row of the statement
  'stock.return',
  // the units that came back with a statement and went out of the stock at once (written off or
  // lost), the line after the one of their return
  'stock.return_write_off',
  // the units root took back off the shelf with a result of a statement set by mistake: out through
  // the batches the line stock.return of the row brought them into
  'stock.return_undo',
  // root corrected a batch written wrong: no units move; a new cost of a unit moves the value of the
  // units of the batch (their batches: in at the new cost, out at the old one)
  'stock.batch_correct',
] as const;

// the money journal (db/05, money_log): what moved the money. A line is written by a function of the
// database in the same transaction that changed the state next to it; the sum is signed, above 0
// comes to the shop and below 0 goes from it
export const MONEY_LOG_EVENTS = [
  // the payment of an order, in two lines of one payment (the goods, the delivery); a payment the
  // order could not take and the shop sends back
  'money.payment',
  'money.late_payment',
  // a refund asked of the provider (in transit, then sent) of a statement, a late payment or made by
  // hand in the dashboard of the provider; its failure is a new line with the opposite sum
  'money.refund',
  'money.refund_failed',
  // money sent to the buyer outside the app, and the way back root paid the buyer outside the app
  'money.outside',
  // what the shop paid a carrier: the parcel back of a statement, the send of an order; what a
  // carrier gave back for a label voided
  'money.return_parcel_cost',
  'money.shipping_cost',
  'money.shipping_refund',
  // what the bank took for a dispute and gave back
  'money.dispute_withdrawn',
  'money.dispute_reinstated',
  // the correction of a sum a person wrote: a new line with the difference (the cost of a send or
  // of a parcel back, money the shop got back outside the app)
  'money.correction',
  // money the shop got back outside the app: from the buyer for rows of a statement, from a carrier
  // for a send of an order
  'money.received',
] as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[number];
export type PriceLogEvent = (typeof PRICE_LOG_EVENTS)[number];
export type LoginEvent = (typeof LOGIN_EVENTS)[number];
export type AccountEvent = (typeof ACCOUNT_EVENTS)[number];
export type SystemSource = (typeof SYSTEM_SOURCES)[number];
export type SystemEvent = (typeof SYSTEM_EVENTS)[number];
export type ConsentEvent = (typeof CONSENT_EVENTS)[number];
export type ReturnLogEvent = (typeof RETURN_LOG_EVENTS)[number];

// the events a line is written with: all but the one of the lines from before the events
export type WrittenEvent<T extends string> = Exclude<T, typeof LEGACY_EVENT>;

// the events of the sale lines of the admin log by where the sale was set or taken off
export type SaleSource = 'route' | 'bulk' | 'with_price';
