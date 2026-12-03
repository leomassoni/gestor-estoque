import { formatPreparationDuration } from './preparationDuration'

export type ProductionOperationTimingRecord = {
  key: string
  companyId: number
  centerId: number
  sheetId: number
  status: string
  startedAtServer: string | null
  finishedAtServer: string | null
  plannedDurationSeconds: number | null
  plannedDurationSource: string | null
  outputRecordId: number | null
}

type AppliedProductionRecord = { id: number; technicalSheetId: number | null; stockCenterId: number; countedAt: string }
export type ProductionTiming = {
  start: string
  finish: string
  startIso: string
  finishIso: string
  planned: string
  actual: string
  variance: string
  average: string
  actualSeconds: number
  plannedSeconds: number | null
  varianceSeconds: number | null
  averageSeconds: number
  sampleCount: number
}

export function buildProductionTimingByOutputId(
  operations: ProductionOperationTimingRecord[],
  appliedRecords: AppliedProductionRecord[],
  startDate: string,
  endDate: string,
): Map<number, ProductionTiming> {
  const appliedById = new Map(appliedRecords.map((record) => [record.id, record]))
  const valid = operations.flatMap((operation) => {
    if (operation.status !== 'FINISHED' || operation.outputRecordId === null ||
      !operation.startedAtServer || !operation.finishedAtServer) return []
    const record = appliedById.get(operation.outputRecordId)
    if (!record || record.technicalSheetId !== operation.sheetId || record.stockCenterId !== operation.centerId ||
      (startDate && record.countedAt < startDate) || (endDate && record.countedAt > endDate)) return []
    const actualSeconds = Math.round((Date.parse(operation.finishedAtServer) - Date.parse(operation.startedAtServer)) / 1000)
    if (!Number.isSafeInteger(actualSeconds) || actualSeconds < 0) return []
    return [{ operation, actualSeconds }]
  })
  const groups = new Map<string, { sum: number; count: number }>()
  valid.forEach(({ operation, actualSeconds }) => {
    const key = `${operation.sheetId}:${operation.centerId}`
    const current = groups.get(key) ?? { sum: 0, count: 0 }
    current.sum += actualSeconds
    current.count += 1
    groups.set(key, current)
  })
  return new Map(valid.map(({ operation, actualSeconds }) => {
    const planned = operation.plannedDurationSeconds
    const group = groups.get(`${operation.sheetId}:${operation.centerId}`)!
    const averageSeconds = Math.round(group.sum / group.count)
    return [operation.outputRecordId!, {
      start: new Date(operation.startedAtServer!).toLocaleString('pt-BR'),
      finish: new Date(operation.finishedAtServer!).toLocaleString('pt-BR'),
      startIso: operation.startedAtServer!,
      finishIso: operation.finishedAtServer!,
      planned: planned ? `${formatPreparationDuration(planned)}${operation.plannedDurationSource === 'DEFAULT' ? ' (padrão)' : ''}` : '-',
      actual: formatPreparationDuration(actualSeconds) || '0s',
      variance: planned === null ? '-' : `${actualSeconds - planned >= 0 ? '+' : '-'}${formatPreparationDuration(Math.abs(actualSeconds - planned)) || '0s'}`,
      average: `${formatPreparationDuration(averageSeconds) || '0s'} (n=${group.count})`,
      actualSeconds,
      plannedSeconds: planned,
      varianceSeconds: planned === null ? null : actualSeconds - planned,
      averageSeconds,
      sampleCount: group.count,
    }]
  }))
}
