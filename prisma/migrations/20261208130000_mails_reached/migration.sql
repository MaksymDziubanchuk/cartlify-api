-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "mailsReached" JSONB NOT NULL DEFAULT '{}';

-- AlterTable
ALTER TABLE "returns" ADD COLUMN     "mailsReached" JSONB NOT NULL DEFAULT '{}';
