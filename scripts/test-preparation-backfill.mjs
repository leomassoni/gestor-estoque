import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { PrismaClient } = require('../server/node_modules/@prisma/client')
const source = fs.readFileSync('server/.env', 'utf8').match(/^DATABASE_URL=(.*)$/m)?.[1]?.replace(/^['"]|['"]$/g, '')
assert(source, 'DATABASE_URL local ausente')
const url = new URL(source)
assert(['localhost', '127.0.0.1'].includes(url.hostname), 'Use apenas banco local isolado.')
url.pathname = '/gestor_estoque_production_regression'
const db = new PrismaClient({ datasourceUrl: url.toString() })
const fixtures = [
  { id: 994, raw: '15', expected: 1296000 },
  { id: 995, raw: '1 A 2', expected: null },
  { id: 996, raw: '0', expected: null },
  { id: 997, raw: '', expected: null },
  { id: 998, raw: '2 HORAS', expected: null },
]
try {
  if (process.argv[2] === 'prepare') {
    const base = await db.appTechnicalSheetRecord.findUniqueOrThrow({ where: { id: 999 } })
    const { createdAt, updatedAt, ...copy } = base
    void createdAt
    void updatedAt
    await db.appTechnicalSheetRecord.deleteMany({ where: { id: { in: fixtures.map((item) => item.id) } } })
    for (const fixture of fixtures) {
      await db.appTechnicalSheetRecord.create({ data: {
        ...copy, id: fixture.id, name: `TESTE BACKFILL ${fixture.id}`,
        productId: `TESTE-BACKFILL-${fixture.id}`,
        preparationLeadTimeDays: fixture.raw, preparationDurationSeconds: null,
      } })
    }
    console.log('PASS fixtures isoladas criadas para backfill')
  } else if (process.argv[2] === 'verify') {
    const rows = await db.appTechnicalSheetRecord.findMany({ where: { id: { in: fixtures.map((item) => item.id) } } })
    assert.equal(rows.length, fixtures.length)
    for (const fixture of fixtures) {
      const row = rows.find((item) => item.id === fixture.id)
      assert.equal(row.preparationLeadTimeDays, fixture.raw)
      assert.equal(row.preparationDurationSeconds, fixture.expected)
    }
    console.log('PASS backfill preserva texto e converte apenas dias inteiros positivos')
  } else throw new Error('Use prepare ou verify')
} finally {
  await db.$disconnect()
}
