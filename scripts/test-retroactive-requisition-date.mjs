import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { canApplyMovementBeforeOpenInventory, isValidOperationalMovementDate } from '../src/domain/operationalMovementDate.ts'

const require = createRequire(import.meta.url)
const { buildInventoryLedger } = require('../server/inventoryLedger.js')

assert(isValidOperationalMovementDate('2026-12-04', '2026-12-06', '2026-11-29'))
assert(!isValidOperationalMovementDate('2026-12-04', '2026-12-06', '2026-12-05'))
assert(!isValidOperationalMovementDate('2026-12-07', '2026-12-06', '2026-11-29'))
assert(!isValidOperationalMovementDate('2026-02-30', '2026-12-06', '2026-01-01'))
assert(canApplyMovementBeforeOpenInventory('2026-12-04', '2026-12-06'))
assert(!canApplyMovementBeforeOpenInventory('2026-12-06', '2026-12-06'))

const counted = (id, date, location, quantity) => ({
  id, inventoryId: null, sessionId: id, countedAt: date, storageLocation: location,
  technicalSheetKind: 'PRODUTO', technicalSheetId: null, productId: 'TESTE-UVA', serviceItemId: '',
  totalCountedQuantity: String(quantity),
})
const historic = [
  counted(1, '2026-12-04', 'RECEBIMENTO DE REQUISICAO', 750),
  counted(2, '2026-12-04', 'SAIDA PARA REQUISICAO', -750),
]
const ledger = buildInventoryLedger({
  inventories: [{ id: 100, isClosed: true, countedAt: '2026-11-29', startedAt: '2026-11-29T10:00:00Z' },
    { id: 111, isClosed: false, countedAt: '2026-12-06', startedAt: '2026-12-06T10:00:00Z' }],
  sessions: historic.map((record) => ({ id: record.id, closedAt: '2026-12-06T18:00:00Z' })),
  counts: historic,
})
assert.equal(ledger.current.get('PRODUTO:TESTE-UVA'), 0)
assert.equal(ledger.at('2026-12-04').get('PRODUTO:TESTE-UVA'), 0)

const afterClose = buildInventoryLedger({
  inventories: [{ id: 100, isClosed: true, countedAt: '2026-11-29', startedAt: '2026-11-29T10:00:00Z' },
    { id: 111, isClosed: true, countedAt: '2026-12-06', startedAt: '2026-12-06T10:00:00Z' }],
  sessions: historic.map((record) => ({ id: record.id, closedAt: '2026-12-06T18:00:00Z' })),
  counts: [...historic, { ...counted(3, '2026-12-06', 'PRATELEIRA', 5), inventoryId: 111 }],
})
assert.equal(afterClose.current.get('PRODUTO:TESTE-UVA'), 5, 'Inventario de 06/12 deve substituir o saldo historico')
console.log('PASS datas, movimento retroativo e inventario posterior sem duplicidade')
