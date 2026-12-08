import { getRedis } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import {
  formatPaymentPageLink,
  parsePaymentPageLink,
  type OrderPaymentPage,
} from '@providers/payments/pageLink.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { ServiceUnavailableError, isAppError } from '@utils/errors.js';

import type { OrderId } from 'types/ids.js';

export type { OrderPaymentPage };

// give payment webhook processing extra time after reservation expiry
export const PAYMENT_WEBHOOK_GRACE_MS = 120_000;

// the attempts of the jobs of a queue, a hash next to it
export const attemptsKeyOf = (queueKey: string) => `${queueKey}:attempts`;

// report redis command failures to api callers as a stable 503
function toRedisUnavailableError(err: unknown): unknown {
  if (isAppError(err)) return err;

  return new ServiceUnavailableError('REDIS_UNAVAILABLE', undefined, err);
}

export async function scheduleOrderReservationExpiry(
  orderId: OrderId,
  reservationExpiresAt: Date | null,
): Promise<void> {
  // skip scheduling when the order has no reservation expiry time
  if (!reservationExpiresAt) return;

  // schedule the first job exactly at reservation expiry time
  const baseRunAtMs = reservationExpiresAt.getTime();
  if (Number.isNaN(baseRunAtMs)) {
    throw new Error(`invalid reservationExpiresAt for order ${orderId}`);
  }

  // schedule the second job after the payment webhook grace window
  const graceRunAtMs = baseRunAtMs + PAYMENT_WEBHOOK_GRACE_MS;

  try {
    const redis = await getRedis();

    // queue the base-phase job that must run at reservation expiry time
    await redis.zAdd(redisKeys.orderTimeoutBaseZset, [
      {
        score: baseRunAtMs,
        value: String(orderId),
      },
    ]);

    // queue the grace-phase job that will run after webhook waiting time
    await redis.zAdd(redisKeys.orderTimeoutZset, [
      {
        score: graceRunAtMs,
        value: String(orderId),
      },
    ]);

    // a new reservation: the jobs of the order start their attempts over
    await redis.hDel(attemptsKeyOf(redisKeys.orderTimeoutBaseZset), String(orderId));
    await redis.hDel(attemptsKeyOf(redisKeys.orderTimeoutZset), String(orderId));
  } catch (err: unknown) {
    throw toRedisUnavailableError(err);
  }
}

// the link the order keeps in the database too: Redis may lose its data, and the sweep of the
// database then closes the page from it (orderTimeoutJobs.helper.ts). The system writes it
async function writePageOfOrder(orderId: OrderId, link: string | null): Promise<void> {
  await tx(async (db) => {
    await setAdminContext(db);
    await db.$queryRaw`
      select cartlify.set_order_payment_page(${orderId}::int, ${link}::text) as found
    `;
  });
}

async function pageOfOrder(orderId: OrderId): Promise<OrderPaymentPage | null> {
  const [row] = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ link: string | null }[]>`
      select "paymentPage" as link from cartlify.orders where id = ${orderId}::int
    `;
  });
  return parsePaymentPageLink(row?.link ?? null);
}

export async function setOrderPaymentPageLink(
  orderId: OrderId,
  page: OrderPaymentPage,
): Promise<void> {
  await writePageOfOrder(orderId, formatPaymentPageLink(page));
  try {
    const redis = await getRedis();

    await redis.hSet(
      redisKeys.orderPaymentSessionMap,
      String(orderId),
      formatPaymentPageLink(page),
    );
  } catch (err: unknown) {
    throw toRedisUnavailableError(err);
  }
}

// the payment page of the order, null when none was linked: the link of Redis, else the one the
// order keeps (Redis lost its data, or cannot be asked)
export async function getOrderPaymentPageLink(orderId: OrderId): Promise<OrderPaymentPage | null> {
  try {
    const redis = await getRedis();
    const link = parsePaymentPageLink(
      await redis.hGet(redisKeys.orderPaymentSessionMap, String(orderId)),
    );
    if (link) return link;
  } catch {
    // the order keeps the link
  }
  return pageOfOrder(orderId);
}

// the order needs no page any more (paid, released): its link and the time of a closed page go
export async function deleteOrderPaymentPageLink(orderId: OrderId): Promise<void> {
  await writePageOfOrder(orderId, null);
  try {
    const redis = await getRedis();
    await redis.hDel(redisKeys.orderPaymentSessionMap, String(orderId));
    await redis.hDel(redisKeys.orderPaymentPageClosedAtMap, String(orderId));
  } catch (err: unknown) {
    throw toRedisUnavailableError(err);
  }
}

// the app closed the page of the order to open one at another provider: the link goes, the time
// stays, and the next page of the order gets a key of its own with it
export async function markOrderPaymentPageClosed(orderId: OrderId): Promise<void> {
  try {
    const redis = await getRedis();
    await redis.hDel(redisKeys.orderPaymentSessionMap, String(orderId));
    await redis.hSet(redisKeys.orderPaymentPageClosedAtMap, String(orderId), String(Date.now()));
  } catch (err: unknown) {
    throw toRedisUnavailableError(err);
  }
}

// when the app last closed a page of the order for another provider, null when it never did
export async function getOrderPaymentPageClosedAt(orderId: OrderId): Promise<Date | null> {
  try {
    const redis = await getRedis();
    const raw = await redis.hGet(redisKeys.orderPaymentPageClosedAtMap, String(orderId));
    const ms = raw === null || raw === undefined ? Number.NaN : Number(raw);

    return Number.isSafeInteger(ms) && ms > 0 ? new Date(ms) : null;
  } catch (err: unknown) {
    throw toRedisUnavailableError(err);
  }
}

// how many jobs wait in both queues, due or not, for the pulse of the worker in /health
export async function countQueuedOrderReservationJobs(): Promise<number> {
  const redis = await getRedis();

  return (
    (await redis.zCard(redisKeys.orderTimeoutBaseZset)) +
    (await redis.zCard(redisKeys.orderTimeoutZset))
  );
}

export async function cancelOrderReservationExpiry(orderId: number): Promise<void> {
  try {
    const redis = await getRedis();

    // remove both timeout jobs when the order no longer needs reservation cleanup
    await redis.zRem(redisKeys.orderTimeoutBaseZset, String(orderId));
    await redis.zRem(redisKeys.orderTimeoutZset, String(orderId));
    await redis.hDel(attemptsKeyOf(redisKeys.orderTimeoutBaseZset), String(orderId));
    await redis.hDel(attemptsKeyOf(redisKeys.orderTimeoutZset), String(orderId));
  } catch (err: unknown) {
    throw toRedisUnavailableError(err);
  }
}
