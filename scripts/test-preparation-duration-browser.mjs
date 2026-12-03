import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { chromium } from 'playwright'

const require = createRequire(import.meta.url)
const { PrismaClient } = require('../server/node_modules/@prisma/client')
const source = fs.readFileSync('server/.env', 'utf8').match(/^DATABASE_URL=(.*)$/m)?.[1]?.replace(/^['"]|['"]$/g, '')
assert(source)
const url = new URL(source)
assert(['localhost', '127.0.0.1'].includes(url.hostname))
url.pathname = '/gestor_estoque_production_regression'
const db = new PrismaClient({ datasourceUrl: url.toString() })
await db.appCompanyRecord.upsert({ where: { id: 999 }, update: {}, create: {
  id: 999, tradeName: 'TESTE DURACAO', legalName: 'TESTE DURACAO', cnpj: '', cep: '',
  street: '', number: '', complement: '', neighborhood: '', city: '', state: '',
  status: 'ATIVA', linkedCompanyIds: [],
} })
await db.$disconnect()

const login = await fetch('http://127.0.0.1:4001/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'igarape.aeb', password: 'production-regression-only' }),
})
assert.equal(login.status, 200)
const { token, session } = await login.json()
const browser = await chromium.launch({ headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
await context.addInitScript(({ token, session }) => {
  localStorage.setItem('gestor-estoque:auth', JSON.stringify({ session, authToken: token, currentCompanyId: 999 }))
  localStorage.setItem('gestor-estoque:auth-token', token)
}, { token, session })
const page = await context.newPage()
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
await page.route('**/api/**', async (route) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) await route.continue()
  else await route.abort('blockedbyclient')
})
try {
  await page.goto('http://127.0.0.1:5174', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: /^Estoque/ }).click()
  await page.locator('aside').getByRole('button', { name: 'Relatorios', exact: true }).click()
  await page.getByRole('heading', { name: 'Relatorios', exact: true }).waitFor()
  const selector = page.getByPlaceholder('Busque e selecione um relatorio')
  await selector.fill('Historico de producoes')
  await selector.press('Tab')
  await page.getByRole('heading', { name: 'Historico de producoes', exact: true }).waitFor()
  const table = page.locator('.stock-report-table-wrap table')
  await table.waitFor()
  assert(await table.locator('tbody tr').count() > 0)
  const headings = await table.locator('thead').innerText()
  assert(headings.includes('PRAZO PREVISTO'))
  assert(headings.includes('INTERVALO REALIZADO'))
  assert(headings.includes('MÉDIA REALIZADA'))
  assert((await table.locator('tbody').innerText()).includes('(n='))
  await page.getByRole('button', { name: /^Cadastros/, includeHidden: true }).click()
  await page.locator('aside').getByRole('button', { name: 'Fichas Tecnicas', exact: true }).click()
  await page.getByPlaceholder('Busque por nome, ID interno ou ID da empresa').fill('TESTE PRODUCAO')
  const sheetRow = page.locator('tr').filter({ hasText: 'TESTE PRODUCAO' }).first()
  await sheetRow.waitFor()
  await sheetRow.locator('button[aria-label*="Editar"]').first().click()
  const durationField = page.getByPlaceholder('Ex.: 24h 30min ou 15s').first()
  await durationField.waitFor()
  assert.equal(await durationField.inputValue(), '1h')
  await durationField.fill('1h 24min 60s')
  await page.getByText('Duração interpretada: 1h 25min').first().waitFor()
  await durationField.fill('15')
  await page.getByText('Informe a duração com unidades, por exemplo 24h 30min ou 15s.').first().waitFor()
  await durationField.fill('')
  await page.getByText('Vazio usa 24h somente no cálculo do mínimo sugerido.', { exact: false }).first().waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS navegador: histórico e campo único de duração, incluindo normalização e validação')
} finally {
  await browser.close()
}
