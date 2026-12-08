import { sendsToAddress } from '@config/deliveryMethods.js';
import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { deliveryMailParts } from '@helpers/deliveryText.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { withdrawalLinkOf } from '@helpers/withdrawalCode.js';
import { writeSystemFailureIn } from '@db/systemLog.helper.js';
import { recordAutomationFailure } from '@redis/automationFailures.js';
import { mailFailedLine, mailFailedSource } from '@services/email/mailDuty.js';
import { buildOrderPaidTemplate } from '@services/email/templates/orders/orderPaid.template.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';

import { shopCurrency } from '@providers/payments/index.js';
import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';
import { withdrawalPeriodDaysOf } from '@routes/api/orders/services/helpers/withdrawal.helper.js';
import { asTexts, textIn } from '@helpers/texts.js';

export type OrderMailLogger = {
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

// frontend page of an order (WEB_PAGE_ORDER)
const orderPage = (orderId: number) => webPageUrl(env.WEB_PAGE_ORDER, { id: orderId });

// the kinds of the documents a mail carries, in the order it names them
const DOCUMENT_KINDS = ['terms', 'contract'] as const;

// the order with what the mail shows; the payment event runs as the system, so admin context
function loadOrder(orderId: number) {
  return tx(async (tx) => {
    await setAdminContext(tx);

    // a query reads at most two relations side by side (the relations of one query run at once on
    // the one connection of a transaction), so the buyer is read apart, one after
    // the other
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        total: true,
        paymentProvider: true,
        withdrawalDays: true,
        delivery: {
          select: {
            method: true,
            price: true,
            recipientFirstName: true,
            recipientLastName: true,
            recipientPhone: true,
            country: true,
            postalCode: true,
            city: true,
            street: true,
            house: true,
            apartment: true,
          },
        },
        paidAt: true,
        items: {
          orderBy: { id: 'asc' },
          select: {
            quantity: true,
            unitPrice: true,
            totalPrice: true,
            productName: true,
            variantId: true,
            withdrawal: true,
            product: { select: { name: true } },
          },
        },
      },
    });
    if (!order) return null;

    const user = await tx.user.findUniqueOrThrow({
      where: { id: order.userId },
      select: { email: true, name: true, locale: true },
    });

    // the versions of the terms and of the contract the order was confirmed with, latest first:
    // an order confirmed again keeps the ones of its last confirmation. A query of its own, one
    // statement of a transaction runs at a time
    const acceptances = await tx.legalAcceptance.findMany({
      where: { orderId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { locale: true, document: { select: { kind: true, content: true } } },
    });

    return { ...order, user, acceptances };
  });
}

// mails the buyer that the order is paid, with the texts of the terms and of the contract the order
// was confirmed with as files: the copy of the contract the buyer keeps. The payment is recorded
// before this runs, so a mail that fails is only logged: the webhook still answers the provider
// with success, or it would deliver the event again. The log keeps the order id, not the address
// of the buyer
export async function sendOrderPaidEmail(orderId: number, log: OrderMailLogger): Promise<boolean> {
  try {
    const order = await loadOrder(orderId);

    if (!order) {
      log.warn({ orderId }, 'order paid mail skipped: the order is gone');
      return false;
    }

    // the mail names the time of the payment; an order without one was never paid
    if (!order.paidAt) {
      log.warn({ orderId }, 'order paid mail skipped: the order is not paid');
      return false;
    }
    const { paidAt } = order;

    const locale = mailLocaleOf(order.user.locale);

    // the latest version of each kind the order holds, none for an order confirmed while no
    // version was in force; the words the buyer agreed to, in the language of the consent, whatever
    // the language of the mail
    const documents = DOCUMENT_KINDS.flatMap((kind) => {
      const row = order.acceptances.find((one) => one.document.kind === kind);
      return row
        ? [{ kind, content: textIn(asTexts(row.document.content), row.locale ?? locale) ?? '' }]
        : [];
    });

    const { subject, text, html } = buildOrderPaidTemplate({
      // the name of the shop the mail is from
      appName: shopSettings().shopName,
      orderId: order.id,
      orderUrl: orderPage(order.id),
      locale,
      items: order.items.map((item) => ({
        // the name the variant had when the order was confirmed
        name: itemNameOf(item, locale),
        quantity: item.quantity,
        unitPrice: item.unitPrice.toString(),
        totalPrice: item.totalPrice.toString(),
        // the rule the item kept at the confirmation
        withdrawal: item.withdrawal,
      })),
      total: order.total.toString(),
      // the money of the provider that took it
      currency: shopCurrency(),
      paidAt,
      ...(order.user.name ? { userName: order.user.name } : {}),
      ...deliveryMailParts(order.delivery, locale),
      // what the buyer pays for the delivery, none for a pickup
      deliveryPrice:
        order.delivery && sendsToAddress(order.delivery.method)
          ? order.delivery.price.toString()
          : null,
      attachedDocuments: documents.map((doc) => doc.kind),
      // the link of the page of withdrawal, with the code of the order after the #
      withdrawalUrl: withdrawalLinkOf(order.id),
      withdrawalDays: withdrawalPeriodDaysOf(order.withdrawalDays),
      logoUrl: shopSettings().logoUrl,
    });

    await sendEmail({
      mail: 'orderPaid',
      about: { orderId },
      to: order.user.email,
      subject,
      text,
      html,
      attachments: documents.map((doc) => ({
        content: Buffer.from(doc.content, 'utf8').toString('base64'),
        type: 'text/plain',
        filename: `${doc.kind}.txt`,
      })),
    });

    // the mail went: the order keeps when, and the worker sends it no more
    await tx(async (db) => {
      await setAdminContext(db);
      await db.$queryRaw`select cartlify.mark_order_paid_mail(${orderId}::int) as marked`;
    });
    return true;
  } catch (err) {
    log.error({ err, orderId }, 'order paid mail was not sent');
    return false;
  }
}

// the mail of a payment that could not go (the mail service down, the process stopped between the
// payment and the mail) is the confirmation of the contract on a durable medium (Directive
// 2011/83/EU, art. 8(7)): the worker of the money sends it again, the orders paid in the last week
// and some minutes ago (the webhook sends it first), of an account that lives, a few a run. An order
// paid longer ago whose mail never went is given up: once, with a line mail.failed of the system log
// (the alert automation_failed counts it), so a person sends the buyer the confirmation another
// way. Gives how many went
const PAID_MAIL_AFTER_MINUTES = 5;
const PAID_MAIL_WITHIN_DAYS = 7;
const PAID_MAILS_A_RUN = 20;

// the orders whose mail did not go for the whole week: each marked (paidMailFailedAt) and written
// to the system log once, the mark and the line in one transaction
async function giveUpOldPaidMails(): Promise<void> {
  const source = mailFailedSource();
  const given = await tx(async (db) => {
    await setAdminContext(db);
    const ids = await db.$queryRaw<{ id: number }[]>`
      select id from cartlify.give_up_order_paid_mails(
        ${PAID_MAIL_WITHIN_DAYS}::int, ${PAID_MAILS_A_RUN}::int
      ) as id
    `;
    for (const { id } of ids) {
      await writeSystemFailureIn(
        db,
        mailFailedLine('order.paid', { entityType: 'order', entityId: id }),
        'MAIL_GIVEN_UP',
        source,
      );
    }
    return ids;
  });
  for (let i = 0; i < given.length; i++) await recordAutomationFailure('mail.failed');
}

export async function resendOrderPaidMails(
  log: OrderMailLogger,
  {
    paidBefore = new Date(Date.now() - PAID_MAIL_AFTER_MINUTES * 60_000),
  }: { paidBefore?: Date } = {},
): Promise<number> {
  await giveUpOldPaidMails();

  // a run goes on after the order the last one ended with, and round to the first ones after the
  // newest: the orders whose mail fails each time never keep the others from their turn
  const after = await paidMailCursor();
  const due = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ id: number }[]>`
      select o.id
      from cartlify.orders as o
      join cartlify.users as u on u.id = o."userId"
      where o."paidAt" is not null and o."paidMailAt" is null and u."deletedAt" is null
        and o."paidAt" < (${paidBefore}::timestamptz at time zone 'UTC')
        and o."paidMailFailedAt" is null
        and o."paidAt" >= (now() at time zone 'UTC') - make_interval(days => ${PAID_MAIL_WITHIN_DAYS}::int)
      order by o.id <= ${after}::int, o.id
      limit ${PAID_MAILS_A_RUN}::int
    `;
  });

  let sent = 0;
  for (const { id } of due) {
    if (await sendOrderPaidEmail(id, log)) sent += 1;
  }
  const last = due.at(-1);
  if (last) await setPaidMailCursor(last.id);
  return sent;
}

// the order the last run ended with (0 without Redis: the run starts from the oldest)
async function paidMailCursor(): Promise<number> {
  if (!isRedisReady()) return 0;
  const value = await (await getRedis()).get(redisKeys.paidMailCursor);
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

async function setPaidMailCursor(id: number): Promise<void> {
  if (!isRedisReady()) return;
  await (await getRedis()).set(redisKeys.paidMailCursor, String(id));
}
