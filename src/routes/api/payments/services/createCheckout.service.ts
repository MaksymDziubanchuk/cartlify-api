import { sendsToAddress } from '@config/deliveryMethods.js';
import { tx } from '@db/client.js';
import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { assertRedisReady } from '@redis/client.js';
import {
  getOrderPaymentPageClosedAt,
  getOrderPaymentPageLink,
  markOrderPaymentPageClosed,
  setOrderPaymentPageLink,
} from '@routes/api/orders/services/helpers/orderTimeoutQueue.helper.js';

import { setUserContext } from '@db/dbContext.service.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  isAppError,
} from '@utils/errors.js';

import { itemNameOf } from '@routes/api/orders/services/helpers/itemName.helper.js';

import { getPaymentProvider, shopCurrency } from '@providers/payments/index.js';
import { PaymentPageChangedError } from '@providers/payments/types.js';

import type { Prisma } from '@prisma/client';
import type { UnavailableOrderItem } from '@routes/api/orders/services/helpers/confirmOrder.helper.js';
import type { PaymentPageOrder, PaymentProviderName } from '@providers/payments/types.js';
import type {
  CreateCheckoutSessionDto,
  CheckoutSessionResponseDto,
} from 'types/dto/payments.dto.js';

// what the payment page needs of the order
const CHECKOUT_ORDER_SELECT = {
  id: true,
  userId: true,
  status: true,
  confirmed: true,
  reservationExpiresAt: true,
  total: true,
  // where the order goes and what the delivery costs, the page and the payment carry it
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
  items: {
    orderBy: { id: 'asc' },
    select: {
      id: true,
      variantId: true,
      quantity: true,
      unitPrice: true,
      productName: true,
      product: { select: { name: true } },
      variant: { select: { deletedAt: true } },
    },
  },
} satisfies Prisma.OrderSelect;

type CheckoutOrder = Prisma.OrderGetPayload<{ select: typeof CHECKOUT_ORDER_SELECT }>;

// closes the page the order has open, so the order cannot be paid twice; one that took the money
// keeps the order as it is. The time of the close goes into the key of the next page of the order.
// No page linked (redis lost the link after the page was opened) leaves nothing to close: the next
// page is new all the same, and a payment of the one left open is given back as a second payment
async function closeLinkedPage(orderId: number, except?: PaymentProviderName) {
  const page = await getOrderPaymentPageLink(orderId);
  if (page && page.provider === except) return;

  if (page) {
    const closed = await getPaymentProvider(page.provider).closePaymentPage(page.pageId);

    if (closed.state === 'paid') throw new ConflictError('ORDER_ALREADY_PAID');
    if (closed.state === 'in_progress') throw new ConflictError('ORDER_PAYMENT_IN_PROGRESS');
    if (closed.state === 'open') {
      throw new ServiceUnavailableError('PAYMENT_PROVIDER_UNAVAILABLE', undefined, closed.cause);
    }
  } else if (except) {
    return;
  }

  await markOrderPaymentPageClosed(orderId);
}

// the page of the order at the provider: the same page again while its values stay the same; one
// opened with other values (the buyer changed their language, root changed a setting the page
// carries) is closed and a new one opened, instead of a refusal until the reservation runs out
async function openPage(
  order: Omit<PaymentPageOrder, 'pageClosedAt'>,
  provider: PaymentProviderName,
) {
  const paymentProvider = getPaymentProvider(provider);

  try {
    return await paymentProvider.openPaymentPage({
      ...order,
      pageClosedAt: await getOrderPaymentPageClosedAt(order.orderId),
    });
  } catch (err) {
    if (!(err instanceof PaymentPageChangedError)) throw err;

    await closeLinkedPage(order.orderId);
    return paymentProvider.openPaymentPage({
      ...order,
      pageClosedAt: await getOrderPaymentPageClosedAt(order.orderId),
    });
  }
}

// the order can be paid now at the provider the buyer picked; gives what it was checked for: the
// total and the end of the reservation
function payableOf(
  order: CheckoutOrder,
  paymentProvider: ReturnType<typeof getPaymentProvider>,
): { total: number; reservationExpiresAt: Date } {
  // require confirmed order
  if (!order.confirmed) {
    throw new ConflictError('ORDER_NOT_CONFIRMED');
  }

  // block already paid order
  if (order.status === 'paid') {
    throw new ConflictError('ORDER_ALREADY_PAID');
  }

  // allow checkout only from waiting status
  if (order.status !== 'waiting') {
    throw new ConflictError('ORDER_STATUS_NOT_WAITING');
  }

  // require active reservation deadline
  if (!order.reservationExpiresAt) {
    throw new ConflictError('ORDER_RESERVATION_MISSING');
  }

  // block expired reservation
  if (order.reservationExpiresAt.getTime() <= Date.now()) {
    throw new ConflictError('ORDER_RESERVATION_EXPIRED');
  }

  // require at least one order item
  if (!Array.isArray(order.items) || order.items.length === 0) {
    throw new BadRequestError('ORDER_ITEMS_REQUIRED');
  }

  // an item whose variant was taken out of sale after the confirmation (a removed product takes
  // its variants with it) is named the way the confirmation names it: the buyer cancels the
  // payment, changes the order and confirms it again. Its own reservation is in the stock
  // numbers, so only a removed variant is unavailable here
  const removed: UnavailableOrderItem[] = order.items
    .filter((item) => item.variant.deletedAt)
    .map((item) => ({
      itemId: item.id,
      variantId: item.variantId,
      reason: 'deleted',
      available: 0,
      requested: item.quantity,
    }));

  if (removed.length > 0) {
    throw new ConflictError('ORDER_ITEMS_UNAVAILABLE', { items: removed });
  }

  // validate order total
  const totalRaw = Number(order.total);

  if (!Number.isFinite(totalRaw) || totalRaw <= 0) {
    throw new BadRequestError('ORDER_TOTAL_INVALID');
  }

  // the provider refuses a smaller payment, the page tells the buyer the smallest total
  if (totalRaw < paymentProvider.minimumTotal) {
    throw new BadRequestError('ORDER_TOTAL_BELOW_MINIMUM', {
      minimum: paymentProvider.minimumTotal,
      currency: shopCurrency(),
    });
  }

  return { total: totalRaw, reservationExpiresAt: order.reservationExpiresAt };
}

// the order as the provider shows it on the payment page, in the language of the buyer
function pageOrderOf(
  order: CheckoutOrder,
  buyer: { email: string; deletedAt: Date | null; locale: string | null },
  payable: { total: number; reservationExpiresAt: Date },
  // the mark of the items, from the database (order_items_mark)
  itemsMark: string,
) {
  // the language of the buyer: the page opens in it, and its words are in it
  const locale = mailLocaleOf(buyer.locale);

  return {
    orderId: order.id,
    userId: order.userId,
    total: payable.total,
    reservationExpiresAt: payable.reservationExpiresAt,
    // the name each item was confirmed with (the name of its variant), the page shows what is
    // bought
    items: order.items.map((item) => ({
      name: itemNameOf(item, mailLocaleOf(buyer.locale)),
      unitPrice: Number(item.unitPrice),
      quantity: item.quantity,
    })),
    itemsMark,
    // the delivery is part of the total: its own line on the page
    deliveryPrice: order.delivery ? Number(order.delivery.price) : 0,
    shipping:
      order.delivery &&
      sendsToAddress(order.delivery.method) &&
      order.delivery.country &&
      order.delivery.city &&
      order.delivery.street &&
      order.delivery.house
        ? {
            name: `${order.delivery.recipientFirstName} ${order.delivery.recipientLastName}`,
            phone: order.delivery.recipientPhone,
            address: {
              line1: `${order.delivery.street} ${order.delivery.house}`,
              line2: order.delivery.apartment,
              city: order.delivery.city,
              postalCode: order.delivery.postalCode,
              country: order.delivery.country,
            },
          }
        : null,
    customerEmail: buyer.deletedAt ? null : buyer.email,
    locale,
    texts: {
      delivery: t('paymentPage.delivery', locale),
      description: t('paymentPage.description', locale, {
        shopName: shopSettings().shopName,
        orderId: order.id,
      }),
    },
  };
}

// the payment page of a confirmed order at the provider the buyer picked
export async function createCheckoutSession({
  actorId,
  actorRole,
  orderId,
  provider,
}: CreateCheckoutSessionDto): Promise<CheckoutSessionResponseDto> {
  // enforce user-only checkout create
  if (actorRole !== 'USER') throw new ForbiddenError('FORBIDDEN_ROLE');

  // refuse early so no payment page is opened while redis is down
  assertRedisReady();

  const paymentProvider = getPaymentProvider(provider);

  try {
    const orderSnapshot = await tx(async (db) => {
      // set rls session context
      await setUserContext(db, { userId: actorId, role: actorRole });

      // load order snapshot for checkout create
      const order = await db.order.findUnique({
        where: { id: Number(orderId) },
        select: CHECKOUT_ORDER_SELECT,
      });

      if (!order) {
        throw new NotFoundError('ORDER_NOT_FOUND', { orderId: Number(orderId) });
      }

      // the buyer reads their own account: the page fills in the email. A query reads at most two
      // relations side by side, so the account is read apart
      const buyer = await db.user.findUniqueOrThrow({
        where: { id: order.userId },
        select: { email: true, deletedAt: true, locale: true },
      });

      const payable = payableOf(order, paymentProvider);

      // the mark of the items the page is opened for: pay_order compares it with the items when
      // the payment comes, the same text the database makes there
      const [mark] = await db.$queryRaw<{ itemsMark: string }[]>`
        select cartlify.order_items_mark(${order.id}::int) as "itemsMark"
      `;

      return pageOrderOf(order, buyer, payable, mark!.itemsMark);
    });

    // the buyer picked another provider than the one whose page is open for the order
    await closeLinkedPage(orderSnapshot.orderId, provider);

    // the same order with the same reservation gets the same page, not a second payment
    const { pageId, checkoutSession } = await openPage(orderSnapshot, provider);

    // the link from the order to its page, for closing it at the reservation end or on a cancel;
    // the page is not closed when this fails: the retry gets the same page back and links it
    await setOrderPaymentPageLink(orderSnapshot.orderId, { provider, pageId });

    return { checkoutSession };
  } catch (err) {
    // preserve known app errors
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'PAYMENTS_CREATE_CHECKOUT_SESSION_UNEXPECTED' }, err);
  }
}
