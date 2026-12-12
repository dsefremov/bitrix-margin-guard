// Логика бизнес-робота «Проверка маржи сделки».
import { computeMargin, decideApproval } from './margin.js';
import { verifyApplicationToken } from './store.js';
import { pickClientEndpoint } from './endpoint.js';

/**
 * @param {object} params
 * @param {{call: (method: string, params?: object) => Promise<any>}} params.api  клиент REST (портал приложения)
 * @param {string|number} params.dealId
 * @param {object} params.config  {thresholdPct, purchaseField, marginField, approverId}
 */
export async function checkDealMargin({ api, dealId, config }) {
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

/**
 * Обработка запроса от Битрикс24 к обработчику робота (HANDLER).
 * Проверяет auth.application_token по сохранённому эталону портала (403 при несовпадении),
 * затем считает маржу в фоне и возвращает результат в процесс через bizproc.event.send.
 *
 * @returns {{status: number, error?: string, work?: Promise<void>}}
 *   work — фоновая работа (сервер её не ждёт; тесты — ждут)
 */
export function handleRobotRequest(body, { store, config, apiFactory, log = console }) {
  const auth = body?.auth;
  const portal = verifyApplicationToken(store, auth);
  if (!portal) {
    log.warn?.('robot request rejected: application_token не прошёл проверку');
    return { status: 403, error: 'invalid_application_token' };
  }

  // client_endpoint из события обновляет сохранённый (портал мог сменить адрес); чужой хост игнорируется.
  const endpoint = pickClientEndpoint(auth.client_endpoint, portal.domain);
  if (endpoint && endpoint !== portal.client_endpoint) store.save(portal.member_id, { client_endpoint: endpoint });

  const eventToken = body.event_token;
  if (!eventToken || typeof eventToken !== 'string') return { status: 400, error: 'no_event_token' };
  // DEAL_ID — параметр робота; запасной вариант — документ вида ["crm","CCrmDocumentDeal","DEAL_17"].
  const dealId = body.properties?.DEAL_ID || body.document_id?.[2];

  const api = apiFactory(portal.member_id);
  const work = (async () => {
    try {
      const result = await checkDealMargin({ api, dealId, config });
      await api.call('bizproc.event.send', {
        EVENT_TOKEN: eventToken,
        RETURN_VALUES: {
          MARGIN_PCT: result.marginPct ?? '',
          NEED_APPROVAL: result.needApproval ? 'Y' : 'N',
          REASON: result.reason,
        },
        LOG_MESSAGE: `Маржа сделки ${dealId}: ${result.marginPct ?? 'н/д'}%. ${result.reason}`,
      });
    } catch (err) {
      log.error?.('margin-check failed:', err.message);
      // Сбой — требуем согласования, чтобы не пропустить сделку без проверки.
      await api
        .call('bizproc.event.send', {
          EVENT_TOKEN: eventToken,
          RETURN_VALUES: { MARGIN_PCT: '', NEED_APPROVAL: 'Y', REASON: `Ошибка проверки: ${err.message}` },
          LOG_MESSAGE: `Ошибка проверки маржи: ${err.message}`,
        })
        .catch((e) => log.error?.('bizproc.event.send failed:', e.message));
    }
  })();

  return { status: 200, work };
}
