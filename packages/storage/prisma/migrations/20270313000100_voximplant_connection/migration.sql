CREATE TABLE "voximplant_connections" (
    "tenantId" TEXT NOT NULL,
    "apiHost" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "tokenCiphertext" TEXT NOT NULL,
    "revision" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "voximplant_connections_pkey" PRIMARY KEY ("tenantId"),
    CONSTRAINT "voximplant_connections_tenantId_fkey"
        FOREIGN KEY ("tenantId") REFERENCES "tenants" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
