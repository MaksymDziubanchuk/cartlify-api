import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import { shopSettings } from '@config/shopSettings.js';
import { setUserContext } from '@db/dbContext.service.js';
import { closeRedis, connectRedis } from '@redis/client.js';
import { REDIS_ALERT_KINDS } from '@routes/api/admin/services/alerts.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { writeAlertNumbers } from '../../../helpers/alerts.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import {
  closeSessions,
  createAttribute,
  createCategory,
  createChatThread,
  createProduct,
  createUser,
  createVariant,
  createVariantValue,
  deleteProductFromCatalog,
  receiveBatch,
  type TestUser,
} from '../../../helpers/factories.js';
import { takeLogs } from '../../../helpers/logs.js';
import { deliveryBody, placeOrder, recordSend } from '../../../helpers/orders.js';
import { moveClock } from '../../../helpers/payments.js';
import { asAdmin, testTx } from '../../../helpers/db.js';
import { resetShopSettings, setShopSettings } from '../../../helpers/shopSettings.js';
import { markVariantDeleted, stripVariantImages } from '../../../helpers/variants.js';

// the alerts of an admin (GET /api/admin/alerts): each kind of the work of an admin with how many
// cases wait, its threshold and the ready request to the list of the app that shows the cases;
// root has the actions of the admins too. Each admin and each root turns a kind off and on, sets
// its threshold and puts single cases aside (in redis) for themselves. Other files make orders,
// products and chats at the same time, so a test looks for its own cases: in the list of a kind
// (narrowed to its own rows) and among the cases the admin can put aside, which the server lets
// only for a case the alert counts now

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
const userIds: number[] = [];
let clock: { restore: () => void } | null = null;

// an admin and root wrote the numbers the alerts are counted with (ALERT_NUMBERS)
const newUser = async (opts: Parameters<typeof createUser>[0] = {}) => {
  const user = await createUser(opts);
  userIds.push(user.id);
  await writeAlertNumbers(user);
  return user;
};

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await newUser({ role: 'ADMIN', money: false });
  root = await newUser({ role: 'ROOT' });
});

afterEach(() => {
  clock?.restore();
  clock = null;
  resetShopSettings();
});

afterAll(async () => {
  try {
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

const DAY = 86_400_000;

type AlertList = { path: string; query: Record<string, string> };
type Alert = {
  kind: string;
  subscribed: boolean;
  count: number;
  dismissed: number;
  threshold: number | null;
  list: AlertList | null;
};
type Alerts = { alerts: Alert[]; total: number; dismissalsAvailable: boolean };

const ADMIN_KINDS = [
  'paid_orders_waiting',
  'shipped_orders_waiting',
  'pickup_not_collected',
  'pickup_refusal_soon',
  'shipped_without_cost',
  'shipped_without_tracking',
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
  'buyer_mails_bounced',
  'worker_stalled',
  'automation_failed',
  'delivery_provider_down',
  'shop_settings_incomplete',
  'shop_locale_missing',
];

// the token is signed at each request: a test that runs the clock forward gets one of that time
const get = (actor: TestUser, url: string) =>
  app.inject({ method: 'GET', url, headers: { cookie: accessCookie(actor) } });

const change = (
  actor: TestUser,
  method: 'PUT' | 'DELETE' | 'PATCH',
  url: string,
  payload?: object,
) =>
  app.inject({
    method,
    url,
    headers: withCsrf(csrf, accessCookie(actor)),
    ...(payload ? { payload } : {}),
  });

const alertsOf = async (actor: TestUser, query = '') => {
  const res = await get(actor, `/api/admin/alerts${query}`);
  expect(res.statusCode).toBe(200);
  return res.json() as Alerts;
};

const alertOf = async (actor: TestUser, kind: string) =>
  (await alertsOf(actor)).alerts.find((alert) => alert.kind === kind)!;

// the list the alert of a kind names, narrowed to the rows of the test
const listOf = async (actor: TestUser, kind: string, narrow: Record<string, string | number>) => {
  const { list } = await alertOf(actor, kind);
  const query = new URLSearchParams({
    ...list!.query,
    ...Object.fromEntries(Object.entries(narrow).map(([key, value]) => [key, String(value)])),
  });
  const res = await get(actor, `${list!.path}?${query}`);
  expect(res.statusCode).toBe(200);
  return res.json() as { items: Array<{ id: number | string }>; total: number };
};

const idsIn = (page: { items: Array<{ id: number | string }> }) => page.items.map((row) => row.id);

// the cases of the stock are variants: the list of the app gives rows { product, variant }
const variantIdsIn = (page: { items: unknown[] }) =>
  (page.items as Array<{ variant: { id: number } }>).map((row) => row.variant.id);

// the same for the lists of products: the rows are { product, variant }
const productIdsIn = (page: { items: unknown[] }) =>
  (page.items as Array<{ product: { id: number } }>).map((row) => row.product.id);

// the order looked for in a list narrowed by its number: a number in the search finds the order of
// that number and also the orders of other files whose postal code or tracking number holds those
// digits, so only the order itself is taken
const theOrderIn = (page: { items: Array<{ id: number | string }> }, orderId: number) =>
  idsIn(page).filter((id) => id === orderId);

const turn = (actor: TestUser, kind: string, on: boolean) =>
  change(actor, on ? 'PUT' : 'DELETE', `/api/admin/alerts/subscriptions/${kind}`);

const setThreshold = (actor: TestUser, kind: string, value: unknown) =>
  change(actor, 'PUT', `/api/admin/alerts/subscriptions/${kind}/threshold`, { value });

const resetThreshold = (actor: TestUser, kind: string) =>
  change(actor, 'DELETE', `/api/admin/alerts/subscriptions/${kind}/threshold`);

const dismiss = (actor: TestUser, kind: string, id: number | string, on = true) =>
  change(actor, on ? 'PUT' : 'DELETE', `/api/admin/alerts/dismissals/${kind}/${id}`);

const dismissalsOf = (actor: TestUser) => get(actor, '/api/admin/alerts/dismissals');

// the alert counts the case now: the server lets the admin put it aside, and names it aside
async function expectCounted(actor: TestUser, kind: string, id: number | string) {
  const res = await dismiss(actor, kind, id);
  expect(res.statusCode).toBe(200);
  expect((await alertOf(actor, kind)).dismissed).toBe(1);
  expect((await dismiss(actor, kind, id, false)).statusCode).toBe(200);
}

async function expectNotCounted(actor: TestUser, kind: string, id: number | string) {
  const res = await dismiss(actor, kind, id);
  expect(res.statusCode).toBe(404);
  expect(res.json()).toMatchObject({ errorCode: 'ALERT_ITEM_NOT_FOUND' });
}

const runClock = (ms: number) => {
  clock?.restore();
  clock = moveClock(ms);
};

const day = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);

// a paid order sent by hand the way an admin sends it: the send with the carrier, no cost yet
async function sentOrder(actor: TestUser): Promise<number> {
  const orderId = await paidOrder();
  const res = await recordSend(app, csrf, actor, orderId, [{ carrier: 'DHL' }]);
  expect(res.statusCode).toBe(200);
  return orderId;
}

const sendsOf = (orderId: number) =>
  testTx(async (tx) => {
    await setUserContext(tx, { userId: admin.id, role: admin.role });
    return tx.orderShipment.findMany({ where: { orderId }, orderBy: { id: 'asc' } });
  });

const paidOrder = async () =>
  placeOrder(app, csrf, await newUser(), await createProduct({ price: 10, stock: 5 }), 'paid');

const shippedOrder = async () =>
  placeOrder(app, csrf, await newUser(), await createProduct({ price: 10, stock: 5 }), 'shipped');

// the kinds of root (and of an admin with the right of the money, the money ones), after the kinds
// of the newsletters: each kind of refund apart, the disputes and the fees in another money (their
// lists are the finances), the refunds made by hand root decides on, the warnings and the reviews of
// the provider, then root alone: the actions of the admins and the tax
const ROOT_KINDS = [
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
  'payment_fees_foreign',
  'bank_money_to_decide',
  'returns_money_short',
  'returns_money_to_send',
  'hand_refunds_to_explain',
  'hand_refunds_to_decide',
  'fraud_warnings',
  'fraud_warnings_shipped',
  'payment_reviews',
  'receipts_not_issued',
  'receipts_refused',
  'admin_actions',
  'shop_mails_bouncing',
  'tax_threshold_near',
  'tax_threshold_passed',
  'tax_threshold_dropped',
  'tax_sales_stopped',
  'tax_vat_change_pending',
  'tax_parcel_limit_refusals',
  'tax_rate_soon',
  'tax_threshold_period_ended',
];

// a line of the admin log of an order, with a change of the field
async function logLine(
  actor: TestUser,
  orderId: number,
  field: string,
  event = 'order.shipment_tracking_change',
): Promise<number> {
  return testTx(async (tx) => {
    await setUserContext(tx, { userId: actor.id, role: actor.role });
    await tx.$executeRaw`select cartlify.log_admin_action(
      ${actor.id}::int, ${actor.role}::cartlify."Role", 'order'::cartlify."AuditEntityType",
      ${orderId}::int, 'OTHER'::cartlify."AuditAction", ${event},
      ${JSON.stringify([{ field, new: { provider: 'stripe', paymentId: `pi_${orderId}` } }])}::jsonb)`;
    const [line] = await tx.$queryRaw<{ id: number }[]>`
      select id from cartlify.admin_audit_log
      where "entityId" = ${orderId} and "actorId" = ${actor.id}
      order by id desc limit 1`;
    return line!.id;
  });
}

describe('GET /api/admin/alerts', () => {
  it('names every kind of an admin with its count, threshold and list', async () => {
    const { alerts, total, dismissalsAvailable } = await alertsOf(admin);

    expect(alerts.map((alert) => alert.kind)).toEqual(ADMIN_KINDS);
    expect(total).toBe(alerts.reduce((sum, alert) => sum + alert.count, 0));
    expect(dismissalsAvailable).toBe(true);
    expect(alerts.find((alert) => alert.kind === 'paid_orders_waiting')).toMatchObject({
      subscribed: false,
      dismissed: 0,
      threshold: null,
      window: null,
      informational: false,
      seenUntil: null,
      list: {
        path: '/api/orders',
        query: { statuses: 'paid', holds: 'none', sortBy: 'paidAt', sortDir: 'asc' },
      },
    });
    expect(alerts.find((alert) => alert.kind === 'low_stock')).toMatchObject({
      threshold: 5,
      list: {
        path: '/api/products',
        query: { inStock: 'true', maxStock: '5', sort: 'stock', order: 'asc' },
      },
    });
    expect(alerts.find((alert) => alert.kind === 'worker_stalled')).toMatchObject({
      threshold: 180,
      list: null,
    });
    // the cases of the gaps are variants (a row each) and products
    expect(alerts.find((alert) => alert.kind === 'variants_missing_required')).toMatchObject({
      subscribed: false,
      dismissed: 0,
      threshold: null,
      list: {
        path: '/api/products',
        query: { missingRequired: 'true', group: 'false', sort: 'popularity', order: 'desc' },
      },
    });
    expect(alerts.find((alert) => alert.kind === 'products_hidden_from_buyers')).toMatchObject({
      subscribed: false,
      dismissed: 0,
      threshold: null,
      list: {
        path: '/api/products',
        query: { hiddenFromBuyers: 'true', sort: 'popularity', order: 'desc' },
      },
    });
  });

  it('gives root the kinds of root too, the actions of the admins last', async () => {
    const { alerts } = await alertsOf(root);

    // the kinds of the newsletters sit between them (alertsNewsletters.test.ts)
    expect(alerts.map((alert) => alert.kind)).toEqual([
      ...ADMIN_KINDS,
      'newsletter_undelivered',
      'newsletter_rejected',
      'newsletter_complaints',
      'newsletter_running_long',
      'newsletter_starting_soon',
      'newsletter_cancelled_by_limit',
      'newsletter_sending_halted',
      ...ROOT_KINDS,
    ]);
    expect(alerts.find((alert) => alert.kind === 'admin_actions')).toMatchObject({
      threshold: 24,
      list: { path: '/api/admin/audit-log', query: { actorRole: 'ADMIN' } },
    });
  });

  it('names a kind not followed too, and with subscribed=true only the kinds that are followed', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    await turn(someone, 'low_stock', true);
    await turn(someone, 'chats_waiting', true);

    const all = await alertsOf(someone);
    const on = await alertsOf(someone, '?subscribed=true');

    expect(all.alerts.map((alert) => alert.kind)).toEqual(ADMIN_KINDS);
    expect(all.alerts.find((alert) => alert.kind === 'out_of_stock')).toMatchObject({
      subscribed: false,
    });
    expect(on.alerts.map((alert) => alert.kind)).toEqual(['low_stock', 'chats_waiting']);
    expect(on.total).toBe(on.alerts.reduce((sum, alert) => sum + alert.count, 0));
  });

  it('counts nothing of a kind with numbers until the actor writes them: the server gives none', async () => {
    const fresh = await createUser({ role: 'ADMIN', money: false });
    userIds.push(fresh.id);
    await createProduct({ price: 10, stock: 5 });

    const before = await alertOf(fresh, 'low_stock');
    await setThreshold(fresh, 'low_stock', 100_000);
    const after = await alertOf(fresh, 'low_stock');

    expect(before).toMatchObject({ subscribed: false, count: 0, threshold: null });
    expect(after).toMatchObject({ threshold: 100_000 });
    expect(after.count).toBeGreaterThan(0);
  });

  // a page that shows one alert counts it alone; a kind of root is not an admin's, and a kind that is
  // none is refused
  it('with kinds counts only the kinds named of the zone of the actor', async () => {
    const some = await alertsOf(admin, '?kinds=low_stock,out_of_stock,admin_actions');
    const none = await get(admin, '/api/admin/alerts?kinds=low_stock,no_such_kind');

    expect(some.alerts.map((alert) => alert.kind)).toEqual(['out_of_stock', 'low_stock']);
    expect(some.total).toBe(some.alerts.reduce((sum, alert) => sum + alert.count, 0));
    expect(none.statusCode).toBe(400);
    expect(none.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  // the reservation worker does not run in the tests: nothing says it stopped
  it('names no stop of a worker that was not started', async () => {
    expect(await alertOf(admin, 'worker_stalled')).toMatchObject({ count: 0 });
  });

  // a deploy that drops a dictionary (src/locales) after root set it as the language of the shop
  it('names the language of the shop missing its dictionary, and names none while it has one', async () => {
    expect(await alertOf(admin, 'shop_locale_missing')).toMatchObject({ count: 0 });

    setShopSettings({ shopLocale: 'xx' });

    expect(await alertOf(admin, 'shop_locale_missing')).toMatchObject({ count: 1 });
  });

  it('refuses a user', async () => {
    const res = await get(await newUser(), '/api/admin/alerts');

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });
});

describe('the cases of each kind: the alert counts what its list shows', () => {
  it('paid orders to ship', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const paid = await paidOrder();
    const shipped = await shippedOrder();

    expect(
      theOrderIn(await listOf(someone, 'paid_orders_waiting', { q: paid, limit: 100 }), paid),
    ).toEqual([paid]);
    expect(
      theOrderIn(await listOf(someone, 'paid_orders_waiting', { q: shipped, limit: 100 }), shipped),
    ).toEqual([]);
    await expectCounted(someone, 'paid_orders_waiting', paid);
    await expectNotCounted(someone, 'paid_orders_waiting', shipped);
  });

  // an order held from its sending waits for the bank or for root, not for the shop to send it:
  // the provider reviews its payment here (review.opened holds it the way the webhook does)
  it('paid orders to ship leave out an order something holds, until the hold goes', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const held = await paidOrder();
    const review = `prv_alerts_${held}`;
    await asAdmin(
      (tx) => tx.$queryRaw`select cartlify.hold_payment_review(${`pi_test_${held}`}, ${review})`,
    );

    expect(
      theOrderIn(await listOf(someone, 'paid_orders_waiting', { q: held, limit: 100 }), held),
    ).toEqual([]);
    await expectNotCounted(someone, 'paid_orders_waiting', held);

    await asAdmin(
      (tx) => tx.$queryRaw`select cartlify.release_payment_review(${`pi_test_${held}`}, ${review})`,
    );

    expect(
      theOrderIn(await listOf(someone, 'paid_orders_waiting', { q: held, limit: 100 }), held),
    ).toEqual([held]);
    await expectCounted(someone, 'paid_orders_waiting', held);
  });

  it('shipped orders not delivered for the days of the threshold', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const shipped = await shippedOrder();
    await setThreshold(someone, 'shipped_orders_waiting', 2);

    expect(
      theOrderIn(
        await listOf(someone, 'shipped_orders_waiting', { q: shipped, limit: 100 }),
        shipped,
      ),
    ).toEqual([]);
    await expectNotCounted(someone, 'shipped_orders_waiting', shipped);

    runClock(3 * DAY);

    expect(
      theOrderIn(
        await listOf(someone, 'shipped_orders_waiting', { q: shipped, limit: 100 }),
        shipped,
      ),
    ).toEqual([shipped]);
    await expectCounted(someone, 'shipped_orders_waiting', shipped);
  });

  it('shipped orders left out when they are pickups, which have a kind of their own', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { address: _address, ...person } = deliveryBody;
    const pickup = await placeOrder(
      app,
      csrf,
      await newUser(),
      await createProduct({ price: 10, stock: 5 }),
      'shipped',
      1,
      { ...person, method: 'pickup' },
    );
    const byHand = await shippedOrder();
    await setThreshold(someone, 'shipped_orders_waiting', 2);
    await setThreshold(someone, 'pickup_not_collected', 2);

    runClock(3 * DAY);

    expect(
      theOrderIn(
        await listOf(someone, 'shipped_orders_waiting', { q: pickup, limit: 100 }),
        pickup,
      ),
    ).toEqual([]);
    expect(
      theOrderIn(
        await listOf(someone, 'shipped_orders_waiting', { q: byHand, limit: 100 }),
        byHand,
      ),
    ).toEqual([byHand]);
    await expectNotCounted(someone, 'shipped_orders_waiting', pickup);
    await expectCounted(someone, 'shipped_orders_waiting', byHand);

    expect(
      theOrderIn(await listOf(someone, 'pickup_not_collected', { q: pickup, limit: 100 }), pickup),
    ).toEqual([pickup]);
    expect(
      theOrderIn(await listOf(someone, 'pickup_not_collected', { q: byHand, limit: 100 }), byHand),
    ).toEqual([]);
    await expectCounted(someone, 'pickup_not_collected', pickup);
    await expectNotCounted(someone, 'pickup_not_collected', byHand);
  });

  it('pickups ready and not collected for the days of the threshold', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { address: _address, ...person } = deliveryBody;
    const pickup = await placeOrder(
      app,
      csrf,
      await newUser(),
      await createProduct({ price: 10, stock: 5 }),
      'shipped',
      1,
      { ...person, method: 'pickup' },
    );

    expect((await alertOf(someone, 'pickup_not_collected')).threshold).toBe(7);
    await expectNotCounted(someone, 'pickup_not_collected', pickup);

    runClock(8 * DAY);

    await expectCounted(someone, 'pickup_not_collected', pickup);
  });

  // the buyer was reminded to collect a pickup and the system refuses it as many days later: the
  // shop is told at once, whatever an admin follows (no threshold), with the moment of the refusal
  // (fable-final-3, V1: a pickup handed over and not marked collected)
  it('pickups the system will refuse, at once, with the moment of the refusal', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { address: _address, ...person } = deliveryBody;
    const pickupOf = async () =>
      placeOrder(
        app,
        csrf,
        await newUser(),
        await createProduct({ price: 10, stock: 5 }),
        'shipped',
        1,
        { ...person, method: 'pickup' },
      );
    const reminded = await pickupOf();
    const waiting = await pickupOf();

    expect((await alertOf(someone, 'pickup_refusal_soon')).threshold).toBeNull();
    await expectNotCounted(someone, 'pickup_refusal_soon', reminded);
    await asAdmin(
      (tx) =>
        tx.$queryRaw`select cartlify.mark_pickup_reminded(${reminded}::int, null::timestamp) as marked`,
    );

    await expectCounted(someone, 'pickup_refusal_soon', reminded);
    await expectNotCounted(someone, 'pickup_refusal_soon', waiting);
    const page = await listOf(someone, 'pickup_refusal_soon', { q: reminded, limit: 100 });
    const row = page.items.find((one) => one.id === reminded) as
      { id: number; pickupRefusalAt?: string } | undefined;
    const { pickupRemindedAt } = await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: reminded }, select: { pickupRemindedAt: true } }),
    );
    expect(row?.pickupRefusalAt).toBe(
      new Date(pickupRemindedAt!.getTime() + shopSettings().pickupKeepDays * DAY).toISOString(),
    );
    expect(
      theOrderIn(await listOf(someone, 'pickup_refusal_soon', { q: waiting, limit: 100 }), waiting),
    ).toEqual([]);
  });

  // the cost waits for a person with the right of the money (group money): no threshold, a send
  // without its cost is a case at once
  it('sends the shop has written no cost of, at once', async () => {
    // the cost of a send is written by an admin with the right of the money
    const someone = await newUser({ role: 'ADMIN' });
    const sent = await sentOrder(someone);
    const [send] = await sendsOf(sent);

    expect((await alertOf(someone, 'shipped_without_cost')).threshold).toBeNull();
    expect(
      theOrderIn(await listOf(someone, 'shipped_without_cost', { q: sent, limit: 100 }), sent),
    ).toEqual([sent]);
    await expectCounted(someone, 'shipped_without_cost', sent);

    // the cost is written: the order is no case any more
    const written = await change(someone, 'PATCH', `/api/orders/${sent}/shipments/${send!.id}`, {
      cost: 6.5,
    });
    expect(written.statusCode).toBe(200);
    expect(
      theOrderIn(await listOf(someone, 'shipped_without_cost', { q: sent, limit: 100 }), sent),
    ).toEqual([]);
    await expectNotCounted(someone, 'shipped_without_cost', sent);
  });

  // the cases of the kinds about the stock and the shipping data are variants: a product with three
  // variants without stock is three cases, a variant taken out of sale is none
  it('variants of the catalog that lack the weight or the sizes', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const bare = await createProduct({ price: 10, stock: 3 });
    const whole = await createProduct({
      price: 10,
      stock: 3,
      weightGrams: 100,
      sizesMm: { length: 10, width: 10, height: 10 },
    });

    expect(
      variantIdsIn(
        await listOf(someone, 'products_without_shipping_data', { categoryIds: bare.categoryId }),
      ),
    ).toEqual([bare.variantId]);
    expect(
      variantIdsIn(
        await listOf(someone, 'products_without_shipping_data', { categoryIds: whole.categoryId }),
      ),
    ).toEqual([]);
    await expectCounted(someone, 'products_without_shipping_data', bare.variantId);
    await expectNotCounted(someone, 'products_without_shipping_data', whole.variantId);
  });

  it('counts the shipping data of each variant of a product on its own', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const product = await createProduct({
      price: 10,
      stock: 3,
      weightGrams: 100,
      sizesMm: { length: 10, width: 10, height: 10 },
    });
    const bare = await createVariant(product.id, { price: 10, stock: 3 });
    const gone = await createVariant(product.id, { price: 10, stock: 3 });
    await markVariantDeleted(gone.id);

    expect(
      variantIdsIn(
        await listOf(someone, 'products_without_shipping_data', {
          categoryIds: product.categoryId,
        }),
      ),
    ).toEqual([bare.id]);
    await expectCounted(someone, 'products_without_shipping_data', bare.id);
    await expectNotCounted(someone, 'products_without_shipping_data', product.variantId);
    // a variant taken out of sale is no case, whatever it lacks
    await expectNotCounted(someone, 'products_without_shipping_data', gone.id);
  });

  // the set of a category marks a characteristic required (an admin sets it by PUT
  // /api/categories/{categoryId}/attributes); a variant that has no value of it is a case
  async function requiredIn(categoryId: number) {
    const attribute = await createAttribute({ type: 'text' });
    await asAdmin((tx) =>
      tx.categoryAttribute.create({
        data: { categoryId, attributeId: attribute.id, required: true },
      }),
    );
    return attribute;
  }

  it('variants that lack a characteristic their category requires', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { id: categoryId } = await createCategory();
    const colour = await requiredIn(categoryId);
    const lacks = await createProduct({ categoryId, price: 10, stock: 3 });
    const has = await createProduct({ categoryId, price: 10, stock: 3 });
    await createVariantValue(has.variantId, colour.id, { text: 'red' });
    const page = await listOf(someone, 'variants_missing_required', { categoryIds: categoryId });

    expect(variantIdsIn(page)).toEqual([lacks.variantId]);
    expect(page.total).toBe(1);
    await expectCounted(someone, 'variants_missing_required', lacks.variantId);
    await expectNotCounted(someone, 'variants_missing_required', has.variantId);
  });

  it('counts the variants of a product that lack it one by one, and not those taken out of sale', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { id: categoryId } = await createCategory();
    await requiredIn(categoryId);
    const product = await createProduct({ categoryId, price: 10, stock: 3 });
    const second = await createVariant(product.id, { price: 10, stock: 3 });
    const gone = await createVariant(product.id, { price: 10, stock: 3 });
    await markVariantDeleted(gone.id);
    const page = await listOf(someone, 'variants_missing_required', { categoryIds: categoryId });

    expect(variantIdsIn(page).sort((a, b) => a - b)).toEqual(
      [product.variantId, second.id].sort((a, b) => a - b),
    );
    expect(page.total).toBe(2);
    await expectCounted(someone, 'variants_missing_required', second.id);
    await expectNotCounted(someone, 'variants_missing_required', gone.id);
  });

  it('counts the variants of a category that inherits the requirement of its parent', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { id: parentId } = await createCategory();
    const { id: childId } = await createCategory({ parentId });
    await requiredIn(parentId);
    const child = await createProduct({ categoryId: childId, price: 10, stock: 3 });

    await expectCounted(someone, 'variants_missing_required', child.variantId);
  });

  it('does not count the variants of a product removed from the catalog as lacking a required characteristic', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { id: categoryId } = await createCategory();
    await requiredIn(categoryId);
    const removed = await createProduct({ categoryId, price: 10, stock: 3 });
    await deleteProductFromCatalog(removed.id);

    await expectNotCounted(someone, 'variants_missing_required', removed.variantId);
  });

  it('products none of whose variants a buyer sees', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const { id: categoryId } = await createCategory();
    const noPicture = await createProduct({ categoryId, price: 10, stock: 3 });
    await stripVariantImages(noPicture.variantId);
    const allRemoved = await createProduct({ categoryId, price: 10, stock: 3 });
    await markVariantDeleted(allRemoved.variantId);
    const seen = await createProduct({ categoryId, price: 10, stock: 3 });
    // one variant that is seen is enough
    const mixed = await createProduct({ categoryId, price: 10, stock: 3 });
    await createVariant(mixed.id, { price: 10, stock: 3 });
    await stripVariantImages(mixed.variantId);
    const page = await listOf(someone, 'products_hidden_from_buyers', { categoryIds: categoryId });

    expect(productIdsIn(page).sort((a, b) => a - b)).toEqual(
      [noPicture.id, allRemoved.id].sort((a, b) => a - b),
    );
    expect(page.total).toBe(2);
    await expectCounted(someone, 'products_hidden_from_buyers', noPicture.id);
    await expectCounted(someone, 'products_hidden_from_buyers', allRemoved.id);
    await expectNotCounted(someone, 'products_hidden_from_buyers', seen.id);
    await expectNotCounted(someone, 'products_hidden_from_buyers', mixed.id);
  });

  it('does not count a product removed from the catalog as hidden from buyers: it was removed on purpose', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const removed = await createProduct({ price: 10, stock: 3 });
    await deleteProductFromCatalog(removed.id);

    await expectNotCounted(someone, 'products_hidden_from_buyers', removed.id);
  });

  it('variants of the catalog with no free units', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const none = await createProduct({ price: 10, stock: 0 });
    const some = await createProduct({ price: 10, stock: 3 });

    expect(
      variantIdsIn(await listOf(someone, 'out_of_stock', { categoryIds: none.categoryId })),
    ).toEqual([none.variantId]);
    expect(
      variantIdsIn(await listOf(someone, 'out_of_stock', { categoryIds: some.categoryId })),
    ).toEqual([]);
    await expectCounted(someone, 'out_of_stock', none.variantId);
    await expectNotCounted(someone, 'out_of_stock', some.variantId);
  });

  it('counts a product with three variants without stock as three cases, the ones in sale only', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const product = await createProduct({ price: 10, stock: 0 });
    const second = await createVariant(product.id, { price: 10, stock: 0 });
    const third = await createVariant(product.id, { price: 10, stock: 0 });
    const stocked = await createVariant(product.id, { price: 10, stock: 4 });
    const gone = await createVariant(product.id, { price: 10, stock: 0 });
    await markVariantDeleted(gone.id);
    const page = await listOf(someone, 'out_of_stock', { categoryIds: product.categoryId });

    expect(variantIdsIn(page).sort((a, b) => a - b)).toEqual(
      [product.variantId, second.id, third.id].sort((a, b) => a - b),
    );
    expect(page.total).toBe(3);
    for (const id of [product.variantId, second.id, third.id]) {
      await expectCounted(someone, 'out_of_stock', id);
    }
    await expectNotCounted(someone, 'out_of_stock', stocked.id);
    // the variant taken out of sale is no case of this kind
    await expectNotCounted(someone, 'out_of_stock', gone.id);
  });

  it('counts the variants of a product removed from the catalog in none of the kinds of the stock', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const none = await createProduct({ price: 10, stock: 0 });
    const few = await createProduct({ price: 10, stock: 2 });
    await deleteProductFromCatalog(none.id);
    await deleteProductFromCatalog(few.id);

    await expectNotCounted(someone, 'out_of_stock', none.variantId);
    await expectNotCounted(someone, 'low_stock', few.variantId);
    await expectNotCounted(someone, 'products_without_shipping_data', few.variantId);
  });

  it('variants of the catalog with free units up to the threshold', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const few = await createProduct({ price: 10, stock: 2 });
    const more = await createProduct({ price: 10, stock: 8 });

    expect(
      variantIdsIn(await listOf(someone, 'low_stock', { categoryIds: few.categoryId })),
    ).toEqual([few.variantId]);
    expect(
      variantIdsIn(await listOf(someone, 'low_stock', { categoryIds: more.categoryId })),
    ).toEqual([]);
    await expectCounted(someone, 'low_stock', few.variantId);
    await expectNotCounted(someone, 'low_stock', more.variantId);

    await setThreshold(someone, 'low_stock', 10);

    expect(
      variantIdsIn(await listOf(someone, 'low_stock', { categoryIds: more.categoryId })),
    ).toEqual([more.variantId]);
    await expectCounted(someone, 'low_stock', more.variantId);
  });

  it('counts the free units of each variant on its own, and not those of a variant taken out of sale', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    // the product has plenty in all, but one variant has few
    const product = await createProduct({ price: 10, stock: 20 });
    const few = await createVariant(product.id, { price: 10, stock: 2 });
    const goneFew = await createVariant(product.id, { price: 10, stock: 1 });
    await markVariantDeleted(goneFew.id);

    expect(
      variantIdsIn(await listOf(someone, 'low_stock', { categoryIds: product.categoryId })),
    ).toEqual([few.id]);
    await expectCounted(someone, 'low_stock', few.id);
    await expectNotCounted(someone, 'low_stock', product.variantId);
    await expectNotCounted(someone, 'low_stock', goneFew.id);
  });

  it('batches whose last good day is within the days of the threshold', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const product = await createProduct({ price: 10, stock: 0 });
    const soon = await receiveBatch(product.id, { quantity: 3, expiresAt: day(3) });
    const later = await receiveBatch(product.id, { quantity: 3, expiresAt: day(30) });

    expect(idsIn(await listOf(someone, 'expiring_batches', { productId: product.id }))).toEqual([
      soon,
    ]);
    await expectCounted(someone, 'expiring_batches', soon);
    await expectNotCounted(someone, 'expiring_batches', later);

    await setThreshold(someone, 'expiring_batches', 40);

    expect(
      idsIn(await listOf(someone, 'expiring_batches', { productId: product.id })).sort(),
    ).toEqual([soon, later].sort());
  });

  it('batches that are over with units left', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const product = await createProduct({ price: 10, stock: 0 });
    const over = await receiveBatch(product.id, { quantity: 3, expiresAt: day(1) });
    const good = await receiveBatch(product.id, { quantity: 3, expiresAt: day(30) });

    runClock(3 * DAY);

    expect(idsIn(await listOf(someone, 'expired_batches', { productId: product.id }))).toEqual([
      over,
    ]);
    await expectCounted(someone, 'expired_batches', over);
    await expectNotCounted(someone, 'expired_batches', good);
  });

  it('shows the batches of a variant taken out of sale, in the kinds of the batches', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const product = await createProduct({ price: 10, stock: 0 });
    const soon = await receiveBatch(product.id, { quantity: 3, expiresAt: day(3) });
    const over = await receiveBatch(product.id, { quantity: 3, expiresAt: day(1) });
    await markVariantDeleted(product.variantId);

    runClock(2 * DAY);

    // the batch that ends in three days is still to come, the one of tomorrow is over
    expect(idsIn(await listOf(someone, 'expiring_batches', { productId: product.id }))).toEqual([
      soon,
    ]);
    expect(idsIn(await listOf(someone, 'expired_batches', { productId: product.id }))).toEqual([
      over,
    ]);
    await expectCounted(someone, 'expiring_batches', soon);
    await expectCounted(someone, 'expired_batches', over);
  });

  it('shows the batches of a variant by its id in the lists of the kinds of the batches', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const product = await createProduct({ price: 10, stock: 0 });
    const other = await createVariant(product.id, { price: 10, stock: 0 });
    const ofFirst = await receiveBatch(product.id, { quantity: 1, expiresAt: day(2) });
    const ofOther = await receiveBatch({ variantId: other.id }, { quantity: 1, expiresAt: day(2) });

    const onlyOther = await listOf(someone, 'expiring_batches', { variantId: other.id });
    const both = await listOf(someone, 'expiring_batches', { productId: product.id });

    expect(idsIn(onlyOther)).toEqual([ofOther]);
    expect(idsIn(both).sort()).toEqual([ofFirst, ofOther].sort());
    expect((both.items[0] as unknown as { variant: { id: number } }).variant.id).toBeGreaterThan(0);
  });

  it('chats with a message that waits for an admin', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    const waiting = await createChatThread((await newUser()).id, { type: 'admin' });
    const bot = await createChatThread((await newUser()).id, { type: 'bot' });

    // the queue has no filter of a chat: its pages are walked
    const { list } = await alertOf(someone, 'chats_waiting');
    expect(list).toEqual({ path: '/api/chat/admin/threads', query: { queue: 'unread' } });
    const seen: string[] = [];
    for (let page = 1; page < 50; page++) {
      const res = await get(
        someone,
        `${list!.path}?${new URLSearchParams({ ...list!.query, page: String(page), limit: '100' })}`,
      );
      const items = res.json().items as Array<{ id: string }>;
      seen.push(...items.map((item) => item.id));
      if (items.length < 100) break;
    }

    expect(seen).toContain(waiting.id);
    expect(seen).not.toContain(bot.id);
    await expectCounted(someone, 'chats_waiting', waiting.id);
    await expectNotCounted(someone, 'chats_waiting', bot.id);
  });

  it('the actions of the admins for root within the hours of the threshold', async () => {
    const someRoot = await newUser({ role: 'ROOT' });
    const someAdmin = await newUser({ role: 'ADMIN', money: false });
    const orderId = await paidOrder();
    const ofAdmin = await logLine(someAdmin, orderId, 'note');
    const ofRoot = await logLine(someRoot, orderId, 'note');

    expect(idsIn(await listOf(someRoot, 'admin_actions', { actorId: someAdmin.id }))).toEqual([
      ofAdmin,
    ]);
    expect(idsIn(await listOf(someRoot, 'admin_actions', { actorId: someRoot.id }))).toEqual([]);
    await expectCounted(someRoot, 'admin_actions', ofAdmin);
    await expectNotCounted(someRoot, 'admin_actions', ofRoot);

    await setThreshold(someRoot, 'admin_actions', 1);
    runClock(2 * 3_600_000);

    expect(idsIn(await listOf(someRoot, 'admin_actions', { actorId: someAdmin.id }))).toEqual([]);
  });
});

describe('the subscriptions to the alerts', () => {
  const subscriptionsOf = async (actor: TestUser) => {
    const res = await get(actor, '/api/admin/alerts/subscriptions');
    expect(res.statusCode).toBe(200);
    return res.json().items as Array<{ kind: string; subscribed: boolean; threshold: unknown }>;
  };

  const itemOf = async (actor: TestUser, kind: string) =>
    (await subscriptionsOf(actor)).find((item) => item.kind === kind);

  it('has no kind followed and no number written for a new admin: the server gives none', async () => {
    const fresh = await createUser({ role: 'ADMIN', money: false });
    userIds.push(fresh.id);
    const items = await subscriptionsOf(fresh);

    expect(items.map((item) => item.kind)).toEqual(ADMIN_KINDS);
    expect(items.every((item) => !item.subscribed)).toBe(true);
    expect(items.find((item) => item.kind === 'paid_orders_waiting')!.threshold).toBeNull();
    expect(Object.fromEntries(items.map((item) => [item.kind, item.threshold]))).toMatchObject({
      shipped_orders_waiting: { value: null, min: 1, max: 365, unit: 'days', window: null },
      low_stock: { value: null, min: 1, max: 100_000, unit: 'units', window: null },
      expiring_batches: { value: null, min: 1, max: 365, unit: 'days', window: null },
      worker_stalled: { value: null, min: 60, max: 86_400, unit: 'seconds', window: null },
      automation_failed: { value: null, min: 1, max: 720, unit: 'hours', window: null },
    });
  });

  it('gives root the bounds of the numbers of its kinds, the refusals of a parcel with a window', async () => {
    const fresh = await createUser({ role: 'ROOT' });
    userIds.push(fresh.id);

    expect(await itemOf(fresh, 'admin_actions')).toEqual({
      kind: 'admin_actions',
      subscribed: false,
      mail: 'none',
      threshold: { value: null, min: 1, max: 720, unit: 'hours', window: null },
    });
    expect(await itemOf(fresh, 'tax_parcel_limit_refusals')).toEqual({
      kind: 'tax_parcel_limit_refusals',
      subscribed: false,
      mail: 'none',
      threshold: {
        value: null,
        min: 1,
        max: 1000,
        unit: 'refusals',
        window: { value: null, min: 1, max: 30, unit: 'days' },
      },
    });
  });

  it('follows a kind with numbers only once they are written, and keeps them while it is followed', async () => {
    const first = await createUser({ role: 'ADMIN', money: false });
    const second = await createUser({ role: 'ADMIN', money: false });
    userIds.push(first.id, second.id);

    const early = await turn(first, 'low_stock', true);
    const written = await setThreshold(first, 'low_stock', 12);
    const on = await turn(first, 'low_stock', true);
    const taken = await resetThreshold(first, 'low_stock');
    const off = await turn(first, 'low_stock', false);
    const gone = await resetThreshold(first, 'low_stock');

    expect(early.statusCode).toBe(400);
    expect(early.json()).toMatchObject({
      errorCode: 'ALERT_THRESHOLD_REQUIRED',
      details: { kind: 'low_stock' },
    });
    expect(written.json()).toMatchObject({ subscribed: false, threshold: { value: 12 } });
    expect(on.json()).toMatchObject({ subscribed: true, threshold: { value: 12 } });
    expect(taken.statusCode).toBe(400);
    expect(taken.json()).toMatchObject({ errorCode: 'ALERT_THRESHOLD_REQUIRED' });
    expect(off.json()).toMatchObject({ subscribed: false, threshold: { value: 12 } });
    expect(gone.json()).toMatchObject({ subscribed: false, threshold: { value: null } });
    // the other admin follows nothing
    expect(await alertOf(second, 'low_stock')).toMatchObject({
      subscribed: false,
      threshold: null,
    });
  });

  it.each(['variants_missing_required', 'products_hidden_from_buyers'])(
    'follows %s and stops for one admin, a kind without a threshold',
    async (kind) => {
      const first = await newUser({ role: 'ADMIN', money: false });
      const second = await newUser({ role: 'ADMIN', money: false });
      expect(await itemOf(first, kind)).toEqual({
        kind,
        subscribed: false,
        threshold: null,
        mail: 'none',
      });

      const on = await turn(first, kind, true);

      expect(on.statusCode).toBe(200);
      expect(on.json()).toEqual({ kind, subscribed: true, threshold: null, mail: 'none' });
      expect((await alertOf(first, kind)).subscribed).toBe(true);
      expect((await alertOf(second, kind)).subscribed).toBe(false);
      // the notifications ask for the kinds that are followed
      expect((await alertsOf(first, '?subscribed=true')).alerts.map((a) => a.kind)).toContain(kind);

      expect((await turn(first, kind, false)).json()).toMatchObject({ kind, subscribed: false });
      expect((await alertOf(first, kind)).subscribed).toBe(false);
    },
  );

  it('takes a kind turned off twice as off', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    await turn(someone, 'chats_waiting', false);

    const again = await turn(someone, 'chats_waiting', false);

    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ kind: 'chats_waiting', subscribed: false });
  });

  it('lets root turn off the actions of the admins', async () => {
    const someone = await newUser({ role: 'ROOT' });

    expect((await turn(someone, 'admin_actions', false)).statusCode).toBe(200);
    expect((await alertOf(someone, 'admin_actions')).subscribed).toBe(false);
  });

  it.each([
    ['a kind there is not', 'something_else'],
    ['a kind of root for an admin', 'admin_actions'],
  ])('answers 404 for %s', async (_case, kind) => {
    const res = await turn(admin, kind, false);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'ALERT_KIND_NOT_FOUND' });
  });
});

describe('PUT /api/admin/alerts/subscriptions/:kind/threshold', () => {
  it('keeps the threshold an admin sets, for that admin only, until it is taken away', async () => {
    const first = await newUser({ role: 'ADMIN', money: false });
    const second = await newUser({ role: 'ADMIN', money: false });

    const res = await setThreshold(first, 'shipped_orders_waiting', 3);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      kind: 'shipped_orders_waiting',
      subscribed: false,
      mail: 'none',
      threshold: { value: 3, min: 1, max: 365, unit: 'days', window: null },
    });
    expect((await alertOf(first, 'shipped_orders_waiting')).threshold).toBe(3);
    expect((await alertOf(second, 'shipped_orders_waiting')).threshold).toBe(14);

    const reset = await resetThreshold(first, 'shipped_orders_waiting');

    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({ threshold: { value: null } });
    expect((await alertOf(first, 'shipped_orders_waiting')).threshold).toBeNull();
    expect((await alertOf(second, 'shipped_orders_waiting')).threshold).toBe(14);
  });

  it('keeps a kind followed followed when its threshold changes', async () => {
    const someone = await newUser({ role: 'ADMIN', money: false });
    await turn(someone, 'low_stock', true);

    const res = await setThreshold(someone, 'low_stock', 20);

    expect(res.json()).toMatchObject({ subscribed: true, threshold: { value: 20 } });
  });

  it('takes both numbers of a kind with a window, within their bounds, and no window for another kind', async () => {
    const someone = await newUser({ role: 'ROOT' });
    const put = (kind: string, payload: object) =>
      app.inject({
        method: 'PUT',
        url: `/api/admin/alerts/subscriptions/${kind}/threshold`,
        headers: withCsrf(csrf, accessCookie(someone)),
        payload,
      });

    const both = await put('tax_parcel_limit_refusals', { value: 10, window: 14 });
    const noWindow = await put('tax_parcel_limit_refusals', { value: 10 });
    const tooLong = await put('tax_parcel_limit_refusals', { value: 10, window: 31 });
    const extra = await put('low_stock', { value: 10, window: 3 });

    expect(both.json()).toMatchObject({
      threshold: { value: 10, window: { value: 14, min: 1, max: 30, unit: 'days' } },
    });
    expect(noWindow.json()).toMatchObject({ errorCode: 'ALERT_WINDOW_INVALID' });
    expect(tooLong.json()).toMatchObject({
      errorCode: 'ALERT_WINDOW_INVALID',
      details: { min: 1, max: 30 },
    });
    expect(extra.json()).toMatchObject({ errorCode: 'ALERT_WINDOW_NOT_TAKEN' });
  });

  it.each([
    ['shipped_orders_waiting', 366, { min: 1, max: 365 }],
    ['worker_stalled', 30, { min: 60, max: 86_400 }],
  ])('answers ALERT_THRESHOLD_INVALID for %s at %p', async (kind, value, range) => {
    const res = await setThreshold(await newUser({ role: 'ADMIN', money: false }), kind, value);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'ALERT_THRESHOLD_INVALID', details: range });
  });

  it.each([0, 1.5, 'often', null])('refuses a threshold of %p', async (value) => {
    const res = await setThreshold(
      await newUser({ role: 'ADMIN', money: false }),
      'low_stock',
      value,
    );

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' });
  });

  it.each(['paid_orders_waiting', 'variants_missing_required', 'products_hidden_from_buyers'])(
    'answers ALERT_THRESHOLD_NOT_FOUND for %s, a kind without a threshold',
    async (kind) => {
      const res = await setThreshold(await newUser({ role: 'ADMIN', money: false }), kind, 3);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ errorCode: 'ALERT_THRESHOLD_NOT_FOUND' });
    },
  );

  it('answers ALERT_KIND_NOT_FOUND for a kind of root for an admin', async () => {
    const res = await setThreshold(
      await newUser({ role: 'ADMIN', money: false }),
      'admin_actions',
      3,
    );

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'ALERT_KIND_NOT_FOUND' });
  });

  it('refuses a user', async () => {
    const res = await setThreshold(await newUser(), 'low_stock', 3);

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });
});

describe('a case of an alert put aside', () => {
  it('leaves the count of the admin who put it aside, for that admin only', async () => {
    const orderId = await paidOrder();
    const someone = await newUser({ role: 'ADMIN', money: false });
    const other = await newUser({ role: 'ADMIN', money: false });

    const res = await dismiss(someone, 'paid_orders_waiting', orderId);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      kind: 'paid_orders_waiting',
      id: String(orderId),
      dismissed: true,
    });
    expect((await alertOf(someone, 'paid_orders_waiting')).dismissed).toBe(1);
    expect((await alertOf(other, 'paid_orders_waiting')).dismissed).toBe(0);
  });

  it('is listed for the admin and comes back when the admin takes it back', async () => {
    const orderId = await paidOrder();
    const someone = await newUser({ role: 'ADMIN', money: false });
    await dismiss(someone, 'paid_orders_waiting', orderId);

    expect((await dismissalsOf(someone)).json()).toEqual({
      items: [
        { kind: 'paid_orders_waiting', id: String(orderId), dismissedAt: expect.any(String) },
      ],
    });

    const back = await dismiss(someone, 'paid_orders_waiting', orderId, false);

    expect(back.statusCode).toBe(200);
    expect(back.json()).toEqual({
      kind: 'paid_orders_waiting',
      id: String(orderId),
      dismissed: false,
    });
    expect((await alertOf(someone, 'paid_orders_waiting')).dismissed).toBe(0);
    expect((await dismissalsOf(someone)).json()).toEqual({ items: [] });
  });

  it('goes by itself once the case is over', async () => {
    const orderId = await paidOrder();
    const someone = await newUser({ role: 'ADMIN', money: false });
    await dismiss(someone, 'paid_orders_waiting', orderId);

    const shipped = await recordSend(app, csrf, someone, orderId);
    expect(shipped.statusCode).toBe(200);

    expect((await alertOf(someone, 'paid_orders_waiting')).dismissed).toBe(0);
    expect((await dismissalsOf(someone)).json()).toEqual({ items: [] });
  });

  it('takes a case put aside twice as aside', async () => {
    const orderId = await paidOrder();
    const someone = await newUser({ role: 'ADMIN', money: false });
    await dismiss(someone, 'paid_orders_waiting', orderId);

    const again = await dismiss(someone, 'paid_orders_waiting', orderId);

    expect(again.statusCode).toBe(200);
    expect((await alertOf(someone, 'paid_orders_waiting')).dismissed).toBe(1);
  });

  it.each([
    ['a kind there is not', 'something_else'],
    ['a kind with no cases', 'worker_stalled'],
    ['a kind of root for an admin', 'admin_actions'],
  ])('answers ALERT_KIND_NOT_FOUND for %s', async (_case, kind) => {
    const res = await dismiss(await newUser({ role: 'ADMIN', money: false }), kind, 1);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ errorCode: 'ALERT_KIND_NOT_FOUND' });
  });

  it('refuses a user', async () => {
    const res = await dismissalsOf(await newUser());

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ errorCode: 'INSUFFICIENT_ROLE' });
  });

  // the cases put aside live in redis: without it the alerts count every case, and a case is
  // not put aside or taken back
  it('counts every case while Redis is down and puts none aside', async () => {
    const orderId = await paidOrder();
    const someone = await newUser({ role: 'ADMIN', money: false });
    await dismiss(someone, 'paid_orders_waiting', orderId);
    await closeRedis();

    try {
      const alerts = await alertsOf(someone);
      const res = await dismiss(someone, 'paid_orders_waiting', orderId, false);

      expect(alerts.dismissalsAvailable).toBe(false);
      expect(alerts.alerts.every((alert) => alert.dismissed === 0)).toBe(true);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ errorCode: 'REDIS_UNAVAILABLE' });
      expect(takeLogs({ msg: 'request failed', errorCode: 'REDIS_UNAVAILABLE' })).toHaveLength(1);
    } finally {
      await connectRedis(app.log);
    }

    expect((await alertOf(someone, 'paid_orders_waiting')).dismissed).toBe(1);
  });

  // a kind counted from what Redis keeps does not know its state without Redis: its count is null,
  // never a quiet 0 (fable-recheck4, 20); a kind of the database counts as before
  it('tells no count of a kind kept in Redis while Redis is down', async () => {
    const owner = await newUser({ role: 'ROOT' });
    await writeAlertNumbers(owner, {
      worker_stalled: { value: 180 },
      automation_failed: { value: 24 },
    });
    await closeRedis();

    let alerts: { alerts: { kind: string; count: number | null }[] };
    try {
      alerts = await alertsOf(owner);
    } finally {
      await connectRedis(app.log);
    }

    const countOf = (kind: string) => alerts.alerts.find((alert) => alert.kind === kind)?.count;
    // the kinds root follows with their numbers written (a kind without them counts nothing)
    for (const kind of ['worker_stalled', 'automation_failed', 'newsletter_sending_halted']) {
      expect(REDIS_ALERT_KINDS.has(kind as never)).toBe(true);
      expect(countOf(kind)).toBeNull();
    }
    expect(countOf('paid_orders_waiting')).toEqual(expect.any(Number));
  });
});
