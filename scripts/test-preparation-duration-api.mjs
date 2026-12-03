import assert from 'node:assert/strict'

const base = 'http://127.0.0.1:4001/api'
const login = await fetch(`${base}/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'igarape.aeb', password: 'production-regression-only' }),
})
assert.equal(login.status, 200)
const token = (await login.json()).token
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
const list = await fetch(`${base}/technical-sheets?companyId=999`, { headers })
assert.equal(list.status, 200)
const sheet = (await list.json()).technicalSheets.find((item) => item.id === 999)
assert(sheet)
assert.equal(sheet.preparationDurationSeconds, 3600)
const oldPayload = { ...sheet, preparationMode: 'TESTE DE COMPATIBILIDADE' }
delete oldPayload.preparationDurationSeconds
const edit = await fetch(`${base}/technical-sheets/999`, { method: 'PUT', headers, body: JSON.stringify(oldPayload) })
assert.equal(edit.status, 200, await edit.text())
const reread = await fetch(`${base}/technical-sheets?companyId=999`, { headers }).then((response) => response.json())
assert.equal(reread.technicalSheets.find((item) => item.id === 999).preparationDurationSeconds, 3600)
const conflicting = await fetch(`${base}/technical-sheets/999`, {
  method: 'PUT', headers, body: JSON.stringify({ ...oldPayload, preparationLeadTimeDays: '2' }),
})
assert.equal(conflicting.status, 409)
const newPayload = { ...sheet, preparationDurationSeconds: 15, preparationLeadTimeDays: '0.000173611111' }
const newWrite = await fetch(`${base}/technical-sheets/999`, {
  method: 'PUT', headers, body: JSON.stringify(newPayload),
})
assert.equal(newWrite.status, 200, await newWrite.text())
const newRead = await fetch(`${base}/technical-sheets?companyId=999`, { headers }).then((response) => response.json())
assert.equal(newRead.technicalSheets.find((item) => item.id === 999).preparationDurationSeconds, 15)
const restore = await fetch(`${base}/technical-sheets/999`, {
  method: 'PUT', headers, body: JSON.stringify({ ...sheet, preparationDurationSeconds: 3600, preparationLeadTimeDays: '0.041666666667' }),
})
assert.equal(restore.status, 200, await restore.text())
const center = await fetch(`${base}/stock-centers`, { headers }).then((response) => response.json())
const stockCenter = center.stockCenters.find((item) => item.id === 999)
assert(stockCenter)
const staleCenterEdit = await fetch(`${base}/stock-centers/999`, {
  method: 'PUT', headers, body: JSON.stringify(stockCenter),
})
assert.equal(staleCenterEdit.status, 409)
console.log('PASS API preserva segundos em cliente antigo, rejeita conflito e bloqueia recálculo antigo de mínimo')
