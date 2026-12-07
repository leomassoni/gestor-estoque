import assert from 'node:assert/strict'
import fs from 'node:fs'

const databaseUrl = new URL(fs.readFileSync('server/.env', 'utf8').match(/^DATABASE_URL=(.*)$/m)[1].replace(/^['"]|['"]$/g, ''))
assert(['localhost', '127.0.0.1'].includes(databaseUrl.hostname), 'Teste permitido somente com banco local.')
const base = 'http://127.0.0.1:4002/api'
const stamp = Date.now()
const created = []
const userKeys = [`regression-a-${stamp}`, `regression-b-${stamp}`, `regression-other-${stamp}`]
let token

async function call(endpoint, method = 'GET', body, authorized = true) {
  const response = await fetch(`${base}/${endpoint}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(authorized && token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, data: await response.json() }
}
function ok(result) {
  assert.equal(result.status, 200, JSON.stringify(result.data))
  return result.data
}
const inventoryBody = (companyId) => ({ companyId, stockCenterId: companyId,
  countedAt: '2026-12-07', isClosed: false, startedAt: new Date().toISOString(),
  startedByUserId: null, startedByUserName: 'TESTE DE VINCULO',
  closedAt: '', closedByUserId: null, closedByUserName: '' })

try {
  token = ok(await call('auth/login', 'POST', {
    username: 'igarape.aeb', password: 'production-regression-only',
  }, false)).token
  const first = ok(await call('inventories', 'POST', inventoryBody(9991))).inventoryRecord
  created.push(first.id)
  const second = ok(await call('inventories', 'POST', inventoryBody(9992))).inventoryRecord
  created.push(second.id)

  for (const key of userKeys.slice(0, 2)) {
    ok(await call(`inventory-active-record-links/9991/${key}`, 'PUT', { inventoryId: first.id }))
  }
  ok(await call(`inventory-active-record-links/9992/${userKeys[2]}`, 'PUT', { inventoryId: second.id }))
  assert.equal((await call(`inventory-active-record-links/9991/${userKeys[0]}`, 'PUT',
    { inventoryId: second.id })).status, 409)
  assert.equal((await call(`inventory-active-record-links/9991/${userKeys[0]}`, 'PUT',
    { inventoryId: 999999999 })).status, 409)
  assert.equal((await call('inventory-active-record-links', 'GET', undefined, false)).status, 401)

  ok(await call(`inventories/${first.id}/close`, 'POST', {
    inventory: { ...first, isClosed: true, closedAt: new Date().toISOString(),
      closedByUserId: null, closedByUserName: 'TESTE DE VINCULO' }, openSessionActions: {},
  }))
  const allLinks = ok(await call('inventory-active-record-links?companyId=9991')).inventoryActiveRecordLinks
  assert(!allLinks.some((item) => item.inventoryId === first.id), 'Fechamento deixou vinculo ativo.')
  assert.equal((await call(`inventory-active-record-links/9991/${userKeys[0]}`, 'PUT',
    { inventoryId: first.id })).status, 409)
  ok(await call(`inventory-active-record-links/9991/${userKeys[0]}`, 'PUT', { inventoryId: null }))
  const otherLinks = ok(await call('inventory-active-record-links?companyId=9992')).inventoryActiveRecordLinks
  assert(otherLinks.some((item) => item.userKey === userKeys[2] && item.inventoryId === second.id))
  console.log('PASS: vinculo aberto, escopo, fechamento, cliente antigo, nulo e 401')
} finally {
  if (token) {
    for (const [companyId, key] of [[9991, userKeys[0]], [9991, userKeys[1]], [9992, userKeys[2]]])
      await call(`inventory-active-record-links/${companyId}/${key}`, 'DELETE').catch(() => {})
    for (const id of created) await call(`inventories/${id}`, 'DELETE').catch(() => {})
  }
}
