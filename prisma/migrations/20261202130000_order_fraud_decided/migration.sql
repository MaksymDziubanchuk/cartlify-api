-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "fraudDecided" JSONB NOT NULL DEFAULT '[]';
