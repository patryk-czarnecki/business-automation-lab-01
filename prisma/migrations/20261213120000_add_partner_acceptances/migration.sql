CREATE TABLE "partner_acceptances" (
    "operationKey" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "externalReference" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "partner_acceptances_pkey" PRIMARY KEY ("operationKey")
);
