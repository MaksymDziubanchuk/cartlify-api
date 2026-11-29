-- The journals of the audit (item 7, the second part): the login log becomes the account log, the
-- enums of the admin log are shared with the new system log, the access log is new, and the counts
-- the app read from the journals move to the rows they are about.

-- The chat of the support closes with an outcome, a note and a link, and the system closes it
-- by itself when the customer gives no answer. A statement of the shop names goods that never
-- reached the buyer.

-- the enums of the admin log, shared with the system log
ALTER TYPE "AdminAuditEntityType" RENAME TO "AuditEntityType";
ALTER TYPE "AuditEntityType" ADD VALUE 'shop_settings' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'legal_document' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'tax_country' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'tax_group' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'tax_document' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'payment' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'task' BEFORE 'other';
ALTER TYPE "AuditEntityType" ADD VALUE 'chat' BEFORE 'other';

ALTER TYPE "AdminAuditAction" RENAME TO "AuditAction";
ALTER TYPE "AuditAction" ADD VALUE 'SHOP_SETTINGS_CHANGE' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'LEGAL_DOCUMENT_PUBLISH' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'TAX_CHANGE' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'PAYMENT_CHANGE' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'RECEIPT_CHANGE' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'NEWSLETTER_SUBSCRIBER_CHANGE' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'TASK_RUN' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'INCOMING_REJECTED' BEFORE 'OTHER';
ALTER TYPE "AuditAction" ADD VALUE 'CHAT_CLOSE' BEFORE 'OTHER';

-- CreateEnum
CREATE TYPE "SystemOutcome" AS ENUM ('done', 'failed', 'rejected');

-- CreateEnum
CREATE TYPE "AccessKind" AS ENUM ('card', 'list');

-- the login log becomes the account log: the same lines, and the line that counts the failed
-- logins of an hour on unknown emails (no account, no email, no role)
ALTER TABLE "login_logs" RENAME TO "account_log";
ALTER TABLE "account_log" RENAME CONSTRAINT "login_logs_pkey" TO "account_log_pkey";
ALTER TABLE "account_log" RENAME CONSTRAINT "login_logs_userId_fkey" TO "account_log_userId_fkey";
ALTER SEQUENCE "login_logs_id_seq" RENAME TO "account_log_id_seq";
ALTER INDEX "login_logs_userId_createdAt_idx" RENAME TO "account_log_userId_createdAt_idx";
ALTER INDEX "login_logs_email_createdAt_idx" RENAME TO "account_log_email_createdAt_idx";
ALTER INDEX "login_logs_event_createdAt_idx" RENAME TO "account_log_event_createdAt_idx";
ALTER TABLE "account_log" ALTER COLUMN "userId" DROP NOT NULL,
ALTER COLUMN "email" DROP NOT NULL,
ALTER COLUMN "role" DROP NOT NULL,
ADD COLUMN     "count" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "meta" JSONB;

-- the last login with a recovery code and its session, which the admin log kept before
ALTER TABLE "user_two_factor" ADD COLUMN     "recoveryLoginAt" TIMESTAMP(3),
ADD COLUMN     "recoveryLoginSessionId" UUID;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "avatarRemovals" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lastLoginAt" TIMESTAMP(3),
ADD COLUMN     "reviewRemovals" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "stepBackAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "system_log" (
    "id" SERIAL NOT NULL,
    "source" VARCHAR(60) NOT NULL,
    "entityType" "AuditEntityType" NOT NULL,
    "entityId" INTEGER,
    "action" "AuditAction" NOT NULL,
    "event" VARCHAR(60) NOT NULL,
    "meta" JSONB,
    "outcome" "SystemOutcome" NOT NULL DEFAULT 'done',
    "errorCode" VARCHAR(100),
    "count" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "person_access_log" (
    "id" SERIAL NOT NULL,
    "actorId" INTEGER NOT NULL,
    "actorRole" "Role" NOT NULL,
    "kind" "AccessKind" NOT NULL,
    "day" DATE NOT NULL,
    "personId" INTEGER,
    "items" JSONB NOT NULL DEFAULT '[]',
    "place" VARCHAR(60),
    "filter" JSONB,
    "search" TEXT,
    "filterKey" VARCHAR(64),
    "personIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "person_access_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "system_log_entityType_entityId_idx" ON "system_log"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "system_log_source_createdAt_idx" ON "system_log"("source", "createdAt");

-- CreateIndex
CREATE INDEX "system_log_event_createdAt_idx" ON "system_log"("event", "createdAt");

-- CreateIndex
CREATE INDEX "system_log_outcome_createdAt_idx" ON "system_log"("outcome", "createdAt");

-- CreateIndex
CREATE INDEX "person_access_log_personId_day_idx" ON "person_access_log"("personId", "day");

-- CreateIndex
CREATE INDEX "person_access_log_personIds_idx" ON "person_access_log" USING GIN ("personIds");

-- CreateIndex
CREATE INDEX "person_access_log_actorId_day_idx" ON "person_access_log"("actorId", "day");

-- CreateIndex
CREATE INDEX "person_access_log_day_idx" ON "person_access_log"("day");

-- CreateIndex
CREATE UNIQUE INDEX "person_access_log_actorId_personId_day_key" ON "person_access_log"("actorId", "personId", "day");

-- CreateIndex
CREATE UNIQUE INDEX "person_access_log_actorId_place_filterKey_day_key" ON "person_access_log"("actorId", "place", "filterKey", "day");

-- AddForeignKey
ALTER TABLE "person_access_log" ADD CONSTRAINT "person_access_log_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "person_access_log" ADD CONSTRAINT "person_access_log_personId_fkey" FOREIGN KEY ("personId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- a statement of the shop for goods that never reached the buyer
ALTER TYPE "ReturnReason" ADD VALUE 'not_delivered' BEFORE 'other';

-- CreateEnum
CREATE TYPE "ChatCloseOutcome" AS ENUM ('resolved', 'handed_over', 'no_reply', 'spam');

-- AlterEnum
ALTER TYPE "ChatMessageSenderType" ADD VALUE 'system';

-- AlterTable
ALTER TABLE "chat_threads" ADD COLUMN     "adminJoinedAt" TIMESTAMP(3),
ADD COLUMN     "autoCloseWarnedAt" TIMESTAMP(3),
ADD COLUMN     "closeNote" TEXT,
ADD COLUMN     "closeOrderId" INTEGER,
ADD COLUMN     "closeOutcome" "ChatCloseOutcome",
ADD COLUMN     "closeReturnId" INTEGER,
ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedById" INTEGER;

-- CreateIndex
CREATE INDEX "chat_threads_type_status_closedAt_idx" ON "chat_threads"("type", "status", "closedAt");

-- CreateIndex
CREATE INDEX "chat_threads_closeOrderId_idx" ON "chat_threads"("closeOrderId");

-- CreateIndex
CREATE INDEX "chat_threads_closeReturnId_idx" ON "chat_threads"("closeReturnId");

-- AddForeignKey
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_closeOrderId_fkey" FOREIGN KEY ("closeOrderId") REFERENCES "orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_closeReturnId_fkey" FOREIGN KEY ("closeReturnId") REFERENCES "returns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
