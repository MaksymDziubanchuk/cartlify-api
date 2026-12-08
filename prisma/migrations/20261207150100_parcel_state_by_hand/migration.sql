-- AlterTable
ALTER TABLE "order_shipments" ADD COLUMN     "stateByHand" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stateByHandAt" TIMESTAMP(3);
