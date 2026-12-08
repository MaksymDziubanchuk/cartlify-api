-- AlterTable
ALTER TABLE "admin_alert_settings" ADD COLUMN     "mail" VARCHAR(10) NOT NULL DEFAULT 'none',
ADD COLUMN     "mailedCount" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "alertDigestAt" TIMESTAMP(3),
ADD COLUMN     "alertDigestHours" INTEGER;
