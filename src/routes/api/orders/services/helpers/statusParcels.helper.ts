import { BadRequestError } from '@utils/errors.js';

import { assertLaidOut, oneBoxOf, type BoxData, type ItemToSend } from './parcelItems.helper.js';
import {
  buildShipmentData,
  recordShipmentCost,
  shipmentLogOf,
  type ShipmentData,
} from './shipment.helper.js';

import type { Prisma } from '@prisma/client';

// the parcels of a send by hand (recordSend.service.ts): how they are laid out, and what is written
// of them

type Db = Prisma.TransactionClient;

type Change = { field: string; old: unknown; new: unknown };

// a parcel the admin gives, its boxes when they are given
type GivenParcel = {
  data: ShipmentData;
  boxes: BoxData[] | null;
};

// the boxes of a parcel, numbered from 1 in the order given; the database checks the items
// (shipment_boxes_before_insert)
async function writeBoxes(db: Db, shipmentId: number, boxes: readonly BoxData[]): Promise<void> {
  await db.shipmentBox.createMany({
    data: boxes.map((box, i) => ({
      shipmentId,
      number: i + 1,
      weightGrams: box.weightGrams,
      lengthMm: box.lengthMm,
      widthMm: box.widthMm,
      heightMm: box.heightMm,
      items: box.items,
    })),
  });
}

// the parcels the admin gives, each with its boxes; the one parcel given without boxes (or
// none given) holds one box of every unit
export const parcelsToSend = (sends: readonly GivenParcel[] | null, items: readonly ItemToSend[]) =>
  (sends ?? [{ data: buildShipmentData(undefined), boxes: null }]).map((one, _i, all) => ({
    ...one,
    boxes: one.boxes ?? (all.length === 1 ? [oneBoxOf(items)] : null),
  }));

// the boxes of the parcels given hold every unit that travels
export function assertParcelsLaidOut(
  parcels: readonly GivenParcel[],
  items: readonly ItemToSend[],
): void {
  if (parcels.some((one) => one.boxes === null)) {
    throw new BadRequestError('PARCEL_ITEMS_MISMATCH');
  }
  assertLaidOut(
    parcels.flatMap((one) => one.boxes!),
    items,
  );
}

// sent by hand: each parcel is recorded with its boxes, with nothing known of it when nothing is
// said (the order follows its parcels to shipped, follow_order_parcels in db/05), and what the shop
// pays the carrier is a line of the money journal once it is known
export async function recordSentParcels(
  db: Db,
  orderId: number,
  parcels: readonly GivenParcel[],
): Promise<Change[]> {
  const changes: Change[] = [];
  // the moment of the send is the database's, in milliseconds as the column keeps it: the moments
  // of the order and of the parcels it is compared with are its own (a delivery of now never comes
  // before its send by a clock of the app ahead)
  const [{ now }] = await db.$queryRaw<{ now: Date }[]>`
    select date_trunc('milliseconds', now() at time zone 'UTC') as now
  `;
  for (const parcel of parcels) {
    const { cost, ...details } = parcel.data;
    const created = await db.orderShipment.create({
      data: { orderId, ...details, shippedAt: now },
      select: { id: true, carrier: true, trackingNumber: true, trackingUrl: true },
    });
    await writeBoxes(db, created.id, parcel.boxes!);
    if (cost !== null) await recordShipmentCost(db, created.id, cost);
    changes.push({
      field: 'shipment',
      old: null,
      new: shipmentLogOf({ ...created, cost }),
    });
  }

  return changes;
}
