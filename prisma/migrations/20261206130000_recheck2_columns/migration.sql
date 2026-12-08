-- AlterTable
ALTER TABLE "order_deliveries" ADD COLUMN     "staleParcelCarrier" VARCHAR(100);

-- AlterTable
ALTER TABLE "order_shipments" ADD COLUMN     "problemEventAt" TIMESTAMP(3);
