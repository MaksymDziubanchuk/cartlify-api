import { Prisma, type ParcelState } from '@prisma/client';

// The orders whose parcels of the delivery provider wait for an admin (decisions 13 to 22 of the
// delivery): the one place of each rule, a condition on an order t. The alerts count their cases with
// it (alertCases.helper.ts) and the desk of the orders lists them with it (the filter parcels of GET
// /api/orders), so the count of an alert is the total of its list:
// not_collected - a parcel made and not taken by the carrier (made before a time, the threshold);
// void_pending - a parcel that waits for its void (the carrier cannot be asked, or the provider did
//   not answer): the admin cancels it in the dashboard of the carrier and confirms;
// coming_back - a parcel going back to the shop or back at it, with units no statement holds: the
//   admin tells the refusal, or waits for it to be back;
// lost - a parcel the carrier lost, with units no statement holds: the admin opens a statement;
// ahead - parcels ahead of their order: a cancelled order a parcel of went to the buyer after the
//   cancel (the carrier took it after the cancel, or took it from its void: the moment it went, not
//   the last change of the row, which a problem the carrier tells later writes too), a paid order
//   the carrier took a parcel of (something holds it: the order follows its parcels once nothing
//   does, follow_order_parcels in db/05), a sent order with an open refusal a parcel of which was
//   delivered after all (the refusal may be none); a sent order whose live parcels are all over, one
//   delivered, and no refusal or parcel back or lost to tell: units no live parcel holds wait for
//   their parcel to make or their send by hand to record (the admin makes or records it), or none do
//   and it is a fault to look at (the database delivers it at the next change of its parcels or
//   statements); a paid or sent order whose live parcels
//   hold more units than it bought (a parcel that waited for its void and the carrier took after
//   all); a paid or sent order a parcel of which the carrier took while it waited for its void
//   (revivedAt: what it holds may be on the shelf again, a statement took it back: the admin settles
//   it with the carrier and the buyer, its parcels holding just what was bought or not);
// problem - a live parcel the carrier reported a problem of that is none of its states (held at the
//   customs, damaged, a wrong address: problemCode), until it moves on;
// none - a paid order of the carrier with no live parcel yet: a filter of the desk only, no alert,
//   and a condition of the list itself (getOrders.helper.ts), since the paid orders may be many.

export const PARCEL_CASES = [
  'not_collected',
  'void_pending',
  'coming_back',
  'lost',
  'ahead',
  'problem',
  'none',
] as const;

export type ParcelCase = (typeof PARCEL_CASES)[number];

// the cases the alerts count: their orders are few, read by their ids
export type ParcelAlertCase = Exclude<ParcelCase, 'none'>;

// the states of a parcel the carrier has or had
const TAKEN: ParcelState[] = ['sent', 'delivered', 'returning', 'returned', 'lost'];

const utcTime = (date: Date) => Prisma.sql`(${date.toISOString()}::timestamptz at time zone 'UTC')`;

// a parcel s to the buyer of the order t in one of the states
const parcelIn = (states: ParcelState[], more: Prisma.Sql = Prisma.empty) => Prisma.sql`exists (
    select 1 from cartlify.order_shipments as s
    where s."orderId" = t.id and s."returnId" is null
      and s.direction = 'to_buyer'::cartlify."ShipmentDirection"
      and s.state = any(${states}::cartlify."ParcelState"[]) ${more}
  )`;

// a unit in the boxes of the parcel s that no statement holds (item_units_stated, db/05: a row
// whose money was refused gives its units back, as does the money the buyer gave back of goods that
// never came)
const UNITS_UNSTATED = Prisma.sql`and exists (
    select 1
    from cartlify.shipment_boxes as b
    cross join lateral jsonb_array_elements(b.items) as e
    where b."shipmentId" = s.id
      and (e.value ->> 'quantity')::int
        > cartlify.item_units_stated((e.value ->> 'orderItemId')::int)
  )`;

// a unit of an item in more live parcels than the order bought: a parcel that waited for its void
// and that the carrier took after all, while another parcel holds its units
const UNITS_TWICE = Prisma.sql`exists (
    select 1
    from cartlify.order_items as oi
    where oi."orderId" = t.id
      and oi.quantity < (
        select coalesce(sum((e.value ->> 'quantity')::int), 0)
        from cartlify.order_shipments as s
        join cartlify.shipment_boxes as b on b."shipmentId" = s.id
        cross join lateral jsonb_array_elements(b.items) as e
        where s."orderId" = t.id and s."returnId" is null
          and s.direction = 'to_buyer'::cartlify."ShipmentDirection"
          and s.state <> all (array['void_pending', 'voided']::cartlify."ParcelState"[])
          and (e.value ->> 'orderItemId')::int = oi.id
      )
  )`;

// the condition of a case on the order t; madeBefore narrows not_collected to the parcels made
// before the time
export function parcelCaseSql(kind: ParcelAlertCase, madeBefore?: Date): Prisma.Sql {
  switch (kind) {
    case 'not_collected':
      return parcelIn(
        ['created'],
        madeBefore ? Prisma.sql`and s."createdAt" < ${utcTime(madeBefore)}` : Prisma.empty,
      );
    case 'void_pending':
      // a parcel waiting for its void, or a label not kept that only the dashboard of its carrier
      // has (add_unkept_parcel)
      return Prisma.sql`(${parcelIn(['void_pending'])} or exists (
        select 1 from jsonb_array_elements(t."unkeptParcels") as uk
        where not (uk.value ? 'confirmedAt')
      ))`;
    case 'coming_back':
      return parcelIn(['returning', 'returned'], UNITS_UNSTATED);
    case 'lost':
      return parcelIn(['lost'], UNITS_UNSTATED);
    case 'problem':
      return parcelIn(['created', 'sent', 'returning'], Prisma.sql`and s."problemAt" is not null`);
    case 'ahead':
      return Prisma.sql`(
        (t.status = 'cancelled'::cartlify."OrderStatus"
          and ${parcelIn(
            ['sent', 'delivered'],
            Prisma.sql`and (s."shippedAt" > t."cancelledAt" or s."revivedAt" is not null)`,
          )})
        or (t.status = 'paid'::cartlify."OrderStatus" and ${parcelIn(TAKEN)})
        or (t.status in ('paid'::cartlify."OrderStatus", 'shipped'::cartlify."OrderStatus")
          and ${parcelIn(TAKEN, Prisma.sql`and s."revivedAt" is not null`)})
        or ${parcelIn(['voided'], Prisma.sql`and s."revivedAt" is not null`)}
        or (t.status = 'shipped'::cartlify."OrderStatus"
          and ${parcelIn(['delivered'])}
          and not ${parcelIn(['sent', 'returning', 'returned'])}
          and exists (
            select 1 from cartlify.returns as r
            where r."orderId" = t.id and r.reason = 'refused'::cartlify."ReturnReason"
              and r."closedAt" is null
          ))
        or (t.status = 'shipped'::cartlify."OrderStatus"
          and ${parcelIn(['delivered'])}
          and not ${parcelIn(['created', 'sent', 'returning'])}
          and not exists (
            select 1 from cartlify.returns as r
            where r."orderId" = t.id and r.reason = 'refused'::cartlify."ReturnReason"
              and r."closedAt" is null
          )
          and not ${parcelCaseSql('coming_back')}
          and not ${parcelCaseSql('lost')})
        or (t.status in ('paid'::cartlify."OrderStatus", 'shipped'::cartlify."OrderStatus")
          and ${UNITS_TWICE})
      )`;
  }
}

// the states of a live parcel: made, or the carrier has or had it
export const LIVE_PARCEL_STATES: ParcelState[] = ['created', ...TAKEN];

// the ids of the orders of a case, for the filter of the list (the database narrows them first)
export async function ordersOfParcelCase(
  db: Prisma.TransactionClient,
  kind: ParcelAlertCase,
  madeBefore?: Date,
): Promise<number[]> {
  const rows = await db.$queryRaw<{ id: number }[]>(
    Prisma.sql`select t.id from cartlify.orders as t where ${parcelCaseSql(kind, madeBefore)}`,
  );
  return rows.map((row) => row.id);
}
