import { Prisma } from '@prisma/client';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { getPaymentProvider } from '@providers/payments/index.js';
import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import { readRunCursor, writeRunCursor } from '@redis/runCursor.js';
import { failureOf } from '@helpers/failureOf.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { buildOrderPaymentCheckTemplate } from '@services/email/templates/orders/orderPaymentCheck.template.js';

import type { PaymentProviderName } from '@providers/payments/types.js';
import type { PaymentRefundMailLogger } from './helpers/paymentRefundMails.helper.js';
import { writeSystemLog } from '@db/systemLog.helper.js';

// The checks of a payment the provider asks the shop for:
// an early warning of fraud of the network
// of the card (radar.early_fraud_warning.*) and a review of the payment by the provider (review.*).
// The database holds an order not sent (hold_fraud_warning, hold_payment_review, db/05) and marks one
// already sent with the warning (for the alert of root); the review, read from the provider at each
// event, holds the order while it is open (release_payment_review lets it go), a warning is root's to decide on (POST /api/orders/:orderId/holds/
// fraud_warning/decision). The buyer is mailed once, when the order is first held for a check:
// the money came and is checked once more before the order goes, without a word of fraud (a warning
// can be wrong)

// NOT_AN_ORDER - the payment is not the payment of an order of the shop
export type PaymentCheckSkip = 'NOT_AN_ORDER';

type Held = {
  found: boolean;
  orderId?: number;
  userId?: number;
  status?: string;
  added?: boolean;
  warned?: boolean;
  firstCheck?: boolean;
};

const TX_OPTIONS = {
  maxRetries: 3,
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 1500,
  timeout: 10_000,
};

// the step of the database, with the line of the system log when it held, marked or let go the
// order (a check told again changes nothing)
async function call(
  sql: Prisma.Sql,
  line: {
    event: 'payment.fraud_warning' | 'payment.review_opened' | 'payment.review_closed';
    paymentId: string;
    checkId: string;
  },
): Promise<Held> {
  return tx(async (db) => {
    await setAdminContext(db);
    await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);
    const [row] = await db.$queryRaw<{ result: Held & { removed?: boolean } }[]>(sql);
    const held = row!.result;
    if (held.found && (held.added || held.warned || held.removed)) {
      await writeSystemLog(db, {
        entityType: held.orderId ? 'order' : 'payment',
        entityId: held.orderId ?? null,
        action: 'PAYMENT_CHANGE',
        event: line.event,
        changes: [
          { field: 'paymentId', old: null, new: line.paymentId },
          { field: 'checkId', old: null, new: line.checkId },
          ...(held.added ? [{ field: 'hold', old: null, new: 'added' }] : []),
          ...(held.warned ? [{ field: 'fraudWarnedAt', old: null, new: 'set' }] : []),
          ...(held.removed ? [{ field: 'hold', old: 'held', new: null }] : []),
        ],
      });
    }
    return held;
  }, TX_OPTIONS);
}

// an early warning the shop can still act on (the provider says so): an order not sent is held,
// one sent is marked; the buyer is told the payment is checked when it is the first check
export async function followFraudWarning(
  warning: { id: string; paymentId: string; actionable: boolean },
  log: PaymentRefundMailLogger,
): Promise<{ skipped?: PaymentCheckSkip }> {
  // the payment was refunded or disputed: nothing is left to act on
  if (!warning.actionable) return {};

  const held = await call(
    Prisma.sql`
    select cartlify.hold_fraud_warning(${warning.paymentId}::text, ${warning.id}::text) as result
  `,
    { event: 'payment.fraud_warning', paymentId: warning.paymentId, checkId: warning.id },
  );
  if (!held.found) return { skipped: 'NOT_AN_ORDER' };

  // root sees the order in the alerts fraud_warnings (held) or fraud_warnings_shipped (marked)
  if (held.firstCheck) await sendPaymentCheckEmail(held.orderId!, held.userId!, log);
  return {};
}

// a review of the provider opened or closed: it is read from the provider (its events may come in
// any order, or again); the order not sent is held while it is open and let go once it is not
export async function followPaymentReview(
  provider: PaymentProviderName,
  reviewId: string,
  log: PaymentRefundMailLogger,
): Promise<{ skipped?: PaymentCheckSkip }> {
  const review = await getPaymentProvider(provider).getPaymentReview(reviewId);
  if (!review.paymentId) return { skipped: 'NOT_AN_ORDER' };
  return applyReview({ id: review.id, paymentId: review.paymentId, open: review.open }, log);
}

// a review whose close never came (the webhook down past the days of its tries, the endpoint off)
// would hold its order for ever: the worker of the money reads again, once a day each, the reviews
// that hold an order longer than a day and lets the order go once the provider closed it. The day
// is a mark in Redis; without Redis nothing is read this time. A run takes a few orders and goes on
// after the last one of the run before (runCursor.ts): the reviews read today keep their place among
// the orders, and must not keep the ones after them from their turn. Gives how many were read
const REVIEW_READ_SECONDS = 24 * 60 * 60;
const REVIEWS_A_RUN = 20;

export async function followPaymentReviews(
  log: PaymentRefundMailLogger,
  { heldBefore = new Date(Date.now() - REVIEW_READ_SECONDS * 1000) }: { heldBefore?: Date } = {},
): Promise<number> {
  if (!isRedisReady()) return 0;

  const after = await readRunCursor(redisKeys.paymentReviewCursor);
  const held = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ id: number; provider: PaymentProviderName; reviewId: string }[]>`
      select o.id, o."paymentProvider"::text as provider, h.value ->> 'ref' as "reviewId"
      from cartlify.orders as o
      cross join lateral jsonb_array_elements(o.holds) as h(value)
      where o.holds <> '[]'::jsonb
        and o."paymentProvider" is not null
        and h.value ->> 'reason' = 'payment_review'
        and (h.value ->> 'since')::timestamptz < ${heldBefore}::timestamptz
      order by o.id <= ${after}::int, o.id
      limit ${REVIEWS_A_RUN}::int
    `;
  });
  const last = held.at(-1);
  if (last) await writeRunCursor(redisKeys.paymentReviewCursor, last.id);

  const redis = await getRedis();
  let read = 0;
  for (const one of held) {
    const key = `${redisKeys.paymentReviewReadPrefix}${one.reviewId}`;
    if ((await redis.set(key, '1', { NX: true, EX: REVIEW_READ_SECONDS })) !== 'OK') continue;
    try {
      await followPaymentReview(one.provider, one.reviewId, log);
      read += 1;
    } catch (err) {
      log.warn({ ...failureOf(err), reviewId: one.reviewId }, 'a review was not read again');
    }
  }
  return read;
}

// a review that opened before the payment was recorded found no order: the payment of a page
// just recorded is looked at once (settlePaidPage)
export async function followOpenReviewOf(
  provider: PaymentProviderName,
  paymentId: string,
  log: PaymentRefundMailLogger,
): Promise<void> {
  const review = await getPaymentProvider(provider).openReviewOf(paymentId);
  if (review) await applyReview({ id: review.id, paymentId, open: true }, log);
}

// the step of the database for the state of the review
async function applyReview(
  review: { id: string; paymentId: string; open: boolean },
  log: PaymentRefundMailLogger,
): Promise<{ skipped?: PaymentCheckSkip }> {
  if (!review.open) {
    const released = await call(
      Prisma.sql`
      select cartlify.release_payment_review(${review.paymentId}::text, ${review.id}::text) as result
    `,
      { event: 'payment.review_closed', paymentId: review.paymentId, checkId: review.id },
    );
    return released.found ? {} : { skipped: 'NOT_AN_ORDER' };
  }

  const held = await call(
    Prisma.sql`
    select cartlify.hold_payment_review(${review.paymentId}::text, ${review.id}::text) as result
  `,
    { event: 'payment.review_opened', paymentId: review.paymentId, checkId: review.id },
  );
  if (!held.found) return { skipped: 'NOT_AN_ORDER' };

  // root sees the order held in the alert payment_reviews until the review closes
  if (held.firstCheck) await sendPaymentCheckEmail(held.orderId!, held.userId!, log);
  return {};
}

// the payment of the order is checked before it is sent; a deleted account gets no mail, a mail that
// fails is only logged
async function sendPaymentCheckEmail(
  orderId: number,
  userId: number,
  log: PaymentRefundMailLogger,
): Promise<void> {
  try {
    const user = await tx(async (db) => {
      await setAdminContext(db);
      return db.user.findUnique({
        where: { id: userId },
        select: { email: true, name: true, locale: true, deletedAt: true },
      });
    });
    if (!user || user.deletedAt) return;

    const { subject, text, html } = buildOrderPaymentCheckTemplate({
      appName: shopSettings().shopName,
      orderId,
      orderUrl: webPageUrl(env.WEB_PAGE_ORDER, { id: orderId }),
      ...(user.name ? { userName: user.name } : {}),
      logoUrl: shopSettings().logoUrl,
      supportEmail: shopSettings().emailReplyTo,
      locale: mailLocaleOf(user.locale),
    });

    await sendEmail({
      mail: 'orderPaymentCheck',
      to: user.email,
      subject,
      text,
      html,
    });
  } catch (err) {
    log.error({ err, orderId }, 'payment check mail was not sent');
  }
}
