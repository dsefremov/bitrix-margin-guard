// Установка серверного локального приложения / приложения Маркета Битрикс24 (ONAPPINSTALL),
// настройка портала (поле сделки, свойство товара «Закупочная цена», робот, обработчик ONAPPUNINSTALL)
// и удаление (ONAPPUNINSTALL).
// Док: https://apidocs.bitrix24.ru/local-integrations/serverside-local-app-with-no-ui.html
import { createPortalClient } from './bitrix.js';
import { safeEqual, verifyApplicationToken } from './store.js';
import { fallbackEndpoint, pickClientEndpoint } from './endpoint.js';
import { ensurePurchaseProperty } from './catalog.js';

export const ROBOT_CODE = 'margin_check';
export const ROBOT_PATH = '/robot/margin-check';
export const UNINSTALL_PATH = '/uninstall';
export const UNINSTALL_EVENT = 'ONAPPUNINSTALL';
export const MARGIN_FIELD_CODE = 'MARGIN_PCT'; // Битрикс24 сам добавит префикс -> UF_CRM_MARGIN_PCT

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;
const MEMBER_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Определение робота (общее для bizproc.robot.add и bizproc.robot.update).
 * Параметров нет: ID сделки берётся из контекста документа (document_id).
 */
export function robotDefinition({ handlerUrl, authUserId }) {
  return {
    HANDLER: handlerUrl,
    ...(authUserId ? { AUTH_USER_ID: authUserId } : {}),
    USE_SUBSCRIPTION: 'Y', // робот ждёт ответа приложения (bizproc.event.send)
    NAME: { ru: 'Проверка маржи сделки', en: 'Check deal margin' },
    FILTER: { INCLUDE: [['crm', 'CCrmDocumentDeal']] },
    RETURN_PROPERTIES: {
      MARGIN_PCT: { Name: { ru: 'Маржа, %', en: 'Margin, %' }, Type: 'double' },
      NEED_APPROVAL: { Name: { ru: 'Нужно согласование (Y/N)', en: 'Approval needed (Y/N)' }, Type: 'string' },
      REASON: { Name: { ru: 'Причина', en: 'Reason' }, Type: 'string' },
    },
  };
}

/** Кто устанавливает приложение: user.current с токеном установки (обычно администратор портала). */
async function currentUserId(api) {
  try {
    const me = await api.call('user.current');
    return Number(me?.ID) || undefined;
  } catch {
    return undefined;
  }
}

/** Обработчик ONAPPUNINSTALL: event.get → event.bind (без дублей; при смене адреса — перерегистрация). */
async function bindUninstall(api, handler) {
  const list = await api.call('event.get');
  const same = (Array.isArray(list) ? list : []).filter((e) => String(e.event || '').toUpperCase() === UNINSTALL_EVENT);
  if (same.some((e) => e.handler === handler)) return 'exists';
  for (const e of same) {
    await api.call('event.unbind', { event: UNINSTALL_EVENT, handler: e.handler });
  }
  await api.call('event.bind', { event: UNINSTALL_EVENT, handler });
  return same.length > 0 ? 'updated' : 'created';
}

/**
 * Идемпотентная настройка портала. Вызывать в контексте приложения (с токенами OAuth):
 * bizproc.robot.* и event.bind через вебхук не работают.
 * @param {{call: Function}} api
 * @param {{publicUrl: string, purchaseCode?: string}} opts
 * @returns {Promise<{field: string, robot: string, installerId?: number, property: object, uninstallEvent: string}>}
 */
export async function setupPortal(api, { publicUrl, purchaseCode = 'UF_CRM_PURCHASE_PRICE' }) {
  if (!publicUrl) throw new Error('APP_PUBLIC_URL не задан: нечего указать в HANDLER робота');
  const handlerUrl = new URL(ROBOT_PATH, publicUrl).toString();
  const uninstallUrl = new URL(UNINSTALL_PATH, publicUrl).toString();
  const result = { field: null, robot: null, installerId: undefined, property: null, uninstallEvent: null };

  result.installerId = await currentUserId(api);

  // 1. Поле сделки «Маржа, %».
  const fieldName = `UF_CRM_${MARGIN_FIELD_CODE}`;
  const existing = await api.call('crm.deal.userfield.list', { filter: { FIELD_NAME: fieldName } });
  if (Array.isArray(existing) && existing.length > 0) {
    result.field = 'exists';
  } else {
    await api.call('crm.deal.userfield.add', {
      fields: {
        FIELD_NAME: MARGIN_FIELD_CODE,
        USER_TYPE_ID: 'double',
        ENTITY_ID: 'CRM_DEAL',
        EDIT_FORM_LABEL: { ru: 'Маржа, %', en: 'Margin, %' },
        LIST_COLUMN_LABEL: { ru: 'Маржа, %', en: 'Margin, %' },
      },
    });
    result.field = 'created';
  }

  // 2. Свойство товара «Закупочная цена» (catalog.productProperty.*). Сбой не ломает установку.
  try {
    result.property = await ensurePurchaseProperty(api, purchaseCode);
  } catch (err) {
    result.property = { status: 'error', error: err.message };
  }

  // 3. Робот.
  const def = robotDefinition({ handlerUrl, authUserId: result.installerId });
  const robots = await api.call('bizproc.robot.list');
  if (Array.isArray(robots) && robots.includes(ROBOT_CODE)) {
    await api.call('bizproc.robot.update', { CODE: ROBOT_CODE, FIELDS: def });
    result.robot = 'updated';
  } else {
    await api.call('bizproc.robot.add', { CODE: ROBOT_CODE, ...def });
    result.robot = 'created';
  }

  // 4. ONAPPUNINSTALL → POST APP_PUBLIC_URL/uninstall.
  try {
    result.uninstallEvent = await bindUninstall(api, uninstallUrl);
  } catch (err) {
    result.uninstallEvent = `error: ${err.message}`;
  }
  return result;
}

/**
 * Настройка портала и сохранение её итогов в записи портала: кто установил (ответственный по умолчанию)
 * и свойство «Закупочная цена». Используется установкой и npm run register.
 */
export async function configurePortal({ api, store, memberId, config }) {
  const prev = store.get(memberId);
  const setup = await setupPortal(api, { publicUrl: config.publicUrl, purchaseCode: config.purchaseField });
  const fields = {};
  if (setup.installerId) fields.installer_user_id = String(setup.installerId);
  if (setup.property?.property) {
    const p = setup.property.property;
    const createdBefore = prev?.purchase_property?.id === p.id && prev.purchase_property.created_by_app;
    fields.purchase_property = { ...p, created_by_app: setup.property.status === 'created' || Boolean(createdBefore) };
  }
  if (Object.keys(fields).length > 0) store.save(memberId, fields);
  return setup;
}

/**
 * Обработка запроса установки. Адрес установки доступен из интернета, а эталон application_token
 * приходит в этом же запросе, поэтому: домен проверяется (BITRIX_DOMAIN), а уже установленный портал
 * не перезаписывается запросом с другим application_token.
 * @returns {Promise<{status: number, error?: string, setup?: object, setupError?: string}>}
 */
export async function handleInstall(body, { store, config, fetchImpl = fetch, log = console }) {
  if (body?.event !== 'ONAPPINSTALL') return { status: 400, error: 'unsupported_event' };
  const auth = body.auth || {};
  const memberId = String(auth.member_id || '');
  const domain = String(auth.domain || '');

  if (!MEMBER_RE.test(memberId) || !DOMAIN_RE.test(domain)) return { status: 400, error: 'bad_auth' };
  for (const k of ['access_token', 'refresh_token', 'application_token']) {
    if (!auth[k] || typeof auth[k] !== 'string') return { status: 400, error: 'bad_auth' };
  }
  if (config.allowedDomain && config.allowedDomain.toLowerCase() !== domain.toLowerCase()) {
    log.warn?.(`install rejected: domain ${domain} не равен BITRIX_DOMAIN`);
    return { status: 403, error: 'domain_not_allowed' };
  }

  const prev = store.get(memberId);
  if (prev && !config.allowReinstall && !safeEqual(prev.application_token, auth.application_token)) {
    log.warn?.(`install rejected: портал ${memberId} уже установлен с другим application_token`);
    return { status: 403, error: 'already_installed' };
  }

  // client_endpoint — из данных установки, если он относится к домену портала; иначе безопасный запасной адрес.
  let clientEndpoint = pickClientEndpoint(auth.client_endpoint, domain);
  if (!clientEndpoint) {
    if (auth.client_endpoint) log.warn?.('install: client_endpoint не соответствует домену портала, используется https://<domain>/rest/');
    clientEndpoint = fallbackEndpoint(domain);
  }

  const expiresIn = Number(auth.expires_in) || 3600;
  store.save(memberId, {
    domain,
    client_endpoint: clientEndpoint,
    server_endpoint: auth.server_endpoint || null,
    access_token: auth.access_token,
    refresh_token: auth.refresh_token,
    expires_at: Date.now() + expiresIn * 1000,
    scope: auth.scope || '',
    application_token: auth.application_token,
    // запасной вариант ответственного, если user.current не сработает
    ...(auth.user_id && !prev?.installer_user_id && /^\d+$/.test(String(auth.user_id)) ? { installer_user_id: String(auth.user_id) } : {}),
    installed_at: prev?.installed_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  // Ответ Битрикс24 — пустой 200; сбой настройки не должен ломать установку (повтор: npm run register).
  try {
    const api = createPortalClient({ store, memberId, config, fetchImpl });
    const setup = await configurePortal({ api, store, memberId, config });
    log.log?.(
      `install ok: ${domain}, field ${setup.field}, property ${setup.property?.status}, robot ${setup.robot}, uninstall ${setup.uninstallEvent}`,
    );
    return { status: 200, setup };
  } catch (err) {
    log.error?.(`install: токены сохранены, но настройка портала не выполнена: ${err.message}`);
    return { status: 200, setupError: err.message };
  }
}

/**
 * ONAPPUNINSTALL: проверка application_token и удаление всех данных портала (токены, настройки).
 * @returns {{status: number, error?: string}}
 */
export function handleUninstall(body, { store, log = console }) {
  if (String(body?.event || '').toUpperCase() !== UNINSTALL_EVENT) return { status: 400, error: 'unsupported_event' };
  const portal = verifyApplicationToken(store, body.auth);
  if (!portal) {
    log.warn?.('uninstall rejected: application_token не прошёл проверку');
    return { status: 403, error: 'invalid_application_token' };
  }
  store.remove(portal.member_id);
  log.log?.(`uninstall: данные портала ${portal.domain} удалены`);
  return { status: 200 };
}
