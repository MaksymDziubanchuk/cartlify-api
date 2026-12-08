import type { CustomsInvoiceMode, Role } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { failureOf } from '@helpers/failureOf.js';
import {
  DELIVERY_PARCEL_REFUSED,
  DELIVERY_PROVIDER_UNAVAILABLE,
  deliveryProvider,
  type DeliveryParcel,
} from '@providers/delivery/index.js';
import { takeRedisLock } from '@redis/lock.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ResourceBusyError,
  ServiceUnavailableError,
  isAppError,
} from '@utils/errors.js';

import { readAdminOrder } from './helpers/adminOrder.helper.js';
import { carrierOptionsFor, cartForDelivery } from './helpers/carrierQuotes.helper.js';
import {
  assertLaidOut,
  boxDataOf,
  oneBoxOf,
  type BoxData,
  type BoxItem,
  type ItemToSend,
} from './helpers/parcelItems.helper.js';
import { recordShipmentCost } from './helpers/shipment.helper.js';

import type {
  OrderCarriersDto,
  ParcelsBodyDto,
  ParcelsBulkResultDto,
  ParcelsDraftDto,
  ParcelsResultDto,
} from 'types/dto/orders.dto.js';
import type { UserId } from 'types/ids.js';
import {
  parcelOrderOf,
  assertParcelsCanBeMade,
  assertCustomsData,
  assertBoxesFit,
  parcelRequestOf,
  customsInvoiceOf,
  invoiceOf,
} from './helpers/parcelRequest.helper.js';

// The parcels of an order of a carrier of the delivery provider, made by an admin when the goods are
// packed (decisions 4, 22, 37 of the delivery): one parcel with one box of every unit unless the
// admin lays them out otherwise, all at once; the provider makes each with its label, the app writes
// it with its boxes and what the provider priced it at as the cost of the send. The provider is
// asked outside the transactions of the database, under a lock of the order, so two admins never
// make the parcels twice; before a parcel is asked for, the provider is asked whether it made it
// already for the number of the parcel (an answer lost on the way never makes two)

// the lock lives two minutes from each parcel asked for: a parcel takes the provider seconds
const LOCK_MS = 2 * 60 * 1000;
const lockKey = (orderId: number) => `lock:orders:parcels:${orderId}`;

type Actor = { actorId: UserId; actorRole: Role };

// the columns of a parcel take a text of the provider only when it fits them (no space, not longer
// than the column): a link or a number that does not is left out, the parcel is kept all the same
const fitting = (value: string | null | undefined, max: number): string | null =>
  value && value.length <= max && !/\s/.test(value) ? value : null;

// what the app puts in the parcels when the admin says nothing: one parcel, one box of every unit
// left, the weight and the sizes from the variants
const draftOf = (items: readonly ItemToSend[]): BoxData[][] => [[oneBoxOf(items)]];

// GET /api/orders/:orderId/parcels/draft
export async function parcelsDraft(args: Actor & { orderId: number }): Promise<ParcelsDraftDto> {
  assertStaff(args.actorRole);
  const read = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    return parcelOrderOf(db, args.orderId);
  });
  assertParcelsCanBeMade(read);

  const d = read.order.delivery!;
  return {
    carrier: { name: d.carrierName!, service: d.carrierService!, connection: d.carrierConnection! },
    parcels: draftOf(read.items).map((boxes) => ({ boxes })),
  };
}

// GET /api/orders/:orderId/carriers: the carriers of the delivery provider for the order to its
// address now, the cheapest first, each with what it would cost the shop: the list an admin picks
// another carrier from (PATCH .../delivery takes one of them). Asked of the provider now, not from
// the five minutes kept for the buyers
export async function orderCarriers(
  args: Actor & { orderId: number },
  log: FastifyBaseLogger,
): Promise<OrderCarriersDto> {
  assertStaff(args.actorRole);
  const read = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    const delivery = await db.orderDelivery.findUnique({
      where: { orderId: args.orderId },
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
    if (!delivery) {
      const order = await db.order.findUnique({
        where: { id: args.orderId },
        select: { id: true },
      });
      if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId: args.orderId });
      throw new ConflictError('ORDER_NOT_BY_CARRIER');
    }
    return { delivery, cart: await cartForDelivery(db, args.orderId) };
  });
  if (read.delivery.method !== 'carrier') throw new ConflictError('ORDER_NOT_BY_CARRIER');
  // an item without its weight or sizes: no box to price
  if (!read.cart.box) return { carriers: [] };

  const options = await carrierOptionsFor(
    {
      address: {
        country: read.delivery.country!,
        postalCode: read.delivery.postalCode,
        city: read.delivery.city!,
        street: read.delivery.street!,
        house: read.delivery.house!,
        apartment: read.delivery.apartment,
      },
      box: read.cart.box,
      lines: read.cart.lines,
      value: read.cart.itemsTotal,
    },
    log,
    { fresh: true },
  );
  return {
    carriers: options.map((one) => ({
      carrier: { name: one.carrierName, service: one.carrierService, connection: one.connection },
      label: one.label,
      days: one.days,
      price: one.price,
    })),
  };
}

// writes a parcel the provider made, with its boxes and its cost, in the name of the admin. The
// order may have changed while the provider made the parcel (a statement took units back or
// cancelled it, something holds it, its address or carrier was changed): it is read again under
// its lock, and a parcel that no longer suits it is not kept (the caller gives it up)
async function writeParcel(
  actor: Actor,
  orderId: number,
  parcel: DeliveryParcel & { customsInvoice: CustomsInvoiceMode | null },
  boxes: readonly BoxData[],
  carrierLabel: string,
  bulk: boolean,
  delivery: string,
  log: FastifyBaseLogger,
): Promise<number> {
  return tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    await db.$queryRaw`select id from cartlify.orders where id = ${orderId}::int for update`;
    const now = await parcelOrderOf(db, orderId);
    assertParcelsCanBeMade(now);
    if (JSON.stringify(now.order.delivery) !== delivery) {
      throw new ResourceBusyError({ reason: 'ORDER_DELIVERY_CHANGED_AT_PARCEL' });
    }
    assertBoxesFit(boxes, now.items);

    const labelUrl = fitting(parcel.labelUrl, 500);
    const trackingNumber = fitting(parcel.trackingNumber, 100);
    const trackingUrl = trackingNumber ? fitting(parcel.trackingUrl, 500) : null;
    if (
      labelUrl !== (parcel.labelUrl ?? null) ||
      trackingNumber !== (parcel.trackingNumber ?? null) ||
      trackingUrl !== (parcel.trackingUrl ?? null)
    ) {
      log.warn(
        { orderId, parcelId: parcel.parcelId },
        'a link or a number of a parcel of the provider does not fit and was left out',
      );
    }
    const created = await db.orderShipment.create({
      data: {
        orderId,
        carrier: carrierLabel,
        trackingNumber,
        trackingUrl,
        providerParcelId: parcel.parcelId,
        labelUrl,
        state: 'created',
        shippedAt: null,
        customsInvoice: parcel.customsInvoice,
      },
      select: { id: true },
    });
    await db.shipmentBox.createMany({
      data: boxes.map((box, i) => ({
        shipmentId: created.id,
        number: i + 1,
        ...box,
        items: box.items,
        trackingNumber: fitting(parcel.boxes[i]?.trackingNumber, 100),
        labelUrl: fitting(parcel.boxes[i]?.labelUrl, 500),
      })),
    });
    if (parcel.cost === null) {
      log.warn(
        { orderId, shipmentId: created.id },
        'the delivery provider told no cost of the parcel',
      );
    } else if (parcel.cost > 0) await recordShipmentCost(db, created.id, parcel.cost);
    await writeAdminAuditLog(db, {
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      entityType: 'order',
      entityId: orderId,
      action: 'ORDER_SHIPMENT_CHANGE',
      event: bulk ? 'order.parcel_create_bulk' : 'order.parcel_create',
      changes: [
        {
          field: 'parcel',
          old: null,
          new: {
            id: created.id,
            providerParcelId: parcel.parcelId,
            boxes: boxes.length,
            cost: parcel.cost,
            customsInvoice: parcel.customsInvoice,
          },
        },
      ],
    });
    return created.id;
  });
}

// POST /api/orders/:orderId/parcels: the parcels as the body lays them out, or the draft
export async function createParcels(
  args: Actor & { orderId: number; body: ParcelsBodyDto | undefined; bulk?: boolean },
  log: FastifyBaseLogger,
): Promise<ParcelsResultDto> {
  assertStaff(args.actorRole);
  const lock = await takeRedisLock(lockKey(args.orderId), LOCK_MS);
  if (!lock) throw new ConflictError('PARCELS_BEING_MADE');

  try {
    const read = await tx(async (db) => {
      await setUserContext(db, { userId: args.actorId, role: args.actorRole });
      return parcelOrderOf(db, args.orderId);
    });
    assertParcelsCanBeMade(read);
    assertCustomsData(read);
    if (!deliveryProvider.isConfigured())
      throw new ConflictError('DELIVERY_PROVIDER_NOT_CONFIGURED');

    const laidOut: BoxData[][] = args.body?.parcels
      ? args.body.parcels.map((parcel) => parcel.boxes.map(boxDataOf))
      : draftOf(read.items);
    assertLaidOut(laidOut.flat(), read.items);
    // every request before the first is sent: a parcel that cannot be asked for (a box without its
    // sizes) is refused before any label is made
    const requests = laidOut.map((boxes, i) =>
      parcelRequestOf(read, boxes, read.providerParcels + i + 1),
    );
    const delivery = JSON.stringify(read.order.delivery);

    const made: number[] = [];
    let failed: ParcelsResultDto['failed'] = null;

    for (const [i, boxes] of laidOut.entries()) {
      const request = requests[i]!;
      try {
        // two minutes more for this parcel; the lock ran out: another request may make them now
        if (!(await lock.extend(LOCK_MS))) throw new ConflictError('PARCELS_BEING_MADE');
        // made before, its answer lost on the way: taken as it is when it is the parcel asked
        // for now (as many boxes, of the same weight); one laid out another way carries another
        // label, and so does one made before the delivery of the order changed (its number is
        // kept on the order with the carrier it was asked of: the same boxes, another address): it
        // is given up with that carrier and the parcel is made anew. A label the order keeps among
        // the ones not kept (its carrier could not void it) is never taken
        const stale = request.reference === read.staleParcelRef;
        let parcel = await deliveryProvider.findParcel(request.reference);
        // the parcel under the number of a change is dealt with: none there (an order older than the
        // look may still have one, the log names it), one the order keeps as not kept, or one voided
        let dealtWith = parcel === null;
        if (!parcel && stale) await warnOfParcelBeyondLookup(args.orderId, request.reference, log);
        if (parcel && read.unkeptParcelIds.includes(parcel.parcelId)) {
          parcel = null;
          dealtWith = true;
        } else if (parcel && (stale || !sameParcel(parcel, boxes))) {
          dealtWith = await giveUpParcel(
            parcel,
            (stale ? read.staleParcelCarrier : null) ?? request.option.carrierName,
            args.orderId,
            log,
          );
          parcel = null;
        }
        if (stale && dealtWith) await forgetStaleParcel(args, args.orderId, request.reference);
        // the old parcel under this number is neither voided nor kept among the labels not kept: a
        // new one under the same number would never match the mark again, so none is made now and
        // the mark waits for the next try (as when the provider does not answer)
        if (stale && !dealtWith) throw new ServiceUnavailableError(DELIVERY_PROVIDER_UNAVAILABLE);
        parcel ??= await deliveryProvider.createParcel(request, log);
        const customsInvoice = await customsInvoiceOf(read, request, parcel, log);
        try {
          made.push(
            await writeParcel(
              args,
              args.orderId,
              { ...parcel, customsInvoice },
              boxes,
              request.option.carrierName,
              args.bulk === true,
              delivery,
              log,
            ),
          );
        } catch (err) {
          await giveUpParcel(parcel, request.option.carrierName, args.orderId, log);
          throw err;
        }
      } catch (err) {
        // nothing made yet: the refusal is the answer
        if (!made.length) throw err;
        failed = {
          parcel: i + 1,
          errorCode: isAppError(err) ? err.errorCode : 'INTERNAL_ERROR',
          message:
            isAppError(err) && err.errorCode === DELIVERY_PARCEL_REFUSED
              ? String((err.details as { message?: unknown } | undefined)?.message ?? '')
              : null,
        };
        // the reason of a carrier may repeat the recipient: the log names the failure only
        log.warn(
          { ...failureOf(err), orderId: args.orderId },
          'a parcel of the order was not made',
        );
        break;
      }
    }

    const order = await readAdminOrder(args, args.orderId);
    return { order, made, failed };
  } finally {
    await lock.release();
  }
}

// a parcel the provider has under the number of this one is the same parcel when it has as many
// boxes and, where the provider tells the weight, the same weight (to ten grams: the provider
// keeps kilograms)
const sameParcel = (found: DeliveryParcel, boxes: readonly BoxData[]): boolean =>
  found.boxes.length === boxes.length &&
  (found.weightGrams === null ||
    Math.abs(found.weightGrams - boxes.reduce((sum, box) => sum + (box.weightGrams ?? 0), 0)) <=
      10);

// the order forgets the number of a parcel made with its old delivery once the provider was asked
// about it (the parcel found there was given up, or there was none)
export async function forgetStaleParcel(
  actor: Actor,
  orderId: number,
  reference: string,
): Promise<void> {
  await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    await db.orderDelivery.updateMany({
      where: { orderId, staleParcelRef: reference },
      data: { staleParcelRef: null, staleParcelCarrier: null },
    });
  });
}

// whether the order was paid longer ago than the provider looks back for a parcel of our number: a
// parcel made then is not found by findParcel, so a parcel made before a change of the delivery may
// lie at the provider unseen: the log names it for the dashboard of the carrier
export async function warnOfParcelBeyondLookup(
  orderId: number,
  reference: string,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  const [row] = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ older: boolean }[]>`
      select coalesce(o."paidAt", o."createdAt")
        < (now() at time zone 'UTC') - make_interval(days => ${deliveryProvider.findParcelDays}::int) as older
      from cartlify.orders as o where o.id = ${orderId}::int
    `;
  });
  if (row?.older !== true) return;
  log.warn(
    { orderId, reference },
    'a parcel made before the change of the delivery may be older than the provider is asked about: check the dashboard of the carrier',
  );
}

// a parcel the provider made that the shop could not keep (the order changed meanwhile): voided at
// the provider when its carrier can be asked, else the log names it for the admin to cancel in the
// dashboard of the carrier and the order keeps it among its labels not kept. Whether it is dealt with:
// voided, or kept on the order (false: neither, the number of a change stays for the next try)
export async function giveUpParcel(
  parcel: DeliveryParcel,
  carrierName: string,
  orderId: number,
  log: Pick<FastifyBaseLogger, 'warn' | 'error'>,
): Promise<boolean> {
  try {
    if (
      (await deliveryProvider.voidParcel({ parcelId: parcel.parcelId, carrierName })) === 'voided'
    ) {
      log.warn(
        { orderId, parcelId: parcel.parcelId },
        'a parcel not kept was voided at the provider',
      );
      return true;
    }
  } catch {
    // the error below names it
  }
  log.error(
    { orderId, parcelId: parcel.parcelId },
    'a parcel made at the provider was not kept: cancel it in the dashboard of the carrier',
  );
  // the order keeps it: the alert parcels_void_pending holds the order until an admin confirms it is
  // cancelled in the dashboard of the carrier (POST .../unkept-parcels/:parcelId/confirmation)
  try {
    await tx(async (db) => {
      await setAdminContext(db);
      await db.$queryRaw`
        select cartlify.add_unkept_parcel(${orderId}::int, ${parcel.parcelId}::text, ${carrierName}::text) as kept
      `;
    });
  } catch (err) {
    log.error(
      { ...failureOf(err), orderId, parcelId: parcel.parcelId },
      'a label not kept was not written on its order',
    );
    return false;
  }
  // kept on the order: the next try never takes it
  return true;
}

// GET /api/orders/:orderId/shipments/:shipmentId/customs-invoice: the commercial invoice of a parcel
// that carries the tax number of the shop on it, drawn again by the provider from the parcel as it
// was made (its boxes and what they hold); the carrier is not sent it again
export async function parcelCustomsInvoice(
  args: Actor & { orderId: number; shipmentId: number },
  log: FastifyBaseLogger,
): Promise<{ pdf: Buffer; fileName: string }> {
  assertStaff(args.actorRole);
  const read = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    const shipment = await db.orderShipment.findFirst({
      where: { id: args.shipmentId, orderId: args.orderId, providerParcelId: { not: null } },
      select: { id: true, providerParcelId: true, customsInvoice: true, state: true },
    });
    if (!shipment) {
      throw new NotFoundError('ORDER_SHIPMENT_NOT_FOUND', {
        orderId: args.orderId,
        shipmentId: args.shipmentId,
      });
    }
    const order = await parcelOrderOf(db, args.orderId);
    const boxes = await db.shipmentBox.findMany({
      where: { shipmentId: shipment.id },
      orderBy: { number: 'asc' },
      select: { weightGrams: true, lengthMm: true, widthMm: true, heightMm: true, items: true },
    });
    // its number among the parcels of the provider of the order, as it was made with
    const number = await db.orderShipment.count({
      where: { orderId: args.orderId, providerParcelId: { not: null }, id: { lte: shipment.id } },
    });
    return { shipment, order, boxes, number };
  });

  const { shipment } = read;
  if (!shipment.customsInvoice) throw new ConflictError('CUSTOMS_INVOICE_NONE');
  if (shipment.state === 'void_pending' || shipment.state === 'voided') {
    throw new ConflictError('PARCEL_STATE_INVALID', { state: shipment.state });
  }
  if (!deliveryProvider.isConfigured()) throw new ConflictError('DELIVERY_PROVIDER_NOT_CONFIGURED');

  const request = parcelRequestOf(
    read.order,
    read.boxes.map((box) => ({ ...box, items: box.items as BoxItem[] })),
    read.number,
  );
  // the country of the recipient no longer has the number the parcel was made with
  if (!request.taxNumber) {
    throw new ConflictError('DELIVERY_TAX_NUMBER_MISSING', {
      country: read.order.order.delivery!.country,
    });
  }
  const pdf = await deliveryProvider.customsInvoice(
    {
      ...request,
      parcelId: shipment.providerParcelId!,
      invoice: invoiceOf(read.order, request),
    },
    false,
    log,
  );
  return { pdf, fileName: `customs-invoice-${request.reference}.pdf` };
}

// the routes of the parcels are of the staff
export const assertStaff = (role: Role) => {
  if (role !== 'ADMIN' && role !== 'ROOT') throw new ForbiddenError('FORBIDDEN_ROLE');
};

// POST /api/orders/parcels: the parcels of many orders, each by its draft, each on its own: a
// refusal of one does not stop the others
export async function createParcelsOf(
  args: Actor & { orderIds: number[] },
  log: FastifyBaseLogger,
): Promise<ParcelsBulkResultDto> {
  assertStaff(args.actorRole);
  const results: ParcelsBulkResultDto['results'] = [];
  for (const orderId of args.orderIds) {
    try {
      const made = await createParcels({ ...args, orderId, body: undefined, bulk: true }, log);
      results.push({
        orderId,
        ok: made.failed === null,
        made: made.made,
        ...(made.failed ? { errorCode: made.failed.errorCode, message: made.failed.message } : {}),
      });
    } catch (err) {
      if (
        !isAppError(err) ||
        (err.statusCode >= 500 && err.errorCode !== 'DELIVERY_PROVIDER_UNAVAILABLE')
      ) {
        throw err;
      }
      results.push({
        orderId,
        ok: false,
        made: [],
        errorCode: err.errorCode,
        message:
          err.errorCode === DELIVERY_PARCEL_REFUSED
            ? String((err.details as { message?: unknown } | undefined)?.message ?? '')
            : null,
      });
    }
  }
  return { results };
}
