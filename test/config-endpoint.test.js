// Настройки (сервер авторизации, порог, approver) и client_endpoint: install, робот, refresh. Без сети.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleInstall } from '../src/install.js';
import { handleRobotRequest } from '../src/robot.js';
import { createPortalClient } from '../src/bitrix.js';
import { pickClientEndpoint, fallbackEndpoint } from '../src/endpoint.js';
import { normalizeOauthUrl, resolveOauthUrl, DEFAULT_OAUTH_URL } from '../src/oauth.js';
import { loadConfig, DEFAULT_THRESHOLD_PCT, DEFAULT_APPROVER_USER_ID } from '../src/server.js';
import { CONFIG, PORTAL, installBody, newStore, createFetchMock, silentLog } from './helpers.js';

const expired = (auth) => (auth === 'AT-1' ? { __error: 'expired_token', __status: 401 } : { ID: '1' });

// ---------- сервер авторизации ----------

test('сервер авторизации по умолчанию — oauth.bitrix24.tech (документация apidocs.bitrix24.ru/settings/oauth)', () => {
  assert.equal(DEFAULT_OAUTH_URL, 'https://oauth.bitrix24.tech/oauth/token/');
  const cfg = loadConfig({});
  assert.equal(cfg.oauthUrl, 'https://oauth.bitrix24.tech/oauth/token/');
  assert.equal(cfg.oauthUrlFromEnv, false);
  assert.equal(loadConfig({ OAUTH_SERVER_URL: '' }).oauthUrl, DEFAULT_OAUTH_URL);
});

test('OAUTH_SERVER_URL: адрес сервера или полный адрес токена; не https — ошибка конфигурации', () => {
  const a = loadConfig({ OAUTH_SERVER_URL: 'https://oauth.example.org' });
  assert.equal(a.oauthUrl, 'https://oauth.example.org/oauth/token/');
  assert.equal(a.oauthUrlFromEnv, true);
  assert.equal(normalizeOauthUrl('https://oauth.example.org/oauth/token/'), 'https://oauth.example.org/oauth/token/');
  assert.equal(normalizeOauthUrl('  '), null);
  assert.throws(() => loadConfig({ OAUTH_SERVER_URL: 'http://oauth.example.org' }), /https/);
  assert.throws(() => loadConfig({ OAUTH_SERVER_URL: 'not a url' }), /OAUTH_SERVER_URL/);
});

test('refresh: заданный в env сервер важнее server_endpoint портала; без env — доверенный server_endpoint, иначе умолчание', async () => {
  const rest = { 'crm.deal.get': ({ auth }) => expired(auth) };
  const oauth = () => ({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600 });

  // 1. env задан → только он (даже если портал прислал доверенный oauth.bitrix.info)
  const s1 = newStore();
  s1.save(PORTAL.member_id, { server_endpoint: 'https://oauth.bitrix.info/rest/' });
  const f1 = createFetchMock(rest, oauth);
  const cfg1 = loadConfig({ BITRIX_CLIENT_ID: 'c', BITRIX_CLIENT_SECRET: 's', OAUTH_SERVER_URL: 'https://oauth.example.org' });
  await createPortalClient({ store: s1, memberId: PORTAL.member_id, config: cfg1, fetchImpl: f1 }).call('crm.deal.get');
  assert.equal(f1.calls.find((c) => c.kind === 'oauth').host, 'oauth.example.org');

  // 2. env не задан, server_endpoint доверенный → он
  const s2 = newStore();
  s2.save(PORTAL.member_id, { server_endpoint: 'https://oauth.bitrix.info/rest/' });
  const f2 = createFetchMock(rest, oauth);
  const cfg2 = loadConfig({ BITRIX_CLIENT_ID: 'c', BITRIX_CLIENT_SECRET: 's' });
  await createPortalClient({ store: s2, memberId: PORTAL.member_id, config: cfg2, fetchImpl: f2 }).call('crm.deal.get');
  assert.equal(f2.calls.find((c) => c.kind === 'oauth').host, 'oauth.bitrix.info');

  // 3. env не задан, server_endpoint нет → умолчание
  const s3 = newStore();
  s3.save(PORTAL.member_id, { server_endpoint: null });
  const f3 = createFetchMock(rest, oauth);
  await createPortalClient({ store: s3, memberId: PORTAL.member_id, config: cfg2, fetchImpl: f3 }).call('crm.deal.get');
  assert.equal(f3.calls.find((c) => c.kind === 'oauth').host, 'oauth.bitrix24.tech');
  assert.equal(resolveOauthUrl(undefined, cfg2.oauthUrl, cfg2.oauthUrlFromEnv), DEFAULT_OAUTH_URL);
});

// ---------- client_endpoint ----------

test('pickClientEndpoint: тот же хост, путь …/rest/; чужой хост, логин, query — отклоняются', () => {
  const d = 'demo.bitrix24.ru';
  assert.equal(pickClientEndpoint('https://demo.bitrix24.ru/rest/', d), 'https://demo.bitrix24.ru/rest/');
  assert.equal(pickClientEndpoint('https://DEMO.bitrix24.ru/rest', d), 'https://demo.bitrix24.ru/rest/');
  assert.equal(pickClientEndpoint('https://demo.bitrix24.ru/portal/rest/', d), 'https://demo.bitrix24.ru/portal/rest/');
  assert.equal(pickClientEndpoint('http://demo.bitrix24.ru:8080/rest/', d), 'http://demo.bitrix24.ru:8080/rest/');
  for (const bad of ['https://evil.example.com/rest/', 'https://u:p@demo.bitrix24.ru/rest/', 'https://demo.bitrix24.ru/rest/?x=1', 'https://demo.bitrix24.ru/other/', 'ftp://demo.bitrix24.ru/rest/', '', null, undefined, 42]) {
    assert.equal(pickClientEndpoint(bad, d), null, String(bad));
  }
  assert.equal(fallbackEndpoint(d), 'https://demo.bitrix24.ru/rest/');
});

test('install: client_endpoint берётся из auth и сохраняется; вызовы идут на него', async () => {
  const store = newStore(false);
  const fetchImpl = createFetchMock({
    'crm.deal.userfield.list': () => [],
    'crm.deal.userfield.add': () => 1,
    profile: () => ({ ID: '5' }),
    'bizproc.robot.list': () => [],
    'bizproc.robot.add': () => true,
  });
  await handleInstall(installBody({ client_endpoint: 'https://demo.bitrix24.ru/portal/rest/' }), {
    store, config: CONFIG, fetchImpl, log: silentLog,
  });
  assert.equal(store.get(PORTAL.member_id).client_endpoint, 'https://demo.bitrix24.ru/portal/rest/');
  assert.ok(fetchImpl.calls.length > 0);
  assert.ok(fetchImpl.calls.every((c) => c.url.startsWith('https://demo.bitrix24.ru/portal/rest/')));
});

test('install: без client_endpoint или с чужим хостом — запасной https://<domain>/rest/', async () => {
  for (const ep of [undefined, '', 'https://evil.example.com/rest/']) {
    const store = newStore(false);
    const fetchImpl = createFetchMock({
      'crm.deal.userfield.list': () => [{ FIELD_NAME: 'UF_CRM_MARGIN_PCT' }],
      profile: () => ({ ID: '5' }),
      'bizproc.robot.list': () => ['margin_check'],
      'bizproc.robot.update': () => true,
    });
    await handleInstall(installBody({ client_endpoint: ep }), { store, config: CONFIG, fetchImpl, log: silentLog });
    assert.equal(store.get(PORTAL.member_id).client_endpoint, 'https://demo.bitrix24.ru/rest/');
    assert.ok(fetchImpl.calls.every((c) => c.host === 'demo.bitrix24.ru'));
  }
});

test('робот: auth.client_endpoint из события обновляет сохранённый; чужой хост игнорируется', async () => {
  const store = newStore();
  const fetchImpl = createFetchMock({
    'crm.deal.productrows.get': () => [{ PRODUCT_ID: '1', PRICE: 1000, QUANTITY: 1 }],
    'crm.product.list': () => [{ ID: '1', UF_CRM_PURCHASE_PRICE: '700' }],
    'crm.deal.update': () => true,
    'bizproc.event.send': () => true,
  });
  const apiFactory = (memberId) => createPortalClient({ store, memberId, config: CONFIG, fetchImpl });
  const body = (endpoint) => ({
    event_token: 'ev',
    properties: { DEAL_ID: '17' },
    auth: { domain: PORTAL.domain, member_id: PORTAL.member_id, application_token: 'app-token-secret', client_endpoint: endpoint },
  });

  const bad = handleRobotRequest(body('https://evil.example.com/rest/'), { store, config: CONFIG, apiFactory, log: silentLog });
  await bad.work;
  assert.equal(store.get(PORTAL.member_id).client_endpoint, 'https://demo.bitrix24.ru/rest/');
  assert.ok(fetchImpl.calls.every((c) => c.host === 'demo.bitrix24.ru'));

  const n = fetchImpl.calls.length;
  const ok = handleRobotRequest(body('https://demo.bitrix24.ru/portal/rest/'), { store, config: CONFIG, apiFactory, log: silentLog });
  await ok.work;
  assert.equal(store.get(PORTAL.member_id).client_endpoint, 'https://demo.bitrix24.ru/portal/rest/');
  assert.ok(fetchImpl.calls.slice(n).length > 0);
  assert.ok(fetchImpl.calls.slice(n).every((c) => c.url.startsWith('https://demo.bitrix24.ru/portal/rest/')));
});

test('старая запись без client_endpoint: вызовы идут на запасной https://<domain>/rest/', async () => {
  const store = newStore();
  store.save(PORTAL.member_id, { client_endpoint: undefined });
  const fetchImpl = createFetchMock({ 'crm.deal.get': () => ({ ID: '1' }) });
  await createPortalClient({ store, memberId: PORTAL.member_id, config: CONFIG, fetchImpl }).call('crm.deal.get');
  assert.equal(fetchImpl.calls[0].url, 'https://demo.bitrix24.ru/rest/crm.deal.get');
});

test('refresh: client_endpoint из ответа сервера авторизации сохраняется и используется; чужой хост игнорируется', async () => {
  for (const [answer, expected] of [
    ['https://demo.bitrix24.ru/portal/rest/', 'https://demo.bitrix24.ru/portal/rest/'],
    ['https://evil.example.com/rest/', 'https://demo.bitrix24.ru/rest/'],
  ]) {
    const store = newStore();
    const fetchImpl = createFetchMock(
      { 'crm.deal.get': ({ auth }) => expired(auth) },
      () => ({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600, client_endpoint: answer }),
    );
    await createPortalClient({ store, memberId: PORTAL.member_id, config: CONFIG, fetchImpl }).call('crm.deal.get');
    const saved = store.get(PORTAL.member_id);
    assert.equal(saved.access_token, 'AT-2');
    assert.equal(saved.client_endpoint, expected);
    assert.ok(fetchImpl.rest('crm.deal.get')[1].url.startsWith(expected)); // повтор запроса — на актуальный адрес
  }
});

// ---------- значения по умолчанию ----------

test('порог маржи по умолчанию 20%, approver по умолчанию 1; env переопределяет; мусор → значения по умолчанию', () => {
  assert.equal(DEFAULT_THRESHOLD_PCT, 20);
  assert.equal(DEFAULT_APPROVER_USER_ID, '1');
  const d = loadConfig({});
  assert.equal(d.thresholdPct, 20);
  assert.equal(d.approverId, '1');
  assert.equal(loadConfig({ MARGIN_THRESHOLD_PCT: '', APPROVER_USER_ID: '  ' }).approverId, '1');
  assert.equal(loadConfig({ MARGIN_THRESHOLD_PCT: '15.5', APPROVER_USER_ID: '42' }).thresholdPct, 15.5);
  assert.equal(loadConfig({ MARGIN_THRESHOLD_PCT: '0' }).thresholdPct, 0);
  assert.equal(loadConfig({ APPROVER_USER_ID: '42' }).approverId, '42');
  assert.equal(loadConfig({ MARGIN_THRESHOLD_PCT: 'abc', APPROVER_USER_ID: 'admin' }).thresholdPct, 20);
  assert.equal(loadConfig({ APPROVER_USER_ID: 'admin' }).approverId, '1');
});

test('робот с настройками по умолчанию: маржа ниже порога 20% → задача на пользователя 1', async () => {
  const config = { ...CONFIG, ...loadConfig({}), clientId: 'c', clientSecret: 's' };
  const store = newStore();
  const fetchImpl = createFetchMock({
    'crm.deal.productrows.get': () => [{ PRODUCT_ID: '1', PRICE: 1000, QUANTITY: 1 }],
    'crm.product.list': () => [{ ID: '1', UF_CRM_PURCHASE_PRICE: '850' }], // маржа 15%
    'crm.deal.update': () => true,
    'tasks.task.add': () => ({ task: { id: 1 } }),
    'bizproc.event.send': () => true,
  });
  const apiFactory = (memberId) => createPortalClient({ store, memberId, config, fetchImpl });
  const res = handleRobotRequest(
    { event_token: 'ev', properties: { DEAL_ID: '5' }, auth: { member_id: PORTAL.member_id, application_token: 'app-token-secret' } },
    { store, config, apiFactory, log: silentLog },
  );
  await res.work;
  assert.equal(fetchImpl.rest('tasks.task.add')[0].params.fields.RESPONSIBLE_ID, '1');
  assert.equal(fetchImpl.rest('bizproc.event.send')[0].params.RETURN_VALUES.NEED_APPROVAL, 'Y');
});
