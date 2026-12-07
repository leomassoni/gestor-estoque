import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { buildInventoryLedger } = require('../server/inventoryLedger')

const base = 'http://127.0.0.1:4001/api'
const companyId = 9977
const stockCenterId = 9977
let token
async function request(endpoint, body, method = body ? 'POST' : 'GET', authorized = true) {
  const response = await fetch(`${base}/${endpoint}`, { method,
    headers: { 'Content-Type': 'application/json', ...(authorized && token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, data: await response.json() }
}
async function ok(endpoint, body, method) {
  const result = await request(endpoint, body, method)
  assert.equal(result.status, 200, JSON.stringify(result.data))
  return result.data
}
const now = new Date().toISOString()
const baseInventory = (date, name) => ({ companyId, stockCenterId, countedAt: date,
  isClosed: false, isPartial: false, startedAt: now, startedByUserId: null, startedByUserName: name,
  closedAt: '', closedByUserId: null, closedByUserName: '' })
const baseSession = (inventory, name) => ({ inventoryId: inventory.id, companyId, stockCenterId,
  countedAt: inventory.countedAt, isClosed: false, startedAt: now, startedByUserId: null,
  startedByUserName: name, closedAt: '', closedByUserId: null, closedByUserName: '' })
const baseCount = (inventory, session, productId, quantity) => ({ inventoryId: inventory.id,
  sessionId: session.id, companyId, stockCenterId, countedAt: inventory.countedAt,
  storageLocation: 'PRATELEIRA TESTE', technicalSheetId: null, productId, serviceItemId: '',
  packageId: null, technicalSheetName: productId, technicalSheetKind: 'PRODUTO',
  recipientItemId: '', recipientLabel: 'CONTAGEM TESTE', closedItemsQuantity: quantity,
  hasOpenItems: false, openItemsGrossWeight: '', openItemsContainerQuantity: '', openItemsNetQuantity: '',
  totalCountedQuantity: quantity, totalCountedUnit: 'UNIT', createdByUserId: null,
  createdByUserName: session.startedByUserName })

token = (await ok('auth/login', { username: 'igarape.aeb', password: 'production-regression-only' })).token
assert.equal((await request('inventories?companyId=9977', undefined, 'GET', false)).status, 401)
const initial = (await ok('inventories', baseInventory('2026-10-10', 'TESTE BASE'))).inventoryRecord
const baseCountSession = (await ok('inventory-count-sessions', baseSession(initial, 'CONTADOR BASE'))).inventoryCountSession
for (const [key, quantity] of [['P', '10'], ['A', '3'], ['Z', '5']]) {
  await ok('inventory-counts', baseCount(initial, baseCountSession, `TESTE-PARCIAL-${key}`, quantity))
}
await ok(`inventory-count-sessions/${baseCountSession.id}`, { ...baseCountSession, isClosed: true,
  closedAt: now, closedByUserName: 'TESTE' }, 'PUT')
await ok(`inventories/${initial.id}/close`, { inventory: { ...initial, isClosed: true,
  closedAt: now, closedByUserName: 'TESTE' }, openSessionActions: {} })

const partial = (await ok('inventories', baseInventory('2026-10-11', 'TESTE PARCIAL'))).inventoryRecord
const first = (await ok('inventory-count-sessions', baseSession(partial, 'CONTADOR UM'))).inventoryCountSession
const second = (await ok('inventory-count-sessions', baseSession(partial, 'CONTADOR DOIS'))).inventoryCountSession
await ok('inventory-counts', baseCount(partial, first, 'TESTE-PARCIAL-A', '2'))
await ok('inventory-counts', baseCount(partial, second, 'TESTE-PARCIAL-A', '2'))
await ok('inventory-counts', baseCount(partial, second, 'TESTE-PARCIAL-Z', '0'))
const closing = { ...partial, isClosed: true, isPartial: true, closedAt: now, closedByUserName: 'TESTE' }
assert.equal((await request(`inventories/${partial.id}/close`, { inventory: closing, openSessionActions: {} })).status, 409)
for (const session of [first, second]) await ok(`inventory-count-sessions/${session.id}`, {
  ...session, isClosed: true, closedAt: now, closedByUserName: 'TESTE',
}, 'PUT')
await ok(`inventories/${partial.id}/close`, { inventory: closing, openSessionActions: {} })
const inventories = (await ok(`inventories?companyId=${companyId}`)).inventoryRecords
const sessions = (await ok(`inventory-count-sessions?companyId=${companyId}`)).inventoryCountSessions
const counts = (await ok(`inventory-counts?companyId=${companyId}`)).inventoryCounts
const ledger = buildInventoryLedger({ inventories, sessions, counts })
assert.equal(ledger.current.get('PRODUTO:TESTE-PARCIAL-P'), 10)
assert.equal(ledger.current.get('PRODUTO:TESTE-PARCIAL-A'), 4)
assert.equal(ledger.current.get('PRODUTO:TESTE-PARCIAL-Z'), 0)
assert.equal(inventories.find((row) => row.id === partial.id)?.isPartial, true)
assert.equal(counts.filter((row) => row.inventoryId === partial.id).length, 3)
assert.equal((await request(`inventories/${partial.id}`, { ...partial, isClosed: true }, 'PUT')).status, 409)
console.log('PASS fechamento parcial API: outra sessao preservada, zero explicito, omissos e autenticacao')
