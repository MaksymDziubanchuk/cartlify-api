-- AlterTable
ALTER TABLE "order_shipments" ADD COLUMN     "problemAt" TIMESTAMP(3),
ADD COLUMN     "problemCode" VARCHAR(40);
