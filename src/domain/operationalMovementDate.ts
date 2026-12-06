export function isValidOperationalMovementDate(date: string, today: string, latestClosedInventoryDate: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date &&
    date <= today && (!latestClosedInventoryDate || date >= latestClosedInventoryDate)
}

export function canApplyMovementBeforeOpenInventory(movementDate: string, openInventoryDate: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(movementDate) && movementDate < openInventoryDate
}
