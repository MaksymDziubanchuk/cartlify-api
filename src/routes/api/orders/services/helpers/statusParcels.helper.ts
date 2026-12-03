import { BadRequestError, ConflictError } from '@utils/errors.js';

import {
  assertLaidOut,
  liveParcelsHoldAll,
  oneBoxOf,
  type BoxData,
  type BoxItem,
  type ItemToSend,
} from './parcelItems.helper.js';
import {
  buildShipmentData,
  recordShipmentCost,
  shipmentCostsOf,
  shipmentLogOf,
  type ShipmentData,
} from './shipment.helper.js';

import type { Prisma } from '@prisma/client';
import type { OrderStatus } from 'types/dto/orders.dto.js';

// the parcels of an order in a step of its status (updateOrderStatus.service.ts): what the step may
// do with them, and what it writes of them

type Db = Prisma.TransactionClient;

export const STEP_PARCEL_SELECT = {
  id: true,
  carrier: true,
  trackingNumber: true,
  trackingUrl: true,
  state: true,
} satisfies Prisma.OrderShipmentSelect;

// a parcel of the order on its way, or one of the provider made and not taken yet
type StepParcel = Prisma.OrderShipmentGetPayload<{ select: typeof STEP_PARCEL_SELECT }>;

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

// a step back to paid: the admin says whether the cost of the parcels on their way stays owed, and
// only when there are some (a pickup has none). A parcel of a carrier that moved further on keeps
// the order sent
export function assertStepBack(
  shipments: readonly StepParcel[],
  step: {
    pickup: boolean;
    carrierOrder: boolean;
    onTheirWay: readonly StepParcel[];
    keepShippingCost: boolean | undefined;
  },
): void {
  const { pickup, carrierOrder, onTheirWay, keepShippingCost } = step;

  if (!pickup && onTheirWay.length && keepShippingCost === undefined) {
    throw new BadRequestError('KEEP_SHIPPING_COST_REQUIRED');
  }
  if ((pickup || !onTheirWay.length) && keepShippingCost !== undefined) {
    throw new BadRequestError('KEEP_SHIPPING_COST_NOT_ALLOWED');
  }
  const further = shipments.find(
    (one) => carrierOrder && one.state !== 'created' && one.state !== 'sent',
  );
  if (further) {
    throw new ConflictError('PARCEL_STATE_INVALID', {
      shipmentId: further.id,
      state: further.state,
    });
  }
}

// the live parcels of an order of a carrier must hold every unit that travels, to be sent by hand
// (liveParcelsHoldAll: a unit a statement brought back after the carrier took it still counts)
export async function assertParcelsHoldAll(
  db: Db,
  orderId: number,
  shipments: readonly StepParcel[],
): Promise<void> {
  if (!shipments.length) throw new ConflictError('PARCELS_REQUIRED');
  const boxes = await db.shipmentBox.findMany({
    where: { shipmentId: { in: shipments.map((one) => one.id) } },
    select: { items: true },
  });
  if (
    !(await liveParcelsHoldAll(
      db,
      orderId,
      boxes.map((box) => box.items as BoxItem[]),
    ))
  ) {
    throw new ConflictError('PARCELS_REQUIRED');
  }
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

// shipped by hand: each parcel is recorded with its boxes, with nothing known of it when
// nothing is said, and what the shop pays the carrier is a line of the money journal once
// it is known
export async function recordSentParcels(
  db: Db,
  orderId: number,
  parcels: readonly GivenParcel[],
): Promise<Change[]> {
  const changes: Change[] = [];
  for (const parcel of parcels) {
    const { cost, ...details } = parcel.data;
    const created = await db.orderShipment.create({
      data: { orderId, ...details },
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

// the parcels of the delivery provider follow a step of their order made by hand; deliveredAt is
// the moment the admin gave with the step to delivered
export async function moveCarrierParcels(
  db: Db,
  shipments: readonly StepParcel[],
  from: OrderStatus,
  to: OrderStatus,
  deliveredAt?: Date,
): Promise<Change[]> {
  const changes: Change[] = [];

  // an order of a carrier sent by hand: the parcels still only made count as taken by the
  // carrier now, the events that come later change nothing of them; a parcel an event moved
  // meanwhile keeps its state and its time
  if (to === 'shipped' && from === 'paid') {
    const made = shipments.filter((one) => one.state === 'created');
    await db.orderShipment.updateMany({
      where: { id: { in: made.map((one) => one.id) }, state: 'created' },
      data: { state: 'sent', shippedAt: new Date() },
    });
    changes.push({ field: 'parcelsSent', old: null, new: made.map((one) => one.id) });
  }

  // delivered by hand: the parcels of the provider on their way are delivered too, at the moment
  // the admin gave (none: the database takes the now of the transaction, the moment of the order
  // too), and back; the database keeps the moment while a parcel stands delivered (db/05)
  if (to === 'delivered' || from === 'delivered') {
    await db.orderShipment.updateMany({
      where: {
        id: { in: shipments.map((one) => one.id) },
        state: to === 'delivered' ? 'sent' : 'delivered',
      },
      data:
        to === 'delivered'
          ? { state: 'delivered', deliveredAt: deliveredAt ?? null }
          : { state: 'sent' },
    });
  }

  // an order of a carrier taken back: its parcels are only made again, the events of the
  // carrier move them from there
  if (to === 'paid') {
    const sent = shipments.filter((one) => one.state === 'sent');
    await db.orderShipment.updateMany({
      where: { id: { in: sent.map((one) => one.id) }, state: 'sent' },
      data: { state: 'created', shippedAt: null },
    });
    changes.push({ field: 'parcelsSent', old: sent.map((one) => one.id), new: null });
  }

  return changes;
}

// taken back: every parcel on its way stays as history, marked rolled back. Its cost stays
// owed (the carrier was used), or the send was a mistake and cost nothing: the journal
// corrects the cost it had to 0 with a line of its own, and the admin log keeps the cost it
// had
export async function takeBackParcels(
  db: Db,
  onTheirWay: readonly StepParcel[],
  keepShippingCost: boolean | undefined,
): Promise<Change[]> {
  const changes: Change[] = [];
  const oldCosts = await shipmentCostsOf(
    db,
    onTheirWay.map((one) => one.id),
  );
  for (const parcel of onTheirWay) {
    const oldCost = oldCosts.get(parcel.id) ?? null;
    await db.orderShipment.update({
      where: { id: parcel.id },
      data: { rolledBackAt: new Date(), expense: keepShippingCost === true },
    });
    if (keepShippingCost !== true) await recordShipmentCost(db, parcel.id, 0);
    changes.push(
      { field: 'shipment', old: shipmentLogOf({ ...parcel, cost: oldCost }), new: null },
      ...(keepShippingCost === true ? [] : [{ field: 'shippingCost', old: oldCost, new: 0 }]),
    );
  }
  changes.push({ field: 'shippingCostKept', old: null, new: keepShippingCost === true });

  return changes;
}
