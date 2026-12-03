import type { TechnicalSheetRecord } from '../types/domain'
import { parseDecimal } from '../utils/core'

export const defaultPreparationDurationSeconds = 86400
export const maxPreparationDurationSeconds = 2147483647

type DurationPart = 'hours' | 'minutes' | 'seconds'
export type ParsedPreparationDuration =
  | { ok: true; seconds: number | null }
  | { ok: false; error: string }

const durationToken = /^(\d+)\s*(horas?|hrs?|h|minutos?|mins?|min|segundos?|segs?|seg|s)/i

export function parsePreparationDurationInput(input: string): ParsedPreparationDuration {
  let remaining = input.trim()
  if (!remaining) return { ok: true, seconds: null }
  const seen = new Set<DurationPart>()
  let total = 0
  while (remaining) {
    const match = remaining.match(durationToken)
    if (!match) return { ok: false, error: 'Informe a duração com unidades, por exemplo 24h 30min ou 15s.' }
    const unit = match[2].toLowerCase()
    const part: DurationPart = unit.startsWith('h') ? 'hours' : unit.startsWith('m') ? 'minutes' : 'seconds'
    if (seen.has(part)) return { ok: false, error: 'Informe cada unidade apenas uma vez.' }
    seen.add(part)
    const value = Number(match[1])
    const factor = part === 'hours' ? 3600 : part === 'minutes' ? 60 : 1
    if (!Number.isSafeInteger(value) || value > Math.floor((maxPreparationDurationSeconds - total) / factor)) {
      return { ok: false, error: 'A duração informada excede o limite permitido.' }
    }
    total += value * factor
    remaining = remaining.slice(match[0].length).trimStart()
  }
  if (total === 0) return { ok: false, error: 'Informe uma duração maior que zero ou deixe o campo vazio.' }
  return { ok: true, seconds: total }
}

export function formatPreparationDuration(seconds: number): string {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return ''
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remainder = seconds % 60
  return [hours ? `${hours}h` : '', minutes ? `${minutes}min` : '', remainder ? `${remainder}s` : ''].filter(Boolean).join(' ')
}

export function legacyPreparationDurationSeconds(value: string): number | null {
  const parsed = parseDecimal(value)
  if (parsed === null || parsed <= 0) return null
  const seconds = Math.round(Math.max(1, parsed) * defaultPreparationDurationSeconds)
  return Number.isSafeInteger(seconds) && seconds <= maxPreparationDurationSeconds ? seconds : null
}

export function getDeclaredPreparationDurationSeconds(sheet: Pick<TechnicalSheetRecord, 'preparationDurationSeconds' | 'preparationLeadTimeDays'>): number | null {
  if (Number.isSafeInteger(sheet.preparationDurationSeconds) && (sheet.preparationDurationSeconds ?? 0) > 0) {
    return sheet.preparationDurationSeconds ?? null
  }
  return legacyPreparationDurationSeconds(sheet.preparationLeadTimeDays)
}

export function getEffectivePreparationDurationSeconds(sheet: Pick<TechnicalSheetRecord, 'preparationDurationSeconds' | 'preparationLeadTimeDays'>): number {
  return getDeclaredPreparationDurationSeconds(sheet) ?? defaultPreparationDurationSeconds
}

export function getPreparationDurationInput(sheet: Pick<TechnicalSheetRecord, 'preparationDurationSeconds' | 'preparationLeadTimeDays'>): string {
  const declared = getDeclaredPreparationDurationSeconds(sheet)
  return declared === null ? sheet.preparationLeadTimeDays : formatPreparationDuration(declared)
}

export function formatLegacyPreparationDays(seconds: number | null): string {
  if (seconds === null) return ''
  return String(Number((seconds / defaultPreparationDurationSeconds).toFixed(12)))
}

export function formatMinimumSuggestionQuantity(value: number): string {
  return value.toLocaleString('pt-BR', { useGrouping: false, maximumFractionDigits: 12 })
}

export function calculatePreparationLeadTimeDemand(peakQuantity: number, windowSpanDays: number, durationSeconds: number): number {
  return windowSpanDays > 0
    ? (peakQuantity / windowSpanDays) * (durationSeconds / defaultPreparationDurationSeconds)
    : 0
}

export function resolvePreparationDurationForSave(input: string, original?: TechnicalSheetRecord | null):
  | { ok: true; seconds: number | null; legacyDays: string }
  | { ok: false; error: string } {
  if (original && input === getPreparationDurationInput(original) && original.preparationDurationSeconds == null) {
    return { ok: true, seconds: null, legacyDays: original.preparationLeadTimeDays }
  }
  const parsed = parsePreparationDurationInput(input)
  if (!parsed.ok) return parsed
  return { ok: true, seconds: parsed.seconds, legacyDays: formatLegacyPreparationDays(parsed.seconds) }
}
