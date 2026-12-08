-- AlterTable
ALTER TABLE "money_log" ADD COLUMN     "fee" DECIMAL(10,2),
ADD COLUMN     "feeAt" TIMESTAMP(3),
ADD COLUMN     "feeCurrency" VARCHAR(3);
