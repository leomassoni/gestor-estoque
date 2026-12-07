import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { correctInventoryStockCenter } = require('../server/inventoryCenterCorrection')

const request = {
  companyId: 13, sourceCenterId: 6, targetCenterId: 7, countedAt: '2026-11-29',
  expectedSessionIds: [6049, 6050, 6284], expectedCountTotal: 412,
}

function fixture({ collision = false, countTotal = 412, activeLink = false, openInventory = false, openSession = false } = {}) {
  const state = {
    inventory: { id: 109, companyId: 13, stockCenterId: 6, countedAt: '2026-11-29', isClosed: !openInventory },
    sessions: request.expectedSessionIds.map((id) => ({ id, inventoryId: 109, companyId: 13,
      stockCenterId: 6, countedAt: '2026-11-29', isClosed: !openSession })),
    counts: Array.from({ length: countTotal }, (_, index) => ({ id: index + 1, inventoryId: 109,
      sessionId: request.expectedSessionIds[index % 3], companyId: 13, stockCenterId: 6,
      countedAt: '2026-11-29' })),
    audit: [],
  }
  const tx = {
    $queryRawUnsafe: async () => [],
    appInventoryRecord: {
      findUnique: async () => state.inventory,
      findFirst: async () => collision ? { id: 999 } : null,
      update: async ({ data }) => Object.assign(state.inventory, data),
    },
    appStockCenterRecord: { findMany: async () => [
      { id: 6, companyId: 13, name: 'BAR DE CIMA', isActive: true },
      { id: 7, companyId: 13, name: 'BAR DE BAIXO', isActive: true },
    ] },
    appInventoryCountSessionRecord: {
      findMany: async () => state.sessions,
      updateMany: async ({ data }) => {
        state.sessions.forEach((row) => Object.assign(row, data))
        return { count: state.sessions.length }
      },
    },
    appInventoryCountRecord: {
      findMany: async () => state.counts,
      updateMany: async ({ data }) => {
        state.counts.forEach((row) => Object.assign(row, data))
        return { count: state.counts.length }
      },
    },
    appPendingInventoryMovementRecord: { count: async () => 0 },
    appInventoryActiveRecordLinkRecord: { count: async () => activeLink ? 1 : 0 },
    appInventoryActiveSessionLinkRecord: { count: async () => 0 },
    appAuditLogRecord: {
      aggregate: async () => ({ _max: { id: 10 } }),
      create: async ({ data }) => { state.audit.push(data); return data },
    },
  }
  return { prisma: { $transaction: async (callback) => callback(tx) }, state }
}

const valid = fixture()
const result = await correctInventoryStockCenter(valid.prisma, 109, request, { username: 'master' })
assert.equal(result.countTotal, 412)
assert.equal(valid.state.inventory.stockCenterId, 7)
assert(valid.state.sessions.every((row) => row.stockCenterId === 7))
assert(valid.state.counts.every((row) => row.stockCenterId === 7))
assert.equal(valid.state.audit.length, 1)
assert.equal(valid.state.audit[0].details.countIds.length, 412)
const open = fixture({ openInventory: true })
await correctInventoryStockCenter(open.prisma, 109, request, { username: 'master' })
assert.equal(open.state.inventory.stockCenterId, 7)
assert.equal(open.state.inventory.isClosed, false)
assert.equal(open.state.audit[0].details.wasClosed, false)

for (const options of [{ collision: true }, { countTotal: 411 }, { activeLink: true },
  { openInventory: true, openSession: true }]) {
  const blocked = fixture(options)
  await assert.rejects(correctInventoryStockCenter(blocked.prisma, 109, request, { username: 'master' }))
  assert.equal(blocked.state.inventory.stockCenterId, 6)
  assert(blocked.state.counts.every((row) => row.stockCenterId === 6))
  assert.equal(blocked.state.audit.length, 0)
}

const invalid = fixture()
await assert.rejects(correctInventoryStockCenter(invalid.prisma, 109,
  { ...request, expectedSessionIds: [6049, 6049] }, { username: 'master' }))
assert.equal(invalid.state.inventory.stockCenterId, 6)
console.log('Correcao atomica: sucesso e bloqueios de divergencia validados.')
