// Страница настроек, хранение по member_id, свойство товара при установке, ONAPPUNINSTALL,
// ID сделки из document_id, робот по настройкам портала. REST и сервер авторизации — заглушки, сети нет.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { handleSettingsPage, handleSettingsSave } from '../src/settings-page.js';
import { handleInstall, handleUninstall, robotDefinition, configurePortal } from '../src/install.js';
import { handleRobotRequest, dealIdFromRequest } from '../src/robot.js';
import { createPortalClient } from '../src/bitrix.js';
import { createServer } from '../src/server.js';
import { effectiveSettings } from '../src/settings.js';
import { createMemoryStore } from '../src/store.js';
import { CONFIG, PORTAL, installBody, newStore, createFetchMock, silentLog, catalogProducts } from './helpers.js';

const OTHER = 'b'.repeat(32);
const PROPS = {
  productProperties: [
    { id: 101, iblockId: 25, name: 'Закупочная цена', code: 'UF_CRM_PURCHASE_PRICE', propertyType: 'N' },
    { id: 102, iblockId: 25, name: 'Себестоимость', code: 'COST', propertyType: 'N' },
    { id: 103, iblockId: 25, name: 'Цвет', code: 'COLOR', propertyType: 'L' },
  ],
};
const pageRest = (over = {}) => ({
  'user.admin': ({ auth }) => auth === 'USER-ADMIN',
  'user.get': ({ params }) => [{ ID: String(params.ID), NAME: params.ID === '5' ? 'Анна' : 'Иван', LAST_NAME: params.ID === '5' ? 'Петрова' : 'Смирнов' }],
  'catalog.catalog.list': () => ({ catalogs: [{ id: 25, iblockId: 25, iblockTypeId: 'CRM_PRODUCT_CATALOG', productIblockId: null }] }),
  'catalog.productProperty.list': () => PROPS,
  ...over,
});

function twoPortals() {
  return createMemoryStore({
    [PORTAL.member_id]: { ...PORTAL, installer_user_id: '5' },
    [OTHER]: { ...PORTAL, member_id: OTHER, domain: 'other.bitrix24.ru', client_endpoint: 'https://other.bitrix24.ru/rest/', application_token: 'other-token' },
  });
}
function deps(store, rest) {
  const fetchImpl = createFetchMock(rest);
  const apiFactory = (m) => createPortalClient({ store, memberId: m, config: CONFIG, fetchImpl });
  return { store, config: CONFIG, fetchImpl, apiFactory, log: silentLog };
}

// ---------- страница настроек ----------

test('настройки: администратор видит форму, ответственный по умолчанию — установивший, порог 20, бейдж свойства', async () => {
  const store = twoPortals();
  const d = deps(store, pageRest());
  const r = await handleSettingsPage({ member_id: PORTAL.member_id, AUTH_ID: 'USER-ADMIN', DOMAIN: 'evil.example.com' }, d);
  assert.equal(r.status, 200);
  assert.match(r.html, /id="save"/);
  assert.doesNotMatch(r.html, /доступны только администратору/);
  assert.match(r.html, /value="20"/);
  assert.match(r.html, /Анна Петрова/);
  assert.match(r.html, /создано приложением/);
  assert.match(r.html, /Себестоимость \(COST\)/);
  assert.doesNotMatch(r.html, /Цвет/); // списочные свойства для цены не предлагаются
  assert.match(r.html, /api\.bitrix24\.com\/api\/v1\//);
  // user.admin — с токеном пользователя и на сохранённый адрес портала, а не на DOMAIN из запроса
  const adm = d.fetchImpl.rest('user.admin')[0];
  assert.equal(adm.auth, 'USER-ADMIN');
  assert.equal(adm.host, 'demo.bitrix24.ru');
  assert.ok(d.fetchImpl.calls.every((c) => c.host === 'demo.bitrix24.ru'));
});

test('настройки: сотрудник без прав видит значения неактивными и жёлтую плашку, без кнопки «Сохранить»', async () => {
  const d = deps(twoPortals(), pageRest());
  const r = await handleSettingsPage({ member_id: PORTAL.member_id, AUTH_ID: 'USER-EMPLOYEE' }, d);
  assert.equal(r.status, 200);
  assert.match(r.html, /Настройки доступны только администратору портала/);
  assert.match(r.html, /class="card dis"/);
  assert.match(r.html, /id="thr"[^>]*disabled/);
  assert.doesNotMatch(r.html, /id="save"/);
  assert.doesNotMatch(r.html, /id="uChange"/);
  assert.equal(d.fetchImpl.rest('catalog.productProperty.list').length, 0); // сотруднику список свойств не нужен
});

test('настройки: без параметров портала → 400, неизвестный портал → 404, токен не принят → 403', async () => {
  const d = deps(twoPortals(), pageRest({ 'user.admin': () => ({ __error: 'invalid_token', __status: 401 }) }));
  assert.equal((await handleSettingsPage({}, d)).status, 400);
  assert.equal((await handleSettingsPage({ member_id: 'unknown', AUTH_ID: 'x' }, d)).status, 404);
  const bad = await handleSettingsPage({ member_id: PORTAL.member_id, AUTH_ID: 'forged' }, d);
  assert.equal(bad.status, 403);
  assert.doesNotMatch(bad.html, /value="20"/);
});

test('сохранение: не-админ → 403, настройки не меняются', async () => {
  const store = twoPortals();
  const d = deps(store, pageRest());
  const r = await handleSettingsSave(
    { member_id: PORTAL.member_id, auth_id: 'USER-EMPLOYEE', settings: { threshold_pct: 5, approver_id: '9' } },
    d,
  );
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'admin_required');
  assert.equal(store.get(PORTAL.member_id).settings, undefined);

  const forged = await handleSettingsSave(
    { member_id: PORTAL.member_id, auth_id: 'x', settings: { threshold_pct: 5, approver_id: '9' } },
    deps(store, pageRest({ 'user.admin': () => ({ __error: 'invalid_token', __status: 401 }) })),
  );
  assert.equal(forged.status, 403);
  assert.equal(store.get(PORTAL.member_id).settings, undefined);
});

test('сохранение: админ → настройки сохраняются только для своего member_id; неверные значения → 400', async () => {
  const store = twoPortals();
  const d = deps(store, pageRest());
  const r = await handleSettingsSave(
    {
      member_id: PORTAL.member_id,
      auth_id: 'USER-ADMIN',
      settings: { threshold_pct: '35', approver_id: '9', approver_name: 'Иван Смирнов', purchase_property_id: 102 },
    },
    d,
  );
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.settings, { threshold_pct: 35, approver_id: '9', purchase_property_id: 102 });
  const saved = store.get(PORTAL.member_id).settings;
  assert.equal(saved.threshold_pct, 35);
  assert.equal(saved.approver_id, '9');
  assert.equal(saved.purchase_property.code, 'COST');
  assert.equal(saved.purchase_property.created_by_app, false);
  assert.equal(store.get(OTHER).settings, undefined); // другой портал не затронут
  assert.equal(effectiveSettings(store.get(OTHER), CONFIG).thresholdPct, 20);

  for (const settings of [
    { threshold_pct: 'abc', approver_id: '9' },
    { threshold_pct: 150, approver_id: '9' },
    { threshold_pct: 10, approver_id: 'admin' },
    { threshold_pct: 10, approver_id: '9', purchase_property_id: 999 },
  ]) {
    const bad = await handleSettingsSave({ member_id: PORTAL.member_id, auth_id: 'USER-ADMIN', settings }, d);
    assert.equal(bad.status, 400, JSON.stringify(settings));
  }
  assert.equal(store.get(PORTAL.member_id).settings.threshold_pct, 35);
});

test('effectiveSettings: настройки портала → установивший → env', () => {
  assert.equal(effectiveSettings({ ...PORTAL }, CONFIG).approverId, '7'); // env (CONFIG)
  assert.equal(effectiveSettings({ ...PORTAL, installer_user_id: '5' }, CONFIG).approverId, '5');
  const s = effectiveSettings({ ...PORTAL, installer_user_id: '5', settings: { threshold_pct: 12.5, approver_id: '9' } }, CONFIG);
  assert.equal(s.approverId, '9');
  assert.equal(s.thresholdPct, 12.5);
  assert.equal(s.purchaseProperty.id, 101);
  assert.equal(effectiveSettings(null, CONFIG).purchaseCode, 'UF_CRM_PURCHASE_PRICE');
});

// ---------- установка: свойство товара, ответственный, ONAPPUNINSTALL ----------

const installRest = (over = {}) => ({
  'user.current': () => ({ ID: '5' }),
  'crm.deal.userfield.list': () => [],
  'crm.deal.userfield.add': () => 1,
  'catalog.catalog.list': () => ({
    catalogs: [
      { id: 27, iblockId: 27, iblockTypeId: 'CRM_PRODUCT_CATALOG', productIblockId: 25 }, // вариации
      { id: 25, iblockId: 25, iblockTypeId: 'CRM_PRODUCT_CATALOG', productIblockId: null }, // товары
    ],
  }),
  'catalog.productProperty.list': () => ({ productProperties: [] }),
  'catalog.productProperty.add': ({ params }) => ({ productProperty: { id: 101, iblockId: params.fields.iblockId, code: params.fields.code, name: params.fields.name } }),
  'bizproc.robot.list': () => [],
  'bizproc.robot.add': () => true,
  'bizproc.robot.update': () => true,
  'event.get': () => [],
  'event.bind': () => true,
  'event.unbind': () => ({ count: 1 }),
  ...over,
});

test('установка: создаёт свойство «Закупочная цена» (catalog.productProperty.add), запоминает установившего, регистрирует ONAPPUNINSTALL', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(installRest());
  const r = await handleInstall(installBody(), { store, config: CONFIG, fetchImpl, log: silentLog });
  assert.equal(r.status, 200);
  assert.equal(r.setup.property.status, 'created');

  const add = fetchImpl.rest('catalog.productProperty.add');
  assert.equal(add.length, 1);
  assert.deepEqual(add[0].params.fields, {
    iblockId: 25,
    name: 'Закупочная цена',
    code: 'UF_CRM_PURCHASE_PRICE',
    propertyType: 'N',
    active: 'Y',
    multiple: 'N',
    sort: 500,
  });
  const saved = store.get(PORTAL.member_id);
  assert.deepEqual(saved.purchase_property, { id: 101, iblock_id: 25, code: 'UF_CRM_PURCHASE_PRICE', name: 'Закупочная цена', created_by_app: true });
  assert.equal(saved.installer_user_id, '5');
  assert.equal(effectiveSettings(saved, CONFIG).approverId, '5'); // а не env / ID 1

  const bind = fetchImpl.rest('event.bind');
  assert.equal(bind.length, 1);
  assert.deepEqual(bind[0].params, { event: 'ONAPPUNINSTALL', handler: 'https://example-tunnel.trycloudflare.com/uninstall' });
  // робот без ручного параметра DEAL_ID
  const robot = fetchImpl.rest('bizproc.robot.add')[0];
  assert.equal(robot.params.PROPERTIES, undefined);
  assert.equal(robot.params.AUTH_USER_ID, 5);
});

test('повторная установка: свойство и обработчик уже есть — дублей нет, бейдж «создано приложением» сохраняется', async () => {
  const store = newStore(false);
  const first = createFetchMock(installRest());
  await handleInstall(installBody(), { store, config: CONFIG, fetchImpl: first, log: silentLog });

  const again = createFetchMock(
    installRest({
      'crm.deal.userfield.list': () => [{ FIELD_NAME: 'UF_CRM_MARGIN_PCT' }],
      'catalog.productProperty.list': ({ params }) => ({
        productProperties: [{ id: 101, iblockId: params.filter.iblockId, code: 'UF_CRM_PURCHASE_PRICE', name: 'Закупочная цена', propertyType: 'N' }],
      }),
      'bizproc.robot.list': () => ['margin_check'],
      'event.get': () => [{ event: 'ONAPPUNINSTALL', handler: 'https://example-tunnel.trycloudflare.com/uninstall', auth_type: '0', offline: 0 }],
    }),
  );
  const r = await handleInstall(installBody(), { store, config: CONFIG, fetchImpl: again, log: silentLog });
  assert.equal(r.setup.property.status, 'exists');
  assert.equal(r.setup.uninstallEvent, 'exists');
  assert.equal(again.rest('catalog.productProperty.add').length, 0);
  assert.equal(again.rest('crm.deal.userfield.add').length, 0);
  assert.equal(again.rest('event.bind').length, 0);
  assert.equal(again.rest('bizproc.robot.update').length, 1);
  assert.equal(store.get(PORTAL.member_id).purchase_property.created_by_app, true);
});

test('смена APP_PUBLIC_URL: старый обработчик ONAPPUNINSTALL снимается, новый регистрируется', async () => {
  const store = newStore();
  const fetchImpl = createFetchMock(
    installRest({ 'event.get': () => [{ event: 'ONAPPUNINSTALL', handler: 'https://old.example.com/uninstall' }] }),
  );
  const api = createPortalClient({ store, memberId: PORTAL.member_id, config: CONFIG, fetchImpl });
  const r = await configurePortal({ api, store, memberId: PORTAL.member_id, config: CONFIG });
  assert.equal(r.uninstallEvent, 'updated');
  assert.deepEqual(fetchImpl.rest('event.unbind')[0].params, { event: 'ONAPPUNINSTALL', handler: 'https://old.example.com/uninstall' });
  assert.equal(fetchImpl.rest('event.bind').length, 1);
});

test('установка без scope catalog: свойство не создано, но установка завершается (робот, ONAPPUNINSTALL)', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(
    installRest({ 'catalog.catalog.list': () => ({ __error: 'insufficient_scope', __status: 401 }) }),
  );
  const r = await handleInstall(installBody(), { store, config: CONFIG, fetchImpl, log: silentLog });
  assert.equal(r.status, 200);
  assert.equal(r.setup.property.status, 'error');
  assert.equal(r.setup.robot, 'created');
  assert.equal(store.get(PORTAL.member_id).purchase_property, undefined);
});

// ---------- ONAPPUNINSTALL ----------

test('ONAPPUNINSTALL: верный application_token → токены и настройки портала стёрты; чужой → 403', () => {
  const store = twoPortals();
  store.save(PORTAL.member_id, { settings: { threshold_pct: 30, approver_id: '9' } });
  const body = (token, member = PORTAL.member_id) => ({
    event: 'ONAPPUNINSTALL',
    data: { CLEAN: '1' },
    auth: { domain: PORTAL.domain, member_id: member, application_token: token },
  });

  assert.equal(handleUninstall(body('forged'), { store, log: silentLog }).status, 403);
  assert.ok(store.get(PORTAL.member_id));
  assert.equal(handleUninstall({ ...body('app-token-secret'), event: 'ONAPPINSTALL' }, { store, log: silentLog }).status, 400);

  assert.equal(handleUninstall(body('app-token-secret'), { store, log: silentLog }).status, 200);
  assert.equal(store.get(PORTAL.member_id), null);
  assert.ok(store.get(OTHER)); // другой портал на месте
  assert.equal(handleUninstall(body('app-token-secret'), { store, log: silentLog }).status, 403); // повтор — портала уже нет
});

// ---------- робот ----------

test('ID сделки из document_id (массив и form-urlencoded объект); ручной DEAL_ID — только для совместимости', () => {
  assert.equal(dealIdFromRequest({ document_id: ['crm', 'CCrmDocumentDeal', 'DEAL_123'] }), '123');
  assert.equal(dealIdFromRequest({ document_id: { 0: 'crm', 1: 'CCrmDocumentDeal', 2: 'DEAL_45' } }), '45');
  assert.equal(dealIdFromRequest({ document_id: ['crm', 'CCrmDocumentDeal', 'DEAL_7'], properties: { DEAL_ID: '99' } }), '7');
  assert.equal(dealIdFromRequest({ properties: { DEAL_ID: '{{ID}} 17' } }), '17');
  assert.equal(dealIdFromRequest({ document_id: ['crm', 'CCrmDocumentLead', 'LEAD_5'] }), null);
  assert.equal(dealIdFromRequest({}), null);
  assert.equal(robotDefinition({ handlerUrl: 'https://x.example.com/robot/margin-check' }).PROPERTIES, undefined);
});

test('робот берёт настройки портала: порог, ответственного и поле закупочной цены (env — только запасные)', async () => {
  const store = newStore();
  store.save(PORTAL.member_id, {
    installer_user_id: '5',
    settings: {
      threshold_pct: 35,
      approver_id: '9',
      purchase_property: { id: 102, iblock_id: 25, code: 'COST', name: 'Себестоимость', created_by_app: false },
    },
  });
  const fetchImpl = createFetchMock({
    'crm.deal.productrows.get': () => [{ PRODUCT_ID: '1', PRICE: 1000, QUANTITY: 1 }],
    'catalog.product.list': ({ params }) => ({ products: [{ id: 1, iblockId: 25, property102: { value: '700', valueId: 1 } }], _select: params.select }),
    'crm.deal.update': () => true,
    'tasks.task.add': () => ({ task: { id: 1 } }),
    'bizproc.event.send': () => true,
  });
  const apiFactory = (m) => createPortalClient({ store, memberId: m, config: CONFIG, fetchImpl });
  const res = handleRobotRequest(
    { event_token: 'ev', document_id: ['crm', 'CCrmDocumentDeal', 'DEAL_17'], auth: { member_id: PORTAL.member_id, application_token: 'app-token-secret' } },
    { store, config: CONFIG, apiFactory, log: silentLog },
  );
  assert.equal(res.status, 200);
  await res.work;
  const list = fetchImpl.rest('catalog.product.list')[0];
  assert.deepEqual(list.params.select, ['id', 'iblockId', 'property102']);
  assert.deepEqual(list.params.filter, { iblockId: 25, id: [1] });
  assert.deepEqual(fetchImpl.rest('crm.deal.productrows.get')[0].params, { id: '17' });
  const send = fetchImpl.rest('bizproc.event.send')[0].params.RETURN_VALUES;
  assert.equal(send.MARGIN_PCT, 30);
  assert.equal(send.NEED_APPROVAL, 'Y'); // 30% < 35% из настроек (env-порог 20% не применяется)
  assert.equal(fetchImpl.rest('tasks.task.add')[0].params.fields.RESPONSIBLE_ID, '9');
});

test('робот: свойство не сохранено (старая установка) — находит его по коду и запоминает', async () => {
  const store = newStore();
  store.save(PORTAL.member_id, { purchase_property: null });
  const fetchImpl = createFetchMock({
    'crm.deal.productrows.get': () => [{ PRODUCT_ID: '1', PRICE: 1000, QUANTITY: 1 }],
    'catalog.catalog.list': () => ({ catalogs: [{ id: 25, iblockId: 25, iblockTypeId: 'CRM_PRODUCT_CATALOG', productIblockId: null }] }),
    'catalog.productProperty.list': () => ({ productProperties: [{ id: 101, iblockId: 25, code: 'UF_CRM_PURCHASE_PRICE', name: 'Закупочная цена', propertyType: 'N' }] }),
    'catalog.product.list': () => catalogProducts({ 1: '700' }),
    'crm.deal.update': () => true,
    'bizproc.event.send': () => true,
  });
  const apiFactory = (m) => createPortalClient({ store, memberId: m, config: CONFIG, fetchImpl });
  const res = handleRobotRequest(
    { event_token: 'ev', document_id: ['crm', 'CCrmDocumentDeal', 'DEAL_17'], auth: { member_id: PORTAL.member_id, application_token: 'app-token-secret' } },
    { store, config: CONFIG, apiFactory, log: silentLog },
  );
  await res.work;
  assert.equal(store.get(PORTAL.member_id).purchase_property.id, 101);
  assert.equal(fetchImpl.rest('bizproc.event.send')[0].params.RETURN_VALUES.NEED_APPROVAL, 'N');
  assert.equal(fetchImpl.rest('catalog.productProperty.add').length, 0); // робот свойства не создаёт
});

// ---------- HTTP ----------

test('HTTP: POST /app (как открывает Битрикс24) → HTML, POST /app/save, POST /uninstall, GET /app без параметров → 400', async () => {
  const store = twoPortals();
  const fetchImpl = createFetchMock(pageRest());
  const server = createServer(CONFIG, { store, fetchImpl, log: silentLog });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/app`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ DOMAIN: PORTAL.domain, PROTOCOL: '1', LANG: 'ru', APP_SID: 's', AUTH_ID: 'USER-ADMIN', AUTH_EXPIRES: '3600', REFRESH_ID: 'r', member_id: PORTAL.member_id, status: 'L', PLACEMENT: 'DEFAULT' }),
    });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(await page.text(), /Порог маржи/);

    assert.equal((await fetch(`${base}/app`)).status, 400);
    assert.equal((await fetch(`${base}/app/icon.png`)).status, 200);

    const save = (auth) =>
      fetch(`${base}/app/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ member_id: PORTAL.member_id, auth_id: auth, settings: { threshold_pct: 25, approver_id: '5', purchase_property_id: 101 } }),
      });
    assert.equal((await save('USER-EMPLOYEE')).status, 403);
    const ok = await save('USER-ADMIN');
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).settings.threshold_pct, 25);

    const un = await fetch(`${base}/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ event: 'ONAPPUNINSTALL', 'data[CLEAN]': '0', 'auth[domain]': PORTAL.domain, 'auth[member_id]': PORTAL.member_id, 'auth[application_token]': 'app-token-secret' }),
    });
    assert.equal(un.status, 200);
    assert.equal(store.get(PORTAL.member_id), null);
  } finally {
    server.close();
  }
});
