-- CreateTable
CREATE TABLE "stock_marks" (
    "kind" TEXT NOT NULL,
    "id" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_marks_pkey" PRIMARY KEY ("kind","id")
);

