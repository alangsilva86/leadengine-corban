BEGIN;

ALTER TABLE "credit_simulations"
  ADD COLUMN "fatorcard" JSONB,
  ADD COLUMN "marginAvailability" TEXT NOT NULL DEFAULT 'AVAILABLE',
  ALTER COLUMN "totalInterestCents" DROP NOT NULL,
  DROP CONSTRAINT "credit_simulations_totalInterestCents_check";

ALTER TABLE "credit_simulations"
  ADD CONSTRAINT "credit_simulations_calculation_check" CHECK (
    ("fatorcard" IS NULL
      AND "marginAvailability" = 'AVAILABLE'
      AND "totalInterestCents" IS NOT NULL
      AND "totalInterestCents" = "totalPaidCents" - "releasedCents")
    OR
    ("fatorcard" IS NOT NULL
      AND jsonb_typeof("fatorcard") = 'object'
      AND "product" = 'BENEFIT_WITHDRAWAL'
      AND "marginAvailability" IN ('AVAILABLE', 'BLOCKED')
      AND "totalInterestCents" IS NULL)
  );

COMMIT;
