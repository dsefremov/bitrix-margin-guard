// Свойство товара «Закупочная цена» в торговом каталоге (scope catalog).
// Методы:
//   catalog.catalog.list          https://apidocs.bitrix24.ru/api-reference/catalog/catalog/catalog-catalog-list.html
//   catalog.productProperty.list  https://apidocs.bitrix24.ru/api-reference/catalog/product-property/catalog-product-property-list.html
//   catalog.productProperty.add   https://apidocs.bitrix24.ru/api-reference/catalog/product-property/catalog-product-property-add.html
//   catalog.product.list          https://apidocs.bitrix24.ru/api-reference/catalog/product/catalog-product-list.html
// crm.product.property.* в документации отнесены к устаревшим, поэтому не используются.

export const PURCHASE_PROPERTY_NAME = 'Закупочная цена';
const PROPERTY_SELECT = ['id', 'iblockId', 'name', 'code', 'propertyType', 'multiple'];
const CHUNK = 50; // catalog.product.list отдаёт до 50 записей за вызов

/** Нормализованное описание свойства, которое хранится в portals.json. */
export function toProperty(raw, createdByApp = false) {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  return {
    id: Number(raw.id),
    iblock_id: Number(raw.iblockId ?? raw.iblock_id),
    code: raw.code ?? null,
    name: raw.name ?? '',
    created_by_app: Boolean(createdByApp),
  };
}

/**
 * ID инфоблока товаров CRM. У каталога вариаций заполнен productIblockId (это и есть инфоблок товаров),
 * у каталога товаров productIblockId пуст.
 */
export async function findProductIblock(api) {
  const res = await api.call('catalog.catalog.list', {
    select: ['id', 'iblockId', 'iblockTypeId', 'productIblockId'],
  });
  const list = Array.isArray(res) ? res : res?.catalogs || [];
  const isMain = (c) => !c.productIblockId;
  const main =
    list.find((c) => isMain(c) && c.iblockTypeId === 'CRM_PRODUCT_CATALOG') || list.find(isMain);
  if (main) return Number(main.iblockId ?? main.id);
  const offers = list.find((c) => c.productIblockId);
  return offers ? Number(offers.productIblockId) : null;
}

/** Свойства товаров каталога, подходящие для цены: число (N) или строка (S). */
export async function listProductProperties(api, iblockId) {
  const res = await api.call('catalog.productProperty.list', {
    select: PROPERTY_SELECT,
    filter: { iblockId },
  });
  const list = Array.isArray(res) ? res : res?.productProperties || [];
  return list.filter((p) => p.propertyType === 'N' || p.propertyType === 'S');
}

async function findByCode(api, iblockId, code) {
  const res = await api.call('catalog.productProperty.list', {
    select: PROPERTY_SELECT,
    filter: { iblockId, code },
  });
  const list = Array.isArray(res) ? res : res?.productProperties || [];
  // неизвестные условия фильтра метод пропускает без ошибки — сверяем код сами
  return list.find((p) => String(p.code || '').toUpperCase() === String(code).toUpperCase()) || null;
}

/** Найти свойство по символьному коду без создания. */
export async function findPurchaseProperty(api, code) {
  const iblockId = await findProductIblock(api);
  if (!iblockId) return null;
  return toProperty(await findByCode(api, iblockId, code));
}

/**
 * Создать свойство «Закупочная цена» (тип N), если его ещё нет. Идемпотентно: повторная установка
 * находит свойство по коду и не создаёт дубль.
 * @returns {Promise<{status: 'created'|'exists', property: object}>}
 */
export async function ensurePurchaseProperty(api, code) {
  const iblockId = await findProductIblock(api);
  if (!iblockId) throw new Error('торговый каталог CRM не найден (catalog.catalog.list)');
  const existing = await findByCode(api, iblockId, code);
  if (existing) return { status: 'exists', property: toProperty(existing) };
  const res = await api.call('catalog.productProperty.add', {
    fields: {
      iblockId,
      name: PURCHASE_PROPERTY_NAME,
      code,
      propertyType: 'N',
      active: 'Y',
      multiple: 'N',
      sort: 500,
    },
  });
  const created = res?.productProperty || res;
  return { status: 'created', property: toProperty({ ...created, iblockId: created?.iblockId ?? iblockId }, true) };
}

function propertyValue(v) {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return propertyValue(v[0]);
  if (typeof v === 'object') return v.value ?? undefined;
  return v;
}

/** Закупочные цены товаров: Map(productId -> значение свойства). */
export async function fetchPurchaseCosts(api, property, productIds) {
  const costs = new Map();
  if (!property || productIds.length === 0) return costs;
  const key = `property${property.id}`;
  for (let i = 0; i < productIds.length; i += CHUNK) {
    const res = await api.call('catalog.product.list', {
      select: ['id', 'iblockId', key],
      filter: { iblockId: property.iblock_id, id: productIds.slice(i, i + CHUNK).map(Number) },
    });
    const list = Array.isArray(res) ? res : res?.products || [];
    for (const p of list) {
      const value = propertyValue(p[key]);
      if (value !== undefined && value !== '') costs.set(String(p.id), value);
    }
  }
  return costs;
}
