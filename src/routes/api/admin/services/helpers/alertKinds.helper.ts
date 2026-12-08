import { BadRequestError, NotFoundError } from '@utils/errors.js';

import {
  SHARE_UNITS,
  SHARE_WATCH_DAYS,
} from '../../../newsletters/services/helpers/campaignShares.helper.js';

import type {
  AdminAlertGroup,
  AdminAlertKind,
  AdminAlertThresholdDto,
  AdminAlertThresholdUnit,
} from 'types/dto/admin.dto.js';
import type { Role } from 'types/user.js';

// the kinds of alerts of each role, the thresholds an admin sets for them and what a threshold
// makes of a kind: the window of its cases. The alert counts its cases in the same window
// (alerts.service.ts) its list is asked with (alertLists.helper.ts), so its count and the total of
// its list agree

export const ADMIN_ALERT_KINDS = [
  'paid_orders_waiting',
  'shipped_orders_waiting',
  'pickup_not_collected',
  'pickup_refusal_soon',
  'shipped_without_cost',
  'shipped_without_tracking',
  // the parcels of the delivery provider that wait for an admin (parcelCases.helper.ts)
  'parcels_not_collected',
  'parcels_void_pending',
  'parcels_coming_back',
  'parcels_lost',
  'parcels_ahead_of_order',
  'parcels_problem',
  'out_of_stock',
  'low_stock',
  'products_without_shipping_data',
  'variants_missing_required',
  'products_hidden_from_buyers',
  'expiring_batches',
  'expired_batches',
  'chats_waiting',
  'returns_manual_check',
  'returns_proof_waiting',
  'returns_goods_not_sent',
  'returns_money_late',
  'returns_goods_late',
  // the mails of the buyers whose bounce is watched that did not arrive, each a case (decision 8 of
  // the final check): at once, an admin reaches the buyer another way
  'buyer_mails_bounced',
  'worker_stalled',
  'automation_failed',
  'delivery_provider_down',
  'shop_settings_incomplete',
  'shop_locale_missing',
] as const satisfies readonly AdminAlertKind[];

// the kinds of the newsletters: root sees them, and so does an admin root allowed to run the
// newsletters (the right is asked of the database at every request, never read from the token)
export const NEWSLETTER_ALERT_KINDS = [
  'newsletter_undelivered',
  'newsletter_rejected',
  'newsletter_complaints',
  'newsletter_running_long',
  'newsletter_starting_soon',
  'newsletter_cancelled_by_limit',
  'newsletter_sending_halted',
] as const satisfies readonly AdminAlertKind[];

// the kinds of the money, of root and of an admin root allowed to handle the money: their lists are
// the finances (the refunds and the disputes of the money journal, the money journal: decision 21 of
// the check of the logic), and what root decides on (a refund made by hand to explain, to tie to a
// statement, an order not sent part of which came back by hand to decide on, the checks of a payment
// the provider asks for; each follows them for themselves, a case goes for all of them once one acts)
export const MONEY_ALERT_KINDS = [
  // each kind of refund apart: the late payments given back, then each kind of refund in transit too
  // long and failed (a failed one is sent another way by root or a money admin), then the disputes at
  // the bank
  'late_refunds',
  'late_refunds_in_transit',
  'late_refunds_failed',
  'return_refunds_in_transit',
  'return_refunds_failed',
  'hand_refunds_in_transit',
  'hand_refunds_failed',
  'compensation_refunds_in_transit',
  'compensation_refunds_failed',
  'dispute_refunds_in_transit',
  'dispute_refunds_failed',
  'disputes_to_answer',
  'disputes_lost',
  // the fees the provider took in another money than the shop's (the money journal)
  'payment_fees_foreign',
  // what a bank took for a dispute lost on an order sent waits for the decision, a statement
  // whose money does not fit in what is left of the payment, money already with the buyer for goods
  // no statement owes any more
  'bank_money_to_decide',
  'returns_money_short',
  // the money of statements whose goods an admin without the right of the money put on the shelf
  // waits for root or an admin with the right (CLAUDE.md, the right of the money, 3)
  'returns_money_to_send',
  'hand_refunds_to_explain',
  'hand_refunds_to_decide',
  'fraud_warnings',
  'fraud_warnings_shipped',
  'payment_reviews',
  // the fiscal receipts (docs/taxes.md): the ones the provider has not registered for long, and the
  // ones it refused (root or a money admin makes them by hand and confirms them)
  'receipts_not_issued',
  'receipts_refused',
] as const satisfies readonly AdminAlertKind[];

// the kinds of root alone: the actions of the admins, and the tax of the countries (docs/taxes.md):
// the sales near the threshold of a country, a threshold passed where the shop is registered (the
// tax of the country is taken now), the sales of the last 12 months of a threshold that holds it fell
// below it (root may go back to the first rule), the sales stopped where it is not (an order refused
// for it), a change of the tax of the shop itself that waits for the orders waiting for their payment
// (no order is confirmed meanwhile), and
// what only informs: the orders refused within the limit of a parcel, a rate that starts soon, the
// period of a threshold that ended (its sales start from 0)
export const ROOT_ALERT_KINDS = [
  'admin_actions',
  // the mail of the shop bounces a lot: so many mails of the buyers did not arrive in the last hour
  // (the account, the domain or the list of the provider, not a mailbox)
  'shop_mails_bouncing',
  'tax_threshold_near',
  'tax_threshold_passed',
  'tax_threshold_dropped',
  'tax_sales_stopped',
  'tax_vat_change_pending',
  'tax_parcel_limit_refusals',
  'tax_rate_soon',
  'tax_threshold_period_ended',
] as const satisfies readonly AdminAlertKind[];

// The groups of the kinds (decision of the user, 07.12.2026): the page of the alerts is the dashboard
// of the shop, and GET /api/admin/alerts?group= narrows it to one part of the work. The group money is
// what waits for an action or a decision of root or of an admin with the right of the money (each
// such kind appears as soon as there is a case: it has no threshold); a kind about money whose
// threshold is its point (so many days in transit, in the last days) is of the group payments.
// Every kind has a group (the type says so, alertGroups.test.ts too)
export const ALERT_GROUPS = [
  'orders',
  'delivery',
  'stock',
  'catalog',
  'chats',
  'returns',
  'money',
  'payments',
  'newsletters',
  'tax',
  'system',
] as const satisfies readonly AdminAlertGroup[];

export type AlertGroup = AdminAlertGroup;

export const ALERT_GROUP_OF: Readonly<Record<AdminAlertKind, AlertGroup>> = {
  paid_orders_waiting: 'orders',
  shipped_orders_waiting: 'orders',
  pickup_not_collected: 'orders',
  pickup_refusal_soon: 'orders',
  shipped_without_tracking: 'orders',
  parcels_not_collected: 'delivery',
  parcels_void_pending: 'delivery',
  parcels_coming_back: 'delivery',
  parcels_lost: 'delivery',
  parcels_ahead_of_order: 'delivery',
  parcels_problem: 'delivery',
  delivery_provider_down: 'delivery',
  out_of_stock: 'stock',
  low_stock: 'stock',
  expiring_batches: 'stock',
  expired_batches: 'stock',
  products_without_shipping_data: 'catalog',
  variants_missing_required: 'catalog',
  products_hidden_from_buyers: 'catalog',
  chats_waiting: 'chats',
  buyer_mails_bounced: 'orders',
  shop_mails_bouncing: 'system',
  returns_manual_check: 'returns',
  returns_proof_waiting: 'returns',
  returns_goods_not_sent: 'returns',
  returns_money_late: 'returns',
  returns_goods_late: 'returns',
  // what waits for root or an admin with the right of the money: the cost of a send to write, the
  // refunds that failed (sent another way), the disputes to answer, the decisions about money, the
  // orders held for root, the receipts refused (made by hand)
  shipped_without_cost: 'money',
  late_refunds_failed: 'money',
  return_refunds_failed: 'money',
  hand_refunds_failed: 'money',
  compensation_refunds_failed: 'money',
  dispute_refunds_failed: 'money',
  disputes_to_answer: 'money',
  bank_money_to_decide: 'money',
  returns_money_short: 'money',
  returns_money_to_send: 'money',
  hand_refunds_to_explain: 'money',
  hand_refunds_to_decide: 'money',
  fraud_warnings: 'money',
  payment_reviews: 'money',
  receipts_refused: 'money',
  late_refunds: 'payments',
  late_refunds_in_transit: 'payments',
  return_refunds_in_transit: 'payments',
  hand_refunds_in_transit: 'payments',
  compensation_refunds_in_transit: 'payments',
  dispute_refunds_in_transit: 'payments',
  disputes_lost: 'payments',
  payment_fees_foreign: 'payments',
  fraud_warnings_shipped: 'payments',
  receipts_not_issued: 'payments',
  newsletter_undelivered: 'newsletters',
  newsletter_rejected: 'newsletters',
  newsletter_complaints: 'newsletters',
  newsletter_running_long: 'newsletters',
  newsletter_starting_soon: 'newsletters',
  newsletter_cancelled_by_limit: 'newsletters',
  newsletter_sending_halted: 'newsletters',
  tax_threshold_near: 'tax',
  tax_threshold_passed: 'tax',
  tax_threshold_dropped: 'tax',
  tax_sales_stopped: 'tax',
  tax_vat_change_pending: 'tax',
  tax_parcel_limit_refusals: 'tax',
  tax_rate_soon: 'tax',
  tax_threshold_period_ended: 'tax',
  worker_stalled: 'system',
  automation_failed: 'system',
  shop_settings_incomplete: 'system',
  shop_locale_missing: 'system',
  admin_actions: 'system',
};

// the kinds that only inform and wait for no action: "Close" (PUT /api/admin/alerts/seen/:kind)
// puts what the person saw away, each for themselves; a later event of the kind alerts again
export const INFORMATIONAL_ALERT_KINDS: ReadonlySet<AdminAlertKind> = new Set([
  'tax_parcel_limit_refusals',
  'tax_rate_soon',
  'tax_threshold_period_ended',
]);

// the rights of an admin that open kinds of their own, as the database says them at the request
export type AlertRights = { newsletters: boolean; money: boolean };

// the kinds of a role in the order they are told: those of every admin, the newsletters (for root,
// and for an admin who may run them), the money (for root, and for an admin who may handle it), those
// of root. Nobody but root and an admin can have a kind of a right, whatever `rights` says
export const alertKindsOf = (role: Role, rights: AlertRights): AdminAlertKind[] => [
  ...ADMIN_ALERT_KINDS,
  ...(role === 'ROOT' || (role === 'ADMIN' && rights.newsletters) ? NEWSLETTER_ALERT_KINDS : []),
  ...(role === 'ROOT' || (role === 'ADMIN' && rights.money) ? MONEY_ALERT_KINDS : []),
  ...(role === 'ROOT' ? ROOT_ALERT_KINDS : []),
];

type NumberSpec = { unit: AdminAlertThresholdUnit; min: number; max: number };
type ThresholdSpec = NumberSpec & { window?: NumberSpec };

// the kinds an admin sets a number for, and the ones that take a second number, a window of days.
// The server gives none: a kind with a number works for a person only once they wrote it, and a
// person follows it only with it (ALERT_THRESHOLD_REQUIRED). The other kinds have none: every paid
// order, every product with no free units waits
const THRESHOLDS: Partial<Record<AdminAlertKind, ThresholdSpec>> = {
  // sent by hand and not delivered for so many days
  shipped_orders_waiting: { unit: 'days', min: 1, max: 365 },
  // a pickup ready and not collected for so many days
  pickup_not_collected: { unit: 'days', min: 1, max: 365 },
  // an order shipped by hand, whose send has no tracking number, for so many days
  shipped_without_tracking: { unit: 'days', min: 1, max: 365 },
  // a parcel of the delivery provider made so many days ago that the carrier has not taken
  parcels_not_collected: { unit: 'days', min: 1, max: 365 },
  // the delivery provider has not answered for so many seconds (decision 13: a quarter of an hour)
  delivery_provider_down: { unit: 'seconds', min: 60, max: 86_400 },
  // statements: the proof of the parcel is told and the shop has not confirmed it for so many days
  returns_proof_waiting: { unit: 'days', min: 1, max: 365 },
  // statements: the buyer told nothing of the parcel and the goods are not in, so many days after
  // the statement (14 to send and a week on the road)
  returns_goods_not_sent: { unit: 'days', min: 1, max: 365 },
  // statements: the money is due (the goods are in, or the proof confirmed) and not back, so many
  // days after the statement
  returns_money_late: { unit: 'days', min: 1, max: 365 },
  // statements: the money went back and the goods are not in, so many days after it
  returns_goods_late: { unit: 'days', min: 1, max: 365 },
  // at most so many free units
  low_stock: { unit: 'units', min: 1, max: 100_000 },
  // the last good day of a batch within so many days
  expiring_batches: { unit: 'days', min: 1, max: 365 },
  // the refunds of late payments that came to their state in so many last days
  late_refunds: { unit: 'days', min: 1, max: 365 },
  // a refund of each kind asked so many days ago whose money was not told sent or failed
  late_refunds_in_transit: { unit: 'days', min: 1, max: 365 },
  return_refunds_in_transit: { unit: 'days', min: 1, max: 365 },
  hand_refunds_in_transit: { unit: 'days', min: 1, max: 365 },
  compensation_refunds_in_transit: { unit: 'days', min: 1, max: 365 },
  dispute_refunds_in_transit: { unit: 'days', min: 1, max: 365 },
  // the disputes lost in so many last days
  disputes_lost: { unit: 'days', min: 1, max: 365 },
  // root: the orders sent the provider warned of fraud in so many last days
  fraud_warnings_shipped: { unit: 'days', min: 1, max: 365 },
  // a worker that has not run for so many seconds; it runs every few seconds
  worker_stalled: { unit: 'seconds', min: 60, max: 86_400 },
  // the failures of the automation (tasks, workers, webhooks) of so many last hours
  automation_failed: { unit: 'hours', min: 1, max: 720 },
  // the fees of the provider of the payments that came in another currency in so many last days
  payment_fees_foreign: { unit: 'days', min: 1, max: 365 },
  // root: the lines the admins wrote in so many last hours
  admin_actions: { unit: 'hours', min: 1, max: 720 },
  // root: so many mails of the buyers that did not arrive in the last hour
  shop_mails_bouncing: { unit: 'mails', min: 1, max: 10_000 },
  // the newsletters: a campaign whose mails did not arrive or were not taken by the provider, over so
  // many per cent (whole numbers: the least a share can be set to is 1%)
  newsletter_undelivered: { unit: 'percent', min: 1, max: SHARE_UNITS.undelivered.max },
  newsletter_rejected: { unit: 'percent', min: 1, max: SHARE_UNITS.rejected.max },
  // ...or complained of, over so many in a thousand (per mille): a complaint is rare, the mail
  // providers judge a sender by a few in a thousand, and a whole per cent would be far too coarse
  newsletter_complaints: { unit: 'permille', min: 1, max: SHARE_UNITS.complaints.max },
  // a campaign that has been going out for so many days
  newsletter_running_long: { unit: 'days', min: 1, max: 365 },
  // a campaign scheduled to start within so many hours
  newsletter_starting_soon: { unit: 'hours', min: 1, max: 720 },
  // a campaign the limit of the campaigns called off, in the last so many days
  newsletter_cancelled_by_limit: { unit: 'days', min: 1, max: 365 },
  // a fiscal receipt the provider has not registered for so many minutes
  receipts_not_issued: { unit: 'minutes', min: 1, max: 10_080 },
  // root: the sales of a country (or its group) in the period of its threshold reached so many per
  // cent of it: the room left for the rate of exchange is root's (docs/taxes.md)
  tax_threshold_near: { unit: 'percent', min: 1, max: 99 },
  // root: so many orders to a country refused within the limit of a parcel in the last days of the
  // window (the count stops at 1000: more than 1000)
  tax_parcel_limit_refusals: {
    unit: 'refusals',
    min: 1,
    max: 1000,
    window: { unit: 'days', min: 1, max: 30 },
  },
  // root: a rate of a country that starts within so many days
  tax_rate_soon: { unit: 'days', min: 1, max: 365 },
};

// the numbers of a kind as the person wrote them (value null: not written yet), with their bounds;
// null for a kind without one
export function thresholdOf(
  kind: AdminAlertKind,
  value: number | null,
  window: number | null = null,
): AdminAlertThresholdDto | null {
  const spec = THRESHOLDS[kind];
  if (!spec) return null;

  return {
    value,
    min: spec.min,
    max: spec.max,
    unit: spec.unit,
    window: spec.window ? { value: window, ...spec.window } : null,
  };
}

// whether the kind works for a person with the numbers they wrote: a kind without numbers always,
// one with them once each is written
export function numbersReady(
  kind: AdminAlertKind,
  value: number | null,
  window: number | null,
): boolean {
  const spec = THRESHOLDS[kind];
  return !spec || (value !== null && (!spec.window || window !== null));
}

// the numbers an admin sets for a kind: ones the kind has, within their bounds; a kind with a window
// takes both
export function assertThreshold(
  kind: AdminAlertKind,
  value: number,
  window: number | null = null,
): void {
  const spec = THRESHOLDS[kind];
  if (!spec) throw new NotFoundError('ALERT_THRESHOLD_NOT_FOUND', { kind });

  if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
    throw new BadRequestError('ALERT_THRESHOLD_INVALID', { min: spec.min, max: spec.max });
  }
  if (!spec.window) {
    if (window !== null) throw new BadRequestError('ALERT_WINDOW_NOT_TAKEN', { kind });
    return;
  }
  const w = spec.window;
  if (window === null || !Number.isInteger(window) || window < w.min || window > w.max) {
    throw new BadRequestError('ALERT_WINDOW_INVALID', { min: w.min, max: w.max });
  }
}

// the window of the cases of a kind a threshold makes: changed before a time, written since one,
// a last good day not later than one, at most some free units, a time before which a campaign
// starts, the per cent a share of mails is over (the complaints: the thousandths)
export type AlertWindow = {
  before?: Date;
  since?: Date;
  until?: Date;
  percent?: number;
  permille?: number;
  expiresBy?: string;
  units?: number;
  // the days of a statement of return (the filters of the list of the statements count in days)
  days?: number;
  // the cases of a kind kept in redis, read before the snapshot: their ids and times
  ids?: string[];
  times?: string[];
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// the day so many days after a day of the calendar (yyyy-mm-dd)
const dayAfter = (day: string, days: number) => {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

// now by the clock of the app, today the day of the shop (shopToday)
export function alertWindowOf(
  kind: AdminAlertKind,
  threshold: number | null,
  now: number,
  today: string,
  window: number | null = null,
): AlertWindow {
  if (threshold === null) return {};

  switch (kind) {
    // a receipt not registered since a time before this one
    case 'receipts_not_issued':
      return { before: new Date(now - threshold * 60_000) };
    case 'tax_threshold_near':
      return { percent: threshold };
    // a rate that starts before this time
    case 'tax_rate_soon':
      return { until: new Date(now + threshold * DAY) };
    // so many refusals in the last days of the window
    case 'tax_parcel_limit_refusals':
      return { units: threshold, days: window ?? 1 };
    case 'shipped_orders_waiting':
    case 'pickup_not_collected':
    case 'shipped_without_tracking':
    case 'parcels_not_collected':
      return { before: new Date(now - threshold * DAY) };
    // the provider down since a time before this one
    case 'delivery_provider_down':
      return { before: new Date(now - threshold * 1000) };
    case 'returns_proof_waiting':
    case 'returns_goods_not_sent':
    case 'returns_money_late':
    case 'returns_goods_late':
      return { days: threshold };
    case 'low_stock':
      return { units: threshold };
    case 'expiring_batches':
      return { expiresBy: dayAfter(today, threshold) };
    case 'late_refunds':
    case 'disputes_lost':
    case 'fraud_warnings_shipped':
    case 'payment_fees_foreign':
      return { since: new Date(now - threshold * DAY) };
    case 'late_refunds_in_transit':
    case 'return_refunds_in_transit':
    case 'hand_refunds_in_transit':
    case 'compensation_refunds_in_transit':
    case 'dispute_refunds_in_transit':
      return { before: new Date(now - threshold * DAY) };
    case 'admin_actions':
      return { since: new Date(now - threshold * HOUR) };
    // the mails that did not arrive in the last hour, so many of them
    case 'shop_mails_bouncing':
      return { since: new Date(now - HOUR), units: threshold };
    // the shares are watched for SHARE_WATCH_DAYS after a campaign started
    case 'newsletter_undelivered':
    case 'newsletter_rejected':
      return { since: new Date(now - SHARE_WATCH_DAYS * DAY), percent: threshold };
    case 'newsletter_complaints':
      return { since: new Date(now - SHARE_WATCH_DAYS * DAY), permille: threshold };
    // the campaigns the limit called off in the last days
    case 'newsletter_cancelled_by_limit':
      return { since: new Date(now - threshold * DAY) };
    case 'newsletter_running_long':
      return { before: new Date(now - threshold * DAY) };
    case 'newsletter_starting_soon':
      return { until: new Date(now + threshold * HOUR) };
    default:
      return {};
  }
}
