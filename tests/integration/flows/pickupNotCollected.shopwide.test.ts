import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import { statementOfRefusal } from '@routes/api/delivery/services/deliveryEvents.service.js';
import { followPickups } from '@routes/api/orders/services/pickups.service.js';
import { getRedis } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';

import { startApp, stopApp } from '../../helpers/app.js';
import { MADRID } from '../../helpers/carrierOrders.js';
import { getCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';
import { asAdmin } from '../../helpers/db.js';
import { inOwnerTx } from '../../helpers/ownerDb.js';
import { acceptMail, refuseMail, watchMail } from '../../helpers/mail.js';
import { seenItemsTotal, warnOfFraud } from '../../helpers/orders.js';
import { openPaymentPage, payPage } from '../../helpers/payments.js';
import { journeyOf, mailTo } from '../../helpers/returnJourney.js';
import { resetShopSettings, setShopSettings } from '../../helpers/shopSettings.js';
import { closeOpenSessions, deliver } from '../../helpers/stripe.js';

// decision 14 of the check of the logic: a pickup nobody collects, as its people go it. The buyer
// pays a pickup, the admin readies it at the shop; the days of the shop (pickupKeepDays) after, the
// worker reminds the buyer once; as many days after the reminder it registers the refusal of the
// system: the goods are back on the shelf at once and all the money goes back by itself, nothing
// kept. The worker runs at a time ahead and takes every pickup of the shop that is due, so this file
// runs alone (shopwide)

const DAY = 86_400_000;

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const userIds: number[] = [];
const j = journeyOf(
  () => app,
  () => csrf,
);

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  userIds.push(admin.id);
});

afterEach(() => {
  resetShopSettings();
});

afterAll(async () => {
  try {
    await closeOpenSessions();
    await closeSessions(userIds);
  } finally {
    await stopApp();
  }
});

type Option = { method: string; price: number };

// the buyer puts the goods in the cart, takes the pickup the page offers, confirms and pays
async function buyPickup(buyer: TestUser, variantId: number): Promise<number> {
  const added = await j.post(buyer, '/api/orders/current/items', { variantId, quantity: 1 });
  expect(added.statusCode).toBe(200);
  const orderId = added.json().id as number;
  const options = await j.post(buyer, '/api/orders/current/delivery-options', { address: MADRID });
  const line = (options.json().options as Option[]).find((option) => option.method === 'pickup')!;

  const confirm = async () =>
    j.post(buyer, '/api/orders/current/confirm', {
      orderId,
      expectedItemsTotal: await seenItemsTotal(app, buyer, orderId),
      expectedDeliveryPrice: line.price,
      delivery: {
        method: 'pickup',
        recipientFirstName: 'Ana',
        recipientLastName: 'Garcia',
        recipientPhone: '+34910000000',
      },
    });
  let confirmed = await confirm();
  // the shop has terms in force (published by a file of the whole shop): the buyer accepts the
  // versions the answer names and confirms again, as the page does
  if (confirmed.statusCode === 409 && confirmed.json().errorCode === 'LEGAL_ACCEPTANCE_REQUIRED') {
    const current = (confirmed.json().details?.current ?? []) as { id: number }[];
    const accepted = await j.post(buyer, '/api/legal/acceptances', {
      documentIds: current.map((document) => document.id),
    });
    expect(accepted.statusCode).toBeLessThan(300);
    confirmed = await confirm();
  }
  expect(confirmed.statusCode).toBe(200);

  const { event } = await payPage(await openPaymentPage(app, csrf, buyer, orderId));
  expect((await deliver(app, event)).statusCode).toBe(200);
  return orderId;
}

// a pickup of a new buyer, paid and readied at the shop by the admin
async function readyPickup(): Promise<{ orderId: number; buyer: TestUser; readyAt: number }> {
  setShopSettings({ deliveryMethods: ['manual', 'pickup'], pickupKeepDays: 3 });
  const lamp = await createProduct({ price: 30, stock: 5 });
  const buyer = await createUser({ name: 'Ana Garcia' });
  userIds.push(buyer.id);
  const orderId = await buyPickup(buyer, lamp.variantId);
  const ready = await j.patch(admin, `/api/orders/${orderId}/status`, {
    from: 'paid',
    status: 'shipped',
  });
  expect(ready.statusCode).toBe(200);
  return { orderId, buyer, readyAt: Date.now() };
}

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

const momentsOf = (orderId: number) =>
  asAdmin((tx) =>
    tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, pickupReadyAt: true, pickupRemindedAt: true },
    }),
  );

const statementsOf = async (orderId: number) =>
  (await j.get(admin, `/api/returns?orderId=${orderId}`)).json().items as unknown[];

const reminders = (mails: ReturnType<typeof watchMail>, buyer: TestUser) =>
  mails.filter(
    (mail) =>
      mail.accepted && mail.to.includes(buyer.email) && mail.subject.includes('waits for you'),
  );

// decisions 2 and 3 of the second check
describe('the reminder of a pickup', () => {
  // the reminder is what makes the refusal of the system fair: a reminder that did not go is no
  // reminder, the next run sends it, and no refusal comes before the buyer got one
  it('is sent again when the mail did not go, and no refusal comes without it', async () => {
    const { orderId, buyer, readyAt } = await readyPickup();
    const mails = watchMail();

    refuseMail('orders');
    await followPickups(quiet, new Date(readyAt + 3 * DAY + 60_000));
    // long after: still no reminder reached the buyer, so no refusal
    await followPickups(quiet, new Date(readyAt + 10 * DAY));
    const without = { moments: await momentsOf(orderId), statements: await statementsOf(orderId) };
    acceptMail('orders');
    await followPickups(quiet, new Date(readyAt + 3 * DAY + 60_000));

    expect(without.moments.pickupRemindedAt).toBeNull();
    expect(without.statements).toEqual([]);
    expect(reminders(mails, buyer)).toHaveLength(1);
    expect((await momentsOf(orderId)).pickupRemindedAt).toEqual(expect.any(Date));
    // the days count from the reminder that went
    expect(await statementsOf(orderId)).toEqual([]);
    await followPickups(quiet, new Date(Date.now() + 3 * DAY + 60_000));
    expect(await statementsOf(orderId)).toHaveLength(1);
  });

  // a run takes a few pickups and goes on after the last one of the run before: the ones whose
  // reminder fails each time never keep the newer ones from theirs
  it('goes on after the pickup the last run ended with', async () => {
    const older = await readyPickup();
    const newer = await readyPickup();
    await (await getRedis()).set(redisKeys.pickupRemindCursor, String(older.orderId));

    await followPickups(quiet, new Date(newer.readyAt + 3 * DAY + 60_000), { perRun: 1 });

    expect((await momentsOf(newer.orderId)).pickupRemindedAt).toEqual(expect.any(Date));
    expect((await momentsOf(older.orderId)).pickupRemindedAt).toBeNull();
  });

  // the shop cannot hand the pickup over while something holds it (a dispute, a warning of fraud):
  // "collect it or we cancel" would be a lie
  it('is not sent, and no refusal comes, while something holds the hand-over', async () => {
    const { orderId, buyer, readyAt } = await readyPickup();
    await warnOfFraud(orderId);
    const mails = watchMail();

    await followPickups(quiet, new Date(readyAt + 3 * DAY + 60_000));
    await followPickups(quiet, new Date(readyAt + 10 * DAY));

    expect(reminders(mails, buyer)).toEqual([]);
    expect(await statementsOf(orderId)).toEqual([]);
    expect((await momentsOf(orderId)).pickupRemindedAt).toBeNull();
  });

  // decision 3 of the third check: the buyer could not collect it while it was held, so once the
  // hold goes the count starts anew - a new reminder after the days, the refusal as many days after
  // it - and an old reminder brings no refusal at once
  it('counts anew once the hold of the hand-over goes', async () => {
    const { orderId, buyer, readyAt } = await readyPickup();
    const mails = watchMail();
    await followPickups(quiet, new Date(readyAt + 3 * DAY + 60_000));
    expect(reminders(mails, buyer)).toHaveLength(1);

    await warnOfFraud(orderId);
    await followPickups(quiet, new Date(readyAt + 10 * DAY));
    // root lets the warning go (the money functions keep it in orders.fraudDecided)
    await inOwnerTx(
      async (db) => {
        await db.as({ role: 'ADMIN' });
        await db.rows(
          `update cartlify.orders
           set "fraudDecided" = "fraudDecided" || jsonb_build_array(to_jsonb("fraudWarnedAt"))
           where id = $1`,
          orderId,
        );
      },
      { commit: true },
    );
    await followPickups(quiet, new Date(readyAt + 10 * DAY + 60_000));

    expect(await statementsOf(orderId)).toEqual([]);
    expect(reminders(mails, buyer)).toHaveLength(2);
    await followPickups(quiet, new Date(Date.now() + 3 * DAY + 60_000));
    expect(await statementsOf(orderId)).toHaveLength(1);
  });

  // the admin marked it collected by mistake and stepped back: it is ready again from that moment
  it('counts anew from the step back of a pickup marked collected by mistake', async () => {
    const { orderId } = await readyPickup();
    const handed = await j.patch(admin, `/api/orders/${orderId}/status`, {
      from: 'shipped',
      status: 'delivered',
    });
    expect(handed.statusCode).toBe(200);
    expect((await momentsOf(orderId)).pickupReadyAt).toBeNull();

    const back = await j.patch(admin, `/api/orders/${orderId}/status`, {
      from: 'delivered',
      status: 'shipped',
    });

    expect(back.statusCode).toBe(200);
    expect(await momentsOf(orderId)).toEqual({
      status: 'shipped',
      pickupReadyAt: expect.any(Date),
      pickupRemindedAt: null,
    });
  });

  // the refusal of the system takes every unit back: the order is cancelled with it and its count
  // is gone, whatever becomes of the money, so an old reminder brings no second refusal
  it('leaves no count behind a refusal of the system', async () => {
    const { orderId, readyAt } = await readyPickup();
    await followPickups(quiet, new Date(readyAt + 3 * DAY + 60_000));
    const reminded = await momentsOf(orderId);

    await statementOfRefusal(orderId, new Date(), quiet);
    await followPickups(quiet, new Date(Date.now() + 10 * DAY));

    expect(reminded.pickupRemindedAt).toEqual(expect.any(Date));
    expect(await statementsOf(orderId)).toHaveLength(1);
    expect(await momentsOf(orderId)).toEqual({
      status: 'cancelled',
      pickupReadyAt: null,
      pickupRemindedAt: null,
    });
  });
});

describe('a pickup nobody collects', () => {
  it('reminds the buyer once, then registers the refusal and gives the money back', async () => {
    setShopSettings({ deliveryMethods: ['manual', 'pickup'], pickupKeepDays: 3 });
    const lamp = await createProduct({ price: 30, stock: 5 });
    const buyer = await createUser({ name: 'Ana Garcia' });
    userIds.push(buyer.id);
    const mails = watchMail();
    const errors: unknown[] = [];
    const log = {
      info: () => undefined,
      warn: (obj: unknown) => errors.push(obj),
      error: (obj: unknown) => errors.push(obj),
    };
    const orderId = await buyPickup(buyer, lamp.variantId);

    // the admin readies it at the shop: the buyer is told to collect it
    const ready = await j.patch(admin, `/api/orders/${orderId}/status`, {
      from: 'paid',
      status: 'shipped',
    });
    expect(ready.statusCode).toBe(200);
    const readyAt = Date.now();

    // the days of the shop pass: one reminder, however often the worker runs
    await followPickups(log, new Date(readyAt + 2 * DAY));
    expect(mails.filter((mail) => mail.subject.includes('waits for you'))).toEqual([]);
    await followPickups(log, new Date(readyAt + 3 * DAY + 60_000));

    // the shop is told at once that the system will refuse it, and when: the admin finds it in the
    // list the alert names (a pickup handed over and not marked collected is marked then)
    const alerts = (await j.get(admin, '/api/admin/alerts?kinds=pickup_refusal_soon')).json()
      .alerts as { kind: string; count: number; list: { path: string; query: object } }[];
    const alert = alerts.find((one) => one.kind === 'pickup_refusal_soon')!;
    expect(alert.count).toBeGreaterThan(0);
    const listed = (
      await j.get(
        admin,
        `${alert.list.path}?${new URLSearchParams({ ...alert.list.query, q: String(orderId) } as Record<string, string>)}`,
      )
    ).json().items as { id: number; pickupRefusalAt?: string }[];
    expect(listed.find((one) => one.id === orderId)?.pickupRefusalAt).toEqual(expect.any(String));

    await followPickups(log, new Date(readyAt + 4 * DAY));
    const reminder = mailTo(mails, buyer.email, 'waits for you');
    expect(reminder.text).toContain(`#${orderId}`);

    // as many days after the reminder: the refusal of the system, the money back by itself
    await followPickups(log, new Date(Date.now() + 3 * DAY + 60_000));

    mailTo(mails, buyer.email, 'registered');
    const [refusal] = (await j.get(admin, `/api/returns?orderId=${orderId}`)).json().items;
    expect(refusal).toMatchObject({ source: 'system', reason: 'refused' });
    const statement = (await j.get(admin, `/api/returns/${refusal.id}`)).json();
    expect(statement.items).toEqual([
      expect.objectContaining({
        goods: 'to_stock',
        money: expect.stringMatching(/^(pending|refunded)$/),
      }),
    ]);
    expect(errors).toEqual([]);
  });
});
