import { SHARE_STATUSES } from '../../../newsletters/services/helpers/campaignShares.helper.js';

import type { OrderHoldReason } from '@helpers/orderHolds.js';
import type { ParcelCase } from '../../../orders/services/helpers/parcelCases.helper.js';
import type { MoneyRefundPurpose } from '../../../payments/services/helpers/moneyRefunds.helper.js';
import type { AdminAlertKind, AdminAlertListDto } from 'types/dto/admin.dto.js';
import type { AlertWindow } from './alertKinds.helper.js';

// the list of the app that shows the cases of each kind of alerts, with the filters of its window

const isoOf = (date: Date | undefined) => (date ?? new Date(0)).toISOString();

const CAMPAIGNS_PATH = '/api/newsletters/campaigns';
const REFUNDS_PATH = '/api/payments/refunds';
const DISPUTES_PATH = '/api/payments/disputes';

// the kinds of each refund in transit too long and failed, with the purpose of their refunds in the
// list of the refunds of the money journal
export const REFUND_ALERT_PURPOSES = {
  late_refunds_in_transit: 'late_payment',
  late_refunds_failed: 'late_payment',
  return_refunds_in_transit: 'return',
  return_refunds_failed: 'return',
  hand_refunds_in_transit: 'hand',
  hand_refunds_failed: 'hand',
  compensation_refunds_in_transit: 'compensation',
  compensation_refunds_failed: 'compensation',
  dispute_refunds_in_transit: 'dispute_remainder',
  dispute_refunds_failed: 'dispute_remainder',
} as const satisfies Partial<Record<AdminAlertKind, MoneyRefundPurpose>>;

// the case of the parcels behind each kind of the parcels that has no window
const PARCEL_CASE_OF = {
  parcels_void_pending: 'void_pending',
  parcels_coming_back: 'coming_back',
  parcels_problem: 'problem',
  parcels_lost: 'lost',
  parcels_ahead_of_order: 'ahead',
} as const satisfies Partial<Record<AdminAlertKind, ParcelCase>>;

// the paid orders root decides on, with what holds them
export const HELD_ORDER_ALERTS = {
  hand_refunds_to_decide: 'hand_refund',
  fraud_warnings: 'fraud_warning',
  payment_reviews: 'payment_review',
} as const satisfies Partial<Record<AdminAlertKind, OrderHoldReason>>;

// the paid orders held for the reason, the order paid earliest first: the buyer waits since they paid
// (each row names since when the hold waits, holds[].since)
const heldOrders = (reason: OrderHoldReason): AdminAlertListDto => ({
  path: '/api/orders',
  query: { statuses: 'paid', holds: reason, sortBy: 'paidAt', sortDir: 'asc' },
});

// the request to the list of the app with the cases of a kind, the most urgent first; the
// frontend adds a limit, its own sort or a filter of its rows. The stop of the worker and the stop of
// the sending worker have none
export function alertListOf(kind: AdminAlertKind, window: AlertWindow): AdminAlertListDto | null {
  switch (kind) {
    // an order held from its sending waits for the bank or for root, not for the shop to send it
    case 'paid_orders_waiting':
      return {
        path: '/api/orders',
        query: { statuses: 'paid', holds: 'none', sortBy: 'paidAt', sortDir: 'asc' },
      };
    case 'shipped_orders_waiting':
      return {
        path: '/api/orders',
        query: {
          statuses: 'shipped',
          deliveryMethod: 'manual,carrier',
          updatedTo: isoOf(window.before),
          sortBy: 'updatedAt',
          sortDir: 'asc',
        },
      };
    case 'pickup_not_collected':
      return {
        path: '/api/orders',
        query: {
          statuses: 'shipped',
          deliveryMethod: 'pickup',
          updatedTo: isoOf(window.before),
          sortBy: 'updatedAt',
          sortDir: 'asc',
        },
      };
    // the pickups the system refuses soon, the one ready the longest first
    case 'pickup_refusal_soon':
      return {
        path: '/api/orders',
        query: { pickups: 'refusal_due', sortBy: 'updatedAt', sortDir: 'asc' },
      };
    case 'shipped_without_cost':
      return {
        path: '/api/orders',
        query: {
          shippingCostMissing: 'true',
          sortBy: 'shippingCostMissingSince',
          sortDir: 'asc',
        },
      };
    case 'shipped_without_tracking':
      return {
        path: '/api/orders',
        query: {
          shippedWithoutNumber: 'true',
          shippedTo: isoOf(window.before),
          sortBy: 'updatedAt',
          sortDir: 'asc',
        },
      };
    // the parcels of the delivery provider that wait for an admin: the orders of the case, the paid
    // first first for the parcels not taken, the longest unchanged first for the others
    case 'parcels_not_collected':
      return {
        path: '/api/orders',
        query: {
          parcels: 'not_collected',
          parcelsMadeTo: isoOf(window.before),
          sortBy: 'paidAt',
          sortDir: 'asc',
        },
      };
    case 'parcels_void_pending':
    case 'parcels_coming_back':
    case 'parcels_problem':
    case 'parcels_lost':
    case 'parcels_ahead_of_order':
      return {
        path: '/api/orders',
        query: { parcels: PARCEL_CASE_OF[kind], sortBy: 'updatedAt', sortDir: 'asc' },
      };
    // the refunds of the money journal: the list counts them with the same filters
    // (moneyRefunds.helper.ts is the rule of its rows), those asked before the days of the threshold
    // and not told sent, and the failures that wait for the shop
    case 'late_refunds':
      return { path: REFUNDS_PATH, query: { purpose: 'late_payment', from: isoOf(window.since) } };
    case 'late_refunds_in_transit':
    case 'return_refunds_in_transit':
    case 'hand_refunds_in_transit':
    case 'compensation_refunds_in_transit':
    case 'dispute_refunds_in_transit':
      return {
        path: REFUNDS_PATH,
        query: {
          purpose: REFUND_ALERT_PURPOSES[kind],
          state: 'in_transit',
          to: isoOf(window.before),
        },
      };
    case 'late_refunds_failed':
    case 'return_refunds_failed':
    case 'hand_refunds_failed':
    case 'compensation_refunds_failed':
    case 'dispute_refunds_failed':
      return {
        path: REFUNDS_PATH,
        query: { purpose: REFUND_ALERT_PURPOSES[kind], state: 'failed' },
      };
    // root: the refunds made by hand that wait for root to say what they were for
    case 'hand_refunds_to_explain':
      return {
        path: REFUNDS_PATH,
        query: { purpose: 'hand', state: 'unassigned', need: 'explain' },
      };
    // root: the paid orders held for what root decides on, or until the review of the provider ends
    case 'hand_refunds_to_decide':
    case 'fraud_warnings':
    case 'payment_reviews':
      return heldOrders(HELD_ORDER_ALERTS[kind]);
    // root: the orders sent the provider warned of (newest orders first, the default of the list)
    case 'fraud_warnings_shipped':
      return { path: '/api/orders', query: { fraudWarnedFrom: isoOf(window.since) } };
    // the disputes and the inquiries of the bank: the list puts the nearest date due first and marks
    // the ones of an order with an open statement (returnOpen)
    case 'disputes_to_answer':
      return { path: DISPUTES_PATH, query: { toAnswer: 'true' } };
    case 'disputes_lost':
      return { path: DISPUTES_PATH, query: { status: 'lost', closedFrom: isoOf(window.since) } };
    // root: what a bank took for a dispute lost waits for the decision of what it was for
    case 'bank_money_to_decide':
      return { path: DISPUTES_PATH, query: { status: 'lost', moneyUndecided: 'true' } };
    // root: the statements whose money does not fit in the payment, and the ones of an order whose
    // money already with the buyer gave more than its statements took
    case 'returns_money_short':
      return { path: '/api/returns', query: { state: 'open', moneyShort: 'true' } };
    // the statements whose money waits for root or an admin with the right of the money
    case 'returns_money_to_send':
      return {
        path: '/api/returns',
        query: { state: 'open', moneyAwaitsManager: 'true', sortBy: 'statedAt', sortDir: 'asc' },
      };
    // the cases of the statements of return are statements: the list of the statements counts
    // them with the same filters (returnFilters.helper.ts)
    case 'returns_manual_check':
      return {
        path: '/api/returns',
        query: {
          state: 'open',
          source: 'form_manual',
          accepted: 'false',
          sortBy: 'statedAt',
          sortDir: 'asc',
        },
      };
    case 'returns_proof_waiting':
      return {
        path: '/api/returns',
        query: {
          state: 'open',
          goods: 'proof_provided',
          proofOlderThanDays: String(window.days ?? 0),
          sortBy: 'statedAt',
          sortDir: 'asc',
        },
      };
    case 'returns_goods_not_sent':
      return {
        path: '/api/returns',
        query: {
          state: 'open',
          goods: 'waiting_no_proof',
          olderThanDays: String(window.days ?? 0),
          sortBy: 'statedAt',
          sortDir: 'asc',
        },
      };
    // the money held by a dispute of the payment or by a refund made by hand that waits for root is
    // not late for the shop: the bank or root acts on it
    case 'returns_money_late':
      return {
        path: '/api/returns',
        query: {
          state: 'open',
          moneyDueForDays: String(window.days ?? 0),
          moneyHeld: 'false',
          sortBy: 'statedAt',
          sortDir: 'asc',
        },
      };
    case 'returns_goods_late':
      return {
        path: '/api/returns',
        query: {
          state: 'open',
          paidAheadForDays: String(window.days ?? 0),
          sortBy: 'statedAt',
          sortDir: 'asc',
        },
      };
    // the cases of the alerts of the variants (the stock, the shipping data, the required
    // characteristics) are variants: each variant has a row of its own in the list (group=false),
    // the alert counts what its list shows
    case 'out_of_stock':
      return {
        path: '/api/products',
        query: { maxStock: '0', group: 'false', sort: 'popularity', order: 'desc' },
      };
    case 'low_stock':
      return {
        path: '/api/products',
        query: {
          inStock: 'true',
          maxStock: String(window.units ?? 0),
          group: 'false',
          sort: 'stock',
          order: 'asc',
        },
      };
    case 'products_without_shipping_data':
      return {
        path: '/api/products',
        query: { withoutShippingData: 'true', group: 'false', sort: 'popularity', order: 'desc' },
      };
    case 'variants_missing_required':
      return {
        path: '/api/products',
        query: { missingRequired: 'true', group: 'false', sort: 'popularity', order: 'desc' },
      };
    // the cases are products, the rows of the list are products (a filter of a product leaves them
    // so), so the total of the list is the count of the alert
    case 'products_hidden_from_buyers':
      return {
        path: '/api/products',
        query: { hiddenFromBuyers: 'true', sort: 'popularity', order: 'desc' },
      };
    case 'expiring_batches':
      return {
        path: '/api/admin/stock/batches',
        query: {
          inStock: 'true',
          expired: 'false',
          expiresBy: window.expiresBy ?? '',
          sortBy: 'expiresAt',
          sortOrder: 'asc',
        },
      };
    case 'expired_batches':
      return {
        path: '/api/admin/stock/batches',
        query: { inStock: 'true', expired: 'true', sortBy: 'expiresAt', sortOrder: 'asc' },
      };
    case 'chats_waiting':
      return { path: '/api/chat/admin/threads', query: { queue: 'unread' } };
    // the mails of the buyers that did not arrive, each apart, the oldest first; for root the ones
    // of the last hour
    case 'buyer_mails_bounced':
      return { path: '/api/orders/bounced-mails', query: {} };
    case 'shop_mails_bouncing':
      return { path: '/api/orders/bounced-mails', query: { from: isoOf(window.since) } };
    // the lines of the money journal whose fee came in another currency in the days of the alert
    case 'payment_fees_foreign':
      return {
        path: '/api/admin/money-log',
        query: { feeForeign: 'true', feeFrom: isoOf(window.since) },
      };
    // no list: the stalled workers and the provider down are one state each
    case 'worker_stalled':
    case 'delivery_provider_down':
      return null;
    // the lines of the journal of the system that failed: GET /api/admin/system-log
    case 'automation_failed':
      return {
        path: '/api/admin/system-log',
        query: { outcome: 'failed' },
      };
    // the fields of the data of the shop root has not set yet (missingShopSettingsFields): the
    // list names them, its length is the count of the alert; root fills them in with
    // PUT /api/root/shop-settings
    case 'shop_settings_incomplete':
      return { path: '/api/admin/shop-settings/missing', query: {} };
    // root: a change of the tax of the shop itself waits for the orders waiting for their payment,
    // one state; the data of the shop names it (vatPayerNext)
    case 'tax_vat_change_pending':
      return { path: '/api/admin/shop-settings', query: {} };
    // the language of the shop (shopLocale) has no dictionary any more (src/locales): a deploy
    // that dropped a file after root set the language, not a list of rows either
    case 'shop_locale_missing':
      return null;
    case 'admin_actions':
      return {
        path: '/api/admin/audit-log',
        query: { actorRole: 'ADMIN', from: isoOf(window.since) },
      };
    // the cases of the newsletters are campaigns: the list of the campaigns counts them with the
    // same filters (campaignShares.helper.ts is the rule of the shares)
    case 'newsletter_undelivered':
      return {
        path: CAMPAIGNS_PATH,
        query: {
          status: SHARE_STATUSES.join(','),
          startedFrom: isoOf(window.since),
          undeliveredOver: String(window.percent ?? 0),
        },
      };
    case 'newsletter_rejected':
      return {
        path: CAMPAIGNS_PATH,
        query: {
          status: SHARE_STATUSES.join(','),
          startedFrom: isoOf(window.since),
          rejectedOver: String(window.percent ?? 0),
        },
      };
    case 'newsletter_complaints':
      return {
        path: CAMPAIGNS_PATH,
        query: {
          status: SHARE_STATUSES.join(','),
          startedFrom: isoOf(window.since),
          complaintsOver: String(window.permille ?? 0),
        },
      };
    case 'newsletter_running_long':
      return {
        path: CAMPAIGNS_PATH,
        query: { status: 'sending', startedTo: isoOf(window.before) },
      };
    case 'newsletter_starting_soon':
      return {
        path: CAMPAIGNS_PATH,
        query: { status: 'scheduled', scheduledTo: isoOf(window.until) },
      };
    case 'newsletter_cancelled_by_limit':
      return {
        path: CAMPAIGNS_PATH,
        query: { status: 'cancelled', cancelReason: 'limit', cancelledFrom: isoOf(window.since) },
      };
    // the stop of the sending worker is one state, not a list of rows
    case 'newsletter_sending_halted':
      return null;
    // the tax of the countries: the records of the countries, where root reads the threshold, the
    // limit of a parcel and the rates (GET /api/root/countries)
    case 'tax_threshold_near':
    case 'tax_threshold_passed':
    case 'tax_threshold_dropped':
    case 'tax_sales_stopped':
    case 'tax_parcel_limit_refusals':
    case 'tax_rate_soon':
    case 'tax_threshold_period_ended':
      return { path: '/api/root/countries', query: {} };
    // the receipts are documents of their orders (GET /api/orders/:orderId/documents): the orders
    // that have one, the one waiting since before the threshold or refused, the order paid earliest first
    case 'receipts_not_issued':
      return {
        path: '/api/orders',
        query: {
          receipts: 'pending',
          receiptsMadeTo: isoOf(window.before),
          sortBy: 'paidAt',
          sortDir: 'asc',
        },
      };
    case 'receipts_refused':
      return {
        path: '/api/orders',
        query: { receipts: 'refused', sortBy: 'paidAt', sortDir: 'asc' },
      };
  }
}
