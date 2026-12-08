-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "statusMails" JSONB NOT NULL DEFAULT '[]';
