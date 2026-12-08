import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { addressLineOf, pickupPlaceOf, recipientNameOf } from '@helpers/deliveryText.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { failureOf } from '@helpers/failureOf.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { MAIL_DELIVERY } from '@services/email/mailKinds.js';
import { buildOrderNoticeTemplate } from '@services/email/templates/orders/orderNotice.template.js';

import { ORDER_NOTICE_LABELS, orderNoticeOf, type OrderNoticeKind } from './orderNotices.helper.js';
import type { OrderStatusMailLogger } from './sendOrderStatusEmail.helper.js';

// frontend page of an order (WEB_PAGE_ORDER)
const orderPage = (orderId: number) => webPageUrl(env.WEB_PAGE_ORDER, { id: orderId });

// the order with what a notice names; it is sent after the change, as the system
function loadOrder(orderId: number) {
  return tx(async (tx) => {
    await setAdminContext(tx);

    // a query reads at most two relations side by side (the relations of one query run at once on
    // the one connection of a transaction), so the buyer and the send are read apart, one after
    // the other
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        userId: true,
        delivery: {
          select: {
            method: true,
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
      },
    });
    if (!order) return null;

    const user = await tx.user.findUniqueOrThrow({
      where: { id: order.userId },
      select: { email: true, name: true, locale: true, deletedAt: true },
    });

    // the parcels on their way, as the mail of the sending names them: the ones a carrier has or
    // had; a parcel only made, or voided, is none of them
    const shipments = await tx.orderShipment.findMany({
      where: {
        orderId,
        returnId: null,
        state: { notIn: ['created', 'void_pending', 'voided'] },
      },
      orderBy: { id: 'asc' },
      select: { carrier: true, trackingNumber: true, trackingUrl: true },
    });

    return { ...order, user, shipments };
  });
}

// the notices of a pickup are tried again until they went, their bounce watched
// (services/email/mailKinds.ts): the system refuses a pickup unless the buyer collects it. The
// reminder is tried again by the pass of the pickups itself (pickups.service.ts): it marks the
// reminder only once its mail went, and the days of the refusal count from it, so a reminder that
// did not go is never taken for one; the pickup that is ready goes through the queue of the mails owed
const owed = (kind: OrderNoticeKind): boolean =>
  MAIL_DELIVERY[`orderNotice.${kind}`] === 'tracked' && kind !== 'pickup_reminder';

// mails the buyer an event of the order: a pickup that is ready, its reminder, new shipping details,
// a step of the status taken back, the data of the delivery corrected. The change is committed before
// this runs. The notice of a pickup ready stands in the queue of the mails owed while it goes
// (whileOwed), and one that fails is tried again by the worker of the money (queueDutyMail: the
// answer is true, the mail is in hand); any other notice that fails is only logged, with the order id
// and not the address (the answer is false: the reminder waits for the next pass). A deleted account
// gets no mail
export async function sendOrderNoticeEmail(
  orderId: number,
  kind: OrderNoticeKind,
  log: OrderStatusMailLogger,
): Promise<boolean> {
  if (!owed(kind)) return sendOrderNoticeEmailOnce(orderId, kind, log);

  let went = true;
  await whileOwed({ kind: 'order.notice', args: [orderId, kind] }, async () => {
    went = await sendOrderNoticeEmailOnce(orderId, kind, log);
  });
  return went;
}

async function sendOrderNoticeEmailOnce(
  orderId: number,
  kind: OrderNoticeKind,
  log: OrderStatusMailLogger,
): Promise<boolean> {
  const label = ORDER_NOTICE_LABELS[kind];

  try {
    const order = await loadOrder(orderId);

    if (!order) {
      log.warn({ orderId }, `order ${label} mail skipped: the order is gone`);
      return true;
    }
    if (order.user.deletedAt) return true;

    const delivery = order.delivery;
    const send = order.shipments[0];
    const locale = mailLocaleOf(order.user.locale);

    const notice = orderNoticeOf(kind, {
      appName: shopSettings().shopName,
      orderId: order.id,
      pickup: delivery?.method === 'pickup' ? pickupPlaceOf(locale) : '',
      carrier: send?.carrier ?? '',
      trackingNumber: send?.trackingNumber ?? '',
      trackingUrl: send?.trackingUrl ?? '',
      recipient: delivery ? `${recipientNameOf(delivery)}, ${delivery.recipientPhone}` : '',
      shippingAddress: delivery ? addressLineOf(delivery, locale) : '',
      locale,
    });

    const { subject, text, html } = buildOrderNoticeTemplate({
      appName: shopSettings().shopName,
      orderId: order.id,
      orderUrl: orderPage(order.id),
      subject: notice.subject,
      heading: notice.heading,
      paragraphs: notice.paragraphs,
      details: notice.details,
      ...(order.user.name ? { userName: order.user.name } : {}),
      logoUrl: shopSettings().logoUrl,
      locale,
    });

    const mail = `orderNotice.${kind}` as const;
    await sendEmail({
      ...(mail === 'orderNotice.pickup_ready' || mail === 'orderNotice.pickup_reminder'
        ? { mail, about: { orderId: order.id } }
        : { mail }),
      to: order.user.email,
      subject,
      text,
      html,
    });
    return true;
  } catch (err) {
    if (!owed(kind)) {
      log.error({ err, orderId }, `order ${label} mail was not sent`);
      return false;
    }
    // tried again later by the worker of the money (src/redis/mailRetries.ts)
    await queueDutyMail(
      { kind: 'order.notice', args: [orderId, kind] },
      { entityType: 'order', entityId: orderId },
      log,
    );
    log.error({ ...failureOf(err), orderId }, `order ${label} mail was not sent`);
    return true;
  }
}
