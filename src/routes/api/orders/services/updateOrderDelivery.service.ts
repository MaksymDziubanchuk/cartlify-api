import { Prisma } from '@prisma/client';
import { tx, isRetryableTxError } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { customsNeededFor, productsWithoutCustomsData } from '@helpers/customs.js';
import { isPhone } from '@helpers/profileText.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ResourceBusyError,
  isAppError,
} from '@utils/errors.js';
import {
  buildAddressData,
  isRecipientName,
  cardFor,
  mapOrderRowToResponse,
  orderContextOf,
  readOrderResponse,
} from './helpers/index.js';
import { sendOrderNoticeEmail } from './helpers/sendOrderNoticeEmail.helper.js';
import { forgetStaleParcel, giveUpParcel, warnOfParcelBeyondLookup } from './parcels.service.js';
import { deliveryProvider } from '@providers/delivery/index.js';
import type { OrderStatusMailLogger } from './helpers/sendOrderStatusEmail.helper.js';

import type { OrderDelivery, Role } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { sendsToAddress } from '@config/deliveryMethods.js';

import { carrierOptionsFor, cartForDelivery, optionOf } from './helpers/carrierQuotes.helper.js';

import type { OrderResponseDto, UpdateOrderDeliveryDto } from 'types/dto/orders.dto.js';
import type { UserId } from 'types/ids.js';

const PERSON_FIELDS = ['recipientFirstName', 'recipientLastName', 'recipientPhone'] as const;
const ADDRESS_FIELDS = ['country', 'postalCode', 'city', 'street', 'house', 'apartment'] as const;
const CARRIER_FIELDS = ['method', 'carrierName', 'carrierService', 'carrierConnection'] as const;
// the carrier alone, without the method: what a parcel already taken does not carry for the rest
const SERVICE_FIELDS: readonly string[] = ['carrierName', 'carrierService', 'carrierConnection'];

// the carrier the admin picks is one of the prices of the delivery provider for the order to the
// address (the new one, or the one it has); a provider that does not answer is 503
async function assertCarrierPriced(
  actorId: UserId,
  actorRole: Role,
  orderId: number,
  changes: UpdateOrderDeliveryDto['changes'],
  log: FastifyBaseLogger,
): Promise<void> {
  const read = await tx(async (db) => {
    await setUserContext(db, { userId: actorId, role: actorRole });
    const delivery = await db.orderDelivery.findUnique({
      where: { orderId },
      select: {
        method: true,
        country: true,
        postalCode: true,
        city: true,
        street: true,
        house: true,
        apartment: true,
      },
    });
    return delivery ? { delivery, cart: await cartForDelivery(db, orderId) } : null;
  });
  if (!read || read.delivery.method !== 'carrier' || !read.cart.box) return;

  const address = changes.address
    ? buildAddressData(changes.address)
    : {
        country: read.delivery.country!,
        postalCode: read.delivery.postalCode,
        city: read.delivery.city!,
        street: read.delivery.street!,
        house: read.delivery.house!,
        apartment: read.delivery.apartment,
      };
  const options = await carrierOptionsFor(
    { address, box: read.cart.box, lines: read.cart.lines, value: read.cart.itemsTotal },
    log,
    { fresh: true },
  );
  const picked = optionOf(options, {
    carrierName: changes.carrier!.name.trim(),
    carrierService: changes.carrier!.service.trim(),
    connection: changes.carrier!.connection.trim(),
  });
  if (!picked) throw new ConflictError('DELIVERY_SERVICE_UNAVAILABLE');
}

// the new values of the delivery, only the ones sent, each checked as the confirmation checks it
async function nextDeliveryOf(
  db: Prisma.TransactionClient,
  orderId: number,
  current: OrderDelivery,
  changes: UpdateOrderDeliveryDto['changes'],
): Promise<Record<string, string | null>> {
  // the person: a name has a letter and no digit, the phone is in the international form
  const next: Record<string, string | null> = {};
  if (changes.recipientFirstName !== undefined) {
    const name = changes.recipientFirstName.trim();
    if (!isRecipientName(name)) throw new BadRequestError('RECIPIENT_FIRST_NAME_INVALID');
    next.recipientFirstName = name;
  }
  if (changes.recipientLastName !== undefined) {
    const name = changes.recipientLastName.trim();
    if (!isRecipientName(name)) throw new BadRequestError('RECIPIENT_LAST_NAME_INVALID');
    next.recipientLastName = name;
  }
  if (changes.recipientPhone !== undefined) {
    if (!isPhone(changes.recipientPhone)) throw new BadRequestError('RECIPIENT_PHONE_INVALID');
    next.recipientPhone = changes.recipientPhone;
  }

  // the address: whole, for a delivery to an address only
  if (changes.address !== undefined) {
    if (!sendsToAddress(current.method)) throw new BadRequestError('DELIVERY_ADDRESS_NOT_ALLOWED');
    Object.assign(next, buildAddressData(changes.address));

    // another country: one with customs takes the order only with the customs data of its
    // products, as the confirmation of the buyer does
    if (next.country !== current.country && customsNeededFor(next.country ?? null)) {
      const products = productsWithoutCustomsData((await cartForDelivery(db, orderId)).lines);
      if (products.length) {
        throw new BadRequestError('DELIVERY_CUSTOMS_DATA_MISSING', { products });
      }
    }
  }

  // the carrier and the method of an order of a carrier, before its parcels are made; the
  // method it has already is no change
  const method = changes.method === current.method ? undefined : changes.method;
  if (changes.carrier !== undefined || method !== undefined) {
    if (current.method !== 'carrier') throw new BadRequestError('DELIVERY_CARRIER_NOT_ALLOWED');
  }
  if (method === 'manual') {
    Object.assign(next, {
      method: 'manual',
      carrierName: null,
      carrierService: null,
      carrierConnection: null,
    });
  } else if (changes.carrier !== undefined) {
    Object.assign(next, {
      carrierName: changes.carrier.name.trim(),
      carrierService: changes.carrier.service.trim(),
      carrierConnection: changes.carrier.connection.trim(),
    });
  }

  // an empty note removes it
  if (changes.note !== undefined) next.note = changes.note.trim() || null;

  return next;
}

// what the parcels of a carrier let change: PARCELS_EXIST while a parcel the change touches is there, and the number of
// the next parcel the order would ask for, with its carrier now, when a parcel made under it may carry
// the old data; a mark a change before left is looked for again
async function staleParcelOf(
  db: Prisma.TransactionClient,
  orderId: number,
  current: Prisma.OrderDeliveryGetPayload<object>,
  diff: { field: string }[],
): Promise<{ reference: string; carrierName: string } | null> {
  // the label of a parcel of the provider carries the person, the address and the carrier:
  // while the order has such a parcel that is not voided, only the note changes
  // (PARCELS_EXIST: the admin voids the parcels first). The carrier alone changes once no
  // parcel is only made: the parcels the carrier took keep their labels, and the units left
  // go in a parcel of the new one (the one picked is gone after it took a parcel). A parcel
  // a step back took away is no parcel of the order any more
  if (current.method === 'carrier' && diff.some((one) => one.field !== 'note')) {
    const serviceOnly = diff.every(
      (one) => one.field === 'note' || SERVICE_FIELDS.includes(one.field),
    );
    const parcels = await db.orderShipment.count({
      where: {
        orderId,
        returnId: null,
        state: serviceOnly ? 'created' : { notIn: ['void_pending', 'voided'] },
      },
    });
    if (parcels > 0) throw new ConflictError('PARCELS_EXIST', { orderId });
  }

  if (
    current.method === 'carrier' &&
    current.carrierName &&
    diff.some((one) => one.field !== 'note')
  ) {
    const made = await db.orderShipment.count({
      where: { orderId, providerParcelId: { not: null } },
    });
    const reference = `${orderId}-${made + 1}`;
    // a change before this one left the number with the carrier the parcel was asked of: a
    // second change keeps it (the parcel was made by that carrier, not the one picked now)
    return {
      reference,
      carrierName:
        current.staleParcelRef === reference && current.staleParcelCarrier
          ? current.staleParcelCarrier
          : current.carrierName,
    };
  }

  // a mark a change before this one left (the provider did not answer then) is looked for again
  // with this change, whatever the method now and with the carrier of the mark: an order made
  // manual has no try of its parcels that would look for it (fable-recheck4, 16)
  if (current.staleParcelRef && current.staleParcelCarrier) {
    return { reference: current.staleParcelRef, carrierName: current.staleParcelCarrier };
  }

  return null;
}

// an admin corrects where a paid order goes and to whom, until it is sent: the buyer writes to the
// shop that the apartment is wrong. The price stays, and the method (a buyer who wants another method
// cancels and orders again), but for an order of a carrier of the delivery provider before its
// parcels are made: another carrier of the prices of the provider now (the one the buyer picked is
// gone, or refuses the address; also once no parcel is only made, for the units left), or sent by
// hand outside the provider (manual). An address is sent whole and is checked the way the confirmation checks
// it; the person can be changed alone. Every change goes to the admin log with the old and the new
// value of each field and the buyer is mailed; a request that changes nothing writes no line and
// sends no mail
export async function updateOrderDelivery(
  { actorId, actorRole, orderId, changes, log: requestLog }: UpdateOrderDeliveryDto,
  log: OrderStatusMailLogger,
): Promise<OrderResponseDto> {
  // enforce admin/root only
  if (actorRole !== 'ADMIN' && actorRole !== 'ROOT') throw new ForbiddenError('FORBIDDEN_ROLE');

  // fastify drops a field the schema does not name: a body of only such a field says nothing
  if (Object.values(changes).every((value) => value === undefined)) {
    throw new BadRequestError('NO_FIELDS_TO_UPDATE');
  }

  // another carrier: one of the prices of the provider now, for the address and the order; the
  // provider is asked outside the transaction
  if (changes.carrier !== undefined) {
    await assertCarrierPriced(actorId, actorRole, orderId, changes, requestLog);
  }

  // the next parcel of the provider the order would ask for, and its carrier now: a parcel made under
  // that number whose answer got lost carries the old person, address or carrier (Fable, F26)
  let unkept: { reference: string; carrierName: string } | null = null;

  try {
    const changed = await tx(
      async (db) => {
        await setUserContext(db, { userId: actorId, role: actorRole });
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);
        // one after another with the parcels of the order, which are written under its lock
        await db.$queryRaw`select id from cartlify.orders where id = ${orderId}::int for update`;

        const order = await db.order.findUnique({
          where: { id: orderId },
          select: { status: true, delivery: true },
        });
        if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId });

        // until it is sent: the order is paid and has where it goes; an order of a carrier is
        // shipped with its first parcel, and the carrier of the units left may still change (the
        // parcels the carrier took keep theirs, PARCELS_EXIST for the rest)
        const editable =
          order.status === 'paid' ||
          (order.status === 'shipped' && order.delivery?.method === 'carrier');
        if (!editable || !order.delivery) {
          throw new ConflictError('ORDER_DELIVERY_NOT_EDITABLE', { status: order.status });
        }
        const current = order.delivery;

        const next = await nextDeliveryOf(db, orderId, current, changes);

        const diff = [...PERSON_FIELDS, ...ADDRESS_FIELDS, 'note' as const, ...CARRIER_FIELDS]
          .filter((field) => field in next && next[field] !== current[field])
          .map((field) => ({ field, old: current[field], new: next[field] }));
        if (diff.length === 0) return false;

        // the tax of the order, its invoice and its receipt hold the country of the confirmation:
        // another country is a new order (the buyer cancels and orders again)
        if (current.taxRule !== null && diff.some((one) => one.field === 'country')) {
          throw new ConflictError('ORDER_DELIVERY_COUNTRY_LOCKED', {
            orderId,
            country: current.country,
          });
        }

        unkept = await staleParcelOf(db, orderId, current, diff);

        // the number a parcel with the old data may lie under at the provider is kept with the
        // change: the next try to make the parcels voids what it finds there, never takes it
        // (the provider may be out of reach when it is looked for below)
        const stale = unkept as { reference: string; carrierName: string } | null;
        await db.orderDelivery.update({
          where: { orderId },
          data: {
            ...(next as Prisma.OrderDeliveryUpdateInput),
            ...(stale
              ? { staleParcelRef: stale.reference, staleParcelCarrier: stale.carrierName }
              : {}),
          },
        });

        await writeAdminAuditLog(db, {
          actorId,
          actorRole,
          entityType: 'order',
          entityId: orderId,
          action: 'ORDER_DELIVERY_CHANGE',
          event: 'order.delivery_change',
          changes: diff,
        });

        return true;
      },
      {
        maxRetries: 3,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        maxWait: 1500,
        timeout: 10_000,
      },
    );

    const result = await cardFor(
      { actorId, actorRole },
      await tx(async (db) => {
        await setUserContext(db, { userId: actorId, role: actorRole });
        const row = await readOrderResponse(db, orderId);
        if (!row) throw new InternalError({ reason: 'ORDER_NOT_FOUND_AFTER_DELIVERY_UPDATE' });

        return mapOrderRowToResponse(row, await orderContextOf(db, [row], 'admin'), 'admin');
      }),
    );

    // a parcel the provider made before its answer got lost carries what the order had before the
    // change: it is voided, so the next try makes a label of the order as it is now. The provider
    // out of reach leaves it to that try: the order keeps the number (staleParcelRef), and the
    // parcel found under it is voided there (written in the transaction above, which the narrowing
    // of the compiler does not see). A carrier that cannot void it: the order keeps the label among
    // the ones not kept (the next try never takes it); the number goes once the parcel is voided or
    // kept so, else it stays for the next try (a second change keeps its carrier). The provider is asked of
    // its last days only: an order older than that may have a parcel there it does not find, which
    // the log names for the dashboard of the carrier
    const looked = unkept as { reference: string; carrierName: string } | null;
    if (changed && looked) {
      try {
        const lost = await deliveryProvider.findParcel(looked.reference);
        const dealtWith = lost ? await giveUpParcel(lost, looked.carrierName, orderId, log) : false;
        if (!lost) await warnOfParcelBeyondLookup(orderId, looked.reference, log);
        if (!lost || dealtWith) {
          await forgetStaleParcel({ actorId, actorRole }, orderId, looked.reference);
        }
      } catch (err) {
        log.warn(
          { orderId, reference: looked.reference, err },
          'a parcel made before the change of the delivery was not looked for',
        );
      }
    }

    // the change is committed; the mail never undoes it, a failure is only logged
    if (changed) await sendOrderNoticeEmail(orderId, 'delivery_data_changed', log);

    return result;
  } catch (err) {
    if (isAppError(err)) throw err;

    if (isRetryableTxError(err)) throw new ResourceBusyError();

    throw new InternalError({ reason: 'ORDERS_UPDATE_DELIVERY_UNEXPECTED' }, err);
  }
}
