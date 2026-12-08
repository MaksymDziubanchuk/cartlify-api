-- A send of an order is no longer taken back by a step of the status of the order: the status
-- follows the parcels (follow_order_parcels), and a send recorded by mistake is corrected by a step
-- of its parcel. The mark of a send taken back and the one of what the shop owes the carrier for it
-- go; the policy of the inserts of the parcels names both and is made again by db/03.
DROP POLICY IF EXISTS order_shipments_insert ON order_shipments;

-- AlterTable
ALTER TABLE "order_shipments" DROP COLUMN "expense",
DROP COLUMN "rolledBackAt";
