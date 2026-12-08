-- AlterTable
ALTER TABLE "users" ADD COLUMN     "blockedEmailHash" VARCHAR(64);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "paidMailFailedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "order_deliveries" ADD COLUMN     "staleParcelRef" VARCHAR(40);

-- AlterTable
ALTER TABLE "legal_documents" ADD COLUMN     "retentionBlockedEmailsDays" INTEGER;
