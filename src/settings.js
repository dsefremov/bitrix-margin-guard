// Настройки приложения для портала (хранятся в записи портала в portals.json, ключ — member_id).
// Приоритет: настройки портала → данные установки (кто установил, созданное свойство) → env (запасные значения).

function num(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const digits = (v) => (/^\d+$/.test(String(v ?? '').trim()) ? String(v).trim() : null);

/**
 * @param {object|null} portal  запись портала
 * @param {object} config       loadConfig()
 */
export function effectiveSettings(portal, config) {
  const s = portal?.settings || {};
  const purchaseProperty = s.purchase_property || portal?.purchase_property || null;
  const approverFromSettings = digits(s.approver_id);
  const installer = digits(portal?.installer_user_id);
  return {
    thresholdPct: num(s.threshold_pct) ?? config.thresholdPct,
    approverId: approverFromSettings || installer || config.approverId,
    approverName: approverFromSettings ? s.approver_name || '' : '',
    approverSource: approverFromSettings ? 'settings' : installer ? 'installer' : 'env',
    purchaseProperty,
    purchaseCode: purchaseProperty?.code || config.purchaseField,
    marginField: config.marginField,
  };
}

/**
 * Проверка значений из формы настроек.
 * @returns {{ok: true, value: {threshold_pct: number, approver_id: string, approver_name: string, purchase_property_id: number|null}} | {ok: false, error: string}}
 */
export function parseSettingsInput(input) {
  const s = input && typeof input === 'object' ? input : {};
  const threshold = num(s.threshold_pct);
  if (threshold === null || threshold < 0 || threshold > 100) return { ok: false, error: 'bad_threshold' };
  const approver = digits(s.approver_id);
  if (!approver) return { ok: false, error: 'bad_approver' };
  let propertyId = null;
  if (s.purchase_property_id !== undefined && s.purchase_property_id !== null && String(s.purchase_property_id) !== '') {
    if (!digits(s.purchase_property_id)) return { ok: false, error: 'bad_property' };
    propertyId = Number(s.purchase_property_id);
  }
  return {
    ok: true,
    value: {
      threshold_pct: Math.round(threshold * 100) / 100,
      approver_id: approver,
      approver_name: String(s.approver_name ?? '').slice(0, 200),
      purchase_property_id: propertyId,
    },
  };
}
