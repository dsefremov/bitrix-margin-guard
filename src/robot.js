// Логика бизнес-робота «Проверка маржи сделки».
import { computeMargin, decideApproval } from './margin.js';
import { verifyApplicationToken } from './store.js';
import { pickClientEndpoint } from './endpoint.js';
import { effectiveSettings } from './settings.js';
import { fetchPurchaseCosts, findPurchaseProperty } from './catalog.js';

/**
 * ID сделки из контекста документа: document_id = ["crm","CCrmDocumentDeal","DEAL_123"]
 * (из form-urlencoded приходит объектом {0,1,2}). Для совместимости принимается и параметр
 * properties.DEAL_ID, если он всё же передан (старые роботы с ручным параметром).
 * @returns {string|null}
 */
export function dealIdFromRequest(body) {
  const doc = body?.document_id;
  if (doc && typeof doc === 'object') {
    const type = String(doc[1] ?? '');
    const m = String(doc[2] ?? '').match(/^DEAL_(\d+)$/i);
    if (m && (!type || /deal/i.test(type))) return m[1];
  }
  const manual = body?.properties?.DEAL_ID;
  if (manual !== undefined && manual !== null) {
    const id = String(manual).replace(/\D/g, '');
    if (id) return id;
  }
  return null;
}

/**
 * @param {object} params
 * @param {{call: (method: string, params?: object) => Promise<any>}} params.api  клиент REST (портал приложения)
 * @param {string|number} params.dealId
 * @param {object} params.config  настройки портала: {thresholdPct, approverId, purchaseProperty, purchaseCode, marginField}
 * @param {(property: object) => void} [params.onPropertyResolved]  свойство найдено по коду (сохранить в записи портала)
 */
export async function checkDealMargin({ api, dealId, config, onPropertyResolved }) {
  const id = String(dealId ?? '').replace(/\D/g, '');
  if (!id) throw new Error(`Некорректный ID сделки: ${dealId}`);

  // 1. Товарные позиции сделки.
  const productRows = await api.call('crm.deal.productrows.get', { id });
  const rows = (productRows || []).map((r) => ({
    productId: String(r.PRODUCT_ID),
    price: r.PRICE,
    quantity: r.QUANTITY,
  }));

  // 2. Закупочные цены — свойство товара каталога (catalog.product.list, ключ propertyN).
  const productIds = [...new Set(rows.map((r) => r.productId))].filter((x) => x !== '0');
  let property = config.purchaseProperty || null;
  if (!property && productIds.length > 0 && config.purchaseCode) {
    property = await findPurchaseProperty(api, config.purchaseCode);
    if (property) onPropertyResolved?.(property);
  }
  const costs = property ? await fetchPurchaseCosts(api, property, productIds) : new Map();

  // 3. Расчёт и решение.
  const margin = computeMargin(rows, costs);
  const decision = decideApproval({ ...margin, thresholdPct: config.thresholdPct });

  // 4. Записываем маржу в поле сделки (видно в карточке).
  if (margin.marginPct !== null) {
    await api.call('crm.deal.update', { id, fields: { [config.marginField]: margin.marginPct } });
  }

  // 5. Если нужно согласование и есть ответственный — создаём задачу.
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
 * затем считает маржу в фоне по настройкам портала и возвращает результат через bizproc.event.send.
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
  const dealId = dealIdFromRequest(body);

  const memberId = portal.member_id;
  const settings = effectiveSettings(store.get(memberId), config);
  const onPropertyResolved = (property) => store.save(memberId, { purchase_property: property });
  const api = apiFactory(memberId);
  const work = (async () => {
    try {
      const result = await checkDealMargin({ api, dealId, config: settings, onPropertyResolved });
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
