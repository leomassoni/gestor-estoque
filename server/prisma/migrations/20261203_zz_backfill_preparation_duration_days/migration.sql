-- Preserve preparationLeadTimeDays verbatim. Only positive whole days with an
-- unambiguous interpretation are converted. Empty, zero and free text stay NULL.
UPDATE "AppTechnicalSheetRecord"
SET "preparationDurationSeconds" = trim("preparationLeadTimeDays")::integer * 86400
WHERE "kind" IN ('PREPARO', 'PRODUTO_INTERNO')
  AND "preparationDurationSeconds" IS NULL
  AND trim("preparationLeadTimeDays") ~ '^[1-9][0-9]{0,4}$'
  AND trim("preparationLeadTimeDays")::integer <= 24855;
