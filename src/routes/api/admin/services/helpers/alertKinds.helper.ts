import { BadRequestError, NotFoundError } from '@utils/errors.js';

import {
  SHARE_UNITS,
  SHARE_WATCH_DAYS,
} from '../../../newsletters/services/helpers/campaignShares.helper.js';

import type {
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
  'shipped_without_cost',
  'shipped_without_tracking',
  // the parcels of the delivery provider that wait for an admin (parcelCases.helper.ts)
  'parcels_not_collected',
  'parcels_void_pending',
  'parcels_coming_back',
  'parcels_lost',
  'parcels_ahead_of_order',
  'out_of_stock',
  'low_stock',
  'products_without_shipping_data',
  'variants_missing_required',
  'products_hidden_from_buyers',
  'expiring_batches',
  'expired_batches',
  'chats_waiting',
  // the money of the payments, each kind of refund apart (each admin follows the ones of their work): the late payments given
  // back, then each kind of refund in transit too long and failed, then the disputes at the bank
  'late_refunds',
  'late_refunds_in_transit',
  'late_refunds_failed',
  'return_refunds_in_transit',
  'return_refunds_failed',
  'dispute_refunds_in_transit',
  'disputes_to_answer',
  'disputes_lost',
  'returns_manual_check',
  'returns_proof_waiting',
  'returns_goods_not_sent',
  'returns_money_late',
  'returns_goods_late',
  'worker_stalled',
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

// the kinds of the money that root decides on, and so does an admin root allowed to handle the money
// (a refund made by hand to explain, to tie to a statement, an order not sent part of which came back
// by hand to decide on, the checks of a payment the provider asks for; each follows them for
// themselves, a case goes for all of them once one acts)
export const MONEY_ALERT_KINDS = [
  // the refunds made by hand in transit too long and failed, the compensations of the app the same,
  // the refusal of the rest after a dispute lost (root and a
  // money admin send them another way)
  'hand_refunds_in_transit',
  'hand_refunds_failed',
  'compensation_refunds_in_transit',
  'compensation_refunds_failed',
  'dispute_refunds_failed',
  // what a bank took for a dispute lost on an order sent waits for the decision, a statement
  // whose money does not fit in what is left of the payment, money already with the buyer for goods
  // no statement owes any more
  'bank_money_to_decide',
  'returns_money_short',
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
// for it), and
// what only informs: the orders refused within the limit of a parcel, a rate that starts soon, the
// period of a threshold that ended (its sales start from 0)
export const ROOT_ALERT_KINDS = [
  'admin_actions',
  'tax_threshold_near',
  'tax_threshold_passed',
  'tax_threshold_dropped',
  'tax_sales_stopped',
  'tax_parcel_limit_refusals',
  'tax_rate_soon',
  'tax_threshold_period_ended',
] as const satisfies readonly AdminAlertKind[];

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
  // a send the shop owes something for, whose cost is not written for so many days
  shipped_without_cost: { unit: 'days', min: 1, max: 365 },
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
  // root: the lines the admins wrote in so many last hours
  admin_actions: { unit: 'hours', min: 1, max: 720 },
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
    case 'shipped_without_cost':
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
      return { since: new Date(now - threshold * DAY) };
    case 'late_refunds_in_transit':
    case 'return_refunds_in_transit':
    case 'hand_refunds_in_transit':
    case 'compensation_refunds_in_transit':
    case 'dispute_refunds_in_transit':
      return { before: new Date(now - threshold * DAY) };
    case 'admin_actions':
      return { since: new Date(now - threshold * HOUR) };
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

// the worker is pulsing when it ran within the seconds of the threshold; one that started and
// never ran, or ran long ago, has stopped. A server that never started it (the tests) has no
// worker to stop
export function workerStalled(
  state: { startedAt: Date | null; lastRunAt: Date | null },
  stallSeconds: number,
  now = Date.now(),
): boolean {
  if (!state.startedAt) return false;
  const last = state.lastRunAt ?? state.startedAt;
  return now - last.getTime() > stallSeconds * 1000;
}
