import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import {
  noteTaxRefusal,
  quoteOrder,
  refusalOf,
  taxArgOf,
  taxCountryOf,
  taxLinesOf,
  type CarrierPrice,
} from './helpers/orderTax.helper.js';
import { shopCountry } from '@config/shopCountries.js';
import { Prisma } from '@prisma/client';
import { tx, isRetryableTxError } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import {
  assertAcceptedForOrder,
  recordConsents,
} from '@routes/api/legal/services/helpers/legalDocuments.helper.js';
import { carrierPriceFor, deliveryPriceOf, deliveryRuleOf } from '@helpers/deliveryPrice.js';
import { currentPrice } from '@helpers/productSale.js';
import { assertRedisReady } from '@redis/client.js';
import { lowestMinimumTotal, shopCurrency } from '@providers/payments/index.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  ResourceBusyError,
  isAppError,
} from '@utils/errors.js';
import {
  buildDeliveryData,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
  scheduleOrderReservationExpiry,
} from './helpers/index.js';
import {
  assertCheckedStill,
  checkDeliveryOfCart,
  writeDeliveryOfCart,
} from './helpers/confirmDelivery.helper.js';
import {
  confirmItemsTotal,
  readItemsToConfirm,
  refuseConfirmation,
  unavailableOf,
  type ItemToConfirm,
} from './helpers/confirmRefusals.helper.js';

import type { DeliveryWriteData } from './helpers/confirmOrder.helper.js';
import type { ConfirmCurrentOrderDto, OrderResponseDto } from 'types/dto/orders.dto.js';

// What the order costs the buyer now, and by which rules, or the refusal of its total or its tax.
// No payment provider takes a smaller payment: refused before the stock is held, the page
// tells the buyer the smallest total. The buyer picks the provider after this, so only a
// total below the minimum of every one of them is refused here; the payment page checks the
// one picked. The total is what the buyer pays: the items at the prices the variants sell
// at now (the sale price while a sale lasts), the ones confirm_order takes, and the
// delivery by the settings of the shop. An empty order is left to confirm_order
// (ORDER_ITEMS_REQUIRED), an order without a delivery too (ORDER_DELIVERY_REQUIRED)
async function priceConfirmation(
  db: Prisma.TransactionClient,
  order: {
    orderId: number;
    items: ItemToConfirm[];
    sent: DeliveryWriteData | null;
    carrier: CarrierPrice | null;
  },
) {
  const { orderId, items, sent, carrier } = order;

  const minimum = lowestMinimumTotal();
  const itemsCents = items.reduce(
    (sum, item) => sum + Math.round(currentPrice(item.variant) * 100) * item.quantity,
    0,
  );
  const written = sent
    ? null
    : await db.orderDelivery.findUnique({
        where: { orderId },
        select: { method: true, country: true },
      });
  const method = sent?.method ?? written?.method;
  const country = sent ? sent.country : (written?.country ?? null);

  // the tax of the order by the rule of the country it is taxed in (docs/taxes.md), counted
  // under the lock of its threshold: the items at the prices the rule leaves, the delivery
  // priced with them
  const quote = method
    ? await quoteOrder(db, {
        lines: await taxLinesOf(db, orderId),
        method,
        country,
        carrier,
        lock: true,
      })
    : null;

  const carrierPrice = carrier
    ? carrierPriceFor(itemsCents / 100, country, carrier.price, carrier.cheapest)
    : null;
  const deliveryCents = method
    ? Math.round(deliveryPriceOf(method, itemsCents / 100, country, carrierPrice) * 100)
    : 0;
  const totalCents = quote ? Math.round(quote.total * 100) : itemsCents + deliveryCents;
  if (items.length > 0 && totalCents < Math.round(minimum * 100)) {
    throw new BadRequestError('ORDER_TOTAL_BELOW_MINIMUM', {
      minimum,
      currency: shopCurrency(),
    });
  }

  // the tax of a country where the shop is not registered, and the largest total of the shop
  const refusal = refusalOf(quote, totalCents / 100);
  if (refusal) {
    // root is told of the sales a threshold stopped and of the parcels refused
    if (method) await noteTaxRefusal(quote, method, country);
    throw refusal;
  }

  return { method, country, quote, carrierPrice };
}

export async function confirmOrder({
  actorId,
  actorRole,
  orderId,
  delivery,
  expectedItemsTotal,
  expectedDeliveryPrice,
  invoice,
  log,
}: ConfirmCurrentOrderDto): Promise<OrderResponseDto> {
  if (actorRole !== 'USER') throw new ForbiddenError('FORBIDDEN_ROLE');

  // check the delivery before anything is written; a delivery that is not sent leaves the one the
  // order already has
  const deliveryData = delivery ? buildDeliveryData(delivery) : null;

  // refuse early so nothing is confirmed in db while redis is down
  assertRedisReady();

  // the order at the prices of now, its sum the one the page showed (its read keeps nothing)
  await confirmItemsTotal(actorId, Number(orderId), expectedItemsTotal);

  const { carrier, checked } = await checkDeliveryOfCart(
    actorId,
    Number(orderId),
    deliveryData,
    log,
  );

  try {
    const result = await tx(
      async (db) => {
        await setUserContext(db, { userId: actorId, role: actorRole });
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

        // a buyer holds the units of a few orders at once, never the stock of the shop: the orders
        // that wait for their payment are counted under a lock of the buyer, so two confirmations at
        // the same moment count each other; the order confirmed now is not one of them
        await db.$executeRaw`select pg_advisory_xact_lock(hashtext(${`cartlify.waiting_orders:${actorId}`}))`;
        const waiting = await db.order.count({
          where: { userId: Number(actorId), status: 'waiting', id: { not: Number(orderId) } },
        });
        if (waiting >= env.LIMIT_WAITING_ORDERS_PER_USER) {
          throw new ConflictError('ORDER_WAITING_LIMIT', {
            limit: env.LIMIT_WAITING_ORDERS_PER_USER,
          });
        }

        // only a customer who accepted the versions of the terms and of the contract in force
        // confirms an order; the order keeps them for the mail after the payment
        const legalVersions = await assertAcceptedForOrder(db, Number(actorId));

        await writeDeliveryOfCart(db, actorId, Number(orderId), deliveryData);

        // name every item the order cannot be confirmed with, a variant a buyer does not see (taken
        // out of sale, its product removed, no picture) or not enough free stock: the page shows
        // them, the owner changes the order and confirms again. The database refuses such an order
        // on its own, this only says which items.
        // A confirmed order is left to confirm_order, its own reservation is in the stock numbers
        const items = await readItemsToConfirm(db, actorId, Number(orderId));

        const unavailable = await unavailableOf(db, items);
        if (unavailable.length) {
          throw new ConflictError('ORDER_ITEMS_UNAVAILABLE', { items: unavailable });
        }

        const { method, country, quote, carrierPrice } = await priceConfirmation(db, {
          orderId: Number(orderId),
          items,
          sent: deliveryData,
          carrier,
        });

        // confirm in db; the order holds its units reservationMinutes (15 unless root set one)
        // and its delivery is priced by the rule of the zone of its country
        const settings = shopSettings();
        const rule = quote?.delivery
          ? { price: quote.delivery.flat, freeFrom: quote.delivery.freeFrom }
          : method
            ? deliveryRuleOf(method, country, carrierPrice)
            : { price: null, freeFrom: null };
        const tax = taxArgOf(quote);
        await db.$executeRaw`select cartlify.confirm_order(
          ${Number(orderId)}::int,
          ${`${settings.reservationMinutes} minutes`}::interval,
          ${rule.price}::numeric,
          ${rule.freeFrom}::numeric,
          ${expectedDeliveryPrice}::numeric,
          ${tax === null ? null : JSON.stringify(tax)}::jsonb,
          ${invoice === true}::boolean
        )`;
        // the sales of the last 12 months passed the threshold with this order: the tax of the
        // recipient holds from now on, until root goes back to the first rule (the database counts
        // the sales itself)
        const taxCountry = method ? taxCountryOf(method, country) : null;
        if (
          quote?.threshold &&
          taxCountry &&
          shopCountry(taxCountry)?.threshold?.period === 'rolling_12'
        ) {
          await db.$queryRaw`select cartlify.hold_tax_threshold(${taxCountry}::text) as held`;
        }

        await assertCheckedStill(db, Number(orderId), deliveryData, checked);

        const order = await readOrderResponse(db, orderId);

        if (!order) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_CONFIRM' });

        await recordConsents(db, Number(actorId), legalVersions, 'consent.order', order.id);

        const response = mapOrderRowToResponse(order, await orderContextOf(db, [order]));

        // schedule expiry before commit so a redis failure rolls the confirmation back
        await scheduleOrderReservationExpiry(response.id, order.reservationExpiresAt);

        return response;
      },
      {
        // keep default isolation and retry only transient lock/conflict errors
        maxRetries: 3,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 1500,
        timeout: 10_000,
      },
    );

    return result;
  } catch (err) {
    if (isAppError(err)) throw err;

    if (isRetryableTxError(err)) {
      throw new ResourceBusyError();
    }

    await refuseConfirmation(err, {
      actorId,
      orderId: Number(orderId),
      method: delivery?.method,
      country: delivery?.address?.country,
      carrier,
    });

    throw new InternalError({ reason: 'ORDERS_CURRENT_CONFIRM_UNEXPECTED' }, err);
  }
}
