// Логика бизнес-робота «Проверка маржи сделки».
import { clientFromAuth } from './bitrix.js';
import { computeMargin, decideApproval } from './margin.js';

/**
 * @param {object} params
 * @param {{domain: string, access_token: string}} params.auth
 * @param {string|number} params.dealId
 * @param {object} params.config  {thresholdPct, purchaseField, marginField, approverId}
 */
export async function checkDealMargin({ auth, dealId, config }) {
  const api = clientFromAuth(auth);
  const id = String(dealId).replace(/\D/g, '');
  if (!id) throw new Error(`Некорректный ID сделки: ${dealId}`);

  // 1. Товарные позиции сделки.
  const productRows = await api.call('crm.deal.productrows.get', { id });
  const rows = (productRows || []).map((r) => ({
    productId: String(r.PRODUCT_ID),
    price: r.PRICE,
    quantity: r.QUANTITY,
  }));

  // 2. Закупочные цены товаров (кастомное поле в карточке товара).
  const productIds = [...new Set(rows.map((r) => r.productId))].filter((x) => x !== '0');
  const costs = new Map();
  if (productIds.length > 0) {
    const products = await api.call('crm.product.list', {
      filter: { ID: productIds },
      select: ['ID', config.purchaseField],
    });
    for (const p of products || []) {
      costs.set(String(p.ID), p[config.purchaseField]);
    }
  }

  // 3. Расчёт и решение.
  const margin = computeMargin(rows, costs);
  const decision = decideApproval({ ...margin, thresholdPct: config.thresholdPct });

  // 4. Записываем маржу в поле сделки (видно в карточке).
  if (margin.marginPct !== null) {
    await api.call('crm.deal.update', { id, fields: { [config.marginField]: margin.marginPct } });
  }

  // 5. Если нужно согласование и задан руководитель — создаём задачу.
  if (decision.needApproval && config.approverId) {
    await api.call('tasks.task.add', {
      fields: {
        TITLE: `Согласовать сделку #${id}: ${decision.reason}`,
        DESCRIPTION: `Выручка: ${margin.revenue}, себестоимость: ${margin.cost ?? 'неизвестна'}, маржа: ${margin.marginPct ?? 'неизвестна'}%.`,
        RESPONSIBLE_ID: config.approverId,
        UF_CRM_TASK: [`D_${id}`],
      },
    });
  }

  return {
    marginPct: margin.marginPct,
    revenue: margin.revenue,
    cost: margin.cost,
    needApproval: decision.needApproval,
    reason: decision.reason,
  };
}
