// Чистая логика расчёта маржи сделки и решения о согласовании.
// Не зависит от Bitrix24, поэтому покрывается unit-тестами без портала.

/**
 * @param {Array<{productId: string|number, price: number|string, quantity: number|string}>} rows
 *   Товарные позиции сделки. price — цена за единицу после скидки.
 * @param {Map<string, number|string>} costs
 *   Закупочная цена за единицу по productId.
 * @returns {{revenue: number, cost: number|null, marginPct: number|null, missingCost: string[]}}
 */
export function computeMargin(rows, costs) {
  let revenue = 0;
  let cost = 0;
  const missingCost = [];

  for (const row of rows) {
    const qty = Number(row.quantity) || 0;
    const price = Number(row.price) || 0;
    revenue += price * qty;

    const unitCost = costs.get(String(row.productId));
    if (unitCost === undefined || unitCost === null || unitCost === '') {
      missingCost.push(String(row.productId));
      continue;
    }
    cost += (Number(unitCost) || 0) * qty;
  }

  const hasAllCosts = missingCost.length === 0;
  const marginPct =
    hasAllCosts && revenue > 0 ? round2(((revenue - cost) / revenue) * 100) : null;

  return {
    revenue: round2(revenue),
    cost: hasAllCosts ? round2(cost) : null,
    marginPct,
    missingCost: [...new Set(missingCost)],
  };
}

/**
 * Решение о согласовании. Принцип: при сомнениях — требовать согласования.
 * @param {{revenue: number, marginPct: number|null, missingCost: string[], thresholdPct: number}} input
 * @returns {{needApproval: boolean, reason: string}}
 */
export function decideApproval({ revenue, marginPct, missingCost, thresholdPct }) {
  if (revenue <= 0) {
    return { needApproval: false, reason: 'В сделке нет товарных позиций с суммой' };
  }
  if (missingCost.length > 0) {
    return {
      needApproval: true,
      reason: `Не задана закупочная цена у товаров: ${missingCost.join(', ')}`,
    };
  }
  if (marginPct < thresholdPct) {
    return {
      needApproval: true,
      reason: `Маржа ${marginPct}% ниже порога ${thresholdPct}%`,
    };
  }
  return { needApproval: false, reason: `Маржа ${marginPct}% не ниже порога ${thresholdPct}%` };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
