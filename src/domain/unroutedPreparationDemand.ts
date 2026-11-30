type PreparationRouting = {
  kind: string
  productionCenters: Array<{ stockCenterId: number }>
  supplyRoutes: Array<{ consumerCenterId: number; supplierCenterId: number | null }>
}

// Purchase demand can follow a preparation's recipe when no producer or external
// supplier is assigned. This does not post or confirm physical production.
export function canExpandUnroutedPreparationDemand(sheet: PreparationRouting, centerId: number) {
  return sheet.kind === 'PREPARO' &&
    sheet.productionCenters.length === 0 &&
    !sheet.supplyRoutes.some((route) =>
      route.consumerCenterId === centerId && route.supplierCenterId !== centerId,
    )
}
