-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "unkeptParcels" JSONB NOT NULL DEFAULT '[]';

