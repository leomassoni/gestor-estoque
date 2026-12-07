const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const express = require('express')
const cors = require('cors')
const { PrismaClient } = require('@prisma/client')
const { registerProductionRoutes, saveProductionDraft, lockedTransaction, nextInventoryMovementId } = require('./production')
const { maxPreparationDurationSeconds } = require('./preparationDuration')
const { registerManualProductionCancellationRoutes } = require('./manualProductionCancellation')
const { registerSalesImportRoutes } = require('./salesImports')
const { registerUserManagementRoutes } = require('./userManagement')
const { assertInventorySessionWritable, lockInventoryRow, deleteInventorySessionWithAudit } = require('./inventorySessionSafety')
const { registerInventoryCenterCorrectionRoute } = require('./inventoryCenterCorrection')
const {
  createBillingAccessMiddleware,
  createTrialSubscriptionForCompany,
  ensureBillingDefaults,
  registerBillingRoutes,
  registerBillingWebhook,
} = require('./billing')

loadEnvFile(path.join(__dirname, '.env'))
loadEnvFile(process.env.GESTOR_ESTOQUE_PRIVATE_ENV_FILE || path.join(os.homedir(), '.config/gestor-estoque/asaas.env'))

const prisma = new PrismaClient()
const app = express()
const port = Number(process.env.PORT || 4000)
const clientDistPath = path.resolve(__dirname, '..', 'dist')
const billingEnabled = process.env.GESTOR_ESTOQUE_BILLING_ENABLED === 'true'
const appStateSnapshotKey = 'global'
const companiesStorageKey = 'gestor-estoque:companies'
const usersStorageKey = 'gestor-estoque:users'
const accessProfilesStorageKey = 'gestor-estoque:access-profiles'
const stockModuleSettingsStorageKey = 'gestor-estoque:stock-module-settings'
const stockCentersStorageKey = 'gestor-estoque:stock-centers'
const productsStorageKey = 'gestor-estoque:products'
const serviceItemsStorageKey = 'gestor-estoque:service-items'
const technicalSheetsStorageKey = 'gestor-estoque:technical-sheets'

async function requiresPreparationDurationClient(companyId) {
  if (!Number.isInteger(companyId)) return false
  const sheet = await prisma.appTechnicalSheetRecord.findFirst({
    where: {
      kind: 'PREPARO', isActive: true,
      preparationDurationSeconds: { lt: 86400 },
      OR: [{ ownerCompanyId: companyId }, { companyId }, { sharedCompanyIds: { has: companyId } }],
    },
    select: { id: true },
  })
  return sheet !== null
}
const requisitionsStorageKey = 'gestor-estoque:requisitions'
const requisitionNotificationsStorageKey = 'gestor-estoque:requisition-notifications'
const manualProductionRequestsStorageKey = 'gestor-estoque:manual-production-requests'
const productionInProgressDraftsStorageKey = 'gestor-estoque:production-in-progress-drafts'
const inventoryRecordsStorageKey = 'gestor-estoque:inventory-records'
const inventoryCountSessionsStorageKey = 'gestor-estoque:inventory-count-sessions'
const inventoryCountsStorageKey = 'gestor-estoque:inventory-counts'
const pendingInventoryMovementsStorageKey = 'gestor-estoque:pending-inventory-movements'
const inventoryStorageLocationsStorageKey = 'gestor-estoque:inventory-storage-locations'
const inventoryActiveRecordsStorageKey = 'gestor-estoque:inventory-active-records'
const inventoryActiveSessionsStorageKey = 'gestor-estoque:inventory-active-sessions'
const defaultFlavorProfileNames = ['Doce', 'Azedo', 'Amargo', 'Salgado', 'Umami']
const technicalSheetListSelect = {
  id: true,
  companyId: true,
  ownerCompanyId: true,
  sharedCompanyIds: true,
  kind: true,
  productId: true,
  companyProductId: true,
  companyProductIdsByCompanyId: true,
  companyProductIdAliasesByCompanyId: true,
  name: true,
  family: true,
  subfamily: true,
  sectors: true,
  outputQuantity: true,
  outputUnit: true,
  densitySampleVolume: true,
  densitySampleWeight: true,
  yieldDifferenceDestination: true,
  yieldDifferenceByproductName: true,
  yieldDifferenceByproductTechnicalSheetId: true,
  targetPh: true,
  targetBrix: true,
  portionSize: true,
  colorTagOne: true,
  colorTagTwo: true,
  desiredCmvPercentage: true,
  dilutionRatePercentage: true,
  finalSalePrice: true,
  finalSalePricesByCompanyId: true,
  flavorProfileRatings: true,
  flavorSweet: true,
  flavorSour: true,
  flavorBitter: true,
  flavorSalty: true,
  flavorUmami: true,
  storytelling: true,
  salesArguments: true,
  harmonization: true,
  preparationMode: true,
  preparationLeadTimeDays: true,
  preparationDurationSeconds: true,
  shelfLifeRoom: true,
  shelfLifeRefrigerated: true,
  shelfLifeFrozen: true,
  productionCenters: true,
  supplyRoutes: true,
  ingredients: true,
  garnishIngredients: true,
  serviceItems: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
}
const maxInt32Id = 2147483647
const technicalSheetIdAllocationLockKey = 74261001
const catalogIdAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const passwordHashPrefix = 'scrypt'
const authTokenTtlMs = 1000 * 60 * 60 * 12
const systemAdminUsername = process.env.SYSTEM_ADMIN_USERNAME || 'igarape.aeb'
const systemAdminPassword = process.env.SYSTEM_ADMIN_PASSWORD || 'Leo180613*'
const authTokenSecret =
  process.env.AUTH_TOKEN_SECRET ||
  process.env.SESSION_SECRET ||
  crypto
    .createHash('sha256')
    .update(`gestor-estoque:${process.env.DATABASE_URL || 'local-development'}`)
    .digest('hex')
let hasSeededAppAdminRecords = false
let hasSeededAppStockCenterRecords = false
let hasSeededAppCatalogRecords = false
let hasSeededAppRequisitionRecords = false
let hasSeededAppProductionRecords = false
let hasSeededAppInventoryRecords = false
const defaultFlavorProfilesSeededCompanyIds = new Set()
const defaultFlavorProfilesSeedPromises = new Map()
let hasSanitizedLegacyEntitySnapshotIds = false

function buildCorsOptions() {
  const configuredOrigins = [
    process.env.CORS_ORIGIN,
    process.env.CORS_ORIGINS,
    process.env.PUBLIC_APP_URL,
    process.env.APP_BASE_URL,
    process.env.RENDER_EXTERNAL_URL,
  ]
    .filter(Boolean)
    .join(',')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  const allowedOrigins = new Set([
    ...configuredOrigins,
    'http://localhost:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
    'https://gestor-estoque-zqw9.onrender.com',
  ])

  return {
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true)
        return
      }
      callback(new Error('Origem nao autorizada pelo CORS.'))
    },
  }
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString('base64url')
}

function base64UrlJson(value) {
  return base64UrlEncode(JSON.stringify(value))
}

function signAuthPayload(payloadSegment) {
  return crypto.createHmac('sha256', authTokenSecret).update(payloadSegment).digest('base64url')
}

function createAuthToken(payload) {
  const now = Date.now()
  const tokenPayload = {
    ...payload,
    iat: now,
    exp: now + authTokenTtlMs,
  }
  const payloadSegment = base64UrlJson(tokenPayload)
  return `${payloadSegment}.${signAuthPayload(payloadSegment)}`
}

function verifyAuthToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) {
    return null
  }

  const [payloadSegment, signature] = token.split('.')
  if (!payloadSegment || !signature) {
    return null
  }

  const expectedSignature = signAuthPayload(payloadSegment)
  const signatureBuffer = Buffer.from(signature)
  const expectedBuffer = Buffer.from(expectedSignature)
  if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
    return null
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'))
    if (!payload || typeof payload !== 'object' || typeof payload.exp !== 'number' || payload.exp < Date.now()) {
      return null
    }
    return payload
  } catch {
    return null
  }
}

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('base64url')
    crypto.scrypt(password, salt, 64, (error, derivedKey) => {
      if (error) {
        reject(error)
        return
      }
      resolve(`${passwordHashPrefix}:${salt}:${derivedKey.toString('base64url')}`)
    })
  })
}

async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') {
    return false
  }

  const [prefix, salt, storedKey] = storedHash.split(':')
  if (prefix !== passwordHashPrefix || !salt || !storedKey) {
    return false
  }

  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, derivedKey) => {
      if (error) {
        reject(error)
        return
      }
      const storedBuffer = Buffer.from(storedKey, 'base64url')
      const derivedBuffer = Buffer.from(derivedKey.toString('base64url'), 'base64url')
      resolve(storedBuffer.length === derivedBuffer.length && crypto.timingSafeEqual(storedBuffer, derivedBuffer))
    })
  })
}

function sanitizeAppUserRecord(user) {
  if (!user) {
    return null
  }

  const { passwordHash: _passwordHash, ...safeUser } = user
  return {
    ...safeUser,
    password: '',
    memberships: Array.isArray(user.memberships) ? user.memberships : [],
  }
}

function getAppUserCompanyIds(user) {
  if (!user) {
    return []
  }

  return Array.from(
    new Set(
      [
        ...(Array.isArray(user.companyIds) ? user.companyIds : []),
        ...(typeof user.companyId === 'number' ? [user.companyId] : []),
        ...(Array.isArray(user.memberships)
          ? user.memberships.filter((membership) => membership.isActive !== false).map((membership) => membership.companyId)
          : []),
      ].filter((companyId) => typeof companyId === 'number'),
    ),
  )
}

async function requireApiAuth(request, response, next) {
  const authorization = request.headers.authorization || ''
  const match = authorization.match(/^Bearer\s+(.+)$/i)
  const payload = match ? verifyAuthToken(match[1]) : null

  if (!payload) {
    response.status(401).json({ error: 'Autenticacao obrigatoria.' })
    return
  }

  if (payload.kind === 'systemAdmin') {
    request.auth = { kind: 'systemAdmin', username: payload.username }
    next()
    return
  }

  if (payload.kind === 'appUser') {
    const userId = parseIntegerParam(payload.userId)
    if (userId === null) {
      response.status(401).json({ error: 'Sessao invalida.' })
      return
    }

    const user = await prisma.appUserRecord.findUnique({
      where: { id: userId },
      include: { memberships: true },
    })
    if (!user || !user.isActive || user.username !== payload.username) {
      response.status(401).json({ error: 'Usuario inativo ou inexistente.' })
      return
    }

    request.auth = { kind: 'appUser', user }
    next()
    return
  }

  response.status(401).json({ error: 'Sessao invalida.' })
}

function requireSystemAdmin(request, response, next) {
  if (request.auth?.kind === 'systemAdmin') {
    next()
    return
  }

  response.status(403).json({ error: 'Acesso restrito ao administrador master.' })
}

function userCanAccessCompany(user, companyId) {
  return getAppUserCompanyIds(user).includes(companyId)
}

app.use(cors(buildCorsOptions()))
app.use(express.json({ limit: '5mb' }))
app.use('/api', (_request, response, next) => {
  response.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  response.set('Pragma', 'no-cache')
  response.set('Expires', '0')
  next()
})

if (billingEnabled) {
  registerBillingWebhook(app, prisma)
}

app.get('/api/health', async (_request, response) => {
  await prisma.$queryRaw`SELECT 1`
  response.json({ ok: true })
})

app.get('/api/bootstrap', async (_request, response) => {
  const [companies, establishments, products, memberships, stockMovements] = await Promise.all([
    prisma.company.count(),
    prisma.establishment.count(),
    prisma.product.count(),
    prisma.membership.count(),
    prisma.stockMovement.count(),
  ])

  response.json({
    app: 'gestor-estoque',
    mode: 'bootstrap',
    counts: {
      companies,
      establishments,
      products,
      memberships,
      stockMovements,
    },
  })
})

app.post('/api/auth/login', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  if (billingEnabled) {
    await ensureBillingDefaults(prisma)
  }
  const username = typeof request.body?.username === 'string' ? request.body.username.trim() : ''
  const password = typeof request.body?.password === 'string' ? request.body.password : ''

  if (!username || !password) {
    response.status(400).json({ error: 'Login e senha sao obrigatorios.' })
    return
  }

  if (username === systemAdminUsername && password === systemAdminPassword) {
    const companies = await prisma.appCompanyRecord.findMany({
      orderBy: [{ tradeName: 'asc' }, { id: 'asc' }],
    })
    response.json({
      token: createAuthToken({ kind: 'systemAdmin', username: systemAdminUsername }),
      session: {
        kind: 'systemAdmin',
        user: {
          username: systemAdminUsername,
          fullName: 'Igarape A&B Master',
        },
      },
      companies,
    })
    return
  }

  const user = await prisma.appUserRecord.findUnique({
    where: { username },
    include: { memberships: true },
  })

  if (!user) {
    response.status(401).json({ error: 'Login ou senha invalidos.' })
    return
  }

  if (!user.isActive) {
    response.status(403).json({ error: 'Este usuario esta inativo.' })
    return
  }

  let isPasswordValid = false
  if (user.passwordHash) {
    isPasswordValid = await verifyPassword(password, user.passwordHash)
  } else if (user.password === password) {
    isPasswordValid = true
    await prisma.appUserRecord.update({
      where: { id: user.id },
      data: {
        password: '',
        passwordHash: await hashPassword(password),
      },
    })
  }

  if (!isPasswordValid) {
    response.status(401).json({ error: 'Login ou senha invalidos.' })
    return
  }

  const refreshedUser = await prisma.appUserRecord.findUnique({
    where: { id: user.id },
    include: { memberships: true },
  })
  const safeUser = sanitizeAppUserRecord(refreshedUser)
  const companyIds = getAppUserCompanyIds(refreshedUser)
  const companies = await prisma.appCompanyRecord.findMany({
    where: { id: { in: companyIds } },
    orderBy: [{ tradeName: 'asc' }, { id: 'asc' }],
  })

  response.json({
    token: createAuthToken({ kind: 'appUser', userId: user.id, username: user.username }),
    session: {
      kind: 'appUser',
      user: safeUser,
    },
    companies,
  })
})

app.use('/api', requireApiAuth)
registerInventoryCenterCorrectionRoute(app, prisma, requireSystemAdmin)
if (billingEnabled) {
  app.use('/api', createBillingAccessMiddleware(prisma))
}

app.get('/api/auth/session', async (request, response) => {
  if (billingEnabled) {
    await ensureBillingDefaults(prisma)
  }
  if (request.auth?.kind === 'systemAdmin') {
    const companies = await prisma.appCompanyRecord.findMany({
      orderBy: [{ tradeName: 'asc' }, { id: 'asc' }],
    })
    response.json({
      session: {
        kind: 'systemAdmin',
        user: {
          username: systemAdminUsername,
          fullName: 'Igarape A&B Master',
        },
      },
      companies,
    })
    return
  }

  const safeUser = sanitizeAppUserRecord(request.auth?.user)
  const companyIds = getAppUserCompanyIds(request.auth?.user)
  const companies = await prisma.appCompanyRecord.findMany({
    where: { id: { in: companyIds } },
    orderBy: [{ tradeName: 'asc' }, { id: 'asc' }],
  })

  response.json({
    session: {
      kind: 'appUser',
      user: safeUser,
    },
    companies,
  })
})

app.get('/api/state', requireSystemAdmin, async (_request, response) => {
  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })

  response.json({
    app: 'gestor-estoque',
    mode: 'state',
    snapshot: snapshot
      ? {
          payload: snapshot.payload,
          updatedAt: snapshot.updatedAt.toISOString(),
        }
      : null,
  })
})

async function handleAppStateUpsert(request, response) {
  const payload = request.body?.payload

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    response.status(400).json({ error: 'Payload de estado invalido.' })
    return
  }

  const snapshot = await prisma.appStateSnapshot.upsert({
    where: { key: appStateSnapshotKey },
    create: {
      key: appStateSnapshotKey,
      payload,
    },
    update: {
      payload,
    },
  })

  response.json({
    ok: true,
    updatedAt: snapshot.updatedAt.toISOString(),
  })
}

app.put('/api/state', requireSystemAdmin, handleAppStateUpsert)
app.post('/api/state', requireSystemAdmin, handleAppStateUpsert)

if (billingEnabled) {
  registerBillingRoutes(app, prisma, { requireSystemAdmin })
}

app.get('/api/companies', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const userScopeCompanyIds = request.auth?.kind === 'appUser' ? getAppUserCompanyIds(request.auth.user) : null
  const companies = await prisma.appCompanyRecord.findMany({
    where: userScopeCompanyIds ? { id: { in: userScopeCompanyIds } } : undefined,
    orderBy: [{ tradeName: 'asc' }, { id: 'asc' }],
  })
  response.json({ companies })
})

async function syncCompanyLinkedCompanyIds(transaction, companyId, linkedCompanyIds) {
  const allCompanies = await transaction.appCompanyRecord.findMany({
    select: { id: true, linkedCompanyIds: true },
  })
  const validCompanyIds = new Set(allCompanies.map((record) => record.id))
  const nextLinkedCompanyIds = Array.from(
    new Set(
      linkedCompanyIds.filter((linkedCompanyId) => linkedCompanyId !== companyId && validCompanyIds.has(linkedCompanyId)),
    ),
  ).sort((left, right) => left - right)

  await transaction.appCompanyRecord.update({
    where: { id: companyId },
    data: { linkedCompanyIds: nextLinkedCompanyIds },
  })

  await transaction.appCatalogSharingSaleFeeRecord.deleteMany({
    where: {
      OR: [
        { ownerCompanyId: companyId, targetCompanyId: { notIn: nextLinkedCompanyIds } },
        { targetCompanyId: companyId, ownerCompanyId: { notIn: nextLinkedCompanyIds } },
      ],
    },
  })

  for (const company of allCompanies) {
    if (company.id === companyId) {
      continue
    }

    const shouldLink = nextLinkedCompanyIds.includes(company.id)
    const currentLinkedCompanyIds = Array.isArray(company.linkedCompanyIds) ? company.linkedCompanyIds : []
    const nextCompanyLinkedIds = shouldLink
      ? Array.from(new Set([...currentLinkedCompanyIds, companyId])).sort((left, right) => left - right)
      : currentLinkedCompanyIds.filter((linkedCompanyId) => linkedCompanyId !== companyId)

    if (JSON.stringify(nextCompanyLinkedIds) === JSON.stringify(currentLinkedCompanyIds)) {
      continue
    }

    await transaction.appCompanyRecord.update({
      where: { id: company.id },
      data: { linkedCompanyIds: nextCompanyLinkedIds },
    })
  }
}

async function getCompanyLinkScopeIdsFromDatabase(companyId) {
  const companies = await prisma.appCompanyRecord.findMany({
    select: { id: true, linkedCompanyIds: true },
  })
  const visitedCompanyIds = new Set()
  const pendingCompanyIds = [companyId]

  while (pendingCompanyIds.length > 0) {
    const currentCompanyId = pendingCompanyIds.shift() ?? null
    if (currentCompanyId === null || visitedCompanyIds.has(currentCompanyId)) {
      continue
    }

    visitedCompanyIds.add(currentCompanyId)
    const currentCompany = companies.find((item) => item.id === currentCompanyId) ?? null
    const linkedCompanyIds = currentCompany?.linkedCompanyIds.filter((linkedCompanyId) => linkedCompanyId !== currentCompanyId) ?? []
    const reverseLinkedCompanyIds = companies
      .filter((item) => item.id !== currentCompanyId && item.linkedCompanyIds.includes(currentCompanyId))
      .map((item) => item.id)

    const neighborCompanyIds = [...linkedCompanyIds, ...reverseLinkedCompanyIds]
    neighborCompanyIds.forEach((linkedCompanyId) => {
      if (!visitedCompanyIds.has(linkedCompanyId)) {
        pendingCompanyIds.push(linkedCompanyId)
      }
    })
  }

  return Array.from(visitedCompanyIds).sort((left, right) => left - right)
}

app.post('/api/companies', async (request, response) => {
  if (billingEnabled) {
    await ensureBillingDefaults(prisma)
  }
  const company = normalizeCompanyPayload(request.body)
  if (!company) {
    response.status(400).json({ error: 'Payload de empresa invalido.' })
    return
  }

  const saved = await prisma.$transaction(async (transaction) => {
    await transaction.appCompanyRecord.upsert({
      where: { id: company.id },
      create: company,
      update: company,
    })
    await syncCompanyLinkedCompanyIds(transaction, company.id, company.linkedCompanyIds)
    return transaction.appCompanyRecord.findUnique({ where: { id: company.id } })
  })
  if (billingEnabled) {
    await createTrialSubscriptionForCompany(prisma, saved.id)
  }
  response.json({ company: saved })
})

app.put('/api/companies/:id', async (request, response) => {
  const companyId = parseIntegerParam(request.params.id)
  const company = normalizeCompanyPayload({ ...request.body, id: companyId })
  if (companyId === null || !company) {
    response.status(400).json({ error: 'Payload de empresa invalido.' })
    return
  }

  const saved = await prisma.$transaction(async (transaction) => {
    await transaction.appCompanyRecord.upsert({
      where: { id: companyId },
      create: company,
      update: company,
    })
    await syncCompanyLinkedCompanyIds(transaction, companyId, company.linkedCompanyIds)
    return transaction.appCompanyRecord.findUnique({ where: { id: companyId } })
  })
  response.json({ company: saved })
})

app.delete('/api/companies/:id', async (request, response) => {
  const companyId = parseIntegerParam(request.params.id)
  if (companyId === null) {
    response.status(400).json({ error: 'Empresa invalida.' })
    return
  }

  const linkedUsers = await prisma.appUserRecord.findMany({
    where: {
      OR: [{ companyId }, { companyIds: { has: companyId } }],
    },
  })

  await prisma.$transaction(async (transaction) => {
    const linkedCompanies = await transaction.appCompanyRecord.findMany({
      where: { linkedCompanyIds: { has: companyId } },
    })
    const sharedTechnicalSheets = await transaction.appTechnicalSheetRecord.findMany({
      where: { sharedCompanyIds: { has: companyId } },
      select: { id: true, sharedCompanyIds: true },
    })

    for (const user of linkedUsers) {
      const nextCompanyIds = user.companyIds.filter((id) => id !== companyId)
      const nextCompanyId = user.companyId === companyId ? nextCompanyIds[0] ?? null : user.companyId

      if (nextCompanyIds.length === 0 && nextCompanyId === null) {
        await transaction.appUserRecord.delete({ where: { id: user.id } })
        continue
      }

      await transaction.appUserRecord.update({
        where: { id: user.id },
        data: {
          companyIds: nextCompanyIds,
          companyId: nextCompanyId,
        },
      })
    }

    await Promise.all(
      linkedCompanies.map((company) =>
        transaction.appCompanyRecord.update({
          where: { id: company.id },
          data: {
            linkedCompanyIds: company.linkedCompanyIds.filter((linkedCompanyId) => linkedCompanyId !== companyId),
          },
        }),
      ),
    )

    await Promise.all(
      sharedTechnicalSheets.map((sheet) =>
        transaction.appTechnicalSheetRecord.update({
          where: { id: sheet.id },
          data: {
            sharedCompanyIds: sheet.sharedCompanyIds.filter((linkedCompanyId) => linkedCompanyId !== companyId),
          },
        }),
      ),
    )

    await transaction.appAccessProfileRecord.deleteMany({ where: { companyId } })
    await transaction.appStockModuleSettingsRecord.deleteMany({ where: { companyId } })
    await transaction.appCatalogSharingSaleFeeRecord.deleteMany({
      where: {
        OR: [{ ownerCompanyId: companyId }, { targetCompanyId: companyId }],
      },
    })
    await transaction.appAuditLogRecord.deleteMany({ where: { companyId } })
    await transaction.appStockCenterRecord.deleteMany({ where: { companyId } })
    await transaction.appSalesImportTemplateRecord.deleteMany({ where: { companyId } })
    await transaction.appSalesImportBatchRecord.deleteMany({ where: { companyId } })
    await transaction.appSalesImportRowRecord.deleteMany({ where: { companyId } })
    await transaction.appSalesConsumptionRecord.deleteMany({ where: { companyId } })
    await transaction.appSalesPostingOperationRecord.deleteMany({ where: { companyId } })
    await transaction.appSalesPostingSettingsRecord.deleteMany({ where: { companyId } })
    await transaction.appBillingEventRecord.deleteMany({ where: { companyId } })
    await transaction.appBillingPaymentRecord.deleteMany({ where: { companyId } })
    await transaction.appCompanySubscriptionRecord.deleteMany({ where: { companyId } })
    await transaction.appRequisitionNotificationRecord.deleteMany({ where: { companyId } })
    await transaction.appUserCompanyMembershipRecord.deleteMany({ where: { companyId } })
    await transaction.appRequisitionRecord.deleteMany({ where: { companyId } })
    await transaction.appProductionDraftRecord.deleteMany({ where: { companyId } })
    await transaction.appManualProductionRequestRecord.deleteMany({ where: { companyId } })
    await transaction.appPendingInventoryMovementRecord.deleteMany({ where: { companyId } })
    await transaction.appInventoryActiveSessionLinkRecord.deleteMany({ where: { companyId } })
    await transaction.appInventoryActiveRecordLinkRecord.deleteMany({ where: { companyId } })
    await transaction.appInventoryCountRecord.deleteMany({ where: { companyId } })
    await transaction.appInventoryCountSessionRecord.deleteMany({ where: { companyId } })
    await transaction.appInventoryRecord.deleteMany({ where: { companyId } })
    await transaction.appInventoryStorageLocationRecord.deleteMany({ where: { companyId } })
    await transaction.appProductRecord.deleteMany({ where: { companyId } })
    await transaction.appServiceItemRecord.deleteMany({ where: { OR: [{ companyId }, { ownerCompanyId: companyId }] } })
    await transaction.appTechnicalSheetRecord.deleteMany({ where: { companyId } })
    await transaction.appCompanyRecord.deleteMany({ where: { id: companyId } })
  })

  response.json({ ok: true })
})

app.get('/api/access-profiles', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const scopedCompanyIds = companyId === null ? null : await getCompanyLinkScopeIdsFromDatabase(companyId)
  const accessProfiles = await prisma.appAccessProfileRecord.findMany({
    where: scopedCompanyIds === null ? undefined : { companyId: { in: scopedCompanyIds } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  response.json({ accessProfiles })
})

app.post('/api/access-profiles', async (request, response) => {
  const accessProfile = normalizeAccessProfilePayload(request.body)
  if (!accessProfile) {
    response.status(400).json({ error: 'Payload de perfil de acesso invalido.' })
    return
  }

  const saved = await prisma.appAccessProfileRecord.upsert({
    where: { id: accessProfile.id },
    create: accessProfile,
    update: accessProfile,
  })
  response.json({ accessProfile: saved })
})

app.put('/api/access-profiles/:id', async (request, response) => {
  const accessProfileId = parseIntegerParam(request.params.id)
  const accessProfile = normalizeAccessProfilePayload({ ...request.body, id: accessProfileId })
  if (accessProfileId === null || !accessProfile) {
    response.status(400).json({ error: 'Payload de perfil de acesso invalido.' })
    return
  }

  const saved = await prisma.appAccessProfileRecord.upsert({
    where: { id: accessProfileId },
    create: accessProfile,
    update: accessProfile,
  })
  response.json({ accessProfile: saved })
})

app.delete('/api/access-profiles/:id', async (request, response) => {
  const accessProfileId = parseIntegerParam(request.params.id)
  if (accessProfileId === null) {
    response.status(400).json({ error: 'Perfil invalido.' })
    return
  }

  await prisma.$transaction([
    prisma.appUserRecord.updateMany({
      where: { accessProfileId },
      data: { accessProfileId: null },
    }),
    prisma.appUserCompanyMembershipRecord.updateMany({
      where: { accessProfileId },
      data: { accessProfileId: null },
    }),
    prisma.appAccessProfileRecord.deleteMany({ where: { id: accessProfileId } }),
  ])
  await removeProfileIdFromStockModuleSettings(accessProfileId)

  response.json({ ok: true })
})

app.get('/api/users', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  if (request.auth?.kind === 'appUser' && companyId !== null && !userCanAccessCompany(request.auth.user, companyId)) {
    response.status(403).json({ error: 'Empresa fora do escopo do usuario.' })
    return
  }
  const userScopeCompanyIds = request.auth?.kind === 'appUser' ? getAppUserCompanyIds(request.auth.user) : null
  const users = await prisma.appUserRecord.findMany({
    where:
      companyId === null
        ? userScopeCompanyIds
          ? {
              OR: [
                { companyId: { in: userScopeCompanyIds } },
                { companyIds: { hasSome: userScopeCompanyIds } },
                { memberships: { some: { companyId: { in: userScopeCompanyIds }, isActive: true } } },
              ],
            }
          : undefined
        : {
            OR: [
              { companyId },
              { companyIds: { has: companyId } },
              { memberships: { some: { companyId, isActive: true } } },
            ],
          },
    orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    include: { memberships: true },
  })
  response.json({ users: users.map(sanitizeAppUserRecord) })
})

registerUserManagementRoutes(app, prisma, {
  normalizeUserPayload, hashPassword, sanitizeAppUserRecord, getAppUserCompanyIds,
})

app.get('/api/stock-module-settings', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const stockModuleSettings = await prisma.appStockModuleSettingsRecord.findMany({
    where: companyId === null ? undefined : { companyId },
  })
  response.json({ stockModuleSettings })
})

app.put('/api/stock-module-settings/:companyId', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const stockModuleSettings = normalizeStockModuleSettingsPayload({ ...request.body, companyId })
  if (companyId === null || !stockModuleSettings) {
    response.status(400).json({ error: 'Payload de configuracoes de estoque invalido.' })
    return
  }

  const saved = await prisma.appStockModuleSettingsRecord.upsert({
    where: { companyId },
    create: stockModuleSettings,
    update: stockModuleSettings,
  })
  response.json({ stockModuleSettings: saved })
})

app.get('/api/catalog-sharing-sale-fees', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const ownerCompanyId = parseIntegerParam(request.query.ownerCompanyId)
  const targetCompanyId = parseIntegerParam(request.query.targetCompanyId)
  const records = await prisma.appCatalogSharingSaleFeeRecord.findMany({
    where: {
      ...(ownerCompanyId === null ? {} : { ownerCompanyId }),
      ...(targetCompanyId === null ? {} : { targetCompanyId }),
    },
    orderBy: [{ ownerCompanyId: 'asc' }, { targetCompanyId: 'asc' }],
  })
  const companies = await prisma.appCompanyRecord.findMany({
    select: { id: true, linkedCompanyIds: true },
  })
  const companyById = new Map(companies.map((company) => [company.id, company]))
  const linkedRecords = records.filter((record) =>
    areCompanyRecordsLinked(companyById, record.ownerCompanyId, record.targetCompanyId),
  )
  response.json({ catalogSharingSaleFees: linkedRecords })
})

app.put('/api/catalog-sharing-sale-fees/:ownerCompanyId/:targetCompanyId', async (request, response) => {
  const ownerCompanyId = parseIntegerParam(request.params.ownerCompanyId)
  const targetCompanyId = parseIntegerParam(request.params.targetCompanyId)
  const normalized = normalizeCatalogSharingSaleFeePayload({
    ...request.body,
    ownerCompanyId,
    targetCompanyId,
  })

  if (ownerCompanyId === null || targetCompanyId === null || !normalized) {
    response.status(400).json({ error: 'Payload de taxa de compartilhamento invalido.' })
    return
  }

  const companies = await prisma.appCompanyRecord.findMany({
    where: { id: { in: [ownerCompanyId, targetCompanyId] } },
    select: { id: true, linkedCompanyIds: true },
  })
  const companyById = new Map(companies.map((company) => [company.id, company]))
  if (!areCompanyRecordsLinked(companyById, ownerCompanyId, targetCompanyId)) {
    response.status(400).json({ error: 'As empresas informadas nao estao vinculadas para compartilhamento.' })
    return
  }

  const percentage = Number.parseFloat(normalized.preparationSaleFeePercentage)
  if (!Number.isFinite(percentage) || percentage <= 0) {
    await prisma.appCatalogSharingSaleFeeRecord.deleteMany({
      where: { ownerCompanyId, targetCompanyId },
    })
    response.json({ catalogSharingSaleFee: null })
    return
  }

  const saved = await prisma.appCatalogSharingSaleFeeRecord.upsert({
    where: {
      ownerCompanyId_targetCompanyId: {
        ownerCompanyId,
        targetCompanyId,
      },
    },
    create: normalized,
    update: normalized,
  })
  response.json({ catalogSharingSaleFee: saved })
})

app.get('/api/audit-logs', async (_request, response) => {
  const auditLogs = await prisma.appAuditLogRecord.findMany({
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ auditLogs })
})

app.post('/api/audit-logs', async (request, response) => {
  const saved = await createRecordWithServerId(
    prisma.appAuditLogRecord,
    normalizeAuditLogPayload,
    request.body,
  )
  if (!saved) {
    response.status(400).json({ error: 'Payload de auditoria invalido.' })
    return
  }

  response.json({ auditLog: saved })
})

app.get('/api/stock-centers', async (request, response) => {
  await ensureAppStockCenterRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const stockCenters = await prisma.appStockCenterRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  response.json({ stockCenters })
})

app.get('/api/flavor-profiles', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  await ensureDefaultFlavorProfiles(companyId)
  const flavorProfiles = await prisma.appFlavorProfileRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  response.json({ flavorProfiles })
})

app.post('/api/flavor-profiles', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const flavorProfile = normalizeFlavorProfilePayload(request.body)
  if (!flavorProfile) {
    response.status(400).json({ error: 'Payload de perfil de sabor invalido.' })
    return
  }

  const saved = await prisma.appFlavorProfileRecord.upsert({
    where: { id: flavorProfile.id },
    create: flavorProfile,
    update: flavorProfile,
  })
  response.json({ flavorProfile: saved })
})

app.put('/api/flavor-profiles/:id', async (request, response) => {
  await ensureAppAdminRecordsSeeded()
  const flavorProfileId = normalizeRegistrationText(String(request.params.id ?? ''))
  const flavorProfile = normalizeFlavorProfilePayload({ ...request.body, id: flavorProfileId })
  if (!flavorProfileId || !flavorProfile) {
    response.status(400).json({ error: 'Payload de perfil de sabor invalido.' })
    return
  }

  const saved = await prisma.appFlavorProfileRecord.upsert({
    where: { id: flavorProfileId },
    create: flavorProfile,
    update: flavorProfile,
  })
  response.json({ flavorProfile: saved })
})

app.get('/api/sales-import-templates', async (request, response) => {
  const companyId = parseIntegerParam(request.query.companyId)
  const templates = await prisma.appSalesImportTemplateRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  response.json({ templates })
})

app.post('/api/sales-import-templates', async (request, response) => {
  const template = normalizeSalesImportTemplatePayload(request.body)
  if (!template) {
    response.status(400).json({ error: 'Payload de template de importacao invalido.' })
    return
  }

  const saved = await prisma.appSalesImportTemplateRecord.upsert({
    where: { id: template.id },
    create: template,
    update: template,
  })
  response.json({ template: saved })
})

app.put('/api/sales-import-templates/:id', async (request, response) => {
  const templateId = parseIntegerParam(request.params.id)
  const template = normalizeSalesImportTemplatePayload({ ...request.body, id: templateId })
  if (templateId === null || !template) {
    response.status(400).json({ error: 'Payload de template de importacao invalido.' })
    return
  }

  const saved = await prisma.appSalesImportTemplateRecord.upsert({
    where: { id: templateId },
    create: template,
    update: template,
  })
  response.json({ template: saved })
})

app.delete('/api/sales-import-templates/:id', async (request, response) => {
  const templateId = parseIntegerParam(request.params.id)
  if (templateId === null) {
    response.status(400).json({ error: 'Template de importacao invalido.' })
    return
  }

  await prisma.appSalesImportTemplateRecord.deleteMany({ where: { id: templateId } })
  response.json({ ok: true })
})

registerSalesImportRoutes(app, prisma, {
  userCanAccessCompany, normalizeInventoryCountPayload, normalizeInventoryCountSessionPayload, serializeBigIntForJson,
  getCompanyCatalogScopeIds, isTechnicalSheetRecordVisibleForCompany,
  normalizeSalesImportBatchPayload, normalizeSalesImportRowPayload, normalizeSalesConsumptionPayload,
})

app.get('/api/sales-import-batches', async (request, response) => {
  const companyId = parseIntegerParam(request.query.companyId)
  const batches = await prisma.appSalesImportBatchRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ createdAtRecord: 'desc' }, { id: 'desc' }],
  })
  response.json({ batches })
})

app.put('/api/sales-import-batches/:id', async (request, response) => {
  const batchId = parseIntegerParam(request.params.id)
  const batch = normalizeSalesImportBatchPayload({ ...request.body, id: batchId })
  if (batchId === null || !batch) {
    response.status(400).json({ error: 'Payload de lote de importacao invalido.' })
    return
  }

  const saved = await prisma.appSalesImportBatchRecord.upsert({
    where: { id: batchId },
    create: batch,
    update: batch,
  })
  response.json({ batch: saved })
})

app.delete('/api/sales-import-batches/:id', async (request, response) => {
  const batchId = parseIntegerParam(request.params.id)
  if (batchId === null) {
    response.status(400).json({ error: 'Lote de importacao invalido.' })
    return
  }

  await prisma.$transaction([
    prisma.appSalesConsumptionRecord.deleteMany({ where: { sourceBatchId: batchId } }),
    prisma.appSalesImportRowRecord.deleteMany({ where: { batchId } }),
    prisma.appSalesImportBatchRecord.deleteMany({ where: { id: batchId } }),
  ])

  response.json({ ok: true })
})

app.get('/api/sales-import-rows', async (request, response) => {
  const batchId = parseIntegerParam(request.query.batchId)
  const rows = await prisma.appSalesImportRowRecord.findMany({
    where: batchId === null ? undefined : { batchId },
    orderBy: [{ id: 'asc' }],
  })
  response.json({ rows })
})

app.put('/api/sales-import-rows/:id', async (request, response) => {
  const rowId = parseIntegerParam(request.params.id)
  const row = normalizeSalesImportRowPayload({ ...request.body, id: rowId })
  if (rowId === null || !row) {
    response.status(400).json({ error: 'Payload de linha de importacao invalido.' })
    return
  }

  const saved = await prisma.appSalesImportRowRecord.upsert({
    where: { id: rowId },
    create: row,
    update: row,
  })
  response.json({ row: saved })
})

app.get('/api/sales-consumptions', async (request, response) => {
  const companyId = parseIntegerParam(request.query.companyId)
  const consumptions = await prisma.appSalesConsumptionRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ consumedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ consumptions })
})

app.put('/api/sales-consumptions/:id', async (request, response) => {
  const consumptionId = parseIntegerParam(request.params.id)
  const consumption = normalizeSalesConsumptionPayload({ ...request.body, id: consumptionId })
  if (consumptionId === null || !consumption) {
    response.status(400).json({ error: 'Payload de consumo importado invalido.' })
    return
  }

  const saved = await prisma.appSalesConsumptionRecord.upsert({
    where: { id: consumptionId },
    create: consumption,
    update: consumption,
  })
  response.json({ consumption: saved })
})

app.post('/api/stock-centers', async (request, response) => {
  const stockCenter = normalizeStockCenterPayload(request.body)
  if (!stockCenter) {
    response.status(400).json({ error: 'Payload de centro de estoque invalido.' })
    return
  }
  if (await requiresPreparationDurationClient(stockCenter.companyId) && request.get('x-preparation-duration-version') !== '1') {
    response.status(409).json({ error: 'Atualize a pagina para editar centros e minimos com tempos de preparo inferiores a 24h.' })
    return
  }

  const saved = await prisma.appStockCenterRecord.upsert({
    where: { id: stockCenter.id },
    create: stockCenter,
    update: stockCenter,
  })
  response.json({ stockCenter: saved })
})

app.put('/api/stock-centers/:id', async (request, response) => {
  const stockCenterId = parseIntegerParam(request.params.id)
  const stockCenter = normalizeStockCenterPayload({ ...request.body, id: stockCenterId })
  if (stockCenterId === null || !stockCenter) {
    response.status(400).json({ error: 'Payload de centro de estoque invalido.' })
    return
  }
  if (await requiresPreparationDurationClient(stockCenter.companyId) && request.get('x-preparation-duration-version') !== '1') {
    response.status(409).json({ error: 'Atualize a pagina para editar centros e minimos com tempos de preparo inferiores a 24h.' })
    return
  }

  const allowSalesImportMinimumPrune =
    request.body?.allowSalesImportMinimumPrune === true ||
    request.get('x-allow-sales-import-minimum-prune') === 'true'
  if (!allowSalesImportMinimumPrune) {
    const existing = await prisma.appStockCenterRecord.findUnique({ where: { id: stockCenterId } })
    if (existing) {
      stockCenter.minimumStocks = mergeProtectedSalesImportMinimumStocks(
        Array.isArray(existing.minimumStocks) ? existing.minimumStocks : [],
        stockCenter.minimumStocks,
      )
    }
  }

  const saved = await prisma.appStockCenterRecord.upsert({
    where: { id: stockCenterId },
    create: stockCenter,
    update: stockCenter,
  })
  response.json({ stockCenter: saved })
})

app.delete('/api/stock-centers/:id', async (request, response) => {
  const stockCenterId = parseIntegerParam(request.params.id)
  if (stockCenterId === null) {
    response.status(400).json({ error: 'Centro de estoque invalido.' })
    return
  }

  await prisma.$transaction([
    prisma.appSalesPostingSettingsRecord.deleteMany({ where: { stockCenterId } }),
    prisma.appStockCenterRecord.deleteMany({ where: { id: stockCenterId } }),
  ])
  response.json({ ok: true })
})

app.get('/api/requisitions', async (request, response) => {
  await ensureAppRequisitionRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const requisitions = await prisma.appRequisitionRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ createdAtRecord: 'desc' }, { id: 'desc' }],
  })
  response.json({ requisitions })
})

app.get('/api/deleted-requisitions', async (request, response) => {
  await ensureAppRequisitionRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const deletedRequisitions = await prisma.appDeletedRequisitionRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ deletedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ deletedRequisitions })
})

app.get('/api/requisitions/next-id', async (_request, response) => {
  await ensureAppRequisitionRecordsSeeded()
  const [requisitionIdAggregate, requisitionGroupIdAggregate, deletedRequisitionIdAggregate] = await Promise.all([
    prisma.appRequisitionRecord.aggregate({ _max: { id: true } }),
    prisma.appRequisitionRecord.aggregate({ _max: { requisitionGroupId: true } }),
    prisma.appDeletedRequisitionRecord.aggregate({ _max: { id: true } }),
  ])
  const nextId =
    Math.max(
      requisitionIdAggregate._max.id ?? 0,
      requisitionGroupIdAggregate._max.requisitionGroupId ?? 0,
      deletedRequisitionIdAggregate._max.id ?? 0,
    ) + 1
  response.json({ nextId })
})

app.post('/api/requisitions', async (request, response) => {
  const requisition = normalizeRequisitionPayload(request.body)
  if (!requisition) {
    response.status(400).json({ error: 'Payload de requisicao invalido.' })
    return
  }

  try {
    const saved = await saveRequisitionWithCancellationGuard(requisition.id, requisition, {
      allowSourceAllocationOverwrite: request.headers['x-allow-source-allocation-overwrite'] === 'true',
    })
    response.json({ requisition: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message ?? 'Erro ao salvar requisicao.' })
  }
})

app.put('/api/requisitions/:id', async (request, response) => {
  const requisitionId = parseIntegerParam(request.params.id)
  const requisition = normalizeRequisitionPayload({ ...request.body, id: requisitionId })
  if (requisitionId === null || !requisition) {
    response.status(400).json({ error: 'Payload de requisicao invalido.' })
    return
  }

  try {
    const saved = await saveRequisitionWithCancellationGuard(requisitionId, requisition, {
      allowSourceAllocationOverwrite: request.headers['x-allow-source-allocation-overwrite'] === 'true',
    })
    response.json({ requisition: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message ?? 'Erro ao salvar requisicao.' })
  }
})

app.delete('/api/requisitions/:id', async (request, response) => {
  const requisitionId = parseIntegerParam(request.params.id)
  if (requisitionId === null) {
    response.status(400).json({ error: 'Requisicao invalida.' })
    return
  }

  await prisma.$transaction(async (transaction) => {
    const existing = await transaction.appRequisitionRecord.findUnique({
      where: { id: requisitionId },
      select: { companyId: true, requisitionGroupId: true, stockCenterId: true, stockCenterName: true },
    })
    await deleteManualProductionRequestsLinkedToRequisition(transaction, {
      id: requisitionId,
      requisitionGroupId: existing?.requisitionGroupId ?? null,
    })
    await transaction.appDeletedRequisitionRecord.upsert({
      where: { id: requisitionId },
      create: {
        id: requisitionId,
        companyId: existing?.companyId ?? null,
        stockCenterId: existing?.stockCenterId ?? null,
        stockCenterName: existing?.stockCenterName ?? '',
      },
      update: {
        companyId: existing?.companyId ?? null,
        stockCenterId: existing?.stockCenterId ?? null,
        stockCenterName: existing?.stockCenterName ?? '',
        deletedAt: new Date(),
      },
    })
    await transaction.appRequisitionNotificationRecord.deleteMany({ where: { requisitionId } })
    await transaction.appRequisitionRecord.deleteMany({ where: { id: requisitionId } })
  })
  response.json({ ok: true })
})

app.get('/api/requisition-notifications', async (request, response) => {
  await ensureAppRequisitionRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const notifications = await prisma.appRequisitionNotificationRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ createdAtRecord: 'desc' }, { id: 'desc' }],
  })
  response.json({ notifications })
})

app.post('/api/requisition-notifications', async (request, response) => {
  const notification = normalizeRequisitionNotificationPayload(request.body)
  if (!notification) {
    response.status(400).json({ error: 'Payload de notificacao invalido.' })
    return
  }

  const saved = await prisma.appRequisitionNotificationRecord.upsert({
    where: { id: notification.id },
    create: notification,
    update: notification,
  })
  response.json({ notification: saved })
})

app.put('/api/requisition-notifications/:id', async (request, response) => {
  const notificationId = parseIntegerParam(request.params.id)
  const notification = normalizeRequisitionNotificationPayload({ ...request.body, id: notificationId })
  if (notificationId === null || !notification) {
    response.status(400).json({ error: 'Payload de notificacao invalido.' })
    return
  }

  const saved = await prisma.appRequisitionNotificationRecord.upsert({
    where: { id: notificationId },
    create: notification,
    update: notification,
  })
  response.json({ notification: saved })
})

app.delete('/api/requisition-notifications/:id', async (request, response) => {
  const notificationId = parseIntegerParam(request.params.id)
  if (notificationId === null) {
    response.status(400).json({ error: 'Notificacao invalida.' })
    return
  }

  await prisma.appRequisitionNotificationRecord.deleteMany({ where: { id: notificationId } })
  response.json({ ok: true })
})

app.get('/api/manual-production-requests', async (request, response) => {
  await ensureAppProductionRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const requests = await prisma.appManualProductionRequestRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ createdAtRecord: 'desc' }, { id: 'desc' }],
  })
  response.json({ manualProductionRequests: requests })
})

app.post('/api/manual-production-requests', async (request, response) => {
  const productionRequest = normalizeManualProductionRequestPayload(request.body)
  if (!productionRequest) {
    response.status(400).json({ error: 'Payload de solicitacao de producao invalido.' })
    return
  }

  const saved = await prisma.appManualProductionRequestRecord.upsert({
    where: { id: productionRequest.id },
    create: productionRequest,
    update: productionRequest,
  })
  response.json({ manualProductionRequest: saved })
})

app.put('/api/manual-production-requests/:id', async (request, response) => {
  const requestId = parseIntegerParam(request.params.id)
  const productionRequest = normalizeManualProductionRequestPayload({ ...request.body, id: requestId })
  if (requestId === null || !productionRequest) {
    response.status(400).json({ error: 'Payload de solicitacao de producao invalido.' })
    return
  }

  const saved = await prisma.appManualProductionRequestRecord.upsert({
    where: { id: requestId },
    create: productionRequest,
    update: productionRequest,
  })
  response.json({ manualProductionRequest: saved })
})

app.delete('/api/manual-production-requests/root/:companyId/:rootRequestId', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const rootRequestId = parseIntegerParam(request.params.rootRequestId)
  if (companyId === null || rootRequestId === null) {
    response.status(400).json({ error: 'Planejamento de producao invalido.' })
    return
  }

  const result = await prisma.appManualProductionRequestRecord.deleteMany({
    where: { companyId, rootRequestId },
  })
  response.json({ ok: true, deletedCount: result.count })
})

app.delete('/api/manual-production-requests/:id', async (request, response) => {
  const requestId = parseIntegerParam(request.params.id)
  if (requestId === null) {
    response.status(400).json({ error: 'Solicitacao de producao invalida.' })
    return
  }

  await prisma.appManualProductionRequestRecord.deleteMany({ where: { id: requestId } })
  response.json({ ok: true })
})

app.get('/api/production-drafts', async (request, response) => {
  await ensureAppProductionRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const drafts = await prisma.appProductionDraftRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ productionDrafts: drafts })
})

registerProductionRoutes(app, prisma, {
  normalizeProductionDraftPayload,
  normalizeInventoryCountSessionPayload,
  normalizeInventoryCountPayload,
  serializeBigIntForJson,
  userCanAccessCompany,
  parseDecimal: parseAppDecimal,
})
registerManualProductionCancellationRoutes(app, prisma, { userCanAccessCompany })

app.post('/api/production-drafts', async (request, response) => {
  const draft = normalizeProductionDraftPayload(request.body)
  if (!draft) {
    response.status(400).json({ error: 'Payload de rascunho de producao invalido.' })
    return
  }

  try {
    response.json({ productionDraft: await saveProductionDraft(prisma, draft) })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message })
  }
})

app.put('/api/production-drafts/:draftId', async (request, response) => {
  const draftId = parseIntegerParam(request.params.draftId)
  const draft = normalizeProductionDraftPayload({ ...request.body, draftId })
  if (draftId === null || !draft) {
    response.status(400).json({ error: 'Payload de rascunho de producao invalido.' })
    return
  }

  try {
    response.json({ productionDraft: await saveProductionDraft(prisma, draft) })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message })
  }
})

app.delete('/api/production-drafts/:draftId', async (request, response) => {
  const draftId = parseIntegerParam(request.params.draftId)
  if (draftId === null) {
    response.status(400).json({ error: 'Rascunho de producao invalido.' })
    return
  }

  await prisma.appProductionDraftRecord.deleteMany({ where: { draftId } })
  response.json({ ok: true })
})

app.get('/api/inventory-storage-locations', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const locations = await prisma.appInventoryStorageLocationRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ name: 'asc' }],
  })
  response.json({ inventoryStorageLocations: locations })
})

app.post('/api/inventory-storage-locations', async (request, response) => {
  const location = normalizeInventoryStorageLocationPayload(request.body)
  if (!location) {
    response.status(400).json({ error: 'Payload de local de armazenamento invalido.' })
    return
  }

  const saved = await prisma.appInventoryStorageLocationRecord.upsert({
    where: { companyId_name: { companyId: location.companyId, name: location.name } },
    create: location,
    update: location,
  })
  response.json({ inventoryStorageLocation: saved })
})

app.put('/api/inventory-storage-locations/:companyId/:name', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const previousName = normalizeRegistrationText(String(request.params.name ?? ''))
  const location = normalizeInventoryStorageLocationPayload({ ...request.body, companyId })
  if (companyId === null || !previousName || !location) {
    response.status(400).json({ error: 'Payload de local de armazenamento invalido.' })
    return
  }

  if (previousName === location.name) {
    const saved = await prisma.appInventoryStorageLocationRecord.upsert({
      where: { companyId_name: { companyId, name: location.name } },
      create: location,
      update: location,
    })
    response.json({ inventoryStorageLocation: saved })
    return
  }

  await prisma.$transaction([
    prisma.appInventoryStorageLocationRecord.deleteMany({ where: { companyId, name: previousName } }),
    prisma.appInventoryStorageLocationRecord.upsert({
      where: { companyId_name: { companyId, name: location.name } },
      create: location,
      update: location,
    }),
  ])
  response.json({ inventoryStorageLocation: location })
})

app.delete('/api/inventory-storage-locations/:companyId/:name', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const name = normalizeRegistrationText(String(request.params.name ?? ''))
  if (companyId === null || !name) {
    response.status(400).json({ error: 'Local de armazenamento invalido.' })
    return
  }

  await prisma.appInventoryStorageLocationRecord.deleteMany({ where: { companyId, name } })
  response.json({ ok: true })
})

app.get('/api/inventories', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const inventories = await prisma.appInventoryRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ inventoryRecords: inventories })
})

app.post('/api/inventories', async (request, response) => {
  const saved = await createRecordWithServerId(
    prisma.appInventoryRecord,
    normalizeInventoryPayload,
    request.body,
  )
  if (!saved) {
    response.status(400).json({ error: 'Payload de inventario invalido.' })
    return
  }

  response.json({ inventoryRecord: saved })
})

app.get('/api/inventory-active-record-links', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const links = await prisma.appInventoryActiveRecordLinkRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ companyId: 'asc' }, { userKey: 'asc' }],
  })
  response.json({ inventoryActiveRecordLinks: links })
})

app.put('/api/inventory-active-record-links/:companyId/:userKey', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const userKey = String(request.params.userKey ?? '')
  const link = normalizeInventoryActiveRecordLinkPayload({ ...request.body, companyId, userKey })
  if (companyId === null || !userKey || !link) {
    response.status(400).json({ error: 'Payload de vinculo ativo de inventario invalido.' })
    return
  }

  let saved
  try {
    saved = await prisma.$transaction(async (transaction) => {
      if (link.inventoryId !== null) {
        await lockInventoryRow(transaction, link.inventoryId)
        const inventory = await transaction.appInventoryRecord.findUnique({ where: { id: link.inventoryId } })
        if (!inventory || inventory.companyId !== companyId || inventory.isClosed) {
          throw Object.assign(new Error('Vinculo ativo exige inventario aberto da mesma empresa.'), { statusCode: 409 })
        }
      }
      return transaction.appInventoryActiveRecordLinkRecord.upsert({
        where: { companyId_userKey: { companyId, userKey } },
        create: link,
        update: link,
      })
    })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message })
    return
  }
  response.json({ inventoryActiveRecordLink: saved })
})

app.delete('/api/inventory-active-record-links/:companyId/:userKey', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const userKey = String(request.params.userKey ?? '')
  if (companyId === null || !userKey) {
    response.status(400).json({ error: 'Vinculo ativo de inventario invalido.' })
    return
  }

  await prisma.appInventoryActiveRecordLinkRecord.deleteMany({ where: { companyId, userKey } })
  response.json({ ok: true })
})

app.put('/api/inventories/:id', async (request, response) => {
  const inventoryId = parseIntegerParam(request.params.id)
  const inventory = normalizeInventoryPayload({ ...request.body, id: inventoryId })
  if (inventoryId === null || !inventory) {
    response.status(400).json({ error: 'Payload de inventario invalido.' })
    return
  }

  const existing = await prisma.appInventoryRecord.findUnique({
    where: { id: inventoryId },
    select: {
      id: true,
      companyId: true,
      stockCenterId: true,
      countedAt: true,
      startedAt: true,
      startedByUserId: true,
      startedByUserName: true,
      isClosed: true,
      isPartial: true,
    },
  })
  if (
    existing &&
    (existing.companyId !== inventory.companyId ||
      existing.stockCenterId !== inventory.stockCenterId ||
      existing.countedAt !== inventory.countedAt ||
      existing.startedAt !== inventory.startedAt ||
      existing.startedByUserId !== inventory.startedByUserId ||
      existing.startedByUserName !== inventory.startedByUserName)
  ) {
    response.status(409).json({
      error: 'ID de inventario ja pertence a outro fluxo. Recarregue a pagina e tente iniciar novamente.',
    })
    return
  }
  if (existing?.isClosed && !inventory.isClosed && request.body?.__allowReopenClosedInventory !== true) {
    response.status(409).json({
      error: 'Inventario finalizado nao pode ser reaberto por sincronizacao automatica. Use a acao explicita de reabertura.',
    })
    return
  }
  if (existing && existing.isPartial !== inventory.isPartial) {
    response.status(409).json({ error: 'Modo parcial so pode ser definido no fechamento explicito do inventario.' })
    return
  }

  const saved = await prisma.appInventoryRecord.upsert({
    where: { id: inventoryId },
    create: inventory,
    update: inventory,
  })
  response.json({ inventoryRecord: saved })
})

app.post('/api/inventories/:id/close', async (request, response) => {
  const inventoryId = parseIntegerParam(request.params.id)
  const inventory = normalizeInventoryPayload({ ...request.body?.inventory, id: inventoryId })
  const openSessionActions =
    request.body?.openSessionActions && typeof request.body.openSessionActions === 'object'
      ? request.body.openSessionActions
      : {}
  if (inventoryId === null || !inventory || !inventory.isClosed) {
    response.status(400).json({ error: 'Payload de fechamento de inventario invalido.' })
    return
  }

  const existing = await prisma.appInventoryRecord.findUnique({ where: { id: inventoryId } })
  if (!existing) {
    response.status(404).json({ error: 'Inventario nao encontrado.' })
    return
  }
  if (existing.isClosed) {
    response.status(409).json({ error: 'Inventario ja finalizado.' })
    return
  }
  if (
    existing.companyId !== inventory.companyId ||
    existing.stockCenterId !== inventory.stockCenterId ||
    existing.countedAt !== inventory.countedAt ||
    existing.startedAt !== inventory.startedAt ||
    existing.startedByUserId !== inventory.startedByUserId ||
    existing.startedByUserName !== inventory.startedByUserName
  ) {
    response.status(409).json({
      error: 'Payload de fechamento nao corresponde ao inventario atual. Recarregue a revisao antes de finalizar.',
    })
    return
  }

  const openSessions = await prisma.appInventoryCountSessionRecord.findMany({
    where: { inventoryId, isClosed: false },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
  })
  if (inventory.isPartial && openSessions.length) {
    response.status(409).json({ error: 'Conferencia parcial exige que todas as sessoes sejam finalizadas antes de fechar o inventario.' })
    return
  }
  const unknownActionSession = openSessions.find((session) => {
    const action = openSessionActions[String(session.id)]
    return action !== 'close' && action !== 'discard'
  })
  if (unknownActionSession) {
    response.status(409).json({
      error: 'Existem contagens abertas sem decisao de fechamento. Recarregue a revisao antes de finalizar.',
    })
    return
  }

  let closeSessionIds = openSessions
    .filter((session) => openSessionActions[String(session.id)] === 'close')
    .map((session) => session.id)
  let discardSessionIds = openSessions
    .filter((session) => openSessionActions[String(session.id)] === 'discard')
    .map((session) => session.id)

  let saved
  try {
    saved = await prisma.$transaction(async (transaction) => {
      await lockInventoryRow(transaction, inventoryId)
      const currentInventory = await transaction.appInventoryRecord.findUnique({ where: { id: inventoryId } })
      if (!currentInventory || currentInventory.isClosed) {
        throw Object.assign(new Error('Inventario inexistente ou ja finalizado. Atualize a revisao.'), { statusCode: 409 })
      }
      const currentOpenSessions = await transaction.appInventoryCountSessionRecord.findMany({ where: { inventoryId, isClosed: false } })
      if (inventory.isPartial && currentOpenSessions.length) {
        throw Object.assign(new Error('Uma sessao ainda esta aberta; finalize-a antes da conferencia parcial.'), { statusCode: 409 })
      }
      if (inventory.isPartial) {
        const [linkedSessions, linkedCounts] = await Promise.all([
          transaction.appInventoryCountSessionRecord.findMany({ where: { inventoryId } }),
          transaction.appInventoryCountRecord.findMany({ where: { inventoryId } }),
        ])
        const linkedSessionIds = new Set(linkedSessions.map((item) => item.id))
        if (!linkedCounts.length || linkedSessions.some((item) => item.companyId !== inventory.companyId ||
            item.stockCenterId !== inventory.stockCenterId || item.countedAt !== inventory.countedAt) ||
            linkedCounts.some((item) => !linkedSessionIds.has(item.sessionId) ||
              item.companyId !== inventory.companyId || item.stockCenterId !== inventory.stockCenterId ||
              item.countedAt !== inventory.countedAt)) {
          throw Object.assign(new Error('Itens ou sessoes da conferencia parcial divergiram do inventario.'), { statusCode: 409 })
        }
      }
      if (currentOpenSessions.some((session) => !['close', 'discard'].includes(openSessionActions[String(session.id)]))) {
        throw Object.assign(new Error('Uma contagem foi iniciada durante a revisao. Recarregue a revisao antes de finalizar.'), { statusCode: 409 })
      }
      closeSessionIds = currentOpenSessions.filter((session) => openSessionActions[String(session.id)] === 'close').map((session) => session.id)
      discardSessionIds = currentOpenSessions.filter((session) => openSessionActions[String(session.id)] === 'discard').map((session) => session.id)
      if (discardSessionIds.length > 0) {
        await transaction.appInventoryCountRecord.deleteMany({ where: { sessionId: { in: discardSessionIds } } })
        await transaction.appInventoryCountSessionRecord.deleteMany({ where: { id: { in: discardSessionIds } } })
      }

      if (closeSessionIds.length > 0) {
        await transaction.appInventoryCountSessionRecord.updateMany({
          where: { id: { in: closeSessionIds } },
          data: {
            isClosed: true,
            closedAt: inventory.closedAt,
            closedByUserId: inventory.closedByUserId,
            closedByUserName: inventory.closedByUserName,
          },
        })
      }

      await transaction.appInventoryActiveRecordLinkRecord.deleteMany({ where: { inventoryId } })

      return transaction.appInventoryRecord.update({
        where: { id: inventoryId },
        data: {
          ...inventory,
          discardedOpenSessionCount: discardSessionIds.length,
        },
      })
    })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message })
    return
  }
  response.json({
    inventoryRecord: saved,
    closedOpenSessionIds: closeSessionIds,
    discardedOpenSessionIds: discardSessionIds,
  })
})

app.delete('/api/inventories/:id', async (request, response) => {
  const inventoryId = parseIntegerParam(request.params.id)
  if (inventoryId === null) {
    response.status(400).json({ error: 'Inventario invalido.' })
    return
  }

  await prisma.appInventoryRecord.deleteMany({ where: { id: inventoryId } })
  response.json({ ok: true })
})

app.get('/api/inventory-count-sessions', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const sessions = await prisma.appInventoryCountSessionRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ inventoryCountSessions: sessions })
})

app.get('/api/inventory-active-session-links', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const links = await prisma.appInventoryActiveSessionLinkRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ companyId: 'asc' }, { userKey: 'asc' }],
  })
  response.json({ inventoryActiveSessionLinks: links })
})

app.put('/api/inventory-active-session-links/:companyId/:userKey', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const userKey = String(request.params.userKey ?? '')
  const link = normalizeInventoryActiveSessionLinkPayload({ ...request.body, companyId, userKey })
  if (companyId === null || !userKey || !link) {
    response.status(400).json({ error: 'Payload de vinculo ativo de sessao invalido.' })
    return
  }

  const saved = await prisma.appInventoryActiveSessionLinkRecord.upsert({
    where: { companyId_userKey: { companyId, userKey } },
    create: link,
    update: link,
  })
  response.json({ inventoryActiveSessionLink: saved })
})

app.delete('/api/inventory-active-session-links/:companyId/:userKey', async (request, response) => {
  const companyId = parseIntegerParam(request.params.companyId)
  const userKey = String(request.params.userKey ?? '')
  if (companyId === null || !userKey) {
    response.status(400).json({ error: 'Vinculo ativo de sessao invalido.' })
    return
  }

  await prisma.appInventoryActiveSessionLinkRecord.deleteMany({ where: { companyId, userKey } })
  response.json({ ok: true })
})

app.put('/api/inventory-count-sessions/:id', async (request, response) => {
  const sessionId = parseIntegerParam(request.params.id)
  const session = normalizeInventoryCountSessionPayload({ ...request.body, id: sessionId })
  if (sessionId === null || !session) {
    response.status(400).json({ error: 'Payload de sessao de contagem invalido.' })
    return
  }

  const existing = await prisma.appInventoryCountSessionRecord.findUnique({
    where: { id: sessionId },
    select: {
      id: true,
      inventoryId: true,
      companyId: true,
      stockCenterId: true,
      countedAt: true,
      startedByUserId: true,
      startedByUserName: true,
      isClosed: true,
    },
  })
  if (!existing && session.inventoryId !== null) {
    response.status(404).json({ error: 'Contagem inexistente ou excluida. Atualize os dados; novas contagens devem ser iniciadas pelo fluxo de inventario.' })
    return
  }
  if (
    existing &&
    (existing.inventoryId !== session.inventoryId ||
      existing.companyId !== session.companyId ||
      existing.stockCenterId !== session.stockCenterId ||
      existing.countedAt !== session.countedAt ||
      existing.startedByUserId !== session.startedByUserId ||
      existing.startedByUserName !== session.startedByUserName)
  ) {
    response.status(409).json({
      error: 'ID de sessao de contagem ja pertence a outro usuario ou inventario. Recarregue a pagina e inicie uma nova contagem.',
    })
    return
  }

  try {
    const saved = await prisma.$transaction(async (transaction) => {
      await lockInventoryRow(transaction, session.inventoryId)
      const current = await transaction.appInventoryCountSessionRecord.findUnique({ where: { id: sessionId } })
      if (!current && session.inventoryId !== null) {
        throw Object.assign(new Error('Contagem inexistente ou excluida.'), { statusCode: 404 })
      }
      await assertInventorySessionWritable(transaction, session, current, request.body?.__allowReopenClosedSession === true)
      return transaction.appInventoryCountSessionRecord.upsert({ where: { id: sessionId }, create: session, update: session })
    })
    response.json({ inventoryCountSession: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message })
  }
})

app.post('/api/inventory-count-sessions', async (request, response) => {
  const session = normalizeInventoryCountSessionPayload({ ...request.body, id: 1 })
  if (session) {
    try {
      await assertInventorySessionWritable(prisma, session, null)
    } catch (error) {
      response.status(error.statusCode ?? 500).json({ error: error.message })
      return
    }
  }
  try {
    const saved = await createRecordWithServerId(
      prisma.appInventoryCountSessionRecord,
      normalizeInventoryCountSessionPayload,
      request.body,
    )
    if (!saved) {
      response.status(400).json({ error: 'Payload de sessao de contagem invalido.' })
      return
    }
    response.json({ inventoryCountSession: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message })
  }
})

app.delete('/api/inventory-count-sessions/:id', async (request, response) => {
  const sessionId = parseIntegerParam(request.params.id)
  if (sessionId === null) {
    response.status(400).json({ error: 'Sessao de contagem invalida.' })
    return
  }

  await lockedTransaction(prisma, (transaction) => deleteInventorySessionWithAudit(transaction, sessionId, request.auth))
  response.json({ ok: true })
})

app.get('/api/inventory-counts', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const counts = await prisma.appInventoryCountRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ countedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ inventoryCounts: serializeBigIntForJson(counts) })
})

app.put('/api/inventory-counts/:id', async (request, response) => {
  const countId = parseIntegerParam(request.params.id)
  const count = normalizeInventoryCountPayload({ ...request.body, id: countId })
  if (countId === null || !count) {
    response.status(400).json({ error: 'Payload de contagem invalido.' })
    return
  }

  const existing = await prisma.appInventoryCountRecord.findUnique({
    where: { id: countId },
    select: {
      id: true,
      companyId: true,
      inventoryId: true,
      sessionId: true,
      createdByUserId: true,
      createdByUserName: true,
      recipientLabel: true,
      totalCountedQuantity: true,
    },
  })
  if (!existing && count.inventoryId !== null) {
    response.status(404).json({ error: 'Item de contagem inexistente ou excluido. Atualize os dados antes de continuar.' })
    return
  }
  if (existing && /PRODUCAO DUPLICADA ANULADA|CORRECAO AUDITADA/.test(existing.recipientLabel) &&
      (existing.totalCountedQuantity !== count.totalCountedQuantity || existing.recipientLabel !== count.recipientLabel)) {
    response.status(409).json({ error: 'Esta movimentacao recebeu correcao auditada. Atualize os dados antes de continuar.' })
    return
  }
  if (
    existing &&
    (existing.companyId !== count.companyId ||
      existing.inventoryId !== count.inventoryId ||
      existing.sessionId !== count.sessionId ||
      existing.createdByUserId !== count.createdByUserId ||
      existing.createdByUserName !== count.createdByUserName)
  ) {
    response.status(409).json({
      error: 'ID de item de contagem ja pertence a outro inventario. Recarregue a pagina e tente registrar novamente.',
    })
    return
  }

  const saved = await prisma.appInventoryCountRecord.upsert({
    where: { id: countId },
    create: count,
    update: count,
  })
  response.json({ inventoryCount: serializeBigIntForJson(saved) })
})

app.post('/api/inventory-counts', async (request, response) => {
  const saved = await createRecordWithServerId(
    prisma.appInventoryCountRecord,
    normalizeInventoryCountPayload,
    request.body,
  )
  if (!saved) {
    response.status(400).json({ error: 'Payload de contagem invalido.' })
    return
  }

  response.json({ inventoryCount: serializeBigIntForJson(saved) })
})

app.delete('/api/inventory-counts/:id', async (request, response) => {
  const countId = parseIntegerParam(request.params.id)
  if (countId === null) {
    response.status(400).json({ error: 'Contagem invalida.' })
    return
  }

  await prisma.appInventoryCountRecord.deleteMany({ where: { id: countId } })
  response.json({ ok: true })
})

app.get('/api/waste-sessions', async (request, response) => {
  const companyId = parseIntegerParam(request.query.companyId)
  const sessions = await prisma.appWasteSessionRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ wasteSessions: sessions })
})

app.put('/api/waste-sessions/:id', async (request, response) => {
  const sessionId = parseIntegerParam(request.params.id)
  const session = normalizeWasteSessionPayload({ ...request.body, id: sessionId })
  if (sessionId === null || !session) {
    response.status(400).json({ error: 'Payload de registro de desperdicio invalido.' })
    return
  }

  const saved = await prisma.appWasteSessionRecord.upsert({
    where: { id: sessionId },
    create: session,
    update: session,
  })
  response.json({ wasteSession: saved })
})

app.delete('/api/waste-sessions/:id', async (request, response) => {
  const sessionId = parseIntegerParam(request.params.id)
  if (sessionId === null) {
    response.status(400).json({ error: 'Registro de desperdicio invalido.' })
    return
  }

  await prisma.appWasteSessionRecord.deleteMany({ where: { id: sessionId } })
  response.json({ ok: true })
})

app.get('/api/waste-records', async (request, response) => {
  const companyId = parseIntegerParam(request.query.companyId)
  const records = await prisma.appWasteRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ countedAt: 'desc' }, { id: 'desc' }],
  })
  response.json({ wasteRecords: serializeBigIntForJson(records) })
})

app.put('/api/waste-records/:id', async (request, response) => {
  const recordId = parseIntegerParam(request.params.id)
  const record = normalizeWasteRecordPayload({ ...request.body, id: recordId })
  if (recordId === null || !record) {
    response.status(400).json({ error: 'Payload de item de desperdicio invalido.' })
    return
  }

  const saved = await prisma.appWasteRecord.upsert({
    where: { id: recordId },
    create: record,
    update: record,
  })
  response.json({ wasteRecord: serializeBigIntForJson(saved) })
})

app.delete('/api/waste-records/:id', async (request, response) => {
  const recordId = parseIntegerParam(request.params.id)
  if (recordId === null) {
    response.status(400).json({ error: 'Item de desperdicio invalido.' })
    return
  }

  await prisma.appWasteRecord.deleteMany({ where: { id: recordId } })
  response.json({ ok: true })
})

app.get('/api/pending-inventory-movements', async (request, response) => {
  await ensureAppInventoryRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const pendingMovements = await prisma.appPendingInventoryMovementRecord.findMany({
    where: companyId === null ? undefined : { companyId },
    orderBy: [{ createdAtRecord: 'desc' }, { id: 'desc' }],
  })
  response.json({ pendingInventoryMovements: pendingMovements })
})

app.put('/api/pending-inventory-movements/:id', async (request, response) => {
  const movementId = parseIntegerParam(request.params.id)
  const movement = normalizePendingInventoryMovementPayload({ ...request.body, id: movementId })
  if (movementId === null || !movement) {
    response.status(400).json({ error: 'Payload de movimentacao pendente invalido.' })
    return
  }

  const saved = await prisma.appPendingInventoryMovementRecord.upsert({
    where: { id: movementId },
    create: movement,
    update: movement,
  })
  response.json({ pendingInventoryMovement: saved })
})

app.delete('/api/pending-inventory-movements/:id', async (request, response) => {
  const movementId = parseIntegerParam(request.params.id)
  if (movementId === null) {
    response.status(400).json({ error: 'Movimentacao pendente invalida.' })
    return
  }

  await prisma.appPendingInventoryMovementRecord.deleteMany({ where: { id: movementId } })
  response.json({ ok: true })
})

app.get('/api/products', async (request, response) => {
  await ensureAppCatalogRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const companyScopeIds = companyId === null ? [] : await getCompanyCatalogScopeIds(companyId)
  const products = await prisma.appProductRecord.findMany({
    where:
      companyId === null
        ? undefined
        : {
            OR: [
              { ownerCompanyId: { in: companyScopeIds } },
              { companyId: { in: companyScopeIds } },
            ],
          },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  const visibleProducts =
    companyId === null ? products : await filterProductRecordsVisibleForCompany(products, companyId, companyScopeIds)
  response.json({ products: visibleProducts })
})

app.post('/api/products', async (request, response) => {
  const product = normalizeProductPayload(request.body)
  if (!product) {
    response.status(400).json({ error: 'Payload de produto invalido.' })
    return
  }

  try {
    const productToCreate =
      typeof product.technicalSheetId !== 'number' && product.id === ''
        ? { ...product, id: await allocateProductId() }
        : product
    await ensureProductIdCanBeCreated(productToCreate)
    await ensureProductTechnicalSheetLinkCanBeSaved(productToCreate)
    await ensureUniqueProductName(productToCreate)
    const saved = await prisma.appProductRecord.create({ data: productToCreate })
    response.json({ product: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message ?? 'Erro ao salvar produto.' })
  }
})

app.put('/api/products/:id', async (request, response) => {
  const productId = String(request.params.id ?? '').trim()
  const product = normalizeProductPayload({ ...request.body, id: productId })
  if (!productId || !product) {
    response.status(400).json({ error: 'Payload de produto invalido.' })
    return
  }

  try {
    await ensureProductTechnicalSheetLinkCanBeSaved(product)
    await ensureUniqueProductName(product)
    const saved = await prisma.appProductRecord.update({
      where: { id: productId },
      data: product,
    })
    response.json({ product: saved })
  } catch (error) {
    response.status(error.code === 'P2025' ? 404 : error.statusCode ?? 500).json({
      error: error.code === 'P2025' ? 'Produto nao encontrado para atualizacao.' : error.message ?? 'Erro ao salvar produto.',
    })
  }
})

app.delete('/api/products/:id', async (request, response) => {
  const productId = String(request.params.id ?? '').trim()
  if (!productId) {
    response.status(400).json({ error: 'Produto invalido.' })
    return
  }

  await prisma.appProductRecord.deleteMany({ where: { id: productId } })
  response.json({ ok: true })
})

app.get('/api/service-items', async (request, response) => {
  await ensureAppCatalogRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const companyScopeIds = companyId === null ? [] : await getCompanyCatalogScopeIds(companyId)
  const itemId = typeof request.query.itemId === 'string' ? request.query.itemId.trim() : ''
  const includeImages = request.query.includeImages !== 'false'
  const serviceItems = await prisma.appServiceItemRecord.findMany({
    where: {
      ...(itemId ? { id: itemId } : {}),
      ...(companyId === null
        ? {}
        : {
            OR: [
              { ownerCompanyId: { in: companyScopeIds } },
              { companyId: { in: companyScopeIds } },
            ],
          }),
    },
    ...(includeImages ? {} : { omit: { imageDataUrl: true } }),
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  response.json({ serviceItems: includeImages ? serviceItems : serviceItems.map((item) => ({
    ...item, imageDataUrl: '', imageDataUrlOmitted: true,
  })) })
})

app.post('/api/service-items', async (request, response) => {
  const serviceItem = normalizeServiceItemPayload(request.body)
  if (!serviceItem) {
    response.status(400).json({ error: 'Payload de item invalido.' })
    return
  }

  try {
    await ensureServiceItemIdCanBeCreated(serviceItem)
    await ensureUniqueServiceItemName(serviceItem)
    const saved = await prisma.appServiceItemRecord.create({ data: serviceItem })
    response.json({ serviceItem: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message ?? 'Erro ao salvar item.' })
  }
})

app.put('/api/service-items/:id', async (request, response) => {
  const serviceItemId = String(request.params.id ?? '').trim()
  const serviceItem = normalizeServiceItemPayload({ ...request.body, id: serviceItemId })
  if (!serviceItemId || !serviceItem) {
    response.status(400).json({ error: 'Payload de item invalido.' })
    return
  }

  try {
    await ensureUniqueServiceItemName(serviceItem)
    const saved = await prisma.appServiceItemRecord.update({
      where: { id: serviceItemId },
      data: request.body?.imageDataUrlOmitted === true ? { ...serviceItem, imageDataUrl: undefined } : serviceItem,
    })
    response.json({ serviceItem: saved })
  } catch (error) {
    response.status(error.code === 'P2025' ? 404 : error.statusCode ?? 500).json({
      error: error.code === 'P2025' ? 'Item nao encontrado para atualizacao.' : error.message ?? 'Erro ao salvar item.',
    })
  }
})

app.delete('/api/service-items/:id', async (request, response) => {
  const serviceItemId = String(request.params.id ?? '').trim()
  if (!serviceItemId) {
    response.status(400).json({ error: 'Item invalido.' })
    return
  }

  await prisma.appServiceItemRecord.deleteMany({ where: { id: serviceItemId } })
  response.json({ ok: true })
})

app.get('/api/technical-sheets', async (request, response) => {
  await ensureAppCatalogRecordsSeeded()
  const companyId = parseIntegerParam(request.query.companyId)
  const companyScopeIds = companyId === null ? [] : await getCompanyCatalogScopeIds(companyId)
  const technicalSheets = await prisma.appTechnicalSheetRecord.findMany({
    where:
      companyId === null
        ? undefined
        : {
            OR: [
              { ownerCompanyId: companyId },
              { companyId },
              { sharedCompanyIds: { has: companyId } },
            ],
          },
    select: technicalSheetListSelect,
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  const visibleTechnicalSheets =
    companyId === null
      ? technicalSheets
      : technicalSheets.filter((sheet) => isTechnicalSheetRecordVisibleForCompany(sheet, companyId, companyScopeIds))
  response.json({
    technicalSheets: visibleTechnicalSheets.map((sheet) => ({
      ...sheet,
      companyProductId: getTechnicalSheetCompanyProductId(sheet, companyId),
      imageDataUrl: '',
    })),
  })
})

app.get('/api/technical-sheets-next-id', async (_request, response) => {
  await ensureAppCatalogRecordsSeeded()
  const result = await prisma.appTechnicalSheetRecord.aggregate({
    _max: { id: true },
  })
  response.json({ nextId: (result._max.id ?? 0) + 1 })
})

app.get('/api/technical-sheets/:id', async (request, response) => {
  await ensureAppCatalogRecordsSeeded()
  const technicalSheetId = parseIntegerParam(request.params.id)
  if (technicalSheetId === null) {
    response.status(400).json({ error: 'Ficha tecnica invalida.' })
    return
  }

  const technicalSheet = await prisma.appTechnicalSheetRecord.findUnique({
    where: { id: technicalSheetId },
  })
  if (!technicalSheet) {
    response.status(404).json({ error: 'Ficha tecnica nao encontrada.' })
    return
  }

  response.json({ technicalSheet })
})

app.post('/api/technical-sheets', async (request, response) => {
  const technicalSheet = normalizeTechnicalSheetPayload(request.body)
  if (!technicalSheet) {
    response.status(400).json({ error: 'Payload de ficha tecnica invalido.' })
    return
  }

  try {
    const saved = await createTechnicalSheetRecordWithAllocatedId(technicalSheet)
    response.json({ technicalSheet: saved })
  } catch (error) {
    response.status(error.statusCode ?? 500).json({ error: error.message ?? 'Erro ao salvar ficha tecnica.' })
  }
})

app.put('/api/technical-sheets/:id', async (request, response) => {
  const technicalSheetId = parseIntegerParam(request.params.id)
  const existingSheet = technicalSheetId === null ? null : await prisma.appTechnicalSheetRecord.findUnique({ where: { id: technicalSheetId } })
  const hasDurationField = Object.prototype.hasOwnProperty.call(request.body ?? {}, 'preparationDurationSeconds')
  if (existingSheet && existingSheet.preparationDurationSeconds !== null && !hasDurationField &&
      request.body?.preparationLeadTimeDays !== existingSheet.preparationLeadTimeDays) {
    response.status(409).json({ error: 'Esta ficha usa o novo tempo de preparo. Atualize a pagina antes de editar.' })
    return
  }
  const technicalSheet = normalizeTechnicalSheetPayload({ ...request.body, id: technicalSheetId,
    preparationDurationSeconds: hasDurationField ? request.body.preparationDurationSeconds : existingSheet?.preparationDurationSeconds ?? null })
  if (technicalSheetId === null || !technicalSheet) {
    response.status(400).json({ error: 'Payload de ficha tecnica invalido.' })
    return
  }

  try {
    await ensureTechnicalSheetIdCanBeSaved(technicalSheet)
    await ensureUniqueTechnicalSheetName(technicalSheet)
    const saved = await prisma.appTechnicalSheetRecord.update({
      where: { id: technicalSheetId },
      data: technicalSheet,
    })
    response.json({ technicalSheet: saved })
  } catch (error) {
    response.status(error.code === 'P2025' ? 404 : error.statusCode ?? 500).json({
      error: error.code === 'P2025' ? 'Ficha tecnica nao encontrada para atualizacao.' : error.message ?? 'Erro ao salvar ficha tecnica.',
    })
  }
})

app.delete('/api/technical-sheets/:id', async (request, response) => {
  const technicalSheetId = parseIntegerParam(request.params.id)
  if (technicalSheetId === null) {
    response.status(400).json({ error: 'Ficha tecnica invalida.' })
    return
  }

  await prisma.appTechnicalSheetRecord.deleteMany({ where: { id: technicalSheetId } })
  response.json({ ok: true })
})

if (fs.existsSync(clientDistPath)) {
  app.use(
    express.static(clientDistPath, {
      setHeaders: (response) => {
        response.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
        response.set('Pragma', 'no-cache')
        response.set('Expires', '0')
      },
    }),
  )

  app.get(/^(?!\/api\/).*/, (request, response, next) => {
    if (request.path.startsWith('/api/')) {
      next()
      return
    }

    response.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    response.set('Pragma', 'no-cache')
    response.set('Expires', '0')
    response.sendFile(path.join(clientDistPath, 'index.html'))
  })
}

app.use((error, _request, response, _next) => {
  console.error(error)
  response.status(500).json({ error: 'Erro interno do servidor.' })
})

app.listen(port, () => {
  console.log(`Gestor de Estoque API em http://localhost:${port}`)
})

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return
  }

  const fileContents = fs.readFileSync(filePath, 'utf8')
  fileContents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .forEach((line) => {
      const separatorIndex = line.indexOf('=')
      if (separatorIndex === -1) {
        return
      }

      const key = line.slice(0, separatorIndex).trim()
      const rawValue = line.slice(separatorIndex + 1).trim()
      const normalizedValue = rawValue.replace(/^"(.*)"$/, '$1')

      if (!process.env[key]) {
        process.env[key] = normalizedValue
      }
    })
}

function parseIntegerParam(value) {
  const resolved = Array.isArray(value) ? value[0] : value
  const parsed = Number.parseInt(String(resolved ?? ''), 10)
  return Number.isFinite(parsed) ? parsed : null
}

function parseBigIntParam(value) {
  const resolved = Array.isArray(value) ? value[0] : value
  if (resolved === null || resolved === undefined || resolved === '') {
    return null
  }
  try {
    const parsed = BigInt(String(resolved))
    return parsed > 0n ? parsed : null
  } catch {
    return null
  }
}

function parseAppDecimal(value) {
  const compact = String(value ?? '').replace(/\s/g, '')
  if (!compact) {
    return null
  }
  let normalized = compact
  if (compact.includes(',') && compact.includes('.')) {
    normalized = compact.replace(/\./g, '').replace(',', '.')
  } else if (compact.includes(',')) {
    normalized = compact.replace(',', '.')
  } else if (/^-?[1-9]\d{0,2}(\.\d{3})+$/.test(compact)) {
    normalized = compact.replace(/\./g, '')
  }
  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

function serializeBigIntForJson(value) {
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map(serializeBigIntForJson)
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entryValue]) => [key, serializeBigIntForJson(entryValue)]),
    )
  }
  return value
}

async function createRecordWithServerId(modelDelegate, normalizePayload, payload) {
  const inventoryModel = modelDelegate === prisma.appInventoryCountRecord ? 'appInventoryCountRecord'
    : modelDelegate === prisma.appInventoryCountSessionRecord ? 'appInventoryCountSessionRecord' : null
  if (inventoryModel) {
    return lockedTransaction(prisma, async (transaction) => {
      const normalized = normalizePayload({ ...payload, id: await nextInventoryMovementId(transaction) })
      if (normalized && inventoryModel === 'appInventoryCountSessionRecord') {
        await lockInventoryRow(transaction, normalized.inventoryId)
        await assertInventorySessionWritable(transaction, normalized, null)
      }
      return normalized ? transaction[inventoryModel].create({ data: normalized }) : null
    })
  }
  let lastError = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const aggregate = await modelDelegate.aggregate({ _max: { id: true } })
    const nextId = (aggregate._max.id ?? 0) + 1 + attempt
    const normalized = normalizePayload({ ...payload, id: nextId })
    if (!normalized) {
      return null
    }
    try {
      return await modelDelegate.create({ data: normalized })
    } catch (error) {
      if (error?.code !== 'P2002') {
        throw error
      }
      lastError = error
    }
  }
  throw lastError ?? new Error('Nao foi possivel gerar um ID interno unico.')
}

function isSafeInt32Id(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= maxInt32Id
}

function parseSnapshotArrayEntry(entries, key) {
  const raw = entries?.[key]
  if (typeof raw !== 'string') {
    return []
  }

  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch (_error) {
    return []
  }
}

function buildSafeInt32IdMap(values) {
  const usedIds = new Set(values.filter(isSafeInt32Id))
  let nextId = usedIds.size > 0 ? Math.max(...usedIds) + 1 : 1
  const idMap = new Map()

  for (const value of values) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || isSafeInt32Id(value) || idMap.has(value)) {
      continue
    }

    while (usedIds.has(nextId) && nextId <= maxInt32Id) {
      nextId += 1
    }

    if (nextId > maxInt32Id) {
      break
    }

    idMap.set(value, nextId)
    usedIds.add(nextId)
    nextId += 1
  }

  return idMap
}

function remapSafeInt32Id(value, idMap) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return value
  }
  return idMap.get(value) ?? value
}

function remapStockCenterMinimumEntry(entry, stockCenterIdMap) {
  if (!entry || typeof entry !== 'object') {
    return entry
  }

  return {
    ...entry,
    destinationCenterId:
      entry.destinationCenterId === null ? null : remapSafeInt32Id(entry.destinationCenterId, stockCenterIdMap),
  }
}

function buildStockCenterMinimumEntryKey(entry) {
  if (!entry || typeof entry !== 'object') {
    return ''
  }

  if (entry.kind === 'PREPARO' || entry.kind === 'PRODUTO_INTERNO') {
    return `${entry.kind}:${entry.technicalSheetId ?? ''}`
  }

  if (entry.kind === 'PRODUTO') {
    return `PRODUTO:${entry.productId ?? ''}:${entry.packageId ?? ''}`
  }

  return `ITEM:${entry.serviceItemId ?? ''}`
}

function isSalesImportSuggestedMinimumEntry(entry) {
  return (
    entry &&
    typeof entry === 'object' &&
    (entry.minimumSource === 'SUGERIDO_VENDAS' ||
      entry.realMinimumSource === 'SUGERIDO_VENDAS' ||
      entry.suggestedContext === 'CONSUMO_PROPRIO')
  )
}

function mergeProtectedSalesImportMinimumStocks(existingMinimumStocks, incomingMinimumStocks) {
  const incomingByKey = new Map(incomingMinimumStocks.map((entry) => [buildStockCenterMinimumEntryKey(entry), entry]))
  const protectedExistingEntries = existingMinimumStocks.filter((entry) => {
    if (!isSalesImportSuggestedMinimumEntry(entry)) {
      return false
    }
    return !incomingByKey.has(buildStockCenterMinimumEntryKey(entry))
  })

  return [...incomingMinimumStocks, ...protectedExistingEntries]
}

function remapInventorySessionLikeRecord(record, inventoryIdMap, stockCenterIdMap, sessionIdMap) {
  if (!record || typeof record !== 'object') {
    return record
  }

  return {
    ...record,
    id: remapSafeInt32Id(record.id, sessionIdMap),
    inventoryId: record.inventoryId === null ? null : remapSafeInt32Id(record.inventoryId, inventoryIdMap),
    stockCenterId: remapSafeInt32Id(record.stockCenterId, stockCenterIdMap),
  }
}

function remapInventoryCountLikeRecord(record, inventoryIdMap, stockCenterIdMap, sessionIdMap, countIdMap) {
  if (!record || typeof record !== 'object') {
    return record
  }

  return {
    ...record,
    id: remapSafeInt32Id(record.id, countIdMap),
    inventoryId: record.inventoryId === null ? null : remapSafeInt32Id(record.inventoryId, inventoryIdMap),
    sessionId: remapSafeInt32Id(record.sessionId, sessionIdMap),
    stockCenterId: remapSafeInt32Id(record.stockCenterId, stockCenterIdMap),
  }
}

async function sanitizeLegacyEntitySnapshotIds() {
  if (hasSanitizedLegacyEntitySnapshotIds) {
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSanitizedLegacyEntitySnapshotIds = true
    return
  }

  const stockCenters = parseSnapshotArrayEntry(entries, stockCentersStorageKey)
  const technicalSheets = parseSnapshotArrayEntry(entries, technicalSheetsStorageKey)
  const requisitions = parseSnapshotArrayEntry(entries, requisitionsStorageKey)
  const requisitionNotifications = parseSnapshotArrayEntry(entries, requisitionNotificationsStorageKey)
  const manualProductionRequests = parseSnapshotArrayEntry(entries, manualProductionRequestsStorageKey)
  const productionDrafts = parseSnapshotArrayEntry(entries, productionInProgressDraftsStorageKey)
  const inventoryRecords = parseSnapshotArrayEntry(entries, inventoryRecordsStorageKey)
  const inventoryActiveRecordLinks = parseSnapshotArrayEntry(entries, inventoryActiveRecordsStorageKey)
  const inventoryCountSessions = parseSnapshotArrayEntry(entries, inventoryCountSessionsStorageKey)
  const inventoryActiveSessionLinks = parseSnapshotArrayEntry(entries, inventoryActiveSessionsStorageKey)
  const inventoryCounts = parseSnapshotArrayEntry(entries, inventoryCountsStorageKey)
  const pendingInventoryMovements = parseSnapshotArrayEntry(entries, pendingInventoryMovementsStorageKey)

  const stockCenterIdMap = buildSafeInt32IdMap(stockCenters.map((record) => record?.id))
  const requisitionIdMap = buildSafeInt32IdMap(requisitions.map((record) => record?.id))
  const requisitionGroupIdMap = buildSafeInt32IdMap(
    requisitions.map((record) => record?.requisitionGroupId).filter((value) => value !== null && value !== undefined),
  )
  const requisitionNotificationIdMap = buildSafeInt32IdMap(requisitionNotifications.map((record) => record?.id))
  const manualProductionRequestIdMap = buildSafeInt32IdMap(
    manualProductionRequests.flatMap((record) => [record?.id, record?.rootRequestId, record?.parentRequestId]),
  )
  const productionDraftIdMap = buildSafeInt32IdMap(productionDrafts.map((record) => record?.draftId))
  const inventoryIdMap = buildSafeInt32IdMap(inventoryRecords.map((record) => record?.id))
  const inventorySessionIdMap = buildSafeInt32IdMap(
    inventoryCountSessions
      .flatMap((record) => [record?.id])
      .concat(
        pendingInventoryMovements.flatMap((record) => [
          record?.session?.id,
          ...(Array.isArray(record?.records) ? record.records.map((item) => item?.sessionId) : []),
        ]),
      ),
  )
  const inventoryCountIdMap = buildSafeInt32IdMap(
    inventoryCounts
      .map((record) => record?.id)
      .concat(
        pendingInventoryMovements.flatMap((record) =>
          Array.isArray(record?.records) ? record.records.map((item) => item?.id) : [],
        ),
      ),
  )
  const pendingInventoryMovementIdMap = buildSafeInt32IdMap(pendingInventoryMovements.map((record) => record?.id))

  const shouldSanitize =
    stockCenterIdMap.size > 0 ||
    requisitionIdMap.size > 0 ||
    requisitionGroupIdMap.size > 0 ||
    requisitionNotificationIdMap.size > 0 ||
    manualProductionRequestIdMap.size > 0 ||
    productionDraftIdMap.size > 0 ||
    inventoryIdMap.size > 0 ||
    inventorySessionIdMap.size > 0 ||
    inventoryCountIdMap.size > 0 ||
    pendingInventoryMovementIdMap.size > 0

  if (!shouldSanitize) {
    hasSanitizedLegacyEntitySnapshotIds = true
    return
  }

  const nextEntries = {
    ...entries,
    [stockCentersStorageKey]: JSON.stringify(
      stockCenters.map((record) => ({
        ...record,
        id: remapSafeInt32Id(record?.id, stockCenterIdMap),
        suppliedCenterIds: Array.isArray(record?.suppliedCenterIds)
          ? record.suppliedCenterIds.map((centerId) => remapSafeInt32Id(centerId, stockCenterIdMap))
          : [],
      })),
    ),
    [technicalSheetsStorageKey]: JSON.stringify(
      technicalSheets.map((record) => ({
        ...record,
        productionCenters: Array.isArray(record?.productionCenters)
          ? record.productionCenters.map((assignment) => ({
              ...assignment,
              stockCenterId: remapSafeInt32Id(assignment?.stockCenterId, stockCenterIdMap),
            }))
          : [],
        supplyRoutes: Array.isArray(record?.supplyRoutes)
          ? record.supplyRoutes.map((route) => ({
              ...route,
              consumerCenterId: remapSafeInt32Id(route?.consumerCenterId, stockCenterIdMap),
              supplierCenterId: remapSafeInt32Id(route?.supplierCenterId, stockCenterIdMap),
            }))
          : [],
      })),
    ),
    [requisitionsStorageKey]: JSON.stringify(
      requisitions.map((record) => ({
        ...record,
        id: remapSafeInt32Id(record?.id, requisitionIdMap),
        requisitionGroupId: remapSafeInt32Id(record?.requisitionGroupId, requisitionGroupIdMap),
        stockCenterId: remapSafeInt32Id(record?.stockCenterId, stockCenterIdMap),
        supplyCenterId: record?.supplyCenterId === null ? null : remapSafeInt32Id(record?.supplyCenterId, stockCenterIdMap),
        lines: Array.isArray(record?.lines)
          ? record.lines.map((line) => ({
              ...line,
              destinationCenterId:
                line?.destinationCenterId === null ? null : remapSafeInt32Id(line?.destinationCenterId, stockCenterIdMap),
              supplierCenterId:
                line?.supplierCenterId === null ? null : remapSafeInt32Id(line?.supplierCenterId, stockCenterIdMap),
            }))
          : [],
      })),
    ),
    [requisitionNotificationsStorageKey]: JSON.stringify(
      requisitionNotifications.map((record) => ({
        ...record,
        id: remapSafeInt32Id(record?.id, requisitionNotificationIdMap),
        requisitionId: remapSafeInt32Id(record?.requisitionId, requisitionIdMap),
      })),
    ),
    [manualProductionRequestsStorageKey]: JSON.stringify(
      manualProductionRequests.map((record) => ({
        ...record,
        id: remapSafeInt32Id(record?.id, manualProductionRequestIdMap),
        centerId: remapSafeInt32Id(record?.centerId, stockCenterIdMap),
        rootRequestId: remapSafeInt32Id(record?.rootRequestId, manualProductionRequestIdMap),
        parentRequestId:
          record?.parentRequestId === null ? null : remapSafeInt32Id(record?.parentRequestId, manualProductionRequestIdMap),
      })),
    ),
    [productionInProgressDraftsStorageKey]: JSON.stringify(
      productionDrafts.map((record) => ({
        ...record,
        draftId: remapSafeInt32Id(record?.draftId, productionDraftIdMap),
        centerId: remapSafeInt32Id(record?.centerId, stockCenterIdMap),
        consumptionSessionId:
          record?.consumptionSessionId === null
            ? null
            : remapSafeInt32Id(record?.consumptionSessionId, inventorySessionIdMap),
        manualRequestIds: Array.isArray(record?.manualRequestIds)
          ? record.manualRequestIds.map((value) => remapSafeInt32Id(value, manualProductionRequestIdMap))
          : [],
      })),
    ),
    [inventoryRecordsStorageKey]: JSON.stringify(
      inventoryRecords.map((record) => ({
        ...record,
        id: remapSafeInt32Id(record?.id, inventoryIdMap),
        stockCenterId: remapSafeInt32Id(record?.stockCenterId, stockCenterIdMap),
      })),
    ),
    [inventoryActiveRecordsStorageKey]: JSON.stringify(
      inventoryActiveRecordLinks.map((record) => ({
        ...record,
        inventoryId: record?.inventoryId === null ? null : remapSafeInt32Id(record?.inventoryId, inventoryIdMap),
      })),
    ),
    [inventoryCountSessionsStorageKey]: JSON.stringify(
      inventoryCountSessions.map((record) =>
        remapInventorySessionLikeRecord(record, inventoryIdMap, stockCenterIdMap, inventorySessionIdMap),
      ),
    ),
    [inventoryActiveSessionsStorageKey]: JSON.stringify(
      inventoryActiveSessionLinks.map((record) => ({
        ...record,
        sessionId: record?.sessionId === null ? null : remapSafeInt32Id(record?.sessionId, inventorySessionIdMap),
      })),
    ),
    [inventoryCountsStorageKey]: JSON.stringify(
      inventoryCounts.map((record) =>
        remapInventoryCountLikeRecord(record, inventoryIdMap, stockCenterIdMap, inventorySessionIdMap, inventoryCountIdMap),
      ),
    ),
    [pendingInventoryMovementsStorageKey]: JSON.stringify(
      pendingInventoryMovements.map((record) => ({
        ...record,
        id: remapSafeInt32Id(record?.id, pendingInventoryMovementIdMap),
        stockCenterId: remapSafeInt32Id(record?.stockCenterId, stockCenterIdMap),
        inventoryId: remapSafeInt32Id(record?.inventoryId, inventoryIdMap),
        session: remapInventorySessionLikeRecord(record?.session, inventoryIdMap, stockCenterIdMap, inventorySessionIdMap),
        records: Array.isArray(record?.records)
          ? record.records.map((item) =>
              remapInventoryCountLikeRecord(item, inventoryIdMap, stockCenterIdMap, inventorySessionIdMap, inventoryCountIdMap),
            )
          : [],
      })),
    ),
  }

  await prisma.appStateSnapshot.update({
    where: { key: appStateSnapshotKey },
    data: {
      payload: {
        ...payload,
        entries: nextEntries,
      },
    },
  })

  if (stockCenterIdMap.size > 0) {
    const technicalSheetRecords = await prisma.appTechnicalSheetRecord.findMany()
    for (const record of technicalSheetRecords) {
      const productionCenters = Array.isArray(record.productionCenters)
        ? record.productionCenters.map((assignment) =>
            assignment && typeof assignment === 'object'
              ? {
                  ...assignment,
                  stockCenterId: remapSafeInt32Id(assignment.stockCenterId, stockCenterIdMap),
                }
              : assignment,
          )
        : []
      const supplyRoutes = Array.isArray(record.supplyRoutes)
        ? record.supplyRoutes.map((route) =>
            route && typeof route === 'object'
              ? {
                  ...route,
                  consumerCenterId: remapSafeInt32Id(route.consumerCenterId, stockCenterIdMap),
                  supplierCenterId: remapSafeInt32Id(route.supplierCenterId, stockCenterIdMap),
                }
              : route,
          )
        : []

      await prisma.appTechnicalSheetRecord.update({
        where: { id: record.id },
        data: { productionCenters, supplyRoutes },
      })
    }
  }

  hasSanitizedLegacyEntitySnapshotIds = true
}

function normalizeRegistrationText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9 ./_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trimStart()
    .toUpperCase()
}

function normalizeRegistrationNameKey(value) {
  if (typeof value !== 'string') {
    return ''
  }

  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim()
}

function hasTechnicalSheetProductIdPrefix(productId) {
  return /^(PRE|INT|EXE|VEN|TSP|TSE)-/.test(productId)
}

function buildOpaqueCatalogId(prefix) {
  const timePart = Date.now().toString(36).toUpperCase()
  const randomPart = Array.from(crypto.randomBytes(6), (byte) => catalogIdAlphabet[byte % catalogIdAlphabet.length]).join('')
  return `${prefix}-${timePart}-${randomPart}`
}

function getTechnicalSheetProductIdPrefix(kind) {
  if (kind === 'VENDA') {
    return 'VEN'
  }
  if (kind === 'EXECUCAO') {
    return 'EXE'
  }
  if (kind === 'PRODUTO_INTERNO') {
    return 'INT'
  }
  return 'PRE'
}

function normalizeTechnicalSheetCompanyProductIdsByCompanyId(value, ownerCompanyId, legacyCompanyProductId = '') {
  const normalized = {}
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    Object.entries(value).forEach(([companyId, companyProductId]) => {
      const parsedCompanyId = parseIntegerParam(companyId)
      const normalizedCompanyProductId =
        typeof companyProductId === 'string' ? normalizeRegistrationText(companyProductId) : ''
      if (parsedCompanyId !== null && parsedCompanyId > 0 && normalizedCompanyProductId !== '') {
        normalized[String(parsedCompanyId)] = normalizedCompanyProductId
      }
    })
  }

  const normalizedLegacyCompanyProductId = normalizeRegistrationText(legacyCompanyProductId)
  if (!normalized[String(ownerCompanyId)] && normalizedLegacyCompanyProductId !== '') {
    normalized[String(ownerCompanyId)] = normalizedLegacyCompanyProductId
  }

  return normalized
}

function normalizeTechnicalSheetCompanyProductIdAliasesByCompanyId(
  value,
  ownerCompanyId,
  legacyCompanyProductId = '',
  companyProductIdsByCompanyId = {},
) {
  const normalized = {}
  const addAlias = (rawCompanyId, rawAlias) => {
    const parsedCompanyId = parseIntegerParam(rawCompanyId)
    const alias = typeof rawAlias === 'string' ? normalizeRegistrationText(rawAlias) : ''
    if (parsedCompanyId === null || parsedCompanyId <= 0 || alias === '') {
      return
    }
    const companyKey = String(parsedCompanyId)
    const primaryCompanyProductId = normalizeRegistrationText(companyProductIdsByCompanyId[companyKey] ?? '')
    const ownerLegacyProductId =
      parsedCompanyId === ownerCompanyId ? normalizeRegistrationText(legacyCompanyProductId) : ''
    if (alias === primaryCompanyProductId || alias === ownerLegacyProductId) {
      return
    }
    normalized[companyKey] = Array.from(new Set([...(normalized[companyKey] ?? []), alias]))
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    Object.entries(value).forEach(([companyId, aliases]) => {
      if (Array.isArray(aliases)) {
        aliases.forEach((alias) => addAlias(companyId, alias))
        return
      }
      addAlias(companyId, aliases)
    })
  }

  return normalized
}

function normalizeTechnicalSheetFinalSalePricesByCompanyId(value, ownerCompanyId, legacyFinalSalePrice = '') {
  const normalized = {}
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    Object.entries(value).forEach(([companyId, finalSalePrice]) => {
      const parsedCompanyId = parseIntegerParam(companyId)
      const normalizedFinalSalePrice = typeof finalSalePrice === 'string' ? finalSalePrice.trim() : ''
      if (parsedCompanyId !== null && parsedCompanyId > 0 && normalizedFinalSalePrice !== '') {
        normalized[String(parsedCompanyId)] = normalizedFinalSalePrice
      }
    })
  }

  const normalizedLegacyFinalSalePrice = typeof legacyFinalSalePrice === 'string' ? legacyFinalSalePrice.trim() : ''
  if (!normalized[String(ownerCompanyId)] && normalizedLegacyFinalSalePrice !== '') {
    normalized[String(ownerCompanyId)] = normalizedLegacyFinalSalePrice
  }

  return normalized
}

function getTechnicalSheetCompanyProductId(sheet, companyId) {
  if (companyId === null || companyId === undefined) {
    return ''
  }
  const ownerCompanyId = typeof sheet.ownerCompanyId === 'number' ? sheet.ownerCompanyId : sheet.companyId
  const companyProductIdsByCompanyId = normalizeTechnicalSheetCompanyProductIdsByCompanyId(
    sheet.companyProductIdsByCompanyId,
    ownerCompanyId,
    sheet.companyProductId,
  )
  return companyProductIdsByCompanyId[String(companyId)] ?? ''
}

function getTechnicalSheetCompanyProductIdAliases(sheet, companyId) {
  if (companyId === null || companyId === undefined) {
    return []
  }
  const ownerCompanyId = typeof sheet.ownerCompanyId === 'number' ? sheet.ownerCompanyId : sheet.companyId
  const companyProductIdsByCompanyId = normalizeTechnicalSheetCompanyProductIdsByCompanyId(
    sheet.companyProductIdsByCompanyId,
    ownerCompanyId,
    sheet.companyProductId,
  )
  const aliasesByCompanyId = normalizeTechnicalSheetCompanyProductIdAliasesByCompanyId(
    sheet.companyProductIdAliasesByCompanyId,
    ownerCompanyId,
    sheet.companyProductId,
    companyProductIdsByCompanyId,
  )
  return aliasesByCompanyId[String(companyId)] ?? []
}

function isTechnicalSheetRecordVisibleForCompany(sheet, companyId, companyScopeIds) {
  const ownerCompanyId = typeof sheet.ownerCompanyId === 'number' ? sheet.ownerCompanyId : sheet.companyId
  const sharedCompanyIds = Array.isArray(sheet.sharedCompanyIds) ? sheet.sharedCompanyIds : []
  return ownerCompanyId === companyId || (sharedCompanyIds.includes(companyId) && companyScopeIds.includes(ownerCompanyId))
}

async function allocateTechnicalSheetProductId(kind, client = prisma) {
  const prefix = getTechnicalSheetProductIdPrefix(kind)

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const productId = buildOpaqueCatalogId(prefix)
    const [existingProduct, existingTechnicalSheet] = await Promise.all([
      client.appProductRecord.findUnique({
        where: { id: productId },
        select: { id: true },
      }),
      client.appTechnicalSheetRecord.findFirst({
        where: { productId },
        select: { id: true },
      }),
    ])

    if (!existingProduct && !existingTechnicalSheet) {
      return productId
    }
  }

  const error = new Error('Nao foi possivel gerar um ID interno unico para o produto vinculado da ficha tecnica.')
  error.statusCode = 409
  throw error
}

async function allocateProductId(client = prisma) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const productId = buildOpaqueCatalogId('PRD')
    const existingProduct = await client.appProductRecord.findUnique({
      where: { id: productId },
      select: { id: true },
    })

    if (!existingProduct) {
      return productId
    }
  }

  const error = new Error('Nao foi possivel gerar um ID interno unico para o produto.')
  error.statusCode = 409
  throw error
}

async function filterProductRecordsVisibleForCompany(products, companyId, companyScopeIds, client = prisma) {
  const technicalSheetIds = Array.from(
    new Set(
      products
        .map((product) => product.technicalSheetId)
        .filter((technicalSheetId) => typeof technicalSheetId === 'number'),
    ),
  )

  if (technicalSheetIds.length === 0) {
    return products
  }

  const technicalSheets = await client.appTechnicalSheetRecord.findMany({
    where: { id: { in: technicalSheetIds } },
    select: {
      id: true,
      companyId: true,
      ownerCompanyId: true,
      sharedCompanyIds: true,
      companyProductId: true,
      companyProductIdsByCompanyId: true,
    },
  })
  const technicalSheetById = new Map(technicalSheets.map((sheet) => [sheet.id, sheet]))

  return products.flatMap((product) => {
    if (typeof product.technicalSheetId !== 'number') {
      return [product]
    }

    const technicalSheet = technicalSheetById.get(product.technicalSheetId)
    if (!technicalSheet) {
      return []
    }

    if (!isTechnicalSheetRecordVisibleForCompany(technicalSheet, companyId, companyScopeIds)) {
      return []
    }

    return [
      {
        ...product,
        companyProductId: getTechnicalSheetCompanyProductId(technicalSheet, companyId),
      },
    ]
  })
}

async function ensureUniqueProductName(product, client = prisma) {
  const companyScopeIds = await getCompanyCatalogScopeIds(product.ownerCompanyId ?? product.companyId)
  const existing = await client.appProductRecord.findMany({
    where: {
      OR: [
        { ownerCompanyId: { in: companyScopeIds } },
        { companyId: { in: companyScopeIds } },
      ],
    },
    select: { id: true, name: true, companyProductId: true, technicalSheetId: true },
  })
  const visibleExisting = await filterProductRecordsVisibleForCompany(
    existing,
    product.ownerCompanyId ?? product.companyId,
    companyScopeIds,
    client,
  )

  const duplicateName = visibleExisting.find(
    (record) => record.id !== product.id && normalizeRegistrationNameKey(record.name) === normalizeRegistrationNameKey(product.name),
  )

  if (duplicateName) {
    const error = new Error(`Ja existe um produto cadastrado com o nome ${product.name}.`)
    error.statusCode = 409
    throw error
  }

  const normalizedCompanyProductId = normalizeRegistrationText(product.companyProductId)
  const duplicateCompanyProductId =
    normalizedCompanyProductId === ''
      ? null
      : visibleExisting.find(
          (record) =>
            record.id !== product.id &&
            normalizeRegistrationText(record.companyProductId) === normalizedCompanyProductId,
        )

  if (duplicateCompanyProductId) {
    const error = new Error(`Ja existe um produto cadastrado com o ID empresa ${normalizedCompanyProductId}.`)
    error.statusCode = 409
    throw error
  }
}

async function ensureProductIdCanBeCreated(product) {
  const existing = await prisma.appProductRecord.findUnique({
    where: { id: product.id },
    select: { id: true, name: true },
  })

  if (existing) {
    const error = new Error(`ID de produto ja pertence a ${existing.name}. Atualize a pagina e tente salvar novamente.`)
    error.statusCode = 409
    throw error
  }
}

async function ensureServiceItemIdCanBeCreated(serviceItem) {
  const existing = await prisma.appServiceItemRecord.findUnique({
    where: { id: serviceItem.id },
    select: { id: true, name: true },
  })

  if (existing) {
    const error = new Error(`ID de item ja pertence a ${existing.name}. Atualize a pagina e tente salvar novamente.`)
    error.statusCode = 409
    throw error
  }
}

async function ensureUniqueServiceItemName(serviceItem, client = prisma) {
  const companyScopeIds = await getCompanyCatalogScopeIds(serviceItem.ownerCompanyId ?? serviceItem.companyId)
  const existing = await client.appServiceItemRecord.findMany({
    where: {
      OR: [
        { ownerCompanyId: { in: companyScopeIds } },
        { companyId: { in: companyScopeIds } },
      ],
    },
    select: { id: true, name: true, companyProductId: true },
  })

  const duplicateName = existing.find(
    (record) => record.id !== serviceItem.id && normalizeRegistrationNameKey(record.name) === normalizeRegistrationNameKey(serviceItem.name),
  )

  if (duplicateName) {
    const error = new Error(`Ja existe um item cadastrado com o nome ${serviceItem.name}.`)
    error.statusCode = 409
    throw error
  }

  const normalizedCompanyProductId = normalizeRegistrationText(serviceItem.companyProductId)
  const duplicateCompanyProductId =
    normalizedCompanyProductId === ''
      ? null
      : existing.find(
          (record) =>
            record.id !== serviceItem.id &&
            normalizeRegistrationText(record.companyProductId) === normalizedCompanyProductId,
        )

  if (duplicateCompanyProductId) {
    const error = new Error(`Ja existe um item cadastrado com o ID empresa ${normalizedCompanyProductId}.`)
    error.statusCode = 409
    throw error
  }
}

async function ensureUniqueTechnicalSheetName(technicalSheet, client = prisma) {
  const existing = await client.appTechnicalSheetRecord.findMany({
    where: { companyId: technicalSheet.companyId },
    select: { id: true, name: true },
  })

  const duplicateName = existing.find(
    (record) =>
      record.id !== technicalSheet.id &&
      normalizeRegistrationNameKey(record.name) === normalizeRegistrationNameKey(technicalSheet.name),
  )

  if (duplicateName) {
    const error = new Error(`Ja existe uma ficha tecnica cadastrada com o nome ${technicalSheet.name}.`)
    error.statusCode = 409
    throw error
  }

  const companyProductIdEntries = Object.entries(
    normalizeTechnicalSheetCompanyProductIdsByCompanyId(
      technicalSheet.companyProductIdsByCompanyId,
      technicalSheet.ownerCompanyId ?? technicalSheet.companyId,
      technicalSheet.companyProductId,
    ),
  )
  for (const [rawCompanyId, companyProductId] of companyProductIdEntries) {
    const companyId = parseIntegerParam(rawCompanyId)
    if (companyId === null || companyProductId === '') {
      continue
    }
    const companyScopeIds = await getCompanyCatalogScopeIds(companyId, client)
    const visibleSheets = await client.appTechnicalSheetRecord.findMany({
      where: {
        OR: [
          { ownerCompanyId: companyId },
          { companyId },
          { sharedCompanyIds: { has: companyId } },
        ],
      },
      select: {
        id: true,
        companyId: true,
        ownerCompanyId: true,
        sharedCompanyIds: true,
        companyProductId: true,
        companyProductIdsByCompanyId: true,
        companyProductIdAliasesByCompanyId: true,
        name: true,
      },
    })
    const duplicateCompanyProductId = visibleSheets.find((record) => {
      if (
        record.id === technicalSheet.id ||
        !isTechnicalSheetRecordVisibleForCompany(record, companyId, companyScopeIds)
      ) {
        return false
      }
      return (
        getTechnicalSheetCompanyProductId(record, companyId) === companyProductId ||
        getTechnicalSheetCompanyProductIdAliases(record, companyId).includes(companyProductId)
      )
    })

    if (duplicateCompanyProductId) {
      const error = new Error(
        `Ja existe uma ficha tecnica cadastrada com o ID empresa ${companyProductId} para esta empresa: ${duplicateCompanyProductId.name}.`,
      )
      error.statusCode = 409
      throw error
    }
  }

  const aliasesByCompanyId = normalizeTechnicalSheetCompanyProductIdAliasesByCompanyId(
    technicalSheet.companyProductIdAliasesByCompanyId,
    technicalSheet.ownerCompanyId ?? technicalSheet.companyId,
    technicalSheet.companyProductId,
    normalizeTechnicalSheetCompanyProductIdsByCompanyId(
      technicalSheet.companyProductIdsByCompanyId,
      technicalSheet.ownerCompanyId ?? technicalSheet.companyId,
      technicalSheet.companyProductId,
    ),
  )
  for (const [rawCompanyId, aliases] of Object.entries(aliasesByCompanyId)) {
    const companyId = parseIntegerParam(rawCompanyId)
    if (companyId === null || aliases.length === 0) {
      continue
    }
    const companyProductIdsByCompanyId = normalizeTechnicalSheetCompanyProductIdsByCompanyId(
      technicalSheet.companyProductIdsByCompanyId,
      technicalSheet.ownerCompanyId ?? technicalSheet.companyId,
      technicalSheet.companyProductId,
    )
    const primaryCompanyProductId = companyProductIdsByCompanyId[String(companyId)] ?? ''
    const repeatedAlias = aliases.find((alias) => alias === primaryCompanyProductId)
    if (repeatedAlias) {
      const error = new Error(`O alias ${repeatedAlias} ja esta definido como ID empresa principal desta ficha.`)
      error.statusCode = 409
      throw error
    }
    const companyScopeIds = await getCompanyCatalogScopeIds(companyId, client)
    const visibleSheets = await client.appTechnicalSheetRecord.findMany({
      where: {
        OR: [
          { ownerCompanyId: companyId },
          { companyId },
          { sharedCompanyIds: { has: companyId } },
        ],
      },
      select: {
        id: true,
        companyId: true,
        ownerCompanyId: true,
        sharedCompanyIds: true,
        companyProductId: true,
        companyProductIdsByCompanyId: true,
        companyProductIdAliasesByCompanyId: true,
        name: true,
      },
    })
    const duplicateAlias = aliases
      .map((alias) => ({
        alias,
        duplicateSheet: visibleSheets.find((record) => {
          if (
            record.id === technicalSheet.id ||
            !isTechnicalSheetRecordVisibleForCompany(record, companyId, companyScopeIds)
          ) {
            return false
          }
          return (
            getTechnicalSheetCompanyProductId(record, companyId) === alias ||
            getTechnicalSheetCompanyProductIdAliases(record, companyId).includes(alias)
          )
        }) ?? null,
      }))
      .find((item) => item.duplicateSheet !== null)

    if (duplicateAlias?.duplicateSheet) {
      const error = new Error(
        `Ja existe uma ficha tecnica cadastrada com o alias de ID empresa ${duplicateAlias.alias} para esta empresa: ${duplicateAlias.duplicateSheet.name}.`,
      )
      error.statusCode = 409
      throw error
    }
  }
}

async function ensureProductTechnicalSheetLinkCanBeSaved(product) {
  if (typeof product.technicalSheetId !== 'number') {
    if (hasTechnicalSheetProductIdPrefix(product.id)) {
      const error = new Error('ID reservado de ficha tecnica nao pode ser salvo como produto sem ficha vinculada.')
      error.statusCode = 409
      throw error
    }

    return
  }

  const technicalSheet = await prisma.appTechnicalSheetRecord.findUnique({
    where: { id: product.technicalSheetId },
    select: { id: true, companyId: true, ownerCompanyId: true, productId: true, name: true },
  })

  if (!technicalSheet) {
    const error = new Error('A ficha tecnica vinculada ao produto nao foi encontrada.')
    error.statusCode = 409
    throw error
  }

  if (
    technicalSheet.companyId !== product.companyId ||
    technicalSheet.ownerCompanyId !== product.ownerCompanyId
  ) {
    const error = new Error(
      `A ficha tecnica vinculada ao produto pertence a outra empresa: ${technicalSheet.name}.`,
    )
    error.statusCode = 409
    throw error
  }

  if (technicalSheet.productId !== product.id) {
    const error = new Error(
      `ID interno do produto vinculado deve ser gerado pela ficha tecnica ${technicalSheet.name}.`,
    )
    error.statusCode = 409
    throw error
  }
}

async function createTechnicalSheetRecordWithAllocatedId(technicalSheet) {
  let lastError = null

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await prisma.$transaction(async (transaction) => {
        await transaction.$queryRawUnsafe(
          'SELECT 1 AS locked FROM pg_advisory_xact_lock($1)',
          technicalSheetIdAllocationLockKey,
        )

        const result = await transaction.appTechnicalSheetRecord.aggregate({
          _max: { id: true },
        })
        let nextId = (result._max.id ?? 0) + 1

        if (nextId > maxInt32Id) {
          const error = new Error('Nao ha IDs de ficha tecnica disponiveis.')
          error.statusCode = 409
          throw error
        }

        await ensureUniqueTechnicalSheetName({ ...technicalSheet, id: nextId }, transaction)

        while (nextId <= maxInt32Id) {
          const existing = await transaction.appTechnicalSheetRecord.findUnique({
            where: { id: nextId },
            select: { id: true },
          })
          if (!existing) {
            break
          }
          nextId += 1
        }

        if (nextId > maxInt32Id) {
          const error = new Error('Nao ha IDs de ficha tecnica disponiveis.')
          error.statusCode = 409
          throw error
        }

        const productId = await allocateTechnicalSheetProductId(technicalSheet.kind, transaction)

        return transaction.appTechnicalSheetRecord.create({
          data: { ...technicalSheet, id: nextId, productId },
        })
      })
    } catch (error) {
      lastError = error
      if (error.statusCode || error.code !== 'P2002') {
        throw error
      }
    }
  }

  throw lastError ?? new Error('Erro ao salvar ficha tecnica.')
}

async function ensureTechnicalSheetIdCanBeSaved(technicalSheet) {
  const existing = await prisma.appTechnicalSheetRecord.findUnique({
    where: { id: technicalSheet.id },
    select: { id: true, companyId: true, ownerCompanyId: true, name: true },
  })

  if (
    existing &&
    (existing.companyId !== technicalSheet.companyId || existing.ownerCompanyId !== technicalSheet.ownerCompanyId)
  ) {
    const error = new Error(
      `ID de ficha tecnica ja pertence a ${existing.name}. Atualize a pagina e tente salvar novamente.`,
    )
    error.statusCode = 409
    throw error
  }
}

function normalizeCompanyPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const company = value
  const id = parseIntegerParam(company.id)
  const status = company.status === 'INATIVA' ? 'INATIVA' : company.status === 'ATIVA' ? 'ATIVA' : null
  const linkedCompanyIds = Array.isArray(company.linkedCompanyIds)
    ? Array.from(
        new Set(
          company.linkedCompanyIds
            .map((item) => parseIntegerParam(item))
            .filter((item) => item !== null && item !== id),
        ),
      )
    : []
  if (
    id === null ||
    typeof company.tradeName !== 'string' ||
    typeof company.legalName !== 'string' ||
    typeof company.cnpj !== 'string' ||
    typeof company.cep !== 'string' ||
    typeof company.street !== 'string' ||
    typeof company.number !== 'string' ||
    typeof company.complement !== 'string' ||
    typeof company.neighborhood !== 'string' ||
    typeof company.city !== 'string' ||
    typeof company.state !== 'string' ||
    status === null
  ) {
    return null
  }

  return {
    id,
    tradeName: company.tradeName,
    legalName: company.legalName,
    cnpj: company.cnpj,
    cep: company.cep,
    street: company.street,
    number: company.number,
    complement: company.complement,
    neighborhood: company.neighborhood,
    city: company.city,
    state: company.state,
    status,
    linkedCompanyIds,
  }
}

function normalizeAccessProfilePayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const profile = value
  const id = parseIntegerParam(profile.id)
  const companyId = parseIntegerParam(profile.companyId)
  const role =
    profile.role === 'Administrativo' || profile.role === 'Gestor' || profile.role === 'Colaborador'
      ? profile.role
      : null
  if (
    id === null ||
    companyId === null ||
    typeof profile.name !== 'string' ||
    role === null ||
    typeof profile.isActive !== 'boolean' ||
    !profile.sectionAccess ||
    typeof profile.sectionAccess !== 'object' ||
    !profile.catalogAccess ||
    typeof profile.catalogAccess !== 'object'
  ) {
    return null
  }

  return {
    id,
    companyId,
    name: profile.name,
    role,
    sectionAccess: profile.sectionAccess,
    catalogAccess: profile.catalogAccess,
    recipePanelAccess:
      profile.recipePanelAccess && typeof profile.recipePanelAccess === 'object'
        ? profile.recipePanelAccess
        : {
            showPreparoTab: true,
            showExecucaoTab: true,
            executionBlocks: {
              baseSummary: true,
              yieldControls: true,
              costMetrics: true,
              productImage: true,
              description: true,
              serviceItems: true,
              ingredients: true,
              garnishes: true,
              preparationMode: true,
              flavorProfile: true,
              storytelling: true,
              salesArguments: true,
              harmonization: true,
            },
          },
    isActive: profile.isActive,
  }
}

function normalizeUserPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const user = value
  const id = parseIntegerParam(user.id)
  const companyId = user.companyId === null ? null : parseIntegerParam(user.companyId)
  const accessProfileId = user.accessProfileId === null ? null : parseIntegerParam(user.accessProfileId)
  const role = user.role === 'Administrativo' || user.role === 'Gestor' || user.role === 'Colaborador' ? user.role : null
  const companyIds = Array.isArray(user.companyIds)
    ? Array.from(new Set(user.companyIds.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []
  const sectors = Array.isArray(user.sectors) ? user.sectors.filter((item) => typeof item === 'string') : []
  if (
    id === null ||
    typeof user.fullName !== 'string' ||
    typeof user.username !== 'string' ||
    typeof user.password !== 'string' ||
    role === null ||
    typeof user.isActive !== 'boolean' ||
    !user.sectionAccess ||
    typeof user.sectionAccess !== 'object' ||
    !user.catalogAccess ||
    typeof user.catalogAccess !== 'object'
  ) {
    return null
  }

  const defaultRecipePanelAccess = {
    showPreparoTab: true,
    showExecucaoTab: true,
    executionBlocks: {
      baseSummary: true,
      yieldControls: true,
      costMetrics: true,
      productImage: true,
      description: true,
      serviceItems: true,
      ingredients: true,
      garnishes: true,
      preparationMode: true,
      flavorProfile: true,
      storytelling: true,
      salesArguments: true,
      harmonization: true,
    },
  }
  const normalizedRecipePanelAccess =
    user.recipePanelAccess && typeof user.recipePanelAccess === 'object'
      ? user.recipePanelAccess
      : defaultRecipePanelAccess

  const normalizedCompanyIds = Array.from(new Set([...companyIds, ...(companyId === null ? [] : [companyId])]))
  const normalizedMemberships = Array.isArray(user.memberships)
    ? user.memberships
        .map((membership, index) => {
          if (!membership || typeof membership !== 'object') {
            return null
          }

          const membershipCompanyId = parseIntegerParam(membership.companyId)
          const membershipAccessProfileId =
            membership.accessProfileId === null ? null : parseIntegerParam(membership.accessProfileId)
          const membershipRole =
            membership.role === 'Administrativo' || membership.role === 'Gestor' || membership.role === 'Colaborador'
              ? membership.role
              : role

          if (
            membershipCompanyId === null ||
            !membership.sectionAccess ||
            typeof membership.sectionAccess !== 'object' ||
            !membership.catalogAccess ||
            typeof membership.catalogAccess !== 'object'
          ) {
            return null
          }

          return {
            id: parseIntegerParam(membership.id) ?? -(index + 1),
            companyId: membershipCompanyId,
            role: membershipRole,
            sectors: Array.isArray(membership.sectors) ? membership.sectors.filter((item) => typeof item === 'string') : [],
            sectionAccess: membership.sectionAccess,
            catalogAccess: membership.catalogAccess,
            recipePanelAccess:
              membership.recipePanelAccess && typeof membership.recipePanelAccess === 'object'
                ? membership.recipePanelAccess
                : normalizedRecipePanelAccess,
            accessProfileId: membershipAccessProfileId,
            isActive: membership.isActive !== false,
          }
        })
        .filter((membership) => membership !== null)
    : normalizedCompanyIds.map((membershipCompanyId, index) => ({
        id: -(index + 1),
        companyId: membershipCompanyId,
        role,
        sectors,
        sectionAccess: user.sectionAccess,
        catalogAccess: user.catalogAccess,
        recipePanelAccess: normalizedRecipePanelAccess,
        accessProfileId,
        isActive: user.isActive,
      }))

  return {
    id,
    fullName: user.fullName,
    username: user.username,
    password: user.password,
    role,
    companyId,
    companyIds: normalizedCompanyIds,
    sectors,
    sectionAccess: user.sectionAccess,
    catalogAccess: user.catalogAccess,
    recipePanelAccess: normalizedRecipePanelAccess,
    accessProfileId,
    isActive: user.isActive,
    memberships: normalizedMemberships,
  }
}

function normalizeStockModuleSettingsPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const companyId = parseIntegerParam(record.companyId)
  if (companyId === null) {
    return null
  }

  return {
    companyId,
    inventorySummaryEditProfileIds: normalizeIntegerArray(record.inventorySummaryEditProfileIds),
    inventorySummaryDeleteProfileIds: normalizeIntegerArray(record.inventorySummaryDeleteProfileIds),
    closedInventoryReopenProfileIds: normalizeIntegerArray(record.closedInventoryReopenProfileIds),
    closedInventoryDeleteProfileIds: normalizeIntegerArray(record.closedInventoryDeleteProfileIds),
    salesImportDefaultHistoryMode:
      typeof record.salesImportDefaultHistoryMode === 'string' && record.salesImportDefaultHistoryMode.trim() !== ''
        ? record.salesImportDefaultHistoryMode.trim()
        : 'ROLLING_MONTHS',
    salesImportDefaultHistoryMonths: parseIntegerParam(record.salesImportDefaultHistoryMonths) ?? 3,
    salesImportDefaultCoverageDays: parseIntegerParam(record.salesImportDefaultCoverageDays) ?? 7,
    salesImportDefaultSafetyMarginPercent:
      typeof record.salesImportDefaultSafetyMarginPercent === 'string' && record.salesImportDefaultSafetyMarginPercent.trim() !== ''
        ? record.salesImportDefaultSafetyMarginPercent.trim()
        : '20',
    salesImportAutoApplySuggestedMinimum: record.salesImportAutoApplySuggestedMinimum !== false,
    salesImportAllowManualMinimumOverride: record.salesImportAllowManualMinimumOverride !== false,
    salesImportUnmatchedRowPolicy:
      typeof record.salesImportUnmatchedRowPolicy === 'string' && record.salesImportUnmatchedRowPolicy.trim() !== ''
        ? record.salesImportUnmatchedRowPolicy.trim()
        : 'BLOCK',
    salesImportDuplicateRowPolicy:
      typeof record.salesImportDuplicateRowPolicy === 'string' && record.salesImportDuplicateRowPolicy.trim() !== ''
        ? record.salesImportDuplicateRowPolicy.trim()
        : 'BLOCK',
  }
}

function normalizeCatalogSharingSaleFeePayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const ownerCompanyId = parseIntegerParam(record.ownerCompanyId)
  const targetCompanyId = parseIntegerParam(record.targetCompanyId)
  if (ownerCompanyId === null || targetCompanyId === null || ownerCompanyId === targetCompanyId) {
    return null
  }

  const rawPercentage =
    typeof record.preparationSaleFeePercentage === 'string' || typeof record.preparationSaleFeePercentage === 'number'
      ? String(record.preparationSaleFeePercentage).trim().replace(',', '.')
      : ''
  if (rawPercentage === '') {
    return {
      ownerCompanyId,
      targetCompanyId,
      preparationSaleFeePercentage: '0',
    }
  }

  const percentage = Number.parseFloat(rawPercentage)
  if (!Number.isFinite(percentage) || percentage < 0 || percentage > 1000) {
    return null
  }

  return {
    ownerCompanyId,
    targetCompanyId,
    preparationSaleFeePercentage: String(percentage),
  }
}

function areCompanyRecordsLinked(companyById, ownerCompanyId, targetCompanyId) {
  if (ownerCompanyId === targetCompanyId) {
    return false
  }

  const ownerCompany = companyById.get(ownerCompanyId)
  const targetCompany = companyById.get(targetCompanyId)
  if (!ownerCompany || !targetCompany) {
    return false
  }

  const ownerLinks = Array.isArray(ownerCompany.linkedCompanyIds) ? ownerCompany.linkedCompanyIds : []
  const targetLinks = Array.isArray(targetCompany.linkedCompanyIds) ? targetCompany.linkedCompanyIds : []
  return ownerLinks.includes(targetCompanyId) || targetLinks.includes(ownerCompanyId)
}

async function getCompanyCatalogScopeIds(companyId, client = prisma) {
  const companies = await client.appCompanyRecord.findMany({
    select: { id: true, linkedCompanyIds: true },
  })
  const visitedCompanyIds = new Set()
  const pendingCompanyIds = [companyId]

  while (pendingCompanyIds.length > 0) {
    const currentCompanyId = pendingCompanyIds.shift()
    if (currentCompanyId === undefined || visitedCompanyIds.has(currentCompanyId)) {
      continue
    }

    visitedCompanyIds.add(currentCompanyId)
    const currentCompany = companies.find((company) => company.id === currentCompanyId) ?? null
    const directLinkedCompanyIds = Array.isArray(currentCompany?.linkedCompanyIds)
      ? currentCompany.linkedCompanyIds.filter((linkedCompanyId) => linkedCompanyId !== currentCompanyId)
      : []
    const reverseLinkedCompanyIds = companies
      .filter(
        (company) =>
          company.id !== currentCompanyId &&
          Array.isArray(company.linkedCompanyIds) &&
          company.linkedCompanyIds.includes(currentCompanyId),
      )
      .map((company) => company.id)

    const neighborCompanyIds = [...directLinkedCompanyIds, ...reverseLinkedCompanyIds]
    neighborCompanyIds.forEach((linkedCompanyId) => {
      if (!visitedCompanyIds.has(linkedCompanyId)) {
        pendingCompanyIds.push(linkedCompanyId)
      }
    })
  }

  return Array.from(visitedCompanyIds).sort((left, right) => left - right)
}

function normalizeAuditLogPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const actorUserId = record.actorUserId === null ? null : parseIntegerParam(record.actorUserId)
  const relatedCompanyIds = Array.isArray(record.relatedCompanyIds)
    ? Array.from(new Set(record.relatedCompanyIds.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []

  if (
    id === null ||
    companyId === null ||
    typeof record.actorUserName !== 'string' ||
    typeof record.actorUsername !== 'string' ||
    typeof record.actorRole !== 'string' ||
    typeof record.actorKind !== 'string' ||
    typeof record.module !== 'string' ||
    typeof record.actionKey !== 'string' ||
    typeof record.actionLabel !== 'string' ||
    typeof record.targetType !== 'string' ||
    typeof record.targetId !== 'string' ||
    typeof record.targetLabel !== 'string' ||
    typeof record.summary !== 'string' ||
    typeof record.impactSummary !== 'string' ||
    typeof record.severity !== 'string' ||
    typeof record.result !== 'string' ||
    typeof record.occurredAt !== 'string'
  ) {
    return null
  }

  return {
    id,
    companyId,
    actorUserId,
    actorUserName: record.actorUserName.trim(),
    actorUsername: record.actorUsername.trim(),
    actorRole: record.actorRole.trim(),
    actorKind: record.actorKind.trim(),
    module: record.module.trim(),
    actionKey: record.actionKey.trim(),
    actionLabel: record.actionLabel.trim(),
    targetType: record.targetType.trim(),
    targetId: record.targetId.trim(),
    targetLabel: record.targetLabel.trim(),
    summary: record.summary.trim(),
    impactSummary: record.impactSummary.trim(),
    severity: record.severity.trim(),
    result: record.result.trim(),
    relatedCompanyIds,
    details: record.details && typeof record.details === 'object' ? record.details : {},
    occurredAt: record.occurredAt,
  }
}

function normalizeSalesImportTemplatePayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = record.stockCenterId === null ? null : parseIntegerParam(record.stockCenterId)

  if (
    id === null ||
    companyId === null ||
    typeof record.name !== 'string' ||
    typeof record.sheetName !== 'string' ||
    typeof record.dateMode !== 'string' ||
    typeof record.dateColumn !== 'string' ||
    typeof record.dateCell !== 'string' ||
    typeof record.codeColumn !== 'string' ||
    typeof record.quantityColumn !== 'string'
  ) {
    return null
  }

  return {
    id,
    companyId,
    stockCenterId,
    name: record.name.trim(),
    sheetName: record.sheetName.trim(),
    headerRow: parseIntegerParam(record.headerRow) ?? 1,
    dataStartRow: parseIntegerParam(record.dataStartRow) ?? 2,
    dateMode: record.dateMode.trim(),
    dateColumn: record.dateColumn.trim(),
    dateCell: record.dateCell.trim(),
    codeColumn: record.codeColumn.trim(),
    quantityColumn: record.quantityColumn.trim(),
    isActive: record.isActive !== false,
  }
}

function normalizeSalesImportBatchPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const templateId = record.templateId === null ? null : parseIntegerParam(record.templateId)
  const uploadedByUserId = record.uploadedByUserId === null ? null : parseIntegerParam(record.uploadedByUserId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.uploadedByUserName !== 'string' ||
    typeof record.fileName !== 'string' ||
    typeof record.historyMode !== 'string' ||
    typeof record.safetyMarginPercent !== 'string' ||
    typeof record.status !== 'string' ||
    typeof record.importedAt !== 'string'
  ) {
    return null
  }

  const summary = record.summary && typeof record.summary === 'object' && !Array.isArray(record.summary) ? { ...record.summary } : {}
  if (typeof record.importCode === 'string' && record.importCode.trim() !== '' && typeof summary.importCode !== 'string') {
    summary.importCode = record.importCode.trim()
  }

  return {
    id,
    companyId,
    stockCenterId,
    templateId,
    uploadedByUserId,
    uploadedByUserName: record.uploadedByUserName.trim(),
    fileName: record.fileName.trim(),
    historyMode: record.historyMode.trim(),
    historyMonths: record.historyMonths === null ? null : parseIntegerParam(record.historyMonths),
    coverageDays: parseIntegerParam(record.coverageDays) ?? 7,
    safetyMarginPercent: record.safetyMarginPercent.trim(),
    postingMode: typeof record.postingMode === 'string' && record.postingMode.trim() !== '' ? record.postingMode.trim() : 'ANALYTICAL_ONLY',
    status: record.status.trim(),
    importedAt: record.importedAt,
    summary,
  }
}

function normalizeSalesImportRowPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const batchId = parseIntegerParam(record.batchId)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const matchedTechnicalSheetId = record.matchedTechnicalSheetId === null ? null : parseIntegerParam(record.matchedTechnicalSheetId)

  if (
    id === null ||
    batchId === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.sourceRowKey !== 'string' ||
    typeof record.consumedAt !== 'string' ||
    typeof record.companyProductId !== 'string' ||
    typeof record.quantity !== 'string' ||
    typeof record.matchedKind !== 'string' ||
    typeof record.status !== 'string' ||
    typeof record.errorMessage !== 'string'
  ) {
    return null
  }

  return {
    id,
    batchId,
    companyId,
    stockCenterId,
    sourceRowKey: record.sourceRowKey,
    consumedAt: record.consumedAt,
    companyProductId: record.companyProductId.trim(),
    quantity: record.quantity.trim(),
    matchedTechnicalSheetId,
    matchedKind: record.matchedKind.trim(),
    status: record.status.trim(),
    errorMessage: record.errorMessage.trim(),
  }
}

function normalizeSalesConsumptionPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const sourceBatchId = parseIntegerParam(record.sourceBatchId)
  const sourceTechnicalSheetId = parseIntegerParam(record.sourceTechnicalSheetId)
  const stockMovementId = record.stockMovementId === null ? null : parseIntegerParam(record.stockMovementId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    sourceBatchId === null ||
    sourceTechnicalSheetId === null ||
    typeof record.consumedAt !== 'string' ||
    typeof record.sourceTechnicalSheetKind !== 'string' ||
    typeof record.ingredientProductId !== 'string' ||
    typeof record.quantityConsumed !== 'string' ||
    typeof record.unit !== 'string' ||
    typeof record.stockPostingStatus !== 'string' ||
    typeof record.postedAt !== 'string'
  ) {
    return null
  }

  return {
    id,
    companyId,
    stockCenterId,
    consumedAt: record.consumedAt,
    sourceBatchId,
    sourceTechnicalSheetId,
    sourceTechnicalSheetKind: record.sourceTechnicalSheetKind.trim(),
    ingredientProductId: record.ingredientProductId.trim(),
    quantityConsumed: record.quantityConsumed.trim(),
    unit: record.unit.trim(),
    stockPostingStatus: record.stockPostingStatus.trim(),
    stockMovementId,
    postedAt: record.postedAt,
  }
}

function normalizeStockCenterPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const userIds = Array.isArray(record.userIds)
    ? Array.from(new Set(record.userIds.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []
  const responsibleUserIds = Array.isArray(record.responsibleUserIds)
    ? Array.from(new Set(record.responsibleUserIds.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []
  const producedTechnicalSheetIds = Array.isArray(record.producedTechnicalSheetIds)
    ? Array.from(new Set(record.producedTechnicalSheetIds.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []
  const distributedProductIds = Array.isArray(record.distributedProductIds)
    ? Array.from(
        new Set(
          record.distributedProductIds
            .filter((item) => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      )
    : []
  const suppliedCenterIds = Array.isArray(record.suppliedCenterIds)
    ? Array.from(new Set(record.suppliedCenterIds.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []
  const minimumStocks = Array.isArray(record.minimumStocks)
    ? record.minimumStocks
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          kind:
            item.kind === 'PRODUTO' || item.kind === 'ITEM' || item.kind === 'PREPARO' || item.kind === 'PRODUTO_INTERNO'
              ? item.kind
              : 'PREPARO',
          technicalSheetId: parseIntegerParam(item.technicalSheetId),
          productId: typeof item.productId === 'string' ? item.productId : '',
          serviceItemId: typeof item.serviceItemId === 'string' ? item.serviceItemId : '',
          packageId: parseIntegerParam(item.packageId),
          minimumQuantity: typeof item.minimumQuantity === 'string' ? item.minimumQuantity.trim() : '',
          suggestedMinimumQuantity:
            typeof item.suggestedMinimumQuantity === 'string' ? item.suggestedMinimumQuantity.trim() : undefined,
          minimumSource:
            item.minimumSource === 'SUGERIDO_VENDAS' || item.minimumSource === 'MANUAL' ? item.minimumSource : undefined,
          realMinimumSource:
            item.realMinimumSource === 'SUGERIDO_VENDAS' || item.realMinimumSource === 'MANUAL'
              ? item.realMinimumSource
              : undefined,
          suggestedContext:
            item.suggestedContext === 'CONSUMO_PROPRIO' || item.suggestedContext === 'ESPELHO_ABASTECIMENTO'
              ? item.suggestedContext
              : undefined,
          suggestedAt: typeof item.suggestedAt === 'string' ? item.suggestedAt : undefined,
          overriddenAt: typeof item.overriddenAt === 'string' ? item.overriddenAt : undefined,
        }))
        .filter((item) => item.minimumQuantity !== '' || (item.suggestedMinimumQuantity ?? '') !== '')
    : []
  const salesImportSettings =
    record.salesImportSettings && typeof record.salesImportSettings === 'object'
      ? {
          historyMode:
            record.salesImportSettings.historyMode === 'FULL_PERIOD' ||
            record.salesImportSettings.historyMode === 'SAME_PERIOD_LAST_YEAR'
              ? record.salesImportSettings.historyMode
              : 'ROLLING_MONTHS',
          historyMonths: Math.max(1, parseIntegerParam(record.salesImportSettings.historyMonths) ?? 3),
          coverageDays: Math.max(1, parseIntegerParam(record.salesImportSettings.coverageDays) ?? 7),
          coverageMode:
            record.salesImportSettings.coverageMode === 'DAILY' ||
            record.salesImportSettings.coverageMode === 'WEEKLY' ||
            record.salesImportSettings.coverageMode === 'FORTNIGHTLY' ||
            record.salesImportSettings.coverageMode === 'MONTHLY'
              ? record.salesImportSettings.coverageMode
              : (() => {
                  const legacyCoverageDays = parseIntegerParam(record.salesImportSettings.coverageDays)
                  if (legacyCoverageDays === null) {
                    return 'WEEKLY'
                  }
                  if (legacyCoverageDays <= 1) {
                    return 'DAILY'
                  }
                  if (legacyCoverageDays <= 7) {
                    return 'WEEKLY'
                  }
                  if (legacyCoverageDays <= 15) {
                    return 'FORTNIGHTLY'
                  }
                  return 'MONTHLY'
                })(),
          coverageWeekStartsOn:
            typeof record.salesImportSettings.coverageWeekStartsOn === 'number'
              ? Math.min(6, Math.max(0, Math.trunc(record.salesImportSettings.coverageWeekStartsOn)))
              : 1,
          safetyMarginPercent:
            typeof record.salesImportSettings.safetyMarginPercent === 'string'
              ? record.salesImportSettings.safetyMarginPercent.trim() || '20'
              : '20',
          consumptionMethod:
            record.salesImportSettings.consumptionMethod === 'MEDIAN_DAILY' ? 'MEDIAN_DAILY' : 'SIMPLE_AVERAGE',
          mirrorDependentMinimums: record.salesImportSettings.mirrorDependentMinimums === true,
          autoApplySuggestedMinimum: record.salesImportSettings.autoApplySuggestedMinimum !== false,
          allowManualMinimumOverride: record.salesImportSettings.allowManualMinimumOverride !== false,
          unmatchedRowPolicy: record.salesImportSettings.unmatchedRowPolicy === 'SKIP' ? 'SKIP' : 'BLOCK',
          duplicateRowPolicy: record.salesImportSettings.duplicateRowPolicy === 'SKIP' ? 'SKIP' : 'BLOCK',
          productionSupplyRequestAutomation:
            record.salesImportSettings.productionSupplyRequestAutomation === 'CREATE_PENDING' ||
            record.salesImportSettings.productionSupplyRequestAutomation === 'APPROVE_AND_SEND'
              ? record.salesImportSettings.productionSupplyRequestAutomation
              : 'MANUAL',
          distributorPurchaseRequestAutomation:
            record.salesImportSettings.distributorPurchaseRequestAutomation === 'CREATE_PENDING' ||
            record.salesImportSettings.distributorPurchaseRequestAutomation === 'APPROVE_AND_SEND'
              ? record.salesImportSettings.distributorPurchaseRequestAutomation
              : 'MANUAL',
          allowNegativeSupplyShipment: record.salesImportSettings.allowNegativeSupplyShipment === true,
        }
      : {
          historyMode: 'ROLLING_MONTHS',
          historyMonths: 3,
          coverageDays: 7,
          coverageMode: 'WEEKLY',
          coverageWeekStartsOn: 1,
          safetyMarginPercent: '20',
          consumptionMethod: 'SIMPLE_AVERAGE',
          mirrorDependentMinimums: false,
          autoApplySuggestedMinimum: true,
          allowManualMinimumOverride: true,
          unmatchedRowPolicy: 'BLOCK',
          duplicateRowPolicy: 'BLOCK',
          productionSupplyRequestAutomation: 'MANUAL',
          distributorPurchaseRequestAutomation: 'MANUAL',
          allowNegativeSupplyShipment: false,
        }

  if (
    id === null ||
    companyId === null ||
    typeof record.name !== 'string' ||
    typeof record.code !== 'string' ||
    typeof record.sector !== 'string' ||
    typeof record.isProducer !== 'boolean' ||
    typeof record.isActive !== 'boolean'
  ) {
    return null
  }

  return {
    id,
    companyId,
    name: record.name,
    code: record.code,
    sector: record.sector,
    userIds,
    responsibleUserIds,
    isProducer: record.isProducer,
    producedTechnicalSheetIds,
    isDistributor: record.isDistributor === true,
    distributesAllProducts: record.distributesAllProducts === true,
    distributedProductIds,
    suppliedCenterIds,
    minimumStocks,
    salesImportSettings,
    isActive: record.isActive,
  }
}

function normalizeRequisitionPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const requisitionGroupId = parseIntegerParam(record.requisitionGroupId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const supplyCenterId = record.supplyCenterId === null ? null : parseIntegerParam(record.supplyCenterId)
  const supplyCompanyId = record.supplyCompanyId === null ? null : parseIntegerParam(record.supplyCompanyId)
  const planningRootRequestId = record.planningRootRequestId === null ? null : parseIntegerParam(record.planningRootRequestId)
  const planningSourceCenterId = record.planningSourceCenterId === null ? null : parseIntegerParam(record.planningSourceCenterId)
  const planningSourceSheetId = record.planningSourceSheetId === null ? null : parseIntegerParam(record.planningSourceSheetId)
  const createdByUserId = record.createdByUserId === null ? null : parseIntegerParam(record.createdByUserId)
  const approvedByUserId = record.approvedByUserId === null ? null : parseIntegerParam(record.approvedByUserId)
  const sentByUserId = record.sentByUserId === null ? null : parseIntegerParam(record.sentByUserId)
  const preparedByUserId = record.preparedByUserId === null ? null : parseIntegerParam(record.preparedByUserId)
  const receivedByUserId = record.receivedByUserId === null ? null : parseIntegerParam(record.receivedByUserId)
  const lastUpdatedByUserId = record.lastUpdatedByUserId === null ? null : parseIntegerParam(record.lastUpdatedByUserId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.stockCenterName !== 'string' ||
    typeof record.supplyCenterName !== 'string' ||
    typeof record.sector !== 'string' ||
    typeof record.countedAt !== 'string' ||
    typeof record.status !== 'string' ||
    typeof record.editScope !== 'string' ||
    !Array.isArray(record.lines) ||
    typeof record.createdAt !== 'string' ||
    typeof record.createdByUserName !== 'string' ||
    typeof record.approvedAt !== 'string' ||
    typeof record.approvedByUserName !== 'string' ||
    typeof record.sentAt !== 'string' ||
    typeof record.sentByUserName !== 'string' ||
    typeof record.preparedAt !== 'string' ||
    typeof record.preparedByUserName !== 'string' ||
    typeof record.receivedAt !== 'string' ||
    typeof record.receivedByUserName !== 'string' ||
    typeof record.lastUpdatedAt !== 'string' ||
    typeof record.lastUpdatedByUserName !== 'string'
  ) {
    return null
  }

  return {
    id,
    companyId,
    requisitionGroupId: requisitionGroupId ?? id,
    planningRootRequestId,
    planningSourceKind:
      record.planningSourceKind === 'PREPARO' ||
      record.planningSourceKind === 'PRODUTO_INTERNO' ||
      record.planningSourceKind === 'EXECUCAO'
        ? record.planningSourceKind
        : '',
    planningSourceCenterId,
    planningSourceCenterName: typeof record.planningSourceCenterName === 'string' ? record.planningSourceCenterName : '',
    planningSourceSheetId,
    planningSourceSheetName: typeof record.planningSourceSheetName === 'string' ? record.planningSourceSheetName : '',
    planningSourceQuantityLabel: typeof record.planningSourceQuantityLabel === 'string' ? record.planningSourceQuantityLabel : '',
    stockCenterId,
    stockCenterName: record.stockCenterName,
    supplyCenterId,
    supplyCenterName: record.supplyCenterName,
    supplyCompanyId,
    supplyCompanyName: typeof record.supplyCompanyName === 'string' ? record.supplyCompanyName : '',
    sector: record.sector,
    countedAt: record.countedAt,
    status: record.status,
    editScope: record.editScope,
    lines: record.lines,
    createdAt: record.createdAt,
    createdByUserId,
    createdByUserName: record.createdByUserName,
    approvedAt: record.approvedAt,
    approvedByUserId,
    approvedByUserName: record.approvedByUserName,
    sentAt: record.sentAt,
    sentByUserId,
    sentByUserName: record.sentByUserName,
    preparedAt: record.preparedAt,
    preparedByUserId,
    preparedByUserName: record.preparedByUserName,
    receivedAt: record.receivedAt,
    receivedByUserId,
    receivedByUserName: record.receivedByUserName,
    lastUpdatedAt: record.lastUpdatedAt,
    lastUpdatedByUserId,
    lastUpdatedByUserName: record.lastUpdatedByUserName,
  }
}

function hasLineSourceAllocations(line) {
  return Array.isArray(line?.sourceAllocations) && line.sourceAllocations.length > 0
}

function buildRequisitionLinePreserveKey(line) {
  return [
    typeof line?.key === 'string' ? line.key : '',
    line?.kind ?? '',
    line?.technicalSheetId ?? '',
    line?.productId ?? '',
    line?.packageId ?? '',
    line?.destinationType ?? '',
  ].join('::')
}

function preserveExistingRequisitionLineSourceAllocations(existing, requisition, options = {}) {
  if (options.allowSourceAllocationOverwrite || !existing || !Array.isArray(existing.lines) || !Array.isArray(requisition.lines)) {
    return requisition
  }

  const existingLinesByKey = new Map(
    existing.lines
      .filter((line) => hasLineSourceAllocations(line))
      .map((line) => [buildRequisitionLinePreserveKey(line), line]),
  )
  if (existingLinesByKey.size === 0) {
    return requisition
  }

  return {
    ...requisition,
    lines: requisition.lines.map((line) => {
      const existingLine = existingLinesByKey.get(buildRequisitionLinePreserveKey(line))
      return existingLine && hasLineSourceAllocations(existingLine)
        ? { ...line, sourceAllocations: existingLine.sourceAllocations }
        : line
    }),
  }
}

function buildServerInventoryAggregationKey(target) {
  if (target.kind === 'PREPARO' || target.kind === 'PRODUTO_INTERNO') {
    return `${target.kind}:${target.technicalSheetId ?? ''}`
  }

  if (target.kind === 'PRODUTO') {
    return `PRODUTO:${target.productId ?? ''}`
  }

  if (target.kind === 'ITEM') {
    return `ITEM:${target.serviceItemId ?? ''}`
  }

  return `VENDA:${target.technicalSheetId ?? ''}`
}

function isServerOperationalInventoryMovementLocation(value) {
  const normalizedValue = normalizeRegistrationText(value)
  return (
    normalizedValue === 'ENTRADA DE PRODUCAO' ||
    normalizedValue === 'ESTORNO DE CONSUMO DE PRODUCAO' ||
    normalizedValue === 'SAIDA PARA PRODUCAO' ||
    normalizedValue === 'SAIDA PARA REQUISICAO' ||
    normalizedValue === 'SAIDA POR VENDAS IMPORTADAS' ||
    normalizedValue === 'ESTORNO DE VENDAS IMPORTADAS' ||
    normalizedValue === 'RECEBIMENTO DE REQUISICAO' ||
    normalizedValue.startsWith('SAIDA POR DESPERDICIO')
  )
}

function isServerOutboundOperationalInventoryMovementLocation(value) {
  const normalizedValue = normalizeRegistrationText(value)
  return (
    normalizedValue === 'SAIDA PARA PRODUCAO' ||
    normalizedValue === 'SAIDA PARA REQUISICAO' ||
    normalizedValue === 'SAIDA POR VENDAS IMPORTADAS' ||
    normalizedValue.startsWith('SAIDA POR DESPERDICIO')
  )
}

function formatServerDecimal(value) {
  if (!Number.isFinite(value)) {
    return '0'
  }
  return String(Math.round(value * 1000) / 1000).replace('.', ',')
}

function getServerInventoryTrackedMovementQuantity(record) {
  const quantity = parseAppDecimal(record?.totalCountedQuantity) ?? 0
  return Math.abs(quantity)
}

function getServerTechnicalSheetBaseYield(sheet) {
  const declaredYield = parseAppDecimal(sheet?.outputQuantity) ?? 0
  return declaredYield > 0 ? declaredYield : 1
}

function getServerStockCenterBaseQuantity(sheet) {
  if (sheet?.outputUnit === 'UNIT') {
    return 1
  }

  const portionBase = parseAppDecimal(sheet?.portionSize) ?? 0
  return portionBase > 0 ? portionBase : getServerTechnicalSheetBaseYield(sheet)
}

function calculateServerNormalizedPackageQuantity(packageRecord, controlUnit) {
  const quantity = parseAppDecimal(packageRecord?.packageQuantity) ?? 0
  if (quantity <= 0) {
    return 0
  }

  if (controlUnit === 'UNIT' || controlUnit === 'COMBO') {
    return quantity
  }

  if (controlUnit === 'MILLILITER') {
    return packageRecord?.packageUnit === 'LITER' ? quantity * 1000 : quantity
  }

  return packageRecord?.packageUnit === 'KILOGRAM' ? quantity * 1000 : quantity
}

function getServerInventoryTotalUnit(controlUnit) {
  if (controlUnit === 'GRAM') {
    return 'GRAM'
  }
  if (controlUnit === 'UNIT') {
    return 'UNIT'
  }
  return 'MILLILITER'
}

function findServerPackageById(packages, packageId) {
  if (!Array.isArray(packages) || packageId === null || packageId === undefined || packageId === '') {
    return null
  }
  return packages.find((item) => String(item?.id) === String(packageId)) ?? null
}

function getServerRequisitionStockMovementConfig(line, context) {
  if ((line?.kind === 'PREPARO' || line?.kind === 'PRODUTO_INTERNO') && typeof line.technicalSheetId === 'number') {
    const sheet = context.technicalSheetById.get(line.technicalSheetId) ?? null
    if (!sheet) {
      return { multiplier: 1, totalUnit: 'MILLILITER' }
    }
    return {
      multiplier: getServerStockCenterBaseQuantity(sheet),
      totalUnit: getServerInventoryTotalUnit(sheet.outputUnit),
    }
  }

  if (line?.kind === 'PRODUTO') {
    const product = context.productById.get(line.productId) ?? null
    if (!product) {
      return { multiplier: 1, totalUnit: 'MILLILITER' }
    }
    const selectedPackage = findServerPackageById(product.packages, line.packageId)
    return {
      multiplier: selectedPackage ? calculateServerNormalizedPackageQuantity(selectedPackage, product.controlUnit) : 1,
      totalUnit: getServerInventoryTotalUnit(product.controlUnit),
    }
  }

  if (line?.kind === 'ITEM') {
    const serviceItem = context.serviceItemById.get(line.serviceItemId) ?? null
    const selectedPackage = findServerPackageById(serviceItem?.packages, line.packageId)
    return {
      multiplier: selectedPackage ? parseAppDecimal(selectedPackage.packageQuantity) ?? 1 : 1,
      totalUnit: 'UNIT',
    }
  }

  return { multiplier: 1, totalUnit: 'MILLILITER' }
}

async function getServerCurrentInventoryBalanceByAggregationKey(stockCenter) {
  const [inventoryRecords, inventoryCountSessions, inventoryCounts] = await Promise.all([
    prisma.appInventoryRecord.findMany({
      where: {
        companyId: stockCenter.companyId,
        stockCenterId: stockCenter.id,
        isClosed: true,
      },
    }),
    prisma.appInventoryCountSessionRecord.findMany({
      where: {
        companyId: stockCenter.companyId,
        stockCenterId: stockCenter.id,
      },
      select: {
        id: true,
        closedAt: true,
      },
    }),
    prisma.appInventoryCountRecord.findMany({
      where: {
        companyId: stockCenter.companyId,
        stockCenterId: stockCenter.id,
      },
    }),
  ])
  const sessionClosedAtById = new Map(inventoryCountSessions.map((record) => [record.id, record.closedAt]))
  const events = [
    ...inventoryRecords.map((inventoryRecord) => ({
      kind: 'INVENTORY',
      countedAt: inventoryRecord.countedAt,
      eventTimestamp: inventoryRecord.startedAt || inventoryRecord.closedAt || inventoryRecord.countedAt,
      sortId: inventoryRecord.id,
      inventoryRecord,
    })),
    ...inventoryCounts
      .filter((record) => isServerOperationalInventoryMovementLocation(record.storageLocation))
      .map((record) => ({
        kind: 'RECORD',
        countedAt: record.countedAt,
        eventTimestamp: sessionClosedAtById.get(record.sessionId) || record.countedAt,
        sortId: record.id,
        record,
      })),
  ].sort(
    (left, right) =>
      String(left.countedAt).localeCompare(String(right.countedAt)) ||
      String(left.eventTimestamp).localeCompare(String(right.eventTimestamp)) ||
      left.sortId - right.sortId,
  )

  let balanceByAggregation = new Map()
  events.forEach((event) => {
    if (event.kind === 'INVENTORY') {
      const countedQuantities = new Map()
      inventoryCounts
        .filter(
          (record) =>
            record.inventoryId === event.inventoryRecord.id &&
            !isServerOperationalInventoryMovementLocation(record.storageLocation),
        )
        .forEach((record) => {
          const aggregationKey = buildServerInventoryAggregationKey({
            kind: record.technicalSheetKind === 'VENDA' ? 'PREPARO' : record.technicalSheetKind,
            technicalSheetId: record.technicalSheetId,
            productId: record.productId,
            serviceItemId: record.serviceItemId,
          })
          countedQuantities.set(
            aggregationKey,
            (countedQuantities.get(aggregationKey) ?? 0) + (parseAppDecimal(record.totalCountedQuantity) ?? 0),
          )
        })

      balanceByAggregation = event.inventoryRecord.isPartial
        ? new Map([...balanceByAggregation, ...countedQuantities])
        : new Map(countedQuantities)
      return
    }

    const aggregationKey = buildServerInventoryAggregationKey({
      kind: event.record.technicalSheetKind === 'VENDA' ? 'PREPARO' : event.record.technicalSheetKind,
      technicalSheetId: event.record.technicalSheetId,
      productId: event.record.productId,
      serviceItemId: event.record.serviceItemId,
    })
    const previousQuantity = balanceByAggregation.get(aggregationKey) ?? 0
    const movementQuantity = getServerInventoryTrackedMovementQuantity(event.record)
    const nextQuantity = isServerOutboundOperationalInventoryMovementLocation(event.record.storageLocation)
      ? previousQuantity - movementQuantity
      : previousQuantity + movementQuantity
    balanceByAggregation.set(aggregationKey, nextQuantity)
  })

  return balanceByAggregation
}

async function getServerSupplyRequisitionStockShortages(requisition, sourceCenter) {
  const lines = Array.isArray(requisition.lines) ? requisition.lines : []
  const technicalSheetIds = Array.from(
    new Set(
      lines
        .map((line) =>
          line?.kind === 'PREPARO' || line?.kind === 'PRODUTO_INTERNO'
            ? parseIntegerParam(line.technicalSheetId)
            : null,
        )
        .filter((id) => id !== null),
    ),
  )
  const productIds = Array.from(
    new Set(
      lines
        .map((line) => (line?.kind === 'PRODUTO' && typeof line.productId === 'string' ? normalizeRegistrationText(line.productId) : ''))
        .filter(Boolean),
    ),
  )
  const serviceItemIds = Array.from(
    new Set(
      lines
        .map((line) => (line?.kind === 'ITEM' && typeof line.serviceItemId === 'string' ? normalizeRegistrationText(line.serviceItemId) : ''))
        .filter(Boolean),
    ),
  )

  const [technicalSheets, products, serviceItems, balanceByAggregationKey] = await Promise.all([
    technicalSheetIds.length > 0
      ? prisma.appTechnicalSheetRecord.findMany({ where: { id: { in: technicalSheetIds } } })
      : Promise.resolve([]),
    productIds.length > 0
      ? prisma.appProductRecord.findMany({ where: { id: { in: productIds } } })
      : Promise.resolve([]),
    serviceItemIds.length > 0
      ? prisma.appServiceItemRecord.findMany({ where: { id: { in: serviceItemIds } } })
      : Promise.resolve([]),
    getServerCurrentInventoryBalanceByAggregationKey(sourceCenter),
  ])
  const context = {
    technicalSheetById: new Map(technicalSheets.map((record) => [record.id, record])),
    productById: new Map(products.map((record) => [record.id, record])),
    serviceItemById: new Map(serviceItems.map((record) => [record.id, record])),
  }
  const requestedByAggregation = new Map()

  lines.forEach((line) => {
    const kind = line?.kind
    const aggregationKey = buildServerInventoryAggregationKey({
      kind,
      technicalSheetId:
        kind === 'PREPARO' || kind === 'PRODUTO_INTERNO' ? parseIntegerParam(line.technicalSheetId) : null,
      productId: kind === 'PRODUTO' && typeof line.productId === 'string' ? normalizeRegistrationText(line.productId) : '',
      serviceItemId: kind === 'ITEM' && typeof line.serviceItemId === 'string' ? normalizeRegistrationText(line.serviceItemId) : '',
    })
    const movementConfig = getServerRequisitionStockMovementConfig(line, context)
    const requestedQuantity = (parseAppDecimal(line?.requestedQuantity) ?? 0) * movementConfig.multiplier
    if (requestedQuantity <= 0) {
      return
    }

    const key = `${aggregationKey}:${movementConfig.totalUnit}`
    const current = requestedByAggregation.get(key) ?? {
      key,
      itemName: typeof line?.itemName === 'string' ? line.itemName : aggregationKey,
      requestedQuantity: 0,
      availableQuantity: balanceByAggregationKey.get(aggregationKey) ?? 0,
      totalUnit: movementConfig.totalUnit,
    }
    current.requestedQuantity += requestedQuantity
    requestedByAggregation.set(key, current)
  })

  return Array.from(requestedByAggregation.values())
    .map((detail) => ({
      ...detail,
      shortageQuantity: detail.requestedQuantity - detail.availableQuantity,
      finalQuantity: detail.availableQuantity - detail.requestedQuantity,
    }))
    .filter((detail) => detail.shortageQuantity > 0)
}

async function assertSupplyShipmentStockAllowed(requisition, existing) {
  if (
    requisition.status !== 'READY_TO_RECEIVE' ||
    existing?.status === 'READY_TO_RECEIVE' ||
    requisition.supplyCenterId === null
  ) {
    return
  }

  const sourceCenter = await prisma.appStockCenterRecord.findUnique({
    where: { id: requisition.supplyCenterId },
    select: {
      id: true,
      companyId: true,
      name: true,
      salesImportSettings: true,
    },
  })
  if (!sourceCenter) {
    return
  }

  const salesImportSettings =
    sourceCenter.salesImportSettings && typeof sourceCenter.salesImportSettings === 'object'
      ? sourceCenter.salesImportSettings
      : {}
  if (salesImportSettings.allowNegativeSupplyShipment === true) {
    return
  }

  const shortages = await getServerSupplyRequisitionStockShortages(requisition, sourceCenter)
  if (shortages.length === 0) {
    return
  }

  const shortageMessage = shortages
    .slice(0, 8)
    .map(
      (shortage) =>
        `${shortage.itemName}: faltam ${formatServerDecimal(shortage.shortageQuantity)} ${shortage.totalUnit}`,
    )
    .join(' | ')
  const extraMessage = shortages.length > 8 ? ` | Mais ${shortages.length - 8} item(ns) sem saldo suficiente.` : ''
  const error = new Error(`Estoque insuficiente para mover requisicao. ${shortageMessage}${extraMessage}`)
  error.statusCode = 409
  throw error
}

async function saveRequisitionWithCancellationGuard(requisitionId, requisition, options = {}) {
  const [existing, deletedRecord] = await Promise.all([
    prisma.appRequisitionRecord.findUnique({
      where: { id: requisitionId },
      select: {
        id: true,
        requisitionGroupId: true,
        stockCenterId: true,
        createdAt: true,
        status: true,
        stockCenterName: true,
        lines: true,
      },
    }),
    prisma.appDeletedRequisitionRecord.findUnique({
      where: { id: requisitionId },
      select: { id: true },
    }),
  ])

  if (!existing && deletedRecord) {
    const error = new Error(`A requisicao #${requisitionId} foi excluida e nao pode ser recriada por sincronizacao antiga.`)
    error.statusCode = 409
    throw error
  }

  if (
    existing &&
    (existing.requisitionGroupId !== requisition.requisitionGroupId ||
      existing.stockCenterId !== requisition.stockCenterId ||
      existing.createdAt !== requisition.createdAt)
  ) {
    const error = new Error(`A requisicao #${existing.id} ja existe para outro fluxo e nao pode ser sobrescrita por uma sincronizacao desatualizada.`)
    error.statusCode = 409
    throw error
  }

  if (existing?.status === 'CANCELLED' && requisition.status !== 'CANCELLED') {
    const error = new Error(`A requisicao #${existing.id} ja esta cancelada e nao pode ser reativada por sincronizacao antiga.`)
    error.statusCode = 409
    throw error
  }

  await assertSupplyShipmentStockAllowed(requisition, existing)

  return prisma.$transaction(async (transaction) => {
    const requisitionToSave = preserveExistingRequisitionLineSourceAllocations(existing, requisition, options)
    const saved = await transaction.appRequisitionRecord.upsert({
      where: { id: requisitionId },
      create: requisitionToSave,
      update: requisitionToSave,
    })

    if (requisitionToSave.status === 'CANCELLED') {
      await deleteManualProductionRequestsLinkedToRequisition(transaction, {
        id: requisitionId,
        requisitionGroupId: requisitionToSave.requisitionGroupId,
      })
    }

    return saved
  })
}

async function deleteManualProductionRequestsLinkedToRequisition(transaction, requisition) {
  const sourceFilters = [{ sourceRequisitionId: requisition.id }]
  if (typeof requisition.requisitionGroupId === 'number') {
    sourceFilters.push({ sourceRequisitionGroupId: requisition.requisitionGroupId })
  }

  await transaction.appManualProductionRequestRecord.deleteMany({
    where: {
      OR: sourceFilters,
    },
  })
}

function normalizeRequisitionNotificationPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const userId = parseIntegerParam(record.userId)
  const requisitionId = parseIntegerParam(record.requisitionId)

  if (
    id === null ||
    companyId === null ||
    userId === null ||
    requisitionId === null ||
    typeof record.message !== 'string' ||
    typeof record.createdAt !== 'string' ||
    typeof record.isRead !== 'boolean'
  ) {
    return null
  }

  return {
    id,
    companyId,
    userId,
    requisitionId,
    message: record.message,
    createdAt: record.createdAt,
    isRead: record.isRead,
  }
}

function normalizeManualProductionRequestPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const centerId = parseIntegerParam(record.centerId)
  const sheetId = parseIntegerParam(record.sheetId)
  const planningSourceCenterId = record.planningSourceCenterId === null ? null : parseIntegerParam(record.planningSourceCenterId)
  const planningSourceSheetId = record.planningSourceSheetId === null ? null : parseIntegerParam(record.planningSourceSheetId)
  const sourceRequisitionId = record.sourceRequisitionId === null ? null : parseIntegerParam(record.sourceRequisitionId)
  const sourceRequisitionGroupId =
    record.sourceRequisitionGroupId === null ? null : parseIntegerParam(record.sourceRequisitionGroupId)
  const createdByUserId = record.createdByUserId === null ? null : parseIntegerParam(record.createdByUserId)
  const rootRequestId = parseIntegerParam(record.rootRequestId)
  const parentRequestId = record.parentRequestId === null ? null : parseIntegerParam(record.parentRequestId)

  if (
    id === null ||
    companyId === null ||
    centerId === null ||
    sheetId === null ||
    typeof record.desiredYield !== 'string' ||
    typeof record.createdAt !== 'string' ||
    typeof record.createdByUserName !== 'string' ||
    rootRequestId === null ||
    typeof record.isDependencyRequest !== 'boolean'
  ) {
    return null
  }

  return {
    id,
    companyId,
    centerId,
    sheetId,
    desiredYield: record.desiredYield,
    createdAt: record.createdAt,
    createdByUserId,
    createdByUserName: record.createdByUserName,
    rootRequestId,
    parentRequestId,
    isDependencyRequest: record.isDependencyRequest,
    planningSourceKind:
      record.planningSourceKind === 'PREPARO' ||
      record.planningSourceKind === 'PRODUTO_INTERNO' ||
      record.planningSourceKind === 'EXECUCAO'
        ? record.planningSourceKind
        : '',
    planningSourceCenterId,
    planningSourceCenterName: typeof record.planningSourceCenterName === 'string' ? record.planningSourceCenterName : '',
    planningSourceSheetId,
    planningSourceSheetName: typeof record.planningSourceSheetName === 'string' ? record.planningSourceSheetName : '',
    planningSourceQuantityLabel: typeof record.planningSourceQuantityLabel === 'string' ? record.planningSourceQuantityLabel : '',
    sourceRequisitionId,
    sourceRequisitionGroupId,
    sourceRequisitionLineKey: typeof record.sourceRequisitionLineKey === 'string' ? record.sourceRequisitionLineKey : '',
  }
}

function normalizeProductionDraftPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const draftId = parseIntegerParam(record.draftId)
  const companyId = parseIntegerParam(record.companyId)
  const centerId = parseIntegerParam(record.centerId)
  const sheetId = parseIntegerParam(record.sheetId)
  const startedByUserId = record.startedByUserId === null ? null : parseIntegerParam(record.startedByUserId)
  const consumptionSessionId = record.consumptionSessionId === null ? null : parseIntegerParam(record.consumptionSessionId)

  if (
    draftId === null ||
    companyId === null ||
    centerId === null ||
    sheetId === null ||
    typeof record.startedAt !== 'string' ||
    typeof record.startedByUserName !== 'string' ||
    typeof record.desiredYield !== 'string' ||
    typeof record.finalYield !== 'string' ||
    typeof record.confirmedPh !== 'string' ||
    typeof record.confirmedBrix !== 'string' ||
    !record.ingredientOverrides ||
    typeof record.ingredientOverrides !== 'object' ||
    Array.isArray(record.ingredientOverrides) ||
    !Array.isArray(record.manualOverrideIngredientIds)
  ) {
    return null
  }

  const ingredientOverrides = Object.fromEntries(
    Object.entries(record.ingredientOverrides).filter(
      ([key, itemValue]) => typeof key === 'string' && typeof itemValue === 'string',
    ),
  )
  const ingredientConsumptionOverrides =
    record.ingredientConsumptionOverrides &&
    typeof record.ingredientConsumptionOverrides === 'object' &&
    !Array.isArray(record.ingredientConsumptionOverrides)
      ? Object.fromEntries(
          Object.entries(record.ingredientConsumptionOverrides)
            .filter(([key, itemValue]) => typeof key === 'string' && itemValue && typeof itemValue === 'object' && !Array.isArray(itemValue))
            .map(([key, itemValue]) => [
              key,
              Object.fromEntries(
                Object.entries(itemValue).filter(
                  ([productId, quantity]) => typeof productId === 'string' && typeof quantity === 'string',
                ),
              ),
            ]),
        )
      : {}
  const manualOverrideIngredientIds = record.manualOverrideIngredientIds.filter((item) => typeof item === 'number')
  const manualRequestIds = Array.isArray(record.manualRequestIds)
    ? record.manualRequestIds.filter((item) => typeof item === 'number')
    : []

  return {
    draftId,
    companyId,
    centerId,
    sheetId,
    startedAt: record.startedAt,
    startedByUserId,
    startedByUserName: record.startedByUserName,
    desiredYield: record.desiredYield,
    finalYield: record.finalYield,
    byproductYield: typeof record.byproductYield === 'string' ? record.byproductYield : '',
    confirmedPh: record.confirmedPh,
    confirmedBrix: record.confirmedBrix,
    ingredientOverrides,
    ingredientConsumptionOverrides,
    manualOverrideIngredientIds,
    consumptionSessionId,
    manualRequestIds,
  }
}

function normalizeInventoryStorageLocationPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const companyId = parseIntegerParam(record.companyId)
  if (companyId === null || typeof record.name !== 'string') {
    return null
  }

  return {
    companyId,
    name: normalizeRegistrationText(record.name),
    isActive: record.isActive !== false,
  }
}

function normalizeInventoryPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.countedAt !== 'string' ||
    typeof record.isClosed !== 'boolean' ||
    typeof record.startedAt !== 'string' ||
    typeof record.startedByUserName !== 'string'
  ) {
    return null
  }

  return {
    id,
    companyId,
    stockCenterId,
    countedAt: record.countedAt,
    isClosed: record.isClosed,
    isPartial: record.isPartial === true,
    startedAt: record.startedAt,
    startedByUserId: record.startedByUserId === null ? null : parseIntegerParam(record.startedByUserId),
    startedByUserName: normalizeRegistrationText(record.startedByUserName),
    closedAt: typeof record.closedAt === 'string' ? record.closedAt : '',
    closedByUserId: record.closedByUserId === null ? null : parseIntegerParam(record.closedByUserId),
    closedByUserName: typeof record.closedByUserName === 'string' ? normalizeRegistrationText(record.closedByUserName) : '',
    discardedOpenSessionCount:
      typeof record.discardedOpenSessionCount === 'number' && record.discardedOpenSessionCount > 0
        ? record.discardedOpenSessionCount
        : 0,
    appliedPendingMovementCount:
      typeof record.appliedPendingMovementCount === 'number' && record.appliedPendingMovementCount > 0
        ? record.appliedPendingMovementCount
        : 0,
  }
}

function normalizeInventoryActiveRecordLinkPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const companyId = parseIntegerParam(record.companyId)
  if (companyId === null || typeof record.userKey !== 'string') {
    return null
  }

  return {
    companyId,
    userKey: record.userKey,
    inventoryId: record.inventoryId === null ? null : parseIntegerParam(record.inventoryId),
  }
}

function normalizeInventoryCountSessionPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.countedAt !== 'string' ||
    typeof record.isClosed !== 'boolean' ||
    typeof record.startedByUserName !== 'string'
  ) {
    return null
  }

  return {
    id,
    inventoryId: record.inventoryId === null ? null : parseIntegerParam(record.inventoryId),
    companyId,
    stockCenterId,
    countedAt: record.countedAt,
    isClosed: record.isClosed,
    startedAt:
      typeof record.startedAt === 'string' && record.startedAt.trim() !== ''
        ? record.startedAt
        : typeof record.closedAt === 'string' && record.closedAt.trim() !== ''
          ? record.closedAt
          : `${record.countedAt}T00:00:00.000Z`,
    startedByUserId: record.startedByUserId === null ? null : parseIntegerParam(record.startedByUserId),
    startedByUserName: normalizeRegistrationText(record.startedByUserName),
    closedAt: typeof record.closedAt === 'string' ? record.closedAt : '',
    closedByUserId: record.closedByUserId === null ? null : parseIntegerParam(record.closedByUserId),
    closedByUserName: typeof record.closedByUserName === 'string' ? normalizeRegistrationText(record.closedByUserName) : '',
  }
}

function normalizeInventoryActiveSessionLinkPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const companyId = parseIntegerParam(record.companyId)
  if (companyId === null || typeof record.userKey !== 'string') {
    return null
  }

  return {
    companyId,
    userKey: record.userKey,
    sessionId: record.sessionId === null ? null : parseIntegerParam(record.sessionId),
  }
}

function normalizeInventoryCountPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const sessionId = parseIntegerParam(record.sessionId)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const technicalSheetId = record.technicalSheetId === null ? null : parseIntegerParam(record.technicalSheetId)
  const packageId = record.packageId === null ? null : parseBigIntParam(record.packageId)

  if (
    id === null ||
    sessionId === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.countedAt !== 'string' ||
    typeof record.storageLocation !== 'string' ||
    typeof record.technicalSheetName !== 'string' ||
    !['PREPARO', 'VENDA', 'PRODUTO', 'ITEM'].includes(record.technicalSheetKind) ||
    typeof record.recipientItemId !== 'string' ||
    typeof record.recipientLabel !== 'string' ||
    typeof record.closedItemsQuantity !== 'string' ||
    typeof record.hasOpenItems !== 'boolean' ||
    typeof record.openItemsGrossWeight !== 'string' ||
    typeof record.openItemsContainerQuantity !== 'string' ||
    typeof record.openItemsNetQuantity !== 'string' ||
    typeof record.totalCountedQuantity !== 'string' ||
    !['MILLILITER', 'GRAM', 'UNIT'].includes(record.totalCountedUnit) ||
    typeof record.createdByUserName !== 'string'
  ) {
    return null
  }

  return {
    id,
    inventoryId: record.inventoryId === null ? null : parseIntegerParam(record.inventoryId),
    sessionId,
    companyId,
    stockCenterId,
    countedAt: record.countedAt,
    storageLocation: normalizeRegistrationText(record.storageLocation),
    technicalSheetId,
    productId: typeof record.productId === 'string' ? normalizeRegistrationText(record.productId) : '',
    serviceItemId: typeof record.serviceItemId === 'string' ? normalizeRegistrationText(record.serviceItemId) : '',
    packageId,
    technicalSheetName: normalizeRegistrationText(record.technicalSheetName),
    technicalSheetKind: record.technicalSheetKind,
    recipientItemId: normalizeRegistrationText(record.recipientItemId),
    recipientLabel: normalizeRegistrationText(record.recipientLabel),
    closedItemsQuantity: record.closedItemsQuantity.trim(),
    hasOpenItems: record.hasOpenItems,
    openItemsGrossWeight: record.openItemsGrossWeight.trim(),
    openItemsContainerQuantity: record.openItemsContainerQuantity.trim(),
    openItemsNetQuantity: record.openItemsNetQuantity.trim(),
    totalCountedQuantity: record.totalCountedQuantity.trim(),
    totalCountedUnit: record.totalCountedUnit,
    productionExpectedYield: typeof record.productionExpectedYield === 'string' ? record.productionExpectedYield.trim() : '',
    productionFinalYield: typeof record.productionFinalYield === 'string' ? record.productionFinalYield.trim() : '',
    productionYieldDifference: typeof record.productionYieldDifference === 'string' ? record.productionYieldDifference.trim() : '',
    productionTargetPh: typeof record.productionTargetPh === 'string' ? normalizeRegistrationText(record.productionTargetPh) : '',
    productionConfirmedPh: typeof record.productionConfirmedPh === 'string' ? normalizeRegistrationText(record.productionConfirmedPh) : '',
    productionTargetBrix: typeof record.productionTargetBrix === 'string' ? normalizeRegistrationText(record.productionTargetBrix) : '',
    productionConfirmedBrix: typeof record.productionConfirmedBrix === 'string' ? normalizeRegistrationText(record.productionConfirmedBrix) : '',
    createdByUserId: record.createdByUserId === null ? null : parseIntegerParam(record.createdByUserId),
    createdByUserName: normalizeRegistrationText(record.createdByUserName),
  }
}

function normalizeWasteSessionPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.countedAt !== 'string' ||
    typeof record.isClosed !== 'boolean' ||
    typeof record.startedByUserName !== 'string'
  ) {
    return null
  }

  return {
    id,
    companyId,
    stockCenterId,
    countedAt: record.countedAt,
    isClosed: record.isClosed,
    startedAt:
      typeof record.startedAt === 'string' && record.startedAt.trim() !== ''
        ? record.startedAt
        : typeof record.closedAt === 'string' && record.closedAt.trim() !== ''
          ? record.closedAt
          : `${record.countedAt}T00:00:00.000Z`,
    startedByUserId: record.startedByUserId === null ? null : parseIntegerParam(record.startedByUserId),
    startedByUserName: normalizeRegistrationText(record.startedByUserName),
    closedAt: typeof record.closedAt === 'string' ? record.closedAt : '',
    closedByUserId: record.closedByUserId === null ? null : parseIntegerParam(record.closedByUserId),
    closedByUserName: typeof record.closedByUserName === 'string' ? normalizeRegistrationText(record.closedByUserName) : '',
  }
}

function normalizeWasteRecordPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const sessionId = parseIntegerParam(record.sessionId)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const technicalSheetId = record.technicalSheetId === null ? null : parseIntegerParam(record.technicalSheetId)
  const packageId = record.packageId === null ? null : parseBigIntParam(record.packageId)

  if (
    id === null ||
    sessionId === null ||
    companyId === null ||
    stockCenterId === null ||
    typeof record.countedAt !== 'string' ||
    typeof record.technicalSheetName !== 'string' ||
    !['PREPARO', 'PRODUTO', 'ITEM'].includes(record.technicalSheetKind) ||
    typeof record.recipientItemId !== 'string' ||
    typeof record.recipientLabel !== 'string' ||
    typeof record.closedItemsQuantity !== 'string' ||
    typeof record.hasOpenItems !== 'boolean' ||
    typeof record.openItemsGrossWeight !== 'string' ||
    typeof record.openItemsContainerQuantity !== 'string' ||
    typeof record.openItemsNetQuantity !== 'string' ||
    typeof record.totalCountedQuantity !== 'string' ||
    !['MILLILITER', 'GRAM', 'UNIT'].includes(record.totalCountedUnit) ||
    typeof record.createdByUserName !== 'string'
  ) {
    return null
  }

  return {
    id,
    sessionId,
    companyId,
    stockCenterId,
    countedAt: record.countedAt,
    technicalSheetId,
    productId: typeof record.productId === 'string' ? normalizeRegistrationText(record.productId) : '',
    serviceItemId: typeof record.serviceItemId === 'string' ? normalizeRegistrationText(record.serviceItemId) : '',
    packageId,
    technicalSheetName: normalizeRegistrationText(record.technicalSheetName),
    technicalSheetKind: record.technicalSheetKind,
    recipientItemId: normalizeRegistrationText(record.recipientItemId),
    recipientLabel: normalizeRegistrationText(record.recipientLabel),
    closedItemsQuantity: record.closedItemsQuantity.trim(),
    hasOpenItems: record.hasOpenItems,
    openItemsGrossWeight: record.openItemsGrossWeight.trim(),
    openItemsContainerQuantity: record.openItemsContainerQuantity.trim(),
    openItemsNetQuantity: record.openItemsNetQuantity.trim(),
    totalCountedQuantity: record.totalCountedQuantity.trim(),
    totalCountedUnit: record.totalCountedUnit,
    createdByUserId: record.createdByUserId === null ? null : parseIntegerParam(record.createdByUserId),
    createdByUserName: normalizeRegistrationText(record.createdByUserName),
  }
}

function normalizePendingInventoryMovementPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const record = value
  const id = parseIntegerParam(record.id)
  const companyId = parseIntegerParam(record.companyId)
  const stockCenterId = parseIntegerParam(record.stockCenterId)
  const inventoryId = parseIntegerParam(record.inventoryId)

  if (
    id === null ||
    companyId === null ||
    stockCenterId === null ||
    inventoryId === null ||
    typeof record.createdAt !== 'string' ||
    typeof record.description !== 'string'
  ) {
    return null
  }

  const session = normalizeInventoryCountSessionPayload(record.session)
  const records = Array.isArray(record.records)
    ? record.records.map(normalizeInventoryCountPayload).filter((item) => item !== null)
    : []

  if (!session || records.length === 0) {
    return null
  }

  return {
    id,
    companyId,
    stockCenterId,
    inventoryId,
    createdAt: record.createdAt,
    createdByUserId: record.createdByUserId === null ? null : parseIntegerParam(record.createdByUserId),
    createdByUserName:
      typeof record.createdByUserName === 'string' && record.createdByUserName.trim()
        ? record.createdByUserName
        : 'Administrador do sistema',
    description: record.description,
    session,
    records,
  }
}

function normalizeProductPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const product = value
  const ownerCompanyId =
    typeof product.ownerCompanyId === 'number'
      ? product.ownerCompanyId
      : typeof product.companyId === 'number'
        ? product.companyId
        : null
  if (
    typeof product.id !== 'string' ||
    typeof product.companyId !== 'number' ||
    ownerCompanyId === null ||
    typeof product.companyProductId !== 'string' ||
    typeof product.name !== 'string' ||
    typeof product.controlUnit !== 'string' ||
    typeof product.family !== 'string' ||
    typeof product.subfamily !== 'string' ||
    !Array.isArray(product.sectors) ||
    typeof product.alcoholPercentage !== 'string' ||
    typeof product.densitySampleVolume !== 'string' ||
    typeof product.densitySampleWeight !== 'string' ||
    typeof product.ignoreStock !== 'boolean' ||
    typeof product.isActive !== 'boolean' ||
    !Array.isArray(product.packages)
  ) {
    return null
  }

  const normalizedPackages = product.packages
    .map(normalizePackagePayload)
    .filter((item) => item !== null)

  return {
    id: product.id.trim(),
    companyId: product.companyId,
    ownerCompanyId,
    companyProductId: product.companyProductId,
    name: product.name,
    controlUnit: product.controlUnit,
    family: product.family,
    subfamily: product.subfamily,
    sectors: product.sectors.filter((item) => typeof item === 'string'),
    alcoholPercentage: product.alcoholPercentage,
    densitySampleVolume: product.densitySampleVolume,
    densitySampleWeight: product.densitySampleWeight,
    ignoreStock: product.ignoreStock,
    excludeFromExecutionYield: product.excludeFromExecutionYield === true,
    isActive: product.isActive,
    technicalSheetId: typeof product.technicalSheetId === 'number' ? product.technicalSheetId : null,
    packages: normalizedPackages,
  }
}

function normalizeServiceItemPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const serviceItem = value
  const ownerCompanyId =
    typeof serviceItem.ownerCompanyId === 'number'
      ? serviceItem.ownerCompanyId
      : typeof serviceItem.companyId === 'number'
        ? serviceItem.companyId
        : null
  if (
    typeof serviceItem.id !== 'string' ||
    typeof serviceItem.companyId !== 'number' ||
    ownerCompanyId === null ||
    typeof serviceItem.kind !== 'string' ||
    typeof serviceItem.companyProductId !== 'string' ||
    typeof serviceItem.manufacturerCode !== 'string' ||
    typeof serviceItem.name !== 'string' ||
    typeof serviceItem.sizeValue !== 'string' ||
    typeof serviceItem.sizeUnit !== 'string' ||
    typeof serviceItem.emptyWeight !== 'string' ||
    typeof serviceItem.controlUnit !== 'string' ||
    typeof serviceItem.family !== 'string' ||
    typeof serviceItem.subfamily !== 'string' ||
    !Array.isArray(serviceItem.sectors) ||
    typeof serviceItem.imageDataUrl !== 'string' ||
    typeof serviceItem.isActive !== 'boolean' ||
    !Array.isArray(serviceItem.packages)
  ) {
    return null
  }

  const normalizedPackages = serviceItem.packages
    .map(normalizePackagePayload)
    .filter((item) => item !== null)

  return {
    id: serviceItem.id,
    companyId: serviceItem.companyId,
    ownerCompanyId,
    kind: serviceItem.kind,
    companyProductId: serviceItem.companyProductId,
    manufacturerCode: serviceItem.manufacturerCode,
    name: serviceItem.name,
    sizeValue: serviceItem.sizeValue,
    sizeUnit: serviceItem.sizeUnit,
    emptyWeight: serviceItem.emptyWeight,
    controlUnit: serviceItem.controlUnit,
    family: serviceItem.family,
    subfamily: serviceItem.subfamily,
    sectors: serviceItem.sectors.filter((item) => typeof item === 'string'),
    imageDataUrl: serviceItem.imageDataUrl,
    isActive: serviceItem.isActive,
    packages: normalizedPackages,
  }
}

function normalizePackagePayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const item = value
  if (
    typeof item.id !== 'number' ||
    typeof item.internalCode !== 'string' ||
    typeof item.barcode !== 'string' ||
    typeof item.packageQuantity !== 'string' ||
    typeof item.packageUnit !== 'string' ||
    typeof item.grossWeightGrams !== 'string' ||
    typeof item.packagingWeightGrams !== 'string' ||
    typeof item.purchasePrice !== 'string' ||
    typeof item.openingQuantity !== 'string' ||
    typeof item.isActive !== 'boolean'
  ) {
    return null
  }

  const normalizedReferenceCodes = Array.isArray(item.referenceCodes)
    ? item.referenceCodes
        .filter((entry) => Boolean(entry) && typeof entry === 'object' && typeof entry.id === 'number' && typeof entry.code === 'string')
        .map((entry) => ({
          id: entry.id,
          code: normalizeRegistrationText(entry.code),
          source: typeof entry.source === 'string' ? normalizeRegistrationText(entry.source) : '',
          type:
            entry.type === 'EAN' ||
            entry.type === 'FORNECEDOR' ||
            entry.type === 'NOTA' ||
            entry.type === 'INTERNO' ||
            entry.type === 'OUTRO'
              ? entry.type
              : 'OUTRO',
          isActive: entry.isActive !== false,
        }))
        .filter((entry) => entry.code !== '')
    : []

  return {
    id: item.id,
    companyPackageId: typeof item.companyPackageId === 'string' ? normalizeRegistrationText(item.companyPackageId) : '',
    referenceCodes: normalizedReferenceCodes,
    internalCode: normalizeRegistrationText(item.internalCode),
    barcode: item.barcode.trim(),
    packageQuantity: item.packageQuantity.trim(),
    packageUnit: item.packageUnit.trim(),
    grossWeightGrams: item.grossWeightGrams.trim(),
    packagingWeightGrams: item.packagingWeightGrams.trim(),
    purchasePrice: item.purchasePrice.trim(),
    openingQuantity: item.openingQuantity.trim(),
    isActive: item.isActive,
  }
}

function normalizeTechnicalSheetPayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const sheet = value
  const ownerCompanyId =
    typeof sheet.ownerCompanyId === 'number'
      ? sheet.ownerCompanyId
      : typeof sheet.companyId === 'number'
        ? sheet.companyId
        : null
  const sharedCompanyIds = Array.isArray(sheet.sharedCompanyIds)
    ? Array.from(
        new Set(
          sheet.sharedCompanyIds
            .map((item) => parseIntegerParam(item))
            .filter((item) => item !== null && item !== ownerCompanyId),
        ),
      )
    : []
  if (
    typeof sheet.id !== 'number' ||
    typeof sheet.companyId !== 'number' ||
    ownerCompanyId === null ||
    typeof sheet.kind !== 'string' ||
    typeof sheet.productId !== 'string' ||
    typeof sheet.companyProductId !== 'string' ||
    typeof sheet.name !== 'string' ||
    typeof sheet.family !== 'string' ||
    typeof sheet.subfamily !== 'string' ||
    !Array.isArray(sheet.sectors) ||
    typeof sheet.outputQuantity !== 'string' ||
    typeof sheet.outputUnit !== 'string' ||
    typeof sheet.densitySampleVolume !== 'string' ||
    typeof sheet.densitySampleWeight !== 'string' ||
    typeof sheet.yieldDifferenceDestination !== 'string' ||
    typeof sheet.yieldDifferenceByproductName !== 'string' ||
    typeof sheet.targetPh !== 'string' ||
    typeof sheet.targetBrix !== 'string' ||
    typeof sheet.portionSize !== 'string' ||
    typeof sheet.colorTagOne !== 'string' ||
    typeof sheet.colorTagTwo !== 'string' ||
    typeof sheet.desiredCmvPercentage !== 'string' ||
    typeof sheet.dilutionRatePercentage !== 'string' ||
    typeof sheet.imageDataUrl !== 'string' ||
    typeof sheet.finalSalePrice !== 'string' ||
    typeof sheet.flavorSweet !== 'string' ||
    typeof sheet.flavorSour !== 'string' ||
    typeof sheet.flavorBitter !== 'string' ||
    typeof sheet.flavorSalty !== 'string' ||
    typeof sheet.flavorUmami !== 'string' ||
    typeof sheet.storytelling !== 'string' ||
    typeof sheet.preparationMode !== 'string' ||
    (sheet.preparationDurationSeconds != null &&
      (!Number.isInteger(sheet.preparationDurationSeconds) || sheet.preparationDurationSeconds <= 0 ||
        sheet.preparationDurationSeconds > maxPreparationDurationSeconds)) ||
    typeof sheet.shelfLifeRoom !== 'string' ||
    typeof sheet.shelfLifeRefrigerated !== 'string' ||
    typeof sheet.shelfLifeFrozen !== 'string' ||
    !Array.isArray(sheet.productionCenters) ||
    !Array.isArray(sheet.ingredients) ||
    !Array.isArray(sheet.garnishIngredients) ||
    !Array.isArray(sheet.serviceItems) ||
    typeof sheet.isActive !== 'boolean'
  ) {
    return null
  }

  const normalizedIngredients = sheet.ingredients
    .filter(
      (ingredient) =>
        Boolean(ingredient) &&
        typeof ingredient === 'object' &&
        typeof ingredient.id === 'number' &&
        typeof ingredient.productId === 'string' &&
        typeof ingredient.productLabel === 'string' &&
        typeof ingredient.quantity === 'string' &&
        (ingredient.operationalQuantity === undefined || typeof ingredient.operationalQuantity === 'string') &&
        (ingredient.operationalUnit === undefined || typeof ingredient.operationalUnit === 'string') &&
        typeof ingredient.yieldQuantity === 'string',
    )
    .map(normalizeTechnicalSheetIngredientPayload)
  const normalizedGarnishIngredients = Array.isArray(sheet.garnishIngredients)
    ? sheet.garnishIngredients
        .filter(
          (ingredient) =>
            Boolean(ingredient) &&
            typeof ingredient === 'object' &&
            typeof ingredient.id === 'number' &&
            typeof ingredient.productId === 'string' &&
            typeof ingredient.productLabel === 'string' &&
            typeof ingredient.quantity === 'string' &&
            (ingredient.operationalQuantity === undefined || typeof ingredient.operationalQuantity === 'string') &&
            (ingredient.operationalUnit === undefined || typeof ingredient.operationalUnit === 'string') &&
            typeof ingredient.yieldQuantity === 'string',
        )
        .map(normalizeTechnicalSheetIngredientPayload)
    : []
  const yieldDifferenceReferenceIngredients =
    sheet.kind === 'EXECUCAO' ? normalizedIngredients : [...normalizedIngredients, ...normalizedGarnishIngredients]
  const totalInputQuantity = yieldDifferenceReferenceIngredients.reduce((sum, ingredient) => {
    if (ingredient.isActive === false) {
      return sum
    }
    return sum + calculateTechnicalSheetIngredientBaseQuantityPayload(ingredient)
  }, 0)
  const declaredOutputQuantity = Number.parseFloat(sheet.outputQuantity) || 0
  const normalizedYieldDifferenceDestination =
    sheet.yieldDifferenceDestination === 'WASTE' ||
    sheet.yieldDifferenceDestination === 'BYPRODUCT' ||
    sheet.yieldDifferenceDestination === 'RETURN_TO_STOCK'
      ? sheet.yieldDifferenceDestination
      : sheet.kind === 'PREPARO' && declaredOutputQuantity > 0 && totalInputQuantity > declaredOutputQuantity
        ? 'WASTE'
        : ''
  const normalizedFlavorProfileRatings = Array.isArray(sheet.flavorProfileRatings)
    ? sheet.flavorProfileRatings
        .map((rating) => normalizeTechnicalSheetFlavorProfileRating(rating))
        .filter((rating) => rating !== null)
    : buildLegacyFlavorProfileRatings(sheet.companyId, {
        Doce: sheet.flavorSweet,
        Azedo: sheet.flavorSour,
        Amargo: sheet.flavorBitter,
        Salgado: sheet.flavorSalty,
        Umami: sheet.flavorUmami,
      })
  const companyProductIdsByCompanyId = normalizeTechnicalSheetCompanyProductIdsByCompanyId(
    sheet.companyProductIdsByCompanyId,
    ownerCompanyId,
    sheet.companyProductId,
  )
  const companyProductIdAliasesByCompanyId = normalizeTechnicalSheetCompanyProductIdAliasesByCompanyId(
    sheet.companyProductIdAliasesByCompanyId,
    ownerCompanyId,
    sheet.companyProductId,
    companyProductIdsByCompanyId,
  )
  const finalSalePricesByCompanyId = normalizeTechnicalSheetFinalSalePricesByCompanyId(
    sheet.finalSalePricesByCompanyId,
    ownerCompanyId,
    sheet.finalSalePrice,
  )

  return {
    id: sheet.id,
    companyId: sheet.companyId,
    ownerCompanyId,
    sharedCompanyIds,
    kind: sheet.kind,
    productId: sheet.productId,
    companyProductId: companyProductIdsByCompanyId[String(ownerCompanyId)] ?? '',
    companyProductIdsByCompanyId,
    companyProductIdAliasesByCompanyId,
    name: sheet.name,
    family: sheet.family,
    subfamily: sheet.subfamily,
    sectors: sheet.sectors.filter((item) => typeof item === 'string'),
    outputQuantity: sheet.outputQuantity,
    outputUnit: sheet.outputUnit,
    densitySampleVolume: sheet.densitySampleVolume,
    densitySampleWeight: sheet.densitySampleWeight,
    yieldDifferenceDestination: normalizedYieldDifferenceDestination,
    yieldDifferenceByproductName: sheet.yieldDifferenceByproductName,
    yieldDifferenceByproductTechnicalSheetId:
      typeof sheet.yieldDifferenceByproductTechnicalSheetId === 'number' ? sheet.yieldDifferenceByproductTechnicalSheetId : null,
    targetPh: sheet.targetPh,
    targetBrix: sheet.targetBrix,
    portionSize: sheet.portionSize,
    colorTagOne: sheet.colorTagOne,
    colorTagTwo: sheet.colorTagTwo,
    desiredCmvPercentage: sheet.desiredCmvPercentage,
    dilutionRatePercentage: sheet.dilutionRatePercentage,
    imageDataUrl: sheet.imageDataUrl,
    finalSalePrice: sheet.finalSalePrice,
    finalSalePricesByCompanyId,
    flavorProfileRatings: normalizedFlavorProfileRatings,
    flavorSweet: sheet.flavorSweet,
    flavorSour: sheet.flavorSour,
    flavorBitter: sheet.flavorBitter,
    flavorSalty: sheet.flavorSalty,
    flavorUmami: sheet.flavorUmami,
    storytelling: sheet.storytelling,
    salesArguments: typeof sheet.salesArguments === 'string' ? sheet.salesArguments : '',
    harmonization: typeof sheet.harmonization === 'string' ? sheet.harmonization : '',
    preparationMode: sheet.preparationMode,
    preparationLeadTimeDays: typeof sheet.preparationLeadTimeDays === 'string' ? sheet.preparationLeadTimeDays : '',
    preparationDurationSeconds: sheet.preparationDurationSeconds ?? null,
    shelfLifeRoom: sheet.shelfLifeRoom,
    shelfLifeRefrigerated: sheet.shelfLifeRefrigerated,
    shelfLifeFrozen: sheet.shelfLifeFrozen,
    productionCenters: sheet.productionCenters,
    supplyRoutes: (Array.isArray(sheet.supplyRoutes) ? sheet.supplyRoutes : []).filter(
      (route) =>
        Boolean(route) &&
        typeof route === 'object' &&
        typeof route.consumerCenterId === 'number' &&
        route.consumerCenterId > 0 &&
        typeof route.supplierCenterId === 'number' &&
        route.supplierCenterId > 0 &&
        route.consumerCenterId !== route.supplierCenterId,
    ),
    ingredients: normalizedIngredients,
    garnishIngredients: normalizedGarnishIngredients,
    serviceItems: sheet.serviceItems,
    isActive: sheet.isActive,
  }
}

function normalizeTechnicalSheetIngredientPayload(ingredient) {
  const operationalQuantity =
    typeof ingredient.operationalQuantity === 'string' ? ingredient.operationalQuantity.trim() : ''
  const operationalUnit = typeof ingredient.operationalUnit === 'string' ? ingredient.operationalUnit.trim() : ''
  const equivalentProducts = Array.isArray(ingredient.equivalentProducts)
    ? ingredient.equivalentProducts
        .filter(
          (equivalent) =>
            equivalent &&
            typeof equivalent === 'object' &&
            typeof equivalent.id === 'number' &&
            typeof equivalent.productId === 'string' &&
            typeof equivalent.productLabel === 'string',
        )
        .map((equivalent) => ({
          id: equivalent.id,
          productId: equivalent.productId,
          productLabel: equivalent.productLabel,
          isActive: equivalent.isActive !== false,
        }))
    : []

  return {
    ...ingredient,
    productId: ingredient.productId,
    productLabel: ingredient.productLabel,
    quantity: ingredient.quantity.trim(),
    operationalQuantity,
    operationalUnit,
    manipulatedQuantity: typeof ingredient.manipulatedQuantity === 'string' ? ingredient.manipulatedQuantity.trim() : '',
    yieldQuantity: ingredient.yieldQuantity.trim(),
    equivalentProducts,
    isActive: ingredient.isActive !== false,
  }
}

function calculateTechnicalSheetIngredientBaseQuantityPayload(ingredient) {
  const quantity = Number.parseFloat(String(ingredient.quantity ?? '').replace(',', '.'))
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 0
}

function normalizeFlavorProfilePayload(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const profile = value
  if (
    typeof profile.id !== 'string' ||
    typeof profile.companyId !== 'number' ||
    typeof profile.name !== 'string' ||
    typeof profile.isActive !== 'boolean'
  ) {
    return null
  }

  const normalizedId = normalizeRegistrationText(profile.id)
  const normalizedName = normalizeRegistrationText(profile.name)
  if (!normalizedId || !normalizedName) {
    return null
  }

  return {
    id: normalizedId,
    companyId: profile.companyId,
    name: normalizedName,
    isActive: profile.isActive,
  }
}

function normalizeTechnicalSheetFlavorProfileRating(value) {
  if (!value || typeof value !== 'object') {
    return null
  }

  const rating = value
  if (
    typeof rating.flavorProfileId !== 'string' ||
    typeof rating.label !== 'string' ||
    typeof rating.value !== 'string'
  ) {
    return null
  }

  const flavorProfileId = normalizeRegistrationText(rating.flavorProfileId)
  const label = normalizeRegistrationText(rating.label)
  const parsedValue = Number.parseFloat(rating.value.trim().replace(',', '.'))
  if (!flavorProfileId || !label || !Number.isFinite(parsedValue) || parsedValue < 0 || parsedValue > 5) {
    return null
  }

  return {
    flavorProfileId,
    label,
    value: String(parsedValue).replace(/\.0$/, ''),
  }
}

function buildLegacyFlavorProfileRatings(companyId, values) {
  return defaultFlavorProfileNames
    .map((label) => {
      const rawValue = typeof values?.[label] === 'string' ? values[label].trim() : '0'
      const parsedValue = Number.parseFloat(rawValue.replace(',', '.'))
      if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
        return null
      }

      return {
        flavorProfileId: buildDefaultFlavorProfileId(companyId, label),
        label,
        value: String(Math.max(0, Math.min(5, parsedValue))).replace(/\.0$/, ''),
      }
    })
    .filter((rating) => rating !== null)
}

function normalizeIntegerArray(value) {
  return Array.isArray(value)
    ? Array.from(new Set(value.map((item) => parseIntegerParam(item)).filter((item) => item !== null)))
    : []
}

async function removeProfileIdFromStockModuleSettings(profileId) {
  const records = await prisma.appStockModuleSettingsRecord.findMany()
  await Promise.all(
    records.map((record) =>
      prisma.appStockModuleSettingsRecord.update({
        where: { companyId: record.companyId },
        data: {
          inventorySummaryEditProfileIds: record.inventorySummaryEditProfileIds.filter((item) => item !== profileId),
          inventorySummaryDeleteProfileIds: record.inventorySummaryDeleteProfileIds.filter((item) => item !== profileId),
          closedInventoryReopenProfileIds: record.closedInventoryReopenProfileIds.filter((item) => item !== profileId),
          closedInventoryDeleteProfileIds: record.closedInventoryDeleteProfileIds.filter((item) => item !== profileId),
        },
      }),
    ),
  )
}

async function ensureAppUserMembershipRecordsHydrated() {
  const [usersCount, membershipsCount] = await Promise.all([
    prisma.appUserRecord.count(),
    prisma.appUserCompanyMembershipRecord.count(),
  ])

  if (usersCount === 0 || membershipsCount > 0) {
    return
  }

  const users = await prisma.appUserRecord.findMany()
  await prisma.$transaction(
    users.flatMap((user) => {
      const companyIds = Array.from(
        new Set(
          [
            ...(Array.isArray(user.companyIds) ? user.companyIds : []),
            ...(typeof user.companyId === 'number' ? [user.companyId] : []),
          ].filter((companyId) => typeof companyId === 'number'),
        ),
      )
      return companyIds.map((companyId) =>
        prisma.appUserCompanyMembershipRecord.upsert({
          where: {
            userId_companyId: {
              userId: user.id,
              companyId,
            },
          },
          create: {
            userId: user.id,
            companyId,
            role: user.role,
            sectors: user.sectors,
            sectionAccess: user.sectionAccess,
            catalogAccess: user.catalogAccess,
            accessProfileId: user.accessProfileId,
            isActive: user.isActive,
          },
          update: {
            role: user.role,
            sectors: user.sectors,
            sectionAccess: user.sectionAccess,
            catalogAccess: user.catalogAccess,
            accessProfileId: user.accessProfileId,
            isActive: user.isActive,
          },
        }),
      )
    }),
  )
}

async function ensureAppAdminRecordsSeeded() {
  if (hasSeededAppAdminRecords) {
    await ensureAppUserMembershipRecordsHydrated()
    return
  }

  const [companiesCount, usersCount, accessProfilesCount, stockModuleSettingsCount, membershipsCount] = await Promise.all([
    prisma.appCompanyRecord.count(),
    prisma.appUserRecord.count(),
    prisma.appAccessProfileRecord.count(),
    prisma.appStockModuleSettingsRecord.count(),
    prisma.appUserCompanyMembershipRecord.count(),
  ])

  if (companiesCount > 0 || usersCount > 0 || accessProfilesCount > 0 || stockModuleSettingsCount > 0 || membershipsCount > 0) {
    hasSeededAppAdminRecords = true
    await ensureAppUserMembershipRecordsHydrated()
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSeededAppAdminRecords = true
    return
  }

  const companies = parseSeedArray(entries[companiesStorageKey], normalizeCompanyPayload)
  const accessProfiles = parseSeedArray(entries[accessProfilesStorageKey], normalizeAccessProfilePayload)
  const users = parseSeedArray(entries[usersStorageKey], normalizeUserPayload)
  const stockModuleSettings = parseSeedArray(entries[stockModuleSettingsStorageKey], normalizeStockModuleSettingsPayload)

  await prisma.$transaction(async (transaction) => {
    for (const company of companies) {
      await transaction.appCompanyRecord.upsert({
        where: { id: company.id },
        create: company,
        update: company,
      })
    }

    for (const accessProfile of accessProfiles) {
      await transaction.appAccessProfileRecord.upsert({
        where: { id: accessProfile.id },
        create: accessProfile,
        update: accessProfile,
      })
    }

    for (const user of users) {
      const { memberships, ...userRecord } = user
      await transaction.appUserRecord.upsert({
        where: { id: user.id },
        create: userRecord,
        update: userRecord,
      })

      for (const membership of memberships) {
        await transaction.appUserCompanyMembershipRecord.upsert({
          where: {
            userId_companyId: {
              userId: userRecord.id,
              companyId: membership.companyId,
            },
          },
          create: {
            userId: userRecord.id,
            companyId: membership.companyId,
            role: membership.role,
            sectors: membership.sectors,
            sectionAccess: membership.sectionAccess,
            catalogAccess: membership.catalogAccess,
            recipePanelAccess: membership.recipePanelAccess,
            accessProfileId: membership.accessProfileId,
            isActive: membership.isActive,
          },
          update: {
            role: membership.role,
            sectors: membership.sectors,
            sectionAccess: membership.sectionAccess,
            catalogAccess: membership.catalogAccess,
            recipePanelAccess: membership.recipePanelAccess,
            accessProfileId: membership.accessProfileId,
            isActive: membership.isActive,
          },
        })
      }
    }

    for (const record of stockModuleSettings) {
      await transaction.appStockModuleSettingsRecord.upsert({
        where: { companyId: record.companyId },
        create: record,
        update: record,
      })
    }
  })

  hasSeededAppAdminRecords = true
  await ensureAppUserMembershipRecordsHydrated()
}

function buildDefaultFlavorProfileId(companyId, name) {
  const normalizedSlug = normalizeRegistrationText(name)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()

  return `default-flavor-profile:${companyId}:${normalizedSlug || 'perfil'}`
}

async function ensureDefaultFlavorProfiles(companyId = null) {
  const seedKey = companyId === null ? 'all' : String(companyId)
  const existingSeedPromise = defaultFlavorProfilesSeedPromises.get(seedKey)
  if (existingSeedPromise) {
    await existingSeedPromise
    return
  }

  const seedPromise = (async () => {
    const companies = await prisma.appCompanyRecord.findMany({
      where: companyId === null ? undefined : { id: companyId },
      select: { id: true },
    })
    const companyIds = companies.map((company) => company.id)
    const companyIdsToSeed =
      companyId === null
        ? companyIds.filter((id) => !defaultFlavorProfilesSeededCompanyIds.has(id))
        : companyIds

    if (companyIdsToSeed.length === 0) {
      return
    }

    const records = companyIdsToSeed.flatMap((id) =>
      defaultFlavorProfileNames.map((name) => ({
        id: buildDefaultFlavorProfileId(id, name),
        companyId: id,
        name,
        isActive: true,
      })),
    )

    if (records.length > 0) {
      await prisma.appFlavorProfileRecord.createMany({
        data: records,
        skipDuplicates: true,
      })
    }

    companyIdsToSeed.forEach((id) => defaultFlavorProfilesSeededCompanyIds.add(id))
  })()

  defaultFlavorProfilesSeedPromises.set(seedKey, seedPromise)
  try {
    await seedPromise
  } finally {
    defaultFlavorProfilesSeedPromises.delete(seedKey)
  }
}

async function ensureAppCatalogRecordsSeeded() {
  if (hasSeededAppCatalogRecords) {
    return
  }

  const [productsCount, serviceItemsCount, technicalSheetsCount] = await Promise.all([
    prisma.appProductRecord.count(),
    prisma.appServiceItemRecord.count(),
    prisma.appTechnicalSheetRecord.count(),
  ])

  if (productsCount > 0 || serviceItemsCount > 0 || technicalSheetsCount > 0) {
    hasSeededAppCatalogRecords = true
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSeededAppCatalogRecords = true
    return
  }

  const products = parseSeedArray(entries[productsStorageKey], normalizeProductPayload)
  const serviceItems = parseSeedArray(entries[serviceItemsStorageKey], normalizeServiceItemPayload)
  const technicalSheets = parseSeedArray(entries[technicalSheetsStorageKey], normalizeTechnicalSheetPayload)

  await prisma.$transaction(async (transaction) => {
    for (const product of products) {
      await transaction.appProductRecord.upsert({
        where: { id: product.id },
        create: product,
        update: product,
      })
    }

    for (const serviceItem of serviceItems) {
      await transaction.appServiceItemRecord.upsert({
        where: { id: serviceItem.id },
        create: serviceItem,
        update: serviceItem,
      })
    }

    for (const technicalSheet of technicalSheets) {
      await transaction.appTechnicalSheetRecord.upsert({
        where: { id: technicalSheet.id },
        create: technicalSheet,
        update: technicalSheet,
      })
    }
  })

  hasSeededAppCatalogRecords = true
}

async function ensureAppStockCenterRecordsSeeded() {
  if (hasSeededAppStockCenterRecords) {
    return
  }

  await sanitizeLegacyEntitySnapshotIds()

  const stockCentersCount = await prisma.appStockCenterRecord.count()
  if (stockCentersCount > 0) {
    hasSeededAppStockCenterRecords = true
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSeededAppStockCenterRecords = true
    return
  }

  const stockCenters = parseSeedArray(entries[stockCentersStorageKey], normalizeStockCenterPayload)

  await prisma.$transaction(async (transaction) => {
    for (const stockCenter of stockCenters) {
      await transaction.appStockCenterRecord.upsert({
        where: { id: stockCenter.id },
        create: stockCenter,
        update: stockCenter,
      })
    }
  })

  hasSeededAppStockCenterRecords = true
}

async function ensureAppRequisitionRecordsSeeded() {
  if (hasSeededAppRequisitionRecords) {
    return
  }

  await sanitizeLegacyEntitySnapshotIds()

  const [requisitionsCount, notificationsCount, deletedRequisitionsCount] = await Promise.all([
    prisma.appRequisitionRecord.count(),
    prisma.appRequisitionNotificationRecord.count(),
    prisma.appDeletedRequisitionRecord.count(),
  ])
  if (requisitionsCount > 0 || notificationsCount > 0 || deletedRequisitionsCount > 0) {
    hasSeededAppRequisitionRecords = true
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSeededAppRequisitionRecords = true
    return
  }

  const requisitions = parseSeedArray(entries[requisitionsStorageKey], normalizeRequisitionPayload)
  const notifications = parseSeedArray(entries[requisitionNotificationsStorageKey], normalizeRequisitionNotificationPayload)

  await prisma.$transaction(async (transaction) => {
    for (const requisition of requisitions) {
      await transaction.appRequisitionRecord.upsert({
        where: { id: requisition.id },
        create: requisition,
        update: requisition,
      })
    }

    for (const notification of notifications) {
      await transaction.appRequisitionNotificationRecord.upsert({
        where: { id: notification.id },
        create: notification,
        update: notification,
      })
    }
  })

  hasSeededAppRequisitionRecords = true
}

async function ensureAppProductionRecordsSeeded() {
  if (hasSeededAppProductionRecords) {
    return
  }

  await sanitizeLegacyEntitySnapshotIds()

  const [manualRequestsCount, draftsCount] = await Promise.all([
    prisma.appManualProductionRequestRecord.count(),
    prisma.appProductionDraftRecord.count(),
  ])
  if (manualRequestsCount > 0 || draftsCount > 0) {
    hasSeededAppProductionRecords = true
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSeededAppProductionRecords = true
    return
  }

  const manualRequests = parseSeedArray(entries[manualProductionRequestsStorageKey], normalizeManualProductionRequestPayload)
  const drafts = parseSeedArray(entries[productionInProgressDraftsStorageKey], normalizeProductionDraftPayload)

  await prisma.$transaction(async (transaction) => {
    for (const productionRequest of manualRequests) {
      await transaction.appManualProductionRequestRecord.upsert({
        where: { id: productionRequest.id },
        create: productionRequest,
        update: productionRequest,
      })
    }

    for (const draft of drafts) {
      await transaction.appProductionDraftRecord.upsert({
        where: { draftId: draft.draftId },
        create: draft,
        update: draft,
      })
    }
  })

  hasSeededAppProductionRecords = true
}

async function ensureAppInventoryRecordsSeeded() {
  if (hasSeededAppInventoryRecords) {
    return
  }

  await sanitizeLegacyEntitySnapshotIds()

  const [locationsCount, activeRecordLinksCount, inventoriesCount, sessionsCount, activeSessionLinksCount, countsCount, pendingMovementsCount] = await Promise.all([
    prisma.appInventoryStorageLocationRecord.count(),
    prisma.appInventoryActiveRecordLinkRecord.count(),
    prisma.appInventoryRecord.count(),
    prisma.appInventoryCountSessionRecord.count(),
    prisma.appInventoryActiveSessionLinkRecord.count(),
    prisma.appInventoryCountRecord.count(),
    prisma.appPendingInventoryMovementRecord.count(),
  ])
  if (
    locationsCount > 0 ||
    activeRecordLinksCount > 0 ||
    inventoriesCount > 0 ||
    sessionsCount > 0 ||
    activeSessionLinksCount > 0 ||
    countsCount > 0 ||
    pendingMovementsCount > 0
  ) {
    hasSeededAppInventoryRecords = true
    return
  }

  const snapshot = await prisma.appStateSnapshot.findUnique({
    where: { key: appStateSnapshotKey },
  })
  const payload = snapshot?.payload
  const entries = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.entries : null
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    hasSeededAppInventoryRecords = true
    return
  }

  const locations = parseSeedArray(entries[inventoryStorageLocationsStorageKey], normalizeInventoryStorageLocationPayload)
  const activeRecordLinks = parseSeedArray(entries[inventoryActiveRecordsStorageKey], normalizeInventoryActiveRecordLinkPayload)
  const inventories = parseSeedArray(entries[inventoryRecordsStorageKey], normalizeInventoryPayload)
  const sessions = parseSeedArray(entries[inventoryCountSessionsStorageKey], normalizeInventoryCountSessionPayload)
  const activeSessionLinks = parseSeedArray(entries[inventoryActiveSessionsStorageKey], normalizeInventoryActiveSessionLinkPayload)
  const counts = parseSeedArray(entries[inventoryCountsStorageKey], normalizeInventoryCountPayload)
  const pendingMovements = parseSeedArray(entries[pendingInventoryMovementsStorageKey], normalizePendingInventoryMovementPayload)

  await prisma.$transaction(async (transaction) => {
    for (const location of locations) {
      await transaction.appInventoryStorageLocationRecord.upsert({
        where: { companyId_name: { companyId: location.companyId, name: location.name } },
        create: location,
        update: location,
      })
    }

    for (const inventory of inventories) {
      await transaction.appInventoryRecord.upsert({
        where: { id: inventory.id },
        create: inventory,
        update: inventory,
      })
    }

    for (const link of activeRecordLinks) {
      await transaction.appInventoryActiveRecordLinkRecord.upsert({
        where: { companyId_userKey: { companyId: link.companyId, userKey: link.userKey } },
        create: link,
        update: link,
      })
    }

    for (const session of sessions) {
      await transaction.appInventoryCountSessionRecord.upsert({
        where: { id: session.id },
        create: session,
        update: session,
      })
    }

    for (const link of activeSessionLinks) {
      await transaction.appInventoryActiveSessionLinkRecord.upsert({
        where: { companyId_userKey: { companyId: link.companyId, userKey: link.userKey } },
        create: link,
        update: link,
      })
    }

    for (const count of counts) {
      await transaction.appInventoryCountRecord.upsert({
        where: { id: count.id },
        create: count,
        update: count,
      })
    }

    for (const movement of pendingMovements) {
      await transaction.appPendingInventoryMovementRecord.upsert({
        where: { id: movement.id },
        create: movement,
        update: movement,
      })
    }
  })

  hasSeededAppInventoryRecords = true
}

function parseSeedArray(rawValue, normalizer) {
  if (typeof rawValue !== 'string') {
    return []
  }

  try {
    const parsed = JSON.parse(rawValue)
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.map((entry) => normalizer(entry)).filter((entry) => entry !== null)
  } catch {
    return []
  }
}
