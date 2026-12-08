-- AlterEnum
ALTER TYPE "UserTokenType" ADD VALUE 'EMAIL_CHANGE';
ALTER TYPE "UserTokenType" ADD VALUE 'EMAIL_CHANGE_UNDO';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "pendingEmail" VARCHAR(254),
ADD COLUMN     "previousEmail" VARCHAR(254);
