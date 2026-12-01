import { sendsToAddress } from '@config/deliveryMethods.js';
import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { customsNeededFor, productsWithoutCustomsData } from '@helpers/customs.js';
import { BadRequestError, ConflictError, ResourceBusyError } from '@utils/errors.js';

import {
  cartForDelivery,
  carrierOptionsFor,
  linesWithoutShippingData,
  optionOf,
} from './carrierQuotes.helper.js';
import { assertDeliveryOfShop, type DeliveryWriteData } from './confirmOrder.helper.js';

import type { FastifyBaseLogger } from 'fastify';
import type { Prisma } from '@prisma/client';
import type { UserId } from 'types/ids.js';
import type { CarrierPrice } from './orderTax.helper.js';

// what the checks of a delivery read of the delivery an order has
const WRITTEN_DELIVERY_SELECT = {
  method: true,
  country: true,
  postalCode: true,
  city: true,
  street: true,
  house: true,
  apartment: true,
  carrierName: true,
  carrierService: true,
  carrierConnection: true,
} as const;

// what the checks of a delivery depend on, as one text: the lines of the cart with what a carrier
// and the customs read of them (not the name: the confirmation writes the one of the variant; nor
// the unit price: the confirmation writes the one the tax rule leaves, and confirm_order compares
// the prices with the catalog itself), and the delivery the order has when none is sent
const checkedOf = (
  cart: { lines: readonly { name: string; unitPrice: number }[] },
  written: unknown,
): string =>
  JSON.stringify({
    lines: cart.lines.map(({ name: _name, unitPrice: _price, ...line }) => line),
    written,
  });

// The checks of a delivery to an address made before the transaction, and the price of a carrier:
// a country with customs needs the customs data of every product (DELIVERY_CUSTOMS_DATA_MISSING); a
// carrier needs the weight and the sizes of every variant (ORDER_ITEMS_NOT_DELIVERABLE), and its
// price now from the delivery provider, which is outside the transaction (the five minutes of the
// prices the page showed, else asked again): the carrier the buyer picked must still be among them
// (DELIVERY_SERVICE_UNAVAILABLE), a provider that does not answer is 503. Nothing is read of an
// order that is not a cart of the user: confirm_order says so. The checks see the cart and the
// delivery of this moment (checked): the confirmation compares them with what it confirmed
export async function checkDeliveryOfCart(
  actorId: UserId,
  orderId: number,
  sent: DeliveryWriteData | null,
  log: FastifyBaseLogger,
): Promise<{ carrier: CarrierPrice | null; checked: string | null }> {
  const read = await tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: 'USER' });
    const order = await db.order.findFirst({
      where: { id: orderId, userId: actorId as any, confirmed: false },
      select: { id: true },
    });
    if (!order) return null;

    const written = sent
      ? null
      : await db.orderDelivery.findUnique({
          where: { orderId },
          select: WRITTEN_DELIVERY_SELECT,
        });
    return { cart: await cartForDelivery(db, order.id), written };
  });
  if (!read) return { carrier: null, checked: null };

  const checked = checkedOf(read.cart, read.written);
  const delivery = sent ?? read.written;
  if (!delivery || !sendsToAddress(delivery.method) || !delivery.country) {
    return { carrier: null, checked };
  }

  if (customsNeededFor(delivery.country)) {
    const products = productsWithoutCustomsData(read.cart.lines);
    if (products.length) throw new BadRequestError('DELIVERY_CUSTOMS_DATA_MISSING', { products });
  }

  if (delivery.method !== 'carrier') return { carrier: null, checked };

  const items = linesWithoutShippingData(read.cart);
  if (items.length) throw new ConflictError('ORDER_ITEMS_NOT_DELIVERABLE', { items });
  if (!read.cart.box) return { carrier: null, checked };

  const options = await carrierOptionsFor(
    {
      address: {
        country: delivery.country,
        postalCode: delivery.postalCode,
        city: delivery.city!,
        street: delivery.street!,
        house: delivery.house!,
        apartment: delivery.apartment,
      },
      box: read.cart.box,
      lines: read.cart.lines,
      value: read.cart.itemsTotal,
    },
    log,
  );
  const option = optionOf(options, {
    carrierName: delivery.carrierName ?? '',
    carrierService: delivery.carrierService ?? '',
    connection: delivery.carrierConnection ?? '',
  });
  if (!option) throw new ConflictError('DELIVERY_SERVICE_UNAVAILABLE');

  // what the buyer pays for it: free from the free-from sum only when it is the cheapest, the sum of
  // the items at the prices the tax rule leaves (quoteOrder)
  return {
    carrier: { price: option.price, cheapest: Math.min(...options.map((one) => one.price)) },
    checked,
  };
}

// write where the order goes before the confirmation, the database refuses to confirm an
// order without it; rls lets the owner write it only for an own unconfirmed order, any
// other case is reported by confirm_order
export async function writeDeliveryOfCart(
  db: Prisma.TransactionClient,
  actorId: UserId,
  orderId: number,
  sent: DeliveryWriteData | null,
): Promise<void> {
  if (sent) {
    const cart = await db.order.findFirst({
      where: { id: orderId, userId: actorId as any, confirmed: false },
      select: { id: true },
    });
    if (cart) {
      await db.orderDelivery.upsert({
        where: { orderId: cart.id },
        create: { orderId: cart.id, ...sent },
        update: sent,
      });
    }
  } else {
    // no delivery sent: the one the order has, written before, goes on if the shop still
    // offers it
    const written = await db.orderDelivery.findFirst({
      where: {
        orderId,
        order: { userId: actorId as any, confirmed: false },
      },
      select: { method: true, country: true },
    });
    if (written) assertDeliveryOfShop(written.method, written.country);
  }
}

// the price of the carrier and the checks of the delivery were made before this
// transaction, outside it (the provider is asked there): a cart or a delivery that changed
// meanwhile was confirmed with what the other one cost and allowed. The confirmation holds
// the order now, so what it confirmed is compared with what was checked; another one is
// not confirmed, the buyer confirms again and the checks see it
export async function assertCheckedStill(
  db: Prisma.TransactionClient,
  orderId: number,
  sent: DeliveryWriteData | null,
  checked: string | null,
): Promise<void> {
  if (checked === null) return;

  const now = checkedOf(
    await cartForDelivery(db, orderId),
    sent
      ? null
      : await db.orderDelivery.findUnique({
          where: { orderId },
          select: WRITTEN_DELIVERY_SELECT,
        }),
  );
  if (now !== checked) throw new ResourceBusyError({ reason: 'CART_CHANGED_AT_CONFIRM' });
}
