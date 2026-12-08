import { taxDocumentNumberOf } from '@helpers/taxDocumentNumber.js';
import { shopCountry } from '@config/shopCountries.js';
import { customsNeededFor, productsWithoutCustomsData } from '@helpers/customs.js';
import { failureOf } from '@helpers/failureOf.js';
import { roundMoney } from '@helpers/money.js';
import { holdReasonsOf } from '@helpers/orderHolds.js';
import { senderAddressOf } from '@helpers/parcelBox.js';
import { decimalToNumber } from '@helpers/safeNormalizer.js';
import { shopText } from '@helpers/texts.js';
import {
  deliveryProvider,
  type DeliveryBox,
  type DeliveryCustomsLine,
  type DeliveryParcel,
  type DeliveryParcelRequest,
  type DeliveryTaxNumber,
} from '@providers/delivery/index.js';
import { BadRequestError, ConflictError, NotFoundError } from '@utils/errors.js';

import { contentsOf } from './carrierQuotes.helper.js';
import { itemsLeftToSendOf, type BoxData, type ItemToSend } from './parcelItems.helper.js';

import type { CustomsInvoiceMode, Prisma } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

// what the parcels of an order are made of: the order, the checks before its parcels are made,
// and the request to the provider with its customs invoice

// the order as the parcels need it, read in the context of the admin
export async function parcelOrderOf(db: Prisma.TransactionClient, orderId: number) {
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      userId: true,
      status: true,
      holds: true,
      paidAt: true,
      user: { select: { email: true } },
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
          carrierName: true,
          carrierService: true,
          carrierConnection: true,
        },
      },
    },
  });
  if (!order) throw new NotFoundError('ORDER_NOT_FOUND', { orderId });

  const parcels = await db.orderShipment.findMany({
    where: { orderId, returnId: null, direction: 'to_buyer' },
    orderBy: { id: 'asc' },
    select: { id: true, state: true, providerParcelId: true },
  });
  const live = parcels.filter((one) => !['void_pending', 'voided'].includes(one.state));

  // the units no live parcel holds yet
  const items = await itemsLeftToSendOf(db, orderId);

  const lines = await db.orderItem.findMany({
    where: { orderId },
    select: {
      id: true,
      productId: true,
      productName: true,
      quantity: true,
      unitPrice: true,
      taxRule: true,
      taxCountry: true,
      taxAmount: true,
      product: { select: { name: true, hsCode: true, originCountry: true } },
      variant: { select: { sku: true, weightGrams: true } },
    },
  });

  // the invoice of the order the commercial invoice of a parcel names
  const invoice = await db.taxDocument.findFirst({
    where: { orderId, kind: 'invoice' },
    orderBy: { id: 'asc' },
    select: { series: true, number: true, createdAt: true },
  });

  // our number of a parcel the provider may hold with what the order had before a change of its
  // delivery (updateOrderDelivery.service.ts): read apart from the delivery, which is compared whole
  // when a parcel is kept
  const stale = await db.orderDelivery.findUnique({
    where: { orderId },
    select: { staleParcelRef: true, staleParcelCarrier: true },
  });
  // the labels the order keeps as not kept: never taken again
  const unkept = await db.order.findUnique({
    where: { id: orderId },
    select: { unkeptParcels: true },
  });

  return {
    order,
    invoice,
    staleParcelRef: stale?.staleParcelRef ?? null,
    staleParcelCarrier: stale?.staleParcelCarrier ?? null,
    unkeptParcelIds: ((unkept?.unkeptParcels ?? []) as { parcelId?: unknown }[]).map((one) =>
      String(one.parcelId),
    ),
    // every parcel of the provider the order ever had, for the number of the next one
    providerParcels: parcels.filter((one) => one.providerParcelId !== null).length,
    live,
    items,
    lineOf: new Map(lines.map((line) => [line.id, line])),
  };
}

type ParcelOrder = Awaited<ReturnType<typeof parcelOrderOf>>;

// an order the parcels can be made for: paid, of a carrier, nothing holds it, and units are left
// that no live parcel holds (the rest of an order the carrier took a parcel of already gets its
// parcels the same way: the order is shipped with its first parcel, follow_order_parcels in db/05)
export function assertParcelsCanBeMade(read: ParcelOrder): void {
  const { order } = read;
  if (order.delivery?.method !== 'carrier') throw new ConflictError('ORDER_NOT_BY_CARRIER');
  if (order.status !== 'paid' && order.status !== 'shipped') {
    throw new ConflictError('ORDER_STATUS_NOT_ALLOWED', { status: order.status });
  }
  const holds = holdReasonsOf(order.holds);
  if (holds.length) throw new ConflictError('ORDER_ON_HOLD', { orderId: order.id, holds });
  if (!read.items.length) throw new ConflictError('PARCELS_ALREADY_MADE');
}

// a country with customs takes a parcel only with the customs data of every product in it, the
// weight of a unit too, which the declaration names (DELIVERY_CUSTOMS_DATA_MISSING, the products named): the buyer was checked at the confirmation,
// but the countries without customs and the address of the order may have changed since
export function assertCustomsData(read: ParcelOrder): void {
  if (!customsNeededFor(read.order.delivery!.country)) return;
  const products = productsWithoutCustomsData(
    read.items.map((item) => {
      const line = read.lineOf.get(item.orderItemId)!;
      return {
        productId: line.productId,
        name: shopText(line.productName) ?? line.product.name,
        hsCode: line.product.hsCode,
        originCountry: line.product.originCountry,
        weightGrams: line.variant.weightGrams,
      };
    }),
    { weights: true },
  );
  if (products.length) throw new BadRequestError('DELIVERY_CUSTOMS_DATA_MISSING', { products });
}

// the boxes of a parcel hold no more of an item than the order still has to send
// (PARCEL_ITEMS_MISMATCH, as a layout that does not add up)
export function assertBoxesFit(boxes: readonly BoxData[], items: readonly ItemToSend[]): void {
  const packed = new Map<number, number>();
  for (const box of boxes) {
    for (const item of box.items) {
      packed.set(item.orderItemId, (packed.get(item.orderItemId) ?? 0) + item.quantity);
    }
  }
  const unitsOf = new Map(items.map((item) => [item.orderItemId, item.units]));
  const wrong = [...packed]
    .map(([orderItemId, units]) => ({
      orderItemId,
      units: unitsOf.get(orderItemId) ?? 0,
      packed: units,
    }))
    .filter((item) => item.packed > item.units);
  if (wrong.length) throw new BadRequestError('PARCEL_ITEMS_MISMATCH', { items: wrong });
}

const boxOfData = (box: BoxData): DeliveryBox => {
  if (
    box.weightGrams === null ||
    box.lengthMm === null ||
    box.widthMm === null ||
    box.heightMm === null
  ) {
    throw new BadRequestError('PARCEL_BOX_SIZES_REQUIRED');
  }
  return {
    weightGrams: box.weightGrams,
    lengthMm: box.lengthMm,
    widthMm: box.widthMm,
    heightMm: box.heightMm,
  };
};

// the tax number a parcel crossing customs goes with: of the country of the recipient, when the
// shop took the tax of that country on an item in it (the rule recipient at the confirmation), the
// number root wrote for the country. A country that has none now refuses the parcel
// (DELIVERY_TAX_NUMBER_MISSING): without it the buyer would pay the tax again at the border
function taxNumberOf(
  read: Pick<ParcelOrder, 'order'>,
  lines: readonly { line: { taxRule: string | null; taxCountry: string | null } }[],
): DeliveryTaxNumber | null {
  const country = read.order.delivery!.country!;
  if (!customsNeededFor(country)) return null;
  if (!lines.some(({ line }) => line.taxRule === 'recipient' && line.taxCountry === country)) {
    return null;
  }
  const record = shopCountry(country);
  if (!record?.taxNumber || !record.taxNumberKind) {
    throw new ConflictError('DELIVERY_TAX_NUMBER_MISSING', { country });
  }
  return { kind: record.taxNumberKind, number: record.taxNumber };
}

// the request of one parcel: the recipient, its boxes, what it holds and what that is worth, the
// lines of the declaration for a country with customs and the tax number it goes with
export function parcelRequestOf(
  read: Pick<ParcelOrder, 'order' | 'lineOf'>,
  boxes: readonly BoxData[],
  number: number,
): DeliveryParcelRequest {
  const d = read.order.delivery!;
  const sender = senderAddressOf();
  if (!sender) throw new ConflictError('DELIVERY_SENDER_REQUIRED');

  const units = new Map<number, number>();
  for (const box of boxes) {
    for (const item of box.items) {
      units.set(item.orderItemId, (units.get(item.orderItemId) ?? 0) + item.quantity);
    }
  }
  const lines = [...units].map(([orderItemId, quantity]) => ({
    line: read.lineOf.get(orderItemId)!,
    quantity,
  }));

  const gross =
    lines.reduce(
      (sum, { line, quantity }) =>
        sum + Math.round(decimalToNumber(line.unitPrice) * 100) * quantity,
      0,
    ) / 100;
  const customs: DeliveryCustomsLine[] | null = customsNeededFor(d.country)
    ? lines.map(({ line, quantity }) => ({
        description: shopText(line.productName) ?? line.product.name,
        quantity,
        unitValue: decimalToNumber(line.unitPrice),
        weightGrams: line.variant.weightGrams ?? 0,
        hsCode: line.product.hsCode ?? '',
        originCountry: line.product.originCountry ?? '',
        sku: line.variant.sku,
        // the tax of the line, for the units of this parcel
        tax: line.taxAmount
          ? roundMoney((decimalToNumber(line.taxAmount) * quantity) / line.quantity)
          : 0,
      }))
    : null;
  // the customs value: without the tax of the country of the recipient the shop took
  const declaredValue = roundMoney(
    gross - (customs ?? []).reduce((sum, line) => sum + line.tax, 0),
  );

  return {
    reference: `${read.order.id}-${number}`,
    option: {
      carrierName: d.carrierName!,
      carrierService: d.carrierService!,
      connection: d.carrierConnection!,
    },
    from: sender,
    to: {
      name: `${d.recipientFirstName} ${d.recipientLastName}`.trim(),
      street: d.street!,
      house: d.house!,
      apartment: d.apartment,
      city: d.city!,
      postalCode: d.postalCode,
      country: d.country!,
      phone: d.recipientPhone,
      email: read.order.user.email,
    },
    boxes: boxes.map(boxOfData),
    contents: contentsOf(
      lines.map(({ line, quantity }) => ({
        name: shopText(line.productName) ?? line.product.name,
        quantity,
      })),
    ),
    declaredValue,
    customs,
    taxNumber: taxNumberOf(read, lines),
  };
}

// the commercial invoice of a parcel with a tax number that is not of the import scheme: sent to
// the carrier with the parcel when it takes it electronically, else the admin prints it (GET
// .../customs-invoice); none for any other parcel. A carrier that refuses it electronically, or a
// provider that does not answer, leaves it to print: the parcel is kept all the same
export async function customsInvoiceOf(
  read: Pick<ParcelOrder, 'order' | 'invoice'>,
  request: DeliveryParcelRequest,
  parcel: DeliveryParcel,
  log: FastifyBaseLogger,
): Promise<CustomsInvoiceMode | null> {
  if (request.taxNumber?.kind !== 'other') return null;
  try {
    if (!(await deliveryProvider.takesDocuments(request.option.carrierName))) return 'print';
    await deliveryProvider.customsInvoice(
      { ...request, parcelId: parcel.parcelId, invoice: invoiceOf(read, request) },
      true,
      log,
    );
    return 'electronic';
  } catch (err) {
    log.warn(
      { ...failureOf(err), orderId: read.order.id, parcelId: parcel.parcelId },
      'the commercial invoice of a parcel was not sent with it: the admin prints it',
    );
    return 'print';
  }
}

// the invoice a commercial invoice names: the invoice of the order, else the number of the parcel
// on the day the order was paid for (a shop that makes invoices on request)
export const invoiceOf = (
  read: Pick<ParcelOrder, 'order' | 'invoice'>,
  request: Pick<DeliveryParcelRequest, 'reference'>,
): { number: string; date: Date } =>
  read.invoice?.series && read.invoice.number
    ? {
        number: taxDocumentNumberOf(read.invoice.series, read.invoice.number)!,
        date: read.invoice.createdAt,
      }
    : { number: request.reference, date: read.order.paidAt ?? new Date() };
