import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const serverDuration = require('../server/preparationDuration.js')
const bundled = await build({
  entryPoints: ['src/domain/preparationDuration.ts', 'src/domain/productionTimingReport.ts', 'src/domain/stockReportAggregation.ts'],
  bundle: true, platform: 'node', format: 'esm', write: false, outdir: '/tmp/preparation-duration-tests',
})
const modules = await Promise.all(bundled.outputFiles.map(async (file) =>
  import(`data:text/javascript;base64,${Buffer.from(file.contents).toString('base64')}`)))
const duration = modules.find((module) => 'parsePreparationDurationInput' in module)
const timing = modules.find((module) => 'buildProductionTimingByOutputId' in module)
const aggregation = modules.find((module) => 'buildGlobalStockReportRows' in module)
assert(duration && timing && aggregation)

for (const [input, seconds] of [
  ['', null], ['15s', 15], ['15min 30s', 930], ['24h 30min', 88200],
  ['1H 24min 60seg', 5100], ['72h', 259200], ['360h', 1296000], ['1s', 1],
]) {
  assert.deepEqual(duration.parsePreparationDurationInput(input), { ok: true, seconds }, input)
}
for (const input of ['15', '1:30', '1h 2h', '-1h', '1.5h', '0s', '1h lixo']) {
  assert.equal(duration.parsePreparationDurationInput(input).ok, false, input)
}
assert.equal(duration.formatPreparationDuration(5100), '1h 25min')
for (const raw of ['', '0', '1 A 2', '2 HORAS']) {
  assert.equal(duration.legacyPreparationDurationSeconds(raw), null)
  assert.equal(serverDuration.getLegacyPreparationDurationSeconds(raw), null)
}
for (const [raw, seconds] of [['1', 86400], ['15', 1296000], ['0,5', 86400]]) {
  assert.equal(duration.legacyPreparationDurationSeconds(raw), seconds)
  assert.equal(serverDuration.getLegacyPreparationDurationSeconds(raw), seconds)
}
assert.equal(duration.getEffectivePreparationDurationSeconds({ preparationLeadTimeDays: '', preparationDurationSeconds: null }), 86400)
assert.equal(duration.getEffectivePreparationDurationSeconds({ preparationLeadTimeDays: '15', preparationDurationSeconds: 15 }), 15)
assert.equal(duration.resolvePreparationDurationForSave('1 A 2', { preparationLeadTimeDays: '1 A 2', preparationDurationSeconds: null }).legacyDays, '1 A 2')
assert.equal(duration.resolvePreparationDurationForSave('15s').legacyDays, duration.formatLegacyPreparationDays(15))
assert.equal(duration.calculatePreparationLeadTimeDemand(120, 30, 1800), 1 / 12)
assert.equal(duration.calculatePreparationLeadTimeDemand(120, 30, 86400), 4)

const operations = [
  { key: '1', companyId: 1, centerId: 1, sheetId: 10, status: 'FINISHED',
    startedAtServer: '2026-12-03T10:00:00.000Z', finishedAtServer: '2026-12-03T10:30:00.000Z',
    plannedDurationSeconds: 3600, plannedDurationSource: 'DECLARED', outputRecordId: 100 },
  { key: '2', companyId: 1, centerId: 1, sheetId: 10, status: 'FINISHED',
    startedAtServer: '2026-12-03T11:00:00.000Z', finishedAtServer: '2026-12-03T12:00:00.000Z',
    plannedDurationSeconds: 3600, plannedDurationSource: 'DECLARED', outputRecordId: 101 },
  { key: '3', companyId: 1, centerId: 1, sheetId: 10, status: 'FINISHED',
    startedAtServer: null, finishedAtServer: '2026-12-03T12:00:00.000Z',
    plannedDurationSeconds: 3600, plannedDurationSource: 'DECLARED', outputRecordId: 102 },
]
const records = [100, 101, 102, 103].map((id) => ({ id, technicalSheetId: 10, stockCenterId: 1, countedAt: '2026-12-03' }))
const report = timing.buildProductionTimingByOutputId(operations, records, '2026-12-03', '2026-12-03')
assert.equal(report.size, 2)
assert.equal(report.get(100).actualSeconds, 1800)
assert.equal(report.get(101).averageSeconds, 2700)
assert.equal(report.get(101).sampleCount, 2)
assert.equal(report.get(102), undefined)
assert.equal(timing.buildProductionTimingByOutputId(operations, records, '2026-12-04', '').size, 0)
const reportRow = (id, center, actual) => ({
  id, main: 'FICHA', secondary: '', internalId: 'PRE-10', companyId: 'PRE-10', packageId: '',
  kind: 'Pre-preparo', family: '', center, date: '03/12/2026', status: 'Produzido',
  quantity: '1', unit: 'UNIT', user: '', actualDuration: `${actual}s`,
  sortValues: { quantity: 1, actualDuration: actual, date: '2026-12-03' },
})
const globalProduction = aggregation.buildGlobalStockReportRows('PRODUCOES', [
  reportRow('a', 'BAR 1', 1800), reportRow('b', 'BAR 2', 3600),
])
assert.equal(globalProduction.length, 1)
assert.equal(globalProduction[0].averageDuration, '45min (n=2)')
assert.equal(globalProduction[0].actualDuration, '-')
const suggestion = aggregation.buildGlobalStockReportRows('SUGESTAO_MINIMO', [
  { ...reportRow('a', 'BAR 1', 0), minimum: '24h', sortValues: { date: '2026-12-03', minimum: 86400 } },
  { ...reportRow('b', 'BAR 2', 0), minimum: '24h', sortValues: { date: '2026-12-03', minimum: 86400 } },
])
assert.equal(suggestion[0].minimum, '24h')
assert.equal(suggestion[0].sortValues.minimum, 86400)
console.log('PASS durações, compatibilidade legada, mínimo fracionário e média de operações únicas')
