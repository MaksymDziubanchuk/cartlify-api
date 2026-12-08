-- AlterTable
ALTER TABLE "admin_alert_settings" ADD COLUMN     "mailedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "shop_countries" ADD COLUMN     "salesStoppedAt" TIMESTAMP(3),
ADD COLUMN     "salesStoppedFrom" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "bouncedMails" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "returns" ADD COLUMN     "bouncedMails" JSONB NOT NULL DEFAULT '[]';
