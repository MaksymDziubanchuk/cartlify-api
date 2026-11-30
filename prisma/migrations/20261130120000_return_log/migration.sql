-- CreateTable
CREATE TABLE "return_log" (
    "id" SERIAL NOT NULL,
    "returnId" INTEGER NOT NULL,
    "actorId" INTEGER,
    "actorRole" "Role",
    "event" VARCHAR(60) NOT NULL,
    "meta" JSONB NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "return_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "return_log_returnId_id_idx" ON "return_log"("returnId", "id");

-- CreateIndex
CREATE INDEX "return_log_actorId_createdAt_idx" ON "return_log"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "return_log_event_createdAt_idx" ON "return_log"("event", "createdAt");

-- CreateIndex
CREATE INDEX "return_log_createdAt_id_idx" ON "return_log"("createdAt", "id");

-- AddForeignKey
ALTER TABLE "return_log" ADD CONSTRAINT "return_log_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_log" ADD CONSTRAINT "return_log_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

