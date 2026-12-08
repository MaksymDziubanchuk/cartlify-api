-- AlterTable
ALTER TABLE "users" ADD COLUMN     "blockNote" VARCHAR(500),
ADD COLUMN     "blockReason" VARCHAR(30),
ADD COLUMN     "blockedAt" TIMESTAMP(3);
