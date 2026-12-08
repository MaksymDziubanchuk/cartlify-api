import { Prisma } from '@prisma/client';
import { thresholdCycleOf } from '@config/shopCountries.js';

import {
  FREE_STOCK_SQL,
  visibleSql,
} from '../../../products/services/helpers/getAllProducts.helper.js';
import {
  SHARE_STATUSES,
  shareCondition,
  type CampaignShare,
} from '../../../newsletters/services/helpers/campaignShares.helper.js';
import {
  parcelCaseSql,
  type ParcelAlertCase,
} from '../../../orders/services/helpers/parcelCases.helper.js';
import { PICKUP_REFUSAL_DUE } from '../../../orders/services/helpers/pickupRefusal.helper.js';
import { andOf, returnConditions } from '../../../returns/services/helpers/returnFilters.helper.js';
import { BOUNCED_MAILS } from '../../../orders/services/bouncedMails.service.js';
import {
  MONEY_REFUNDS,
  moneyRefundConditions,
  type MoneyRefundFilters,
} from '../../../payments/services/helpers/moneyRefunds.helper.js';
import { disputeConditions } from '../../../payments/services/listDisputes.service.js';
import { utcTime } from './accountingSql.helper.js';
import { type AlertWindow } from './alertKinds.helper.js';
import { HELD_ORDER_ALERTS, REFUND_ALERT_PURPOSES } from './alertLists.helper.js';

import type { DeliveryMethodName } from '@config/deliveryMethods.js';
import type { OrderHoldReason } from '@helpers/orderHolds.js';
import type { AdminAlertKind } from 'types/dto/admin.dto.js';

// the cases behind each kind of alerts, and how they are counted

type Db = Prisma.TransactionClient;

// the kinds whose cases have an id an admin can put aside: all but the stop of the worker, the
// empty fields of the data of the shop, its missing dictionary and the stop of the sending worker of
// the newsletters, which are a single state, not a list of rows
export type CaseKind = Exclude<
  AdminAlertKind,
  | 'worker_stalled'
  | 'automation_failed'
  | 'payment_fees_foreign'
  | 'delivery_provider_down'
  | 'shop_settings_incomplete'
  | 'shop_locale_missing'
  | 'newsletter_sending_halted'
  | 'tax_vat_change_pending'
  | 'shop_mails_bouncing'
>;

const SINGLE_STATE_KINDS = new Set<AdminAlertKind>([
  'worker_stalled',
  'automation_failed',
  'payment_fees_foreign',
  'delivery_provider_down',
  'shop_settings_incomplete',
  'shop_locale_missing',
  'newsletter_sending_halted',
  'tax_vat_change_pending',
  'shop_mails_bouncing',
]);

export const isCaseKind = (kind: AdminAlertKind): kind is CaseKind => !SINGLE_STATE_KINDS.has(kind);

// the cases of a kind: the rows they are read from (t, t.id the id of a case) and the ones that
// wait, in the window of the threshold; the same conditions as the filters of the list the
// alert names (alertListOf)
type Cases = { from: Prisma.Sql; where: Prisma.Sql };

const ORDERS = Prisma.sql`from cartlify.orders as t`;

const RETURNS = Prisma.sql`from cartlify.returns as t`;

const BATCHES = Prisma.sql`from cartlify.product_batches as t`;

const LOG = Prisma.sql`from cartlify.admin_audit_log as t`;

// the variants of the products of the catalog with their free units, the number the catalog shows
// as stock. A case is a variant: t.id is its id. A variant taken out of sale is none of the cases
// of the kinds that count variants (the stock and the shipping data); its batches still are cases
// of the kinds that count batches
const VARIANTS = Prisma.sql`from (
    select v.id, v."deletedAt", v."weightGrams", v."lengthMm", ${FREE_STOCK_SQL} as free
    from cartlify.product_variants as v
    join cartlify.products as p on p.id = v."productId"
    where p."deletedAt" is null
  ) as t`;

// the variants that lack a characteristic their category requires: the view of the database is the
// one place of the rule, the admin list (missingRequired) reads it too. A case is a variant: t.id is
// its id, whatever number of characteristics it lacks
const MISSING_REQUIRED = Prisma.sql`from (
    select distinct m.variant_id as id from cartlify.variants_missing_required as m
  ) as t`;

// the products of the catalog a buyer sees none of the variants of: no variant that is alive and
// shows a picture (the rule of the list of a buyer, visibleSql). A product removed from the catalog
// is none of them: it was removed on purpose. A case is a product: t.id is its id
const HIDDEN_PRODUCTS = Prisma.sql`from cartlify.products as t`;

// the campaigns of the newsletters; the alerts of the shares watch the campaigns that go out and the
// ones that started in the window (campaignShares.helper.ts is the rule of the shares, the list of
// the campaigns reads it too)
const CAMPAIGNS = Prisma.sql`from cartlify.newsletter_campaigns as t`;

// the share of the complaints is told in thousandths (window.permille), the others in per cent
const sharedCases =
  (share: CampaignShare) =>
  (window: AlertWindow): Cases => ({
    from: CAMPAIGNS,
    where: Prisma.sql`t.status = any(${[...SHARE_STATUSES]}::cartlify."NewsletterCampaignStatus"[])
      and t."startedAt" >= ${utcTime(window.since ?? new Date(0))}
      and ${shareCondition(share, (share === 'complaints' ? window.permille : window.percent) ?? 0)}`,
  });

// the order is delivered by one of the methods: the delivery row of the order says it
const deliveryMethodIs = (...methods: DeliveryMethodName[]) => Prisma.sql`exists (
    select 1 from cartlify.order_deliveries d
    where d."orderId" = t.id and d.method = any(${methods}::cartlify."DeliveryMethod"[])
  )`;

// the orders of a case of the parcels of the delivery provider (the filter parcels of the list of
// orders)
const parcelCases =
  (kind: ParcelAlertCase) =>
  (window: AlertWindow): Cases => ({
    from: ORDERS,
    where: parcelCaseSql(kind, window.before),
  });

// the cases of a kind about the statements of return: the statements of the filters of the list
const returnCases = (filters: Parameters<typeof returnConditions>[0]): Cases => ({
  from: RETURNS,
  where: andOf(returnConditions(filters, 't', Date.now())),
});

// the cases of a kind about the refunds of the money journal: the refunds of the filters of their list
// (a case is a refund: t.id is its first line). Every kind reads all the refunds, so they are counted
// in one pass over them
const REFUNDS = Prisma.sql`from ${MONEY_REFUNDS} as t`;

const refundCases = (filters: MoneyRefundFilters): Cases => ({
  from: REFUNDS,
  where: moneyRefundConditions(filters),
});

// the refunds of a kind asked before the time and not told sent, and its failures that wait for the
// shop
const refundsInTransit = (kind: keyof typeof REFUND_ALERT_PURPOSES) => (window: AlertWindow) =>
  refundCases({
    purpose: REFUND_ALERT_PURPOSES[kind],
    state: 'in_transit',
    to: window.before ?? new Date(0),
  });

const refundsFailed = (kind: keyof typeof REFUND_ALERT_PURPOSES) => () =>
  refundCases({ purpose: REFUND_ALERT_PURPOSES[kind], state: 'failed' });

// the cases of a kind about the disputes: the disputes of the filters of their list (a case is a
// dispute: t.id is its id)
const disputeCases = (filters: Parameters<typeof disputeConditions>[0]): Cases => ({
  from: Prisma.sql`from cartlify.payment_disputes as t`,
  where: disputeConditions(filters, 't'),
});

// the paid orders something of the reason holds from their sending, the filters holds and statuses
// of the list of orders (an element of the list holds with the reason)
const holdOf = (reason: OrderHoldReason) =>
  Prisma.sql`t.holds @> ${JSON.stringify([{ reason }])}::jsonb`;

const heldOrders = (kind: keyof typeof HELD_ORDER_ALERTS) => (): Cases => ({
  from: ORDERS,
  where: Prisma.sql`t.status = 'paid'::cartlify."OrderStatus" and ${holdOf(HELD_ORDER_ALERTS[kind])}`,
});

// the receipts of the documents (docs/taxes.md): a case is a receipt
const RECEIPTS = Prisma.sql`from cartlify.tax_documents as t`;

const RECEIPT_KINDS = Prisma.sql`t.kind in ('receipt'::cartlify."TaxDocumentKind", 'return_receipt'::cartlify."TaxDocumentKind")`;

const NOW_UTC = Prisma.sql`(now() at time zone 'UTC')`;

// the starts of the cycles of the thresholds now, in the time zone of the shop (thresholdCycleOf):
// of a year by the month it starts (the 12 of them, in the order of the months), and of the last 12
// months; the database reads the one of each threshold
function cyclesNow(at: Date) {
  const years = Array.from(
    { length: 12 },
    (_, i) => thresholdCycleOf({ period: 'year', startMonth: i + 1 }, at).from,
  );
  return {
    years: years.map((one) => one.toISOString().slice(0, 23)),
    rolling: thresholdCycleOf({ period: 'rolling_12', startMonth: null }, at)
      .from.toISOString()
      .slice(0, 23),
  };
}

// the thresholds of the tax of the countries, each with the sales of its cycle (tax_threshold_sales,
// the count the confirmation takes): a case is a threshold, of a group of countries or of one (t.id
// the first of its countries), with its amount, whether the shop is registered in a country of it,
// its period, the start of its cycle and whether the last 12 months hold the tax of the recipient
// (thresholdHeldAt after thresholdInitialFrom)
const thresholdsSales = (at: Date) => {
  const cycles = cyclesNow(at);
  return Prisma.sql`from (
    select k.id, k.amount, k.registered, k.period, k.held, k.cycle_from, s.sales
    from (
      select min(c.country) as id,
             min(c."thresholdAmount") as amount,
             bool_or(c.registered) as registered,
             bool_and(coalesce(c."thresholdWithVat", false)) as with_vat,
             array_agg(c.country order by c.country) as countries,
             min(c."thresholdPeriod"::text) as period,
             bool_or(c."thresholdHeldAt" is not null
                     and (c."thresholdInitialFrom" is null or c."thresholdHeldAt" > c."thresholdInitialFrom")) as held,
             min(case when c."thresholdPeriod" = 'rolling_12'::cartlify."ThresholdPeriod"
                      then ${cycles.rolling}::timestamp
                      else (${cycles.years}::timestamp[])[coalesce(c."thresholdStartMonth", 1)] end) as cycle_from
      from cartlify.shop_countries as c
      where c."thresholdAmount" is not null
      group by coalesce('group:' || c."thresholdGroup", 'country:' || c.country)
    ) as k
    cross join lateral (
      select cartlify.tax_threshold_sales(k.countries, k.cycle_from, null, k.with_vat) as sales
    ) as s
  ) as t`;
};

// the rates of the countries that start later: a case is an entry (t.id the country, the group and
// the minute of the start), t.at its start
const RATES_AHEAD = Prisma.sql`from (
    select c.country || '-' || coalesce(e ->> 'group', 'main') || '-'
             || to_char((e ->> 'from')::timestamp, 'YYYYMMDDHH24MI') as id,
           (e ->> 'from')::timestamp as at
    from cartlify.shop_countries as c
    cross join lateral jsonb_array_elements(c.rates) as e
    where e ->> 'from' is not null
  ) as t`;

// the cycles of a year of the thresholds that started: a case is a threshold and the start of its
// cycle (t.id the first of its countries and the second of the start, t.at the start); the last 12
// months have no cycle that ends
const periodsEnded = (at: Date) => {
  const cycles = cyclesNow(at);
  return Prisma.sql`from (
    select min(c.country) || '-' || to_char(p.at, 'YYYYMMDDHH24MISS') as id,
           p.at
    from cartlify.shop_countries as c
    cross join lateral (
      select (${cycles.years}::timestamp[])[coalesce(c."thresholdStartMonth", 1)] as at
    ) as p
    where c."thresholdAmount" is not null and c."thresholdPeriod" = 'year'::cartlify."ThresholdPeriod"
    group by coalesce('group:' || c."thresholdGroup", 'country:' || c.country), p.at
  ) as t`;
};

// the sales the thresholds stopped (note_sales_stopped): a case is a threshold (t.id the first of its
// countries) whose stop is of its period now: of the year in force, or of the last 12 months
const salesStopped = (at: Date) => {
  const cycles = cyclesNow(at);
  return Prisma.sql`from (
    select min(c.country) as id,
           max(c."salesStoppedAt") filter (where
             case when c."thresholdPeriod" = 'rolling_12'::cartlify."ThresholdPeriod"
                  then c."salesStoppedAt" >= ${cycles.rolling}::timestamp
                  else c."salesStoppedFrom" = (${cycles.years}::timestamp[])[coalesce(c."thresholdStartMonth", 1)]
             end) as at
    from cartlify.shop_countries as c
    where c."thresholdAmount" is not null
    group by coalesce('group:' || c."thresholdGroup", 'country:' || c.country)
  ) as t`;
};

// the cases kept in redis (taxAlerts.helper.ts), read before the snapshot: their ids and times
const casesOfRedis = (window: AlertWindow): Cases => ({
  from: Prisma.sql`from unnest(${window.ids ?? []}::text[], ${window.times ?? []}::timestamp[]) as t(id, at)`,
  where: window.since ? Prisma.sql`t.at > ${utcTime(window.since)}` : Prisma.sql`true`,
});

// a kind that only informs counts what came after the person closed it
const after = (window: AlertWindow) =>
  window.since ? Prisma.sql`t.at > ${utcTime(window.since)}` : Prisma.sql`true`;

const CASES: Record<CaseKind, (window: AlertWindow) => Cases> = {
  // paid, to be shipped: nothing holds it (a dispute, a refund made by hand, a check of the payment
  // waits for the bank or for root; the filter holds=none of the list of orders)
  paid_orders_waiting: () => ({
    from: ORDERS,
    where: Prisma.sql`t.status = 'paid'::cartlify."OrderStatus" and t.holds = '[]'::jsonb`,
  }),
  // sent by hand or by a carrier long ago and not delivered yet
  shipped_orders_waiting: (window) => ({
    from: ORDERS,
    where: Prisma.sql`t.status = 'shipped'::cartlify."OrderStatus"
      and t."updatedAt" < ${utcTime(window.before ?? new Date(0))}
      and ${deliveryMethodIs('manual', 'carrier')}`,
  }),
  // a pickup ready long ago and not collected yet
  pickup_not_collected: (window) => ({
    from: ORDERS,
    where: Prisma.sql`t.status = 'shipped'::cartlify."OrderStatus"
      and t."updatedAt" < ${utcTime(window.before ?? new Date(0))}
      and ${deliveryMethodIs('pickup')}`,
  }),
  // a pickup whose buyer was reminded to collect it: the system refuses it as many days later
  // (pickups.service.ts), whatever the shop did with it; told at once, no threshold (a pickup
  // handed over and not marked collected would go back by itself, fable-final-3, V1)
  pickup_refusal_soon: () => ({ from: ORDERS, where: PICKUP_REFUSAL_DUE }),
  // orders with a send whose cost is not written: no line of the money journal of what the shop
  // pays the carrier names the send (the filter shippingCostMissing of the list of orders); a voided
  // parcel of the delivery provider is owed nothing. The cost waits for a person with the right of
  // the money: a case at once
  shipped_without_cost: () => ({
    from: ORDERS,
    where: Prisma.sql`exists (
      select 1 from cartlify.order_shipments s
      where s."orderId" = t.id and s."returnId" is null
        and s.state <> 'voided'::cartlify."ParcelState"
        and not exists (
          select 1 from cartlify.money_log l
          where l."orderShipmentId" = s.id and l.purpose = 'shipping'::cartlify."MoneyPurpose"
            and l.method is null
        )
    )`,
  }),
  // shipped by hand, the send on its way has no tracking number and was sent so many days ago
  // (the filters shippedWithoutNumber and shippedTo of the list of orders)
  shipped_without_tracking: (window) => ({
    from: ORDERS,
    where: Prisma.sql`t.status = 'shipped'::cartlify."OrderStatus"
      and exists (
        select 1 from cartlify.order_shipments s
        where s."orderId" = t.id and s."returnId" is null
          and s."trackingNumber" is null
          and s."shippedAt" < ${utcTime(window.before ?? new Date(0))}
      )`,
  }),
  // the parcels of the delivery provider that wait for an admin: one made before the time and not
  // taken, one waiting for its void, one coming back or lost with units no statement holds, parcels
  // ahead of their order (parcelCases.helper.ts)
  parcels_not_collected: parcelCases('not_collected'),
  parcels_void_pending: parcelCases('void_pending'),
  parcels_coming_back: parcelCases('coming_back'),
  parcels_problem: parcelCases('problem'),
  parcels_lost: parcelCases('lost'),
  parcels_ahead_of_order: parcelCases('ahead'),
  // the refunds of the late payments the shop gave back, that came to their state since the time:
  // the buyer may ask
  late_refunds: (window) =>
    refundCases({ purpose: 'late_payment', from: window.since ?? new Date(0) }),
  // each kind of refund apart: asked before the time and not told sent or failed, and failed while
  // the shop has to act on it (a failure the bank settles waits for the dispute, moneyRefunds.helper.ts)
  late_refunds_in_transit: refundsInTransit('late_refunds_in_transit'),
  late_refunds_failed: refundsFailed('late_refunds_failed'),
  return_refunds_in_transit: refundsInTransit('return_refunds_in_transit'),
  return_refunds_failed: refundsFailed('return_refunds_failed'),
  hand_refunds_in_transit: refundsInTransit('hand_refunds_in_transit'),
  hand_refunds_failed: refundsFailed('hand_refunds_failed'),
  compensation_refunds_in_transit: refundsInTransit('compensation_refunds_in_transit'),
  compensation_refunds_failed: refundsFailed('compensation_refunds_failed'),
  dispute_refunds_in_transit: refundsInTransit('dispute_refunds_in_transit'),
  dispute_refunds_failed: refundsFailed('dispute_refunds_failed'),
  // the disputes and inquiries of the bank open with no evidence submitted, and the ones lost since
  // the time
  disputes_to_answer: () => disputeCases({ toAnswer: true }),
  disputes_lost: (window) =>
    disputeCases({ statuses: ['lost'], closedFrom: window.since ?? new Date(0) }),
  // root: what a bank took for a dispute lost waits for the decision of what it was for
  bank_money_to_decide: () => disputeCases({ statuses: ['lost'], moneyUndecided: true }),
  // root: the statements whose money does not fit in what is left of the payment, and the ones of an
  // order whose money already with the buyer gave more than its statements took
  returns_money_short: () => returnCases({ state: 'open', moneyShort: true }),
  // the money of a row on the shelf waits for root or an admin with the right: an admin without it
  // put the goods there (return_items."moneyAwaitsManager")
  returns_money_to_send: () => returnCases({ state: 'open', moneyAwaitsManager: true }),
  // statements of return: the same conditions as the filters of the list of the statements
  returns_manual_check: () =>
    returnCases({ state: 'open', source: 'form_manual', accepted: false }),
  returns_proof_waiting: (window) =>
    returnCases({
      state: 'open',
      goods: 'proof_provided',
      proofOlderThanDays: window.days ?? 0,
    }),
  returns_goods_not_sent: (window) =>
    returnCases({ state: 'open', goods: 'waiting_no_proof', olderThanDays: window.days ?? 0 }),
  returns_money_late: (window) =>
    returnCases({ state: 'open', moneyDueForDays: window.days ?? 0, moneyHeld: false }),
  returns_goods_late: (window) =>
    returnCases({ state: 'open', paidAheadForDays: window.days ?? 0 }),
  // variants of the catalog with no free units
  out_of_stock: () => ({
    from: VARIANTS,
    where: Prisma.sql`t."deletedAt" is null and t.free = 0`,
  }),
  // variants of the catalog with few free units
  low_stock: (window) => ({
    from: VARIANTS,
    where: Prisma.sql`t."deletedAt" is null and t.free >= 1 and t.free <= ${window.units ?? 0}`,
  }),
  // variants of the catalog that lack the weight or the sizes (the sizes come all three or none)
  products_without_shipping_data: () => ({
    from: VARIANTS,
    where: Prisma.sql`t."deletedAt" is null and (t."weightGrams" is null or t."lengthMm" is null)`,
  }),
  // variants that lack a value of a characteristic their category requires
  variants_missing_required: () => ({
    from: MISSING_REQUIRED,
    where: Prisma.sql`true`,
  }),
  // products of the catalog none of whose variants a buyer sees
  products_hidden_from_buyers: () => ({
    from: HIDDEN_PRODUCTS,
    where: Prisma.sql`t."deletedAt" is null and not exists (
      select 1 from cartlify.product_variants as hv
      where hv."productId" = t.id and ${visibleSql('hv')}
    )`,
  }),
  // batches with units whose last good day is near, by the day of the shop
  expiring_batches: (window) => ({
    from: BATCHES,
    where: Prisma.sql`t.remaining > 0 and t."expiresAt" >= cartlify.shop_today()
      and t."expiresAt" <= ${window.expiresBy ?? '1970-01-01'}::date`,
  }),
  // batches with units that are over: to be written off
  expired_batches: () => ({
    from: BATCHES,
    where: Prisma.sql`t.remaining > 0 and t."expiresAt" < cartlify.shop_today()`,
  }),
  // the mails of the buyers that did not arrive: a case is a mail (t.id order-<id>-<kind>,
  // return-<id>-<kind>), the list of them counts them all
  buyer_mails_bounced: () => ({
    from: Prisma.sql`from ${BOUNCED_MAILS} as t`,
    where: Prisma.sql`true`,
  }),
  // chats with a message no admin has read
  chats_waiting: () => ({
    from: Prisma.sql`from cartlify.chat_threads as t`,
    where: Prisma.sql`t.type = 'admin'::cartlify."ChatType" and t.status = 'open'::cartlify."ChatStatus"
      and t."adminUnreadSince" is not null`,
  }),
  // the newsletters: campaigns whose mails did not arrive, were not taken or were complained of
  newsletter_undelivered: sharedCases('undelivered'),
  newsletter_rejected: sharedCases('rejected'),
  newsletter_complaints: sharedCases('complaints'),
  // a campaign that goes out and started before the time
  newsletter_running_long: (window) => ({
    from: CAMPAIGNS,
    where: Prisma.sql`t.status = 'sending'::cartlify."NewsletterCampaignStatus"
      and t."startedAt" < ${utcTime(window.before ?? new Date(0))}`,
  }),
  // a campaign scheduled to start before the time, one whose time has passed included: it waits
  newsletter_starting_soon: (window) => ({
    from: CAMPAIGNS,
    where: Prisma.sql`t.status = 'scheduled'::cartlify."NewsletterCampaignStatus"
      and t."scheduledAt" < ${utcTime(window.until ?? new Date(0))}`,
  }),
  // a campaign the limit of the campaigns called off (not a manager), since the time
  newsletter_cancelled_by_limit: (window) => ({
    from: CAMPAIGNS,
    where: Prisma.sql`t.status = 'cancelled'::cartlify."NewsletterCampaignStatus"
      and t."cancelReason" = 'limit'::cartlify."NewsletterCancelReason"
      and t."cancelledAt" >= ${utcTime(window.since ?? new Date(0))}`,
  }),
  // root: the refunds made by hand that wait for root to say what they were for
  hand_refunds_to_explain: () =>
    refundCases({ purpose: 'hand', state: 'unassigned', need: 'explain' }),
  // root: the paid orders held for what root decides on (part of the order came back by hand, an
  // early warning of fraud), or by an open review of the provider
  hand_refunds_to_decide: heldOrders('hand_refunds_to_decide'),
  fraud_warnings: heldOrders('fraud_warnings'),
  payment_reviews: heldOrders('payment_reviews'),
  // root: the orders sent that the provider warned of since the time (the filter fraudWarnedFrom of
  // the list of orders)
  fraud_warnings_shipped: (window) => ({
    from: ORDERS,
    where: Prisma.sql`t."fraudWarnedAt" >= ${utcTime(window.since ?? new Date(0))}`,
  }),
  // root: the lines the admins wrote
  admin_actions: (window) => ({
    from: LOG,
    where: Prisma.sql`t."actorRole" = 'ADMIN'::cartlify."Role"
      and t."createdAt" >= ${utcTime(window.since ?? new Date(0))}`,
  }),
  // the receipts the provider has not registered since before the time, and the ones it refused
  receipts_not_issued: (window) => ({
    from: RECEIPTS,
    where: Prisma.sql`${RECEIPT_KINDS} and t."receiptState" = 'pending'::cartlify."ReceiptState"
      and t."createdAt" < ${utcTime(window.before ?? new Date(0))}`,
  }),
  receipts_refused: () => ({
    from: RECEIPTS,
    where: Prisma.sql`${RECEIPT_KINDS} and t."receiptState" = 'refused'::cartlify."ReceiptState"`,
  }),
  // root: the sales of a threshold reached the per cent of it and have not passed it
  tax_threshold_near: (window) => ({
    from: thresholdsSales(new Date()),
    where: Prisma.sql`t.sales * 100 >= t.amount * ${window.percent ?? 100}
      and t.sales <= t.amount`,
  }),
  // root: a threshold passed where the shop is registered: the tax of the country is taken now
  tax_threshold_passed: () => ({
    from: thresholdsSales(new Date()),
    where: Prisma.sql`t.registered and t.sales > t.amount`,
  }),
  // root: the sales of the last 12 months of a threshold that holds the tax of the recipient fell
  // below it: root may go back to the first rule
  tax_threshold_dropped: () => ({
    from: thresholdsSales(new Date()),
    where: Prisma.sql`t.period = 'rolling_12' and t.held and t.sales <= t.amount`,
  }),
  // root: an order refused for the threshold where the shop is not registered, in the period
  tax_sales_stopped: () => ({
    from: salesStopped(new Date()),
    where: Prisma.sql`t.at is not null`,
  }),
  // root, informs: so many refusals within the limit of a parcel in the last days
  tax_parcel_limit_refusals: casesOfRedis,
  // root, informs: a rate that starts before the time (it became one when it was so many days ahead)
  tax_rate_soon: (window) => ({
    from: RATES_AHEAD,
    where: Prisma.sql`t.at > ${NOW_UTC} and t.at <= ${utcTime(window.until ?? new Date(0))}
      and ${
        window.since
          ? Prisma.sql`t.at - (${utcTime(window.until ?? new Date(0))} - ${NOW_UTC}) > ${utcTime(window.since)}`
          : Prisma.sql`true`
      }`,
  }),
  // root, informs: the period of a threshold that ended, its sales count from 0
  tax_threshold_period_ended: (window) => ({
    from: periodsEnded(new Date()),
    where: after(window),
  }),
};

type Counted = { count: number; dismissed: number; found: string[] };

type CaseScope = { kind: CaseKind; window: AlertWindow; aside: string[] };

// the rows several kinds count in one pass: the refunds of the money journal, each made from its
// lines, counted with conditions on their columns only (measured, 12.11.2026: one pass is the
// fastest for them; the variants, the batches and the campaigns are faster a query a kind, the
// database narrows their rows by the conditions of the query)
const SHARED_ROWS: ReadonlySet<Prisma.Sql> = new Set([REFUNDS]);

// the cases of the kinds that wait, without the ones put aside (aside: their ids), how many of those
// still wait, and which; one query after the other. The kinds of the shared rows are counted in one
// pass over them, a column of each kind: the rows are made once. Any other kind keeps a query of its
// own: the database narrows its rows, and joins the other tables its conditions ask (exists), only
// for a condition of the query itself, not for a filter of a count
export async function countedCasesOf(db: Db, scopes: CaseScope[]): Promise<Map<CaseKind, Counted>> {
  const groups = new Map<
    string,
    { from: Prisma.Sql; kinds: (CaseScope & { where: Prisma.Sql })[] }
  >();
  for (const scope of scopes) {
    const { from, where } = CASES[scope.kind](scope.window);
    const key = SHARED_ROWS.has(from) ? from.sql : scope.kind;
    const group = groups.get(key) ?? { from, kinds: [] };
    group.kinds.push({ ...scope, where });
    groups.set(key, group);
  }

  const counted = new Map<CaseKind, Counted>();
  for (const { from, kinds } of groups.values()) {
    const one = kinds.length === 1 ? kinds[0]!.where : null;
    const columns = kinds.map(({ where, aside }, at) => {
      const isAside = Prisma.sql`t.id::text = any(${aside}::text[])`;
      const of = one ? Prisma.sql`true` : Prisma.sql`(${where})`;
      return Prisma.sql`count(*) filter (where ${of} and not ${isAside}) as ${Prisma.raw(`"count${at}"`)},
        count(*) filter (where ${of} and ${isAside}) as ${Prisma.raw(`"dismissed${at}"`)},
        array_agg(t.id::text) filter (where ${of} and ${isAside}) as ${Prisma.raw(`"found${at}"`)}`;
    });
    const [row] = await db.$queryRaw<Record<string, bigint | string[] | null>[]>(
      Prisma.sql`select ${Prisma.join(columns, ', ')} ${from} where ${one ?? Prisma.sql`true`}`,
    );
    kinds.forEach(({ kind }, at) => {
      counted.set(kind, {
        count: Number(row?.[`count${at}`] ?? 0),
        dismissed: Number(row?.[`dismissed${at}`] ?? 0),
        found: (row?.[`found${at}`] as string[] | null) ?? [],
      });
    });
  }
  return counted;
}

// the same for one kind
export async function countedCases(
  db: Db,
  kind: CaseKind,
  window: AlertWindow,
  aside: string[],
): Promise<Counted> {
  return (await countedCasesOf(db, [{ kind, window, aside }])).get(kind)!;
}
