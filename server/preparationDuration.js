const defaultPreparationDurationSeconds = 86400
const maxPreparationDurationSeconds = 2147483647

function getLegacyPreparationDurationSeconds(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  let normalized = trimmed.replace(/\s/g, '')
  if (normalized.includes(',') && normalized.includes('.')) normalized = normalized.replace(/\./g, '').replace(',', '.')
  else if (normalized.includes(',')) normalized = normalized.replace(',', '.')
  else if (/^-?[1-9]\d{0,2}(\.\d{3})+$/.test(normalized)) normalized = normalized.replace(/\./g, '')
  const days = Number(normalized)
  if (!Number.isFinite(days) || days <= 0) return null
  const seconds = Math.round(Math.max(1, days) * defaultPreparationDurationSeconds)
  return Number.isSafeInteger(seconds) && seconds <= maxPreparationDurationSeconds ? seconds : null
}

function getEffectivePreparationDurationSeconds(sheet) {
  return Number.isInteger(sheet.preparationDurationSeconds) && sheet.preparationDurationSeconds > 0
    ? sheet.preparationDurationSeconds
    : getLegacyPreparationDurationSeconds(sheet.preparationLeadTimeDays) ?? defaultPreparationDurationSeconds
}

module.exports = { defaultPreparationDurationSeconds, maxPreparationDurationSeconds, getLegacyPreparationDurationSeconds, getEffectivePreparationDurationSeconds }
