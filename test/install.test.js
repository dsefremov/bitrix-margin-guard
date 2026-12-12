import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { handleInstall, setupPortal, ROBOT_CODE } from '../src/install.js';
import { createServer } from '../src/server.js';
import { createPortalClient } from '../src/bitrix.js';
import { CONFIG, PORTAL, installBody, newStore, createFetchMock, silentLog } from './helpers.js';

const freshPortalRest = (over = {}) => ({
  'user.current': () => ({ ID: '5', ADMIN: true }),
  'crm.deal.userfield.list': () => [],
  'crm.deal.userfield.add': () => 42,
  'catalog.catalog.list': () => ({ catalogs: [{ id: 25, iblockId: 25, iblockTypeId: 'CRM_PRODUCT_CATALOG', productIblockId: null }] }),
  'catalog.productProperty.list': () => ({ productProperties: [] }),
  'catalog.productProperty.add': ({ params }) => ({ productProperty: { id: 101, iblockId: params.fields.iblockId, code: params.fields.code, name: params.fields.name } }),
  'event.get': () => [],
  'event.bind': () => true,
  'event.unbind': () => ({ count: 1 }),
  'bizproc.robot.list': () => [],
  'bizproc.robot.add': () => true,
  'bizproc.robot.update': () => true,
  ...over,
});

test('установка: сохраняет токены по member_id, создаёт поле и регистрирует робота с HANDLER на наш сервер', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(freshPortalRest());
  const r = await handleInstall(installBody(), { store, config: CONFIG, fetchImpl, log: silentLog });

  assert.equal(r.status, 200);
  assert.equal(r.setup.field, 'created');
  assert.equal(r.setup.robot, 'created');
  assert.equal(r.setup.property.status, 'created');
  assert.equal(r.setup.uninstallEvent, 'created');

  const saved = store.get(PORTAL.member_id);
  assert.equal(saved.access_token, 'AT-install');
  assert.equal(saved.refresh_token, 'RT-install');
  assert.equal(saved.application_token, 'app-token-secret');
  assert.equal(saved.domain, 'demo.bitrix24.ru');

  const field = fetchImpl.rest('crm.deal.userfield.add')[0];
  assert.equal(field.params.fields.FIELD_NAME, 'MARGIN_PCT'); // -> UF_CRM_MARGIN_PCT
  assert.equal(field.params.fields.ENTITY_ID, 'CRM_DEAL');
  assert.equal(field.auth, 'AT-install'); // вызов в контексте приложения (OAuth), не вебхук

  const robot = fetchImpl.rest('bizproc.robot.add')[0];
  assert.equal(robot.params.CODE, ROBOT_CODE);
  assert.equal(robot.params.CODE, 'margin_check');
  assert.equal(robot.params.HANDLER, 'https://example-tunnel.trycloudflare.com/robot/margin-check');
  assert.equal(robot.params.USE_SUBSCRIPTION, 'Y');
  assert.equal(robot.params.AUTH_USER_ID, 5);
  assert.ok(robot.params.RETURN_PROPERTIES.NEED_APPROVAL);
  assert.equal(robot.auth, 'AT-install');
  // все REST-вызовы шли только на портал из auth.domain
  assert.ok(fetchImpl.calls.every((c) => c.host === 'demo.bitrix24.ru'));
});

test('повторная настройка идемпотентна: поле есть — не создаём, робот есть — update (новый HANDLER)', async () => {
  const store = newStore();
  const fetchImpl = createFetchMock(
    freshPortalRest({
      'crm.deal.userfield.list': () => [{ FIELD_NAME: 'UF_CRM_MARGIN_PCT' }],
      'bizproc.robot.list': () => ['margin_check'],
    }),
  );
  const api = createPortalClient({ store, memberId: PORTAL.member_id, config: CONFIG, fetchImpl });
  const r = await setupPortal(api, { publicUrl: 'https://new-tunnel.trycloudflare.com' });

  assert.equal(r.field, 'exists');
  assert.equal(r.robot, 'updated');
  assert.equal(fetchImpl.rest('crm.deal.userfield.add').length, 0);
  assert.equal(fetchImpl.rest('bizproc.robot.add').length, 0);
  const upd = fetchImpl.rest('bizproc.robot.update')[0];
  assert.equal(upd.params.CODE, 'margin_check');
  assert.equal(upd.params.FIELDS.HANDLER, 'https://new-tunnel.trycloudflare.com/robot/margin-check');
});

test('без APP_PUBLIC_URL робот не регистрируется, но токены сохранены и ответ 200', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(freshPortalRest());
  const r = await handleInstall(installBody(), {
    store,
    config: { ...CONFIG, publicUrl: '' },
    fetchImpl,
    log: silentLog,
  });
  assert.equal(r.status, 200);
  assert.match(r.setupError, /APP_PUBLIC_URL/);
  assert.ok(store.get(PORTAL.member_id));
  assert.equal(fetchImpl.rest('bizproc.robot.add').length, 0);
});

test('ошибка регистрации робота (ACCESS_DENIED) не ломает установку, токены сохранены', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(
    freshPortalRest({
      'bizproc.robot.add': () => ({
        __error: 'ACCESS_DENIED',
        __status: 403,
        __description: 'Access denied! Application context required',
      }),
    }),
  );
  const r = await handleInstall(installBody(), { store, config: CONFIG, fetchImpl, log: silentLog });
  assert.equal(r.status, 200);
  assert.match(r.setupError, /ACCESS_DENIED/);
  assert.equal(store.get(PORTAL.member_id).access_token, 'AT-install');
});

test('установка отклоняется: чужое событие, битый auth, чужой домен', async () => {
  const deps = () => ({ store: newStore(false), config: CONFIG, fetchImpl: createFetchMock({}), log: silentLog });

  assert.equal((await handleInstall({ ...installBody(), event: 'ONAPPUNINSTALL' }, deps())).status, 400);
  assert.equal((await handleInstall(installBody({ access_token: '' }), deps())).status, 400);
  assert.equal((await handleInstall(installBody({ domain: 'evil/../x' }), deps())).status, 400);
  assert.equal((await handleInstall(installBody({ member_id: '' }), deps())).status, 400);

  const d = deps();
  const r = await handleInstall(installBody(), { ...d, config: { ...CONFIG, allowedDomain: 'other.bitrix24.ru' } });
  assert.equal(r.status, 403);
  assert.equal(d.store.get(PORTAL.member_id), null);
});

test('уже установленный портал не перезаписывается запросом с другим application_token', async () => {
  const store = newStore();
  const fetchImpl = createFetchMock(freshPortalRest());
  const r = await handleInstall(installBody({ application_token: 'attacker-token', access_token: 'AT-evil' }), {
    store,
    config: CONFIG,
    fetchImpl,
    log: silentLog,
  });
  assert.equal(r.status, 403);
  assert.equal(store.get(PORTAL.member_id).application_token, 'app-token-secret');
  assert.equal(store.get(PORTAL.member_id).access_token, 'AT-1');
  assert.equal(fetchImpl.calls.length, 0);

  // с ALLOW_REINSTALL=1 (после смены ключа приложения) — разрешено
  const ok = await handleInstall(installBody({ application_token: 'new-token' }), {
    store,
    config: { ...CONFIG, allowReinstall: true },
    fetchImpl,
    log: silentLog,
  });
  assert.equal(ok.status, 200);
  assert.equal(store.get(PORTAL.member_id).application_token, 'new-token');
});

test('client_endpoint с чужого хоста отклоняется: вызовы идут только на домен портала', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(freshPortalRest());
  await handleInstall(installBody({ client_endpoint: 'https://evil.example.com/rest/' }), {
    store,
    config: CONFIG,
    fetchImpl,
    log: silentLog,
  });
  assert.equal(store.get(PORTAL.member_id).client_endpoint, 'https://demo.bitrix24.ru/rest/');
  assert.ok(fetchImpl.calls.every((c) => c.host === 'demo.bitrix24.ru'));
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('HTTP /install: form-urlencoded как у Битрикс24 → 200 с пустым телом; JSON тоже', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock(freshPortalRest());
  const server = createServer(CONFIG, { store, fetchImpl: fetchImpl, log: silentLog });
  const base = await listen(server);
  try {
    const form = new URLSearchParams({
      event: 'ONAPPINSTALL',
      'data[VERSION]': '1',
      'auth[domain]': PORTAL.domain,
      'auth[access_token]': 'AT-form',
      'auth[refresh_token]': 'RT-form',
      'auth[expires_in]': '3600',
      'auth[member_id]': PORTAL.member_id,
      'auth[application_token]': 'app-token-secret',
      'auth[server_endpoint]': 'https://oauth.bitrix24.tech/rest/',
    });
    // тестовый fetch к локальному серверу — отдельный от мока REST (мок передан серверу)
    const res = await fetch(`${base}/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
    assert.equal(store.get(PORTAL.member_id).access_token, 'AT-form');
    assert.equal(fetchImpl.rest('bizproc.robot.add').length, 1);

    const bad = await fetch(`${base}/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(installBody({ application_token: 'wrong' })),
    });
    assert.equal(bad.status, 403);
    assert.equal(store.get(PORTAL.member_id).access_token, 'AT-form');

    const broken = await fetch(`${base}/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(broken.status, 400);
  } finally {
    server.close();
  }
});
