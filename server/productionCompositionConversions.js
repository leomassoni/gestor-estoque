const { EPSILON, buildInventoryLedger, parseStockDecimal, stockDecimal } = require('./inventoryLedger')
const { isSimpleUnitConversion } = require('./compositionConversions')

function fail(message) { throw Object.assign(new Error(message), { statusCode: 409 }) }

async function expandProductionUnitConversions(tx, draft, session, records) {
  if (!records.some((record) => record.technicalSheetId)) return records
  const [inventories, sessions, counts, pending] = await Promise.all([
    tx.appInventoryRecord.findMany({ where: { companyId: draft.companyId, stockCenterId: draft.centerId } }),
    tx.appInventoryCountSessionRecord.findMany({ where: { companyId: draft.companyId, stockCenterId: draft.centerId } }),
    tx.appInventoryCountRecord.findMany({ where: { companyId: draft.companyId, stockCenterId: draft.centerId } }),
    tx.appPendingInventoryMovementRecord.findMany({ where: { companyId: draft.companyId, stockCenterId: draft.centerId } }),
  ])
  const pendingCounts = pending.flatMap((item) => Array.isArray(item.records) ? item.records : [])
  const ledger = buildInventoryLedger({ inventories, sessions, counts: [...counts, ...pendingCounts] })
  const taken = new Map()
  const expanded = []
  for (const record of records) {
    if (!record.technicalSheetId) { expanded.push(record); continue }
    const conversion = await tx.appTechnicalSheetRecord.findUnique({ where: { id: record.technicalSheetId } })
    if (!conversion || conversion.companyId !== draft.companyId && !conversion.sharedCompanyIds.includes(draft.companyId)) {
      fail('Ficha de conversao nao encontrada no escopo desta empresa.')
    }
    const ingredient = (conversion.ingredients ?? []).filter((item) => item.isActive && item.productId)[0]
    const baseProduct = ingredient ? await tx.appProductRecord.findUnique({ where: { id: ingredient.productId } }) : null
    const baseCandidates = baseProduct ? await tx.appTechnicalSheetRecord.findMany({ where: { productId: baseProduct.id } }) : []
    const visibleBaseSheets = baseCandidates.filter((item) => item.companyId === draft.companyId ||
      item.sharedCompanyIds.includes(draft.companyId))
    const baseSheet = visibleBaseSheets.length === 1 ? visibleBaseSheets[0] : null
    const baseUnit = baseSheet?.outputUnit ?? baseProduct?.controlUnit
    const conversionAllowed = isSimpleUnitConversion(conversion, () => baseUnit) &&
      !conversion.supplyRoutes?.some((route) => route.consumerCenterId === draft.centerId &&
        route.supplierCenterId && route.supplierCenterId !== draft.centerId)
    if (!conversionAllowed) { expanded.push(record); continue }
    if (!baseProduct || !baseProduct.isActive || baseProduct.ignoreStock || visibleBaseSheets.length > 1 ||
        baseSheet && (!baseSheet.isActive || baseSheet.kind !== 'PREPARO')) {
      fail(`Composicao de ${conversion.name} exige revisao antes de iniciar a producao.`)
    }
    const requested = Math.abs(parseStockDecimal(record.totalCountedQuantity) ?? 0)
    const key = `PREPARO:${conversion.id}`
    const before = (ledger.at(session.countedAt).get(key) ?? 0) - (taken.get(key) ?? 0)
    const available = Math.max(0, Math.min(before, ledger.capacity(key, session.countedAt) - (taken.get(key) ?? 0)))
    const used = Math.min(requested, available)
    if (used > EPSILON) {
      expanded.push({ ...record, closedItemsQuantity: stockDecimal(-used), totalCountedQuantity: stockDecimal(-used) })
      taken.set(key, (taken.get(key) ?? 0) + used)
    }
    const shortage = requested - used
    if (shortage <= EPSILON) continue
    const converted = shortage * parseStockDecimal(ingredient.quantity) / parseStockDecimal(conversion.outputQuantity)
    if (!Number.isFinite(converted) || converted <= EPSILON) fail(`Conversao invalida na ficha ${conversion.name}.`)
    expanded.push({ ...record, technicalSheetId: baseSheet?.id ?? null, productId: baseSheet ? '' : baseProduct.id,
      technicalSheetName: baseSheet?.name ?? baseProduct.name, technicalSheetKind: baseSheet?.kind ?? 'PRODUTO',
      closedItemsQuantity: stockDecimal(-converted), totalCountedQuantity: stockDecimal(-converted),
      totalCountedUnit: baseUnit,
      recipientLabel: `${record.recipientLabel} (conversao: ${conversion.name}, ${stockDecimal(shortage)} UN)`,
    })
  }
  return expanded
}

module.exports = { expandProductionUnitConversions }
