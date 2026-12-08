-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "pickupReadyAt" TIMESTAMP(3),
ADD COLUMN     "pickupRemindedAt" TIMESTAMP(3);
