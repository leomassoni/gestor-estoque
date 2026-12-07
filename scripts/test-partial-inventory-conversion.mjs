import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { buildInventoryLedger } = require('../server/inventoryLedger')
const { expandProductionUnitConversions } = require('../server/productionCompositionConversions')

const inventory = (id, date, isPartial) => ({ id, companyId: 13, stockCenterId: 7,
  countedAt: date, startedAt: `${date}T10:00:00Z`, isClosed: true, isPartial })
const count = (id, inventoryId, sheetId, quantity, date, location = 'ARMARIO') => ({
  id, inventoryId, sessionId: id, companyId: 13, stockCenterId: 7,
  technicalSheetId: sheetId, technicalSheetKind: 'PREPARO', productId: '', serviceItemId: '',
  totalCountedQuantity: String(quantity), countedAt: date, storageLocation: location,
})
const inventories = [inventory(1, '2026-12-01', false), inventory(2, '2026-12-06', true)]
const counts = [count(1, 1, 569, 200, '2026-12-01'), count(2, 1, 597, 4, '2026-12-01'),
  count(3, null, 569, -50, '2026-12-05', 'SAIDA PARA PRODUCAO'),
  count(4, 2, 597, 0, '2026-12-06')]
let ledger = buildInventoryLedger({ inventories, sessions: [], counts })
assert.equal(ledger.current.get('PREPARO:569'), 150)
assert.equal(ledger.current.get('PREPARO:597'), 0)
assert.equal(ledger.at('2026-12-05').get('PREPARO:597'), 4)
ledger = buildInventoryLedger({ inventories: [inventories[0], inventory(2, '2026-12-06', false)], sessions: [], counts })
assert.equal(ledger.current.get('PREPARO:569') ?? 0, 0)
console.log('PASS inventario parcial preserva omissos, aplica zero explicito e mantém historico completo')

const bitter = { id: 569, companyId: 13, sharedCompanyIds: [], kind: 'PREPARO', name: 'BITTER MADRE',
  productId: 'BITTER', outputUnit: 'MILLILITER', isActive: true }
const dash = { id: 597, companyId: 13, sharedCompanyIds: [], kind: 'PREPARO', name: 'DASH BITTER',
  productId: 'DASH', outputUnit: 'UNIT', outputQuantity: '1', productionCenters: [], supplyRoutes: [],
  yieldDifferenceDestination: '', ingredients: [{ productId: 'BITTER', quantity: '0.92', isActive: true }],
  garnishIngredients: [], isActive: true }
const sheets = new Map([[569, bitter], [597, dash]])
const products = new Map([['BITTER', { id: 'BITTER', isActive: true, ignoreStock: false,
  controlUnit: 'MILLILITER', technicalSheetId: 569 }]])
function txFor(sourceBalance, pendingQuantity = 0) {
  return {
    appInventoryRecord: { findMany: async () => [inventory(1, '2026-12-01', false)] },
    appInventoryCountSessionRecord: { findMany: async () => [] },
    appInventoryCountRecord: { findMany: async () => [count(1, 1, 597, sourceBalance, '2026-12-01')] },
    appPendingInventoryMovementRecord: { findMany: async () => pendingQuantity ? [{ records: [
      count(3, null, 597, pendingQuantity, '2026-12-05', 'SAIDA PARA PRODUCAO'),
    ] }] : [] },
    appTechnicalSheetRecord: {
      findUnique: async ({ where }) => sheets.get(where.id) ?? null,
      findMany: async ({ where }) => [...sheets.values()].filter((item) => item.productId === where.productId),
    },
    appProductRecord: { findUnique: async ({ where }) => products.get(where.id) ?? null },
  }
}
const draft = { companyId: 13, centerId: 7 }
const session = { countedAt: '2026-12-06' }
const direct = { technicalSheetId: 597, technicalSheetKind: 'PREPARO', productId: '',
  totalCountedQuantity: '-2', closedItemsQuantity: '-2', totalCountedUnit: 'UNIT',
  recipientLabel: 'PRODUCAO INICIADA', technicalSheetName: 'DASH BITTER' }
let result = await expandProductionUnitConversions(txFor(0), draft, session, [direct])
assert.equal(result.length, 1)
assert.equal(result[0].technicalSheetId, 569)
assert.equal(result[0].totalCountedQuantity, '-1,84')
result = await expandProductionUnitConversions(txFor(1), draft, session, [direct])
assert.equal(result.length, 2)
assert.equal(result[0].technicalSheetId, 597)
assert.equal(result[0].totalCountedQuantity, '-1')
assert.equal(result[1].technicalSheetId, 569)
assert.equal(result[1].totalCountedQuantity, '-0,92')
result = await expandProductionUnitConversions(txFor(-4), draft, session, [direct])
assert.equal(result.length, 1)
assert.equal(result[0].technicalSheetId, 569)
result = await expandProductionUnitConversions(txFor(2, -1), draft, session, [direct])
assert.equal(result.length, 2)
assert.equal(result[0].technicalSheetId, 597)
assert.equal(result[0].totalCountedQuantity, '-1')
assert.equal(result[1].technicalSheetId, 569)
assert.equal(result[1].totalCountedQuantity, '-0,92')
console.log('PASS inicio de producao converte falta de dash, preserva saldo existente e nao amplia negativo legado')
