const { EPSILON, parseStockDecimal } = require('./inventoryLedger')

function isSimpleUnitConversion(sheet, inputUnit) {
  if (!sheet || sheet.kind !== 'PREPARO' || sheet.outputUnit !== 'UNIT' ||
      (sheet.productionCenters ?? []).length !== 0 ||
      ['BYPRODUCT', 'RETURN_TO_STOCK'].includes(sheet.yieldDifferenceDestination)) return false
  const ingredients = (sheet.ingredients ?? []).filter((item) => item.isActive && item.productId)
  const garnishes = (sheet.garnishIngredients ?? []).filter((item) => item.isActive && item.productId)
  return ingredients.length === 1 && garnishes.length === 0 &&
    ['GRAM', 'MILLILITER'].includes(inputUnit(ingredients[0].productId)) &&
    (parseStockDecimal(sheet.outputQuantity) ?? 0) > EPSILON &&
    (parseStockDecimal(ingredients[0].quantity) ?? 0) > EPSILON
}

module.exports = { isSimpleUnitConversion }
