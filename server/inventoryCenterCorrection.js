const { lockedTransaction } = require('./production')
const { lockInventoryRow } = require('./inventorySessionSafety')

function fail(message, statusCode = 409) {
  throw Object.assign(new Error(message), { statusCode })
}

function validateRequest(inventoryId, body) {
  const { companyId, sourceCenterId, targetCenterId, countedAt, expectedSessionIds, expectedCountTotal } = body ?? {}
  if (![inventoryId, companyId, sourceCenterId, targetCenterId, expectedCountTotal].every(Number.isSafeInteger) ||
      inventoryId <= 0 || companyId <= 0 || sourceCenterId <= 0 || targetCenterId <= 0 ||
      sourceCenterId === targetCenterId || expectedCountTotal <= 0 ||
      !/^\d{4}-\d{2}-\d{2}$/.test(countedAt) ||
      !Array.isArray(expectedSessionIds) || expectedSessionIds.length === 0 ||
      expectedSessionIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(expectedSessionIds).size !== expectedSessionIds.length) {
    fail('Parametros da correcao de centro invalidos.', 400)
  }
  return { companyId, sourceCenterId, targetCenterId, countedAt, expectedSessionIds, expectedCountTotal }
}

async function correctInventoryStockCenter(prisma, inventoryId, body, auth) {
  const input = validateRequest(inventoryId, body)
  return lockedTransaction(prisma, async (tx) => {
    await lockInventoryRow(tx, inventoryId)
    const inventory = await tx.appInventoryRecord.findUnique({ where: { id: inventoryId } })
    if (!inventory || inventory.companyId !== input.companyId || inventory.stockCenterId !== input.sourceCenterId ||
        inventory.countedAt !== input.countedAt) {
      fail('Inventario nao corresponde ao escopo esperado.')
    }

    const centers = await tx.appStockCenterRecord.findMany({
      where: { id: { in: [input.sourceCenterId, input.targetCenterId] } },
      select: { id: true, companyId: true, name: true, isActive: true },
    })
    if (centers.length !== 2 || centers.some((center) => center.companyId !== input.companyId || !center.isActive)) {
      fail('Centros de estoque inexistentes, inativos ou de outra empresa.')
    }
    const collision = await tx.appInventoryRecord.findFirst({
      where: { id: { not: inventoryId }, companyId: input.companyId,
        stockCenterId: input.targetCenterId, countedAt: input.countedAt },
      select: { id: true },
    })
    if (collision) fail('Ja existe inventario no centro destino para esta data.')

    const sessions = await tx.appInventoryCountSessionRecord.findMany({ where: { inventoryId } })
    const actualSessionIds = sessions.map((session) => session.id).sort((a, b) => a - b)
    const expectedSessionIds = [...input.expectedSessionIds].sort((a, b) => a - b)
    if (JSON.stringify(actualSessionIds) !== JSON.stringify(expectedSessionIds) ||
        sessions.some((session) => session.companyId !== input.companyId ||
          session.stockCenterId !== input.sourceCenterId || session.countedAt !== input.countedAt || !session.isClosed)) {
      fail('Sessoes divergentes do inventario esperado.')
    }

    const counts = await tx.appInventoryCountRecord.findMany({
      where: { OR: [{ inventoryId }, { sessionId: { in: actualSessionIds } }] },
      select: { id: true, inventoryId: true, sessionId: true, companyId: true, stockCenterId: true, countedAt: true },
    })
    if (counts.length !== input.expectedCountTotal ||
        counts.some((count) => count.inventoryId !== inventoryId || !actualSessionIds.includes(count.sessionId) ||
          count.companyId !== input.companyId || count.stockCenterId !== input.sourceCenterId ||
          count.countedAt !== input.countedAt)) {
      fail('Itens de contagem divergentes do inventario esperado.')
    }
    const [pending, activeRecordLinks, activeSessionLinks] = await Promise.all([
      tx.appPendingInventoryMovementRecord.count({ where: { inventoryId } }),
      tx.appInventoryActiveRecordLinkRecord.count({ where: { inventoryId } }),
      tx.appInventoryActiveSessionLinkRecord.count({ where: { sessionId: { in: actualSessionIds } } }),
    ])
    if (pending || activeRecordLinks || activeSessionLinks) {
      fail('Inventario ainda possui movimentos pendentes ou vinculos ativos.')
    }

    const changedCounts = await tx.appInventoryCountRecord.updateMany({
      where: { inventoryId, companyId: input.companyId, stockCenterId: input.sourceCenterId },
      data: { stockCenterId: input.targetCenterId },
    })
    const changedSessions = await tx.appInventoryCountSessionRecord.updateMany({
      where: { inventoryId, companyId: input.companyId, stockCenterId: input.sourceCenterId },
      data: { stockCenterId: input.targetCenterId },
    })
    if (changedCounts.count !== input.expectedCountTotal || changedSessions.count !== actualSessionIds.length) {
      fail('Atualizacao parcial detectada; transacao revertida.')
    }
    await tx.appInventoryRecord.update({
      where: { id: inventoryId }, data: { stockCenterId: input.targetCenterId },
    })

    const auditMax = await tx.appAuditLogRecord.aggregate({ _max: { id: true } })
    const audit = await tx.appAuditLogRecord.create({ data: {
      id: (auditMax._max.id ?? 0) + 1,
      companyId: input.companyId,
      actorUserId: null,
      actorUserName: 'ADMINISTRADOR DO SISTEMA',
      actorUsername: auth.username,
      actorRole: 'MASTER',
      actorKind: 'SYSTEM_ADMIN',
      module: 'INVENTARIO',
      actionKey: 'INVENTORY_STOCK_CENTER_CORRECTED',
      actionLabel: 'Centro do inventario corrigido',
      targetType: 'INVENTORY',
      targetId: String(inventoryId),
      targetLabel: `Inventario ${inventoryId} - ${input.countedAt}`,
      summary: `Inventario ${inventoryId} movido de ${centers.find((center) => center.id === input.sourceCenterId).name} para ${centers.find((center) => center.id === input.targetCenterId).name}.`,
      impactSummary: `${actualSessionIds.length} sessoes e ${input.expectedCountTotal} itens realocados; ${inventory.isClosed ? 'saldos dos dois centros recalculados' : 'inventario aberto sem efeito imediato no saldo'}.`,
      severity: 'CRITICAL',
      result: 'SUCCESS',
      relatedCompanyIds: [],
      occurredAt: new Date().toISOString(),
      details: { source: 'SERVER', reason: 'Correcao administrativa de centro informado incorretamente',
        inventoryId, companyId: input.companyId, countedAt: input.countedAt, wasClosed: inventory.isClosed,
        sourceCenterId: input.sourceCenterId, targetCenterId: input.targetCenterId,
        sessionIds: actualSessionIds, countIds: counts.map((count) => count.id) },
    } })
    return { inventoryId, companyId: input.companyId, sourceCenterId: input.sourceCenterId,
      targetCenterId: input.targetCenterId, sessionIds: actualSessionIds,
      countTotal: input.expectedCountTotal, auditId: audit.id }
  })
}

function registerInventoryCenterCorrectionRoute(app, prisma, requireSystemAdmin) {
  app.post('/api/inventories/:id/correct-stock-center', requireSystemAdmin, async (request, response) => {
    const inventoryId = Number(request.params.id)
    try {
      const result = await correctInventoryStockCenter(prisma, inventoryId, request.body, request.auth)
      response.json(result)
    } catch (error) {
      response.status(error.statusCode ?? 500).json({ error: error.statusCode ? error.message : 'Falha ao corrigir centro do inventario.' })
    }
  })
}

module.exports = { correctInventoryStockCenter, registerInventoryCenterCorrectionRoute }
