import type { StockReportRow, StockReportTab } from '../types/domain'
import { formatCurrencyLabel, formatDateForDisplay, formatDecimal, parseDecimal } from '../utils/core'
import { formatPreparationDuration } from './preparationDuration'

export function buildGlobalStockReportRows(tab: StockReportTab, rows: StockReportRow[]) {
  const localRows = rows.filter((row) => row.center !== 'ESTOQUE GLOBAL')
  const globalProductionSamples = new Map<string, { total: number; count: number }>()
  if (tab === 'PRODUCOES') {
    localRows.forEach((row) => {
      const seconds = row.sortValues?.actualDuration
      if (typeof seconds !== 'number' || seconds < 0) return
      const sampleKey = `${row.companyId}:${row.internalId}`
      const current = globalProductionSamples.get(sampleKey) ?? { total: 0, count: 0 }
      current.total += seconds
      current.count += 1
      globalProductionSamples.set(sampleKey, current)
    })
  }
  const grouped = new Map<
    string,
    {
      baseRow: StockReportRow
      quantity: number
      recorded: number
      position: number
      minimum: number
      totalCost: number
      unitCostWeightedTotal: number
      unitCostWeight: number
      rowCount: number
    }
  >()

  localRows.forEach((row) => {
    const rawDateValue = typeof row.sortValues?.date === 'string' ? row.sortValues.date : row.date
    const groupKey = [
      row.main,
      row.internalId,
      row.companyId,
      row.packageId,
      row.kind,
      row.family,
      row.unit,
      row.operation ?? '',
      rawDateValue,
    ].join('|')
    const quantityValue = typeof row.sortValues?.quantity === 'number' ? row.sortValues.quantity : parseDecimal(row.quantity) ?? 0
    const recordedValue = typeof row.sortValues?.recorded === 'number' ? row.sortValues.recorded : parseDecimal(row.recorded ?? '') ?? 0
    const positionValue = typeof row.sortValues?.position === 'number' ? row.sortValues.position : parseDecimal(row.position ?? '') ?? 0
    const minimumValue = typeof row.sortValues?.minimum === 'number' ? row.sortValues.minimum : parseDecimal(row.minimum ?? '') ?? 0
    const totalCostValue = typeof row.sortValues?.totalCost === 'number' ? row.sortValues.totalCost : parseDecimal(row.totalCost ?? '') ?? 0
    const unitCostValue = typeof row.sortValues?.unitCost === 'number' ? row.sortValues.unitCost : parseDecimal(row.unitCost ?? '') ?? 0
    const weight = Math.abs(quantityValue || recordedValue || positionValue || minimumValue || 1)
    const currentGroup = grouped.get(groupKey)

    if (!currentGroup) {
      grouped.set(groupKey, {
        baseRow: row,
        quantity: quantityValue,
        recorded: recordedValue,
        position: positionValue,
        minimum: minimumValue,
        totalCost: totalCostValue,
        unitCostWeightedTotal: unitCostValue * weight,
        unitCostWeight: weight,
        rowCount: 1,
      })
      return
    }

    currentGroup.quantity += quantityValue
    currentGroup.recorded += recordedValue
    currentGroup.position += positionValue
    currentGroup.minimum += minimumValue
    currentGroup.totalCost += totalCostValue
    currentGroup.unitCostWeightedTotal += unitCostValue * weight
    currentGroup.unitCostWeight += weight
    currentGroup.rowCount += 1
  })

  return Array.from(grouped.values()).map(({ baseRow, quantity, recorded, position, minimum, totalCost, unitCostWeightedTotal, unitCostWeight, rowCount }) => {
    const averagedUnitCost = unitCostWeight > 0 ? unitCostWeightedTotal / unitCostWeight : 0
    const rawDateValue = typeof baseRow.sortValues?.date === 'string' ? baseRow.sortValues.date : ''
    const productionSamples = globalProductionSamples.get(`${baseRow.companyId}:${baseRow.internalId}`)
    const globalAverageSeconds = productionSamples?.count ? Math.round(productionSamples.total / productionSamples.count) : null
    return {
      ...baseRow,
      id: `global-${tab}-${baseRow.id}`,
      secondary: 'Consolidado global',
      center: 'ESTOQUE GLOBAL',
      date: rawDateValue ? formatDateForDisplay(rawDateValue.slice(0, 10)) : baseRow.date,
      status: 'Consolidado global',
      user: '',
      recorded: baseRow.recorded !== undefined ? formatDecimal(recorded) : baseRow.recorded,
      quantity: formatDecimal(quantity),
      position: baseRow.position !== undefined ? `${formatDecimal(position)} ${baseRow.unit}` : baseRow.position,
      minimum: tab === 'SUGESTAO_MINIMO'
        ? baseRow.minimum
        : baseRow.minimum !== undefined ? formatDecimal(minimum) : baseRow.minimum,
      productionStartedAt: tab === 'PRODUCOES' && rowCount > 1 ? '-' : baseRow.productionStartedAt,
      productionFinishedAt: tab === 'PRODUCOES' && rowCount > 1 ? '-' : baseRow.productionFinishedAt,
      plannedDuration: tab === 'PRODUCOES' && rowCount > 1 ? '-' : baseRow.plannedDuration,
      actualDuration: tab === 'PRODUCOES' && rowCount > 1 ? '-' : baseRow.actualDuration,
      durationVariance: tab === 'PRODUCOES' && rowCount > 1 ? '-' : baseRow.durationVariance,
      averageDuration: tab === 'PRODUCOES'
        ? globalAverageSeconds === null ? '-' : `${formatPreparationDuration(globalAverageSeconds) || '0s'} (n=${productionSamples?.count})`
        : baseRow.averageDuration,
      unitCost: baseRow.unitCost !== undefined ? formatCurrencyLabel(averagedUnitCost) : baseRow.unitCost,
      totalCost: baseRow.totalCost !== undefined ? formatCurrencyLabel(totalCost) : baseRow.totalCost,
      sortValues: {
        ...baseRow.sortValues,
        recorded,
        quantity,
        position,
        minimum: tab === 'SUGESTAO_MINIMO' ? baseRow.sortValues?.minimum : minimum,
        averageDuration: tab === 'PRODUCOES' ? globalAverageSeconds ?? -1 : baseRow.sortValues?.averageDuration,
        unitCost: averagedUnitCost,
        totalCost,
        date: rawDateValue,
      },
    } satisfies StockReportRow
  })
}
