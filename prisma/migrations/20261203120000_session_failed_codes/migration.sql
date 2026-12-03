-- AlterTable
ALTER TABLE "user_tokens" ADD COLUMN     "codesPausedUntil" TIMESTAMP(3),
ADD COLUMN     "failedCodes" INTEGER NOT NULL DEFAULT 0;
