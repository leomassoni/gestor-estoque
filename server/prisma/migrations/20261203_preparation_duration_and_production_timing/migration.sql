ALTER TABLE "AppTechnicalSheetRecord"
ADD COLUMN "preparationDurationSeconds" INTEGER;

ALTER TABLE "AppProductionOperationRecord"
ADD COLUMN "startedAtServer" TIMESTAMP(3),
ADD COLUMN "finishedAtServer" TIMESTAMP(3),
ADD COLUMN "plannedDurationSeconds" INTEGER,
ADD COLUMN "plannedDurationSource" TEXT,
ADD COLUMN "outputRecordId" INTEGER;

-- Keep the original text. Numeric legacy values are converted independently
-- after a per-company backup and review; NULL continues to read through the
-- existing one-day fallback until then.
