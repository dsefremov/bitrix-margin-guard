import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { handleRobotRequest } from '../src/robot.js';
import { createPortalClient } from '../src/bitrix.js';
import { createServer } from '../src/server.js';
import { CONFIG, PORTAL, newStore, createFetchMock, silentLog } from './helpers.js';

const robotBody = (over = {}, authOver = {}) => ({
  workflow_id: 'wf1',
  code: 'margin_check',
  document_id: ['crm', 'CCrmDocumentDeal', 'DEAL_17'],
  event_token: 'ev-token-1',
  properties: { DEAL_ID: '17' },
  auth: {
    access_token: 'ignored-request-token',
    domain: PORTAL.domain,
    member_id: PORTAL.member_id,
    application_token: 'app-token-secret',
    ...authOver,
  },
  ...over,
});

// сделка 17: 2 шт × 1000 ₽ при закупке 700 → маржа 30% (порог 20%)
const dealRest = (over = {}) => ({
  'crm.deal.productrows.get': () => [{ PRODUCT_ID: '1', PRICE: 1000, QUANTITY: 2 }],
  'crm.product.list': () => [{ ID: '1', UF_CRM_PURCHASE_PRICE: '700' }],
  'crm.deal.update': () => true,
  'tasks.task.add': () => ({ task: { id: 1 } }),
  'bizproc.event.send': () => true,
  ...over,
});

function run(body, rest, { store = newStore() } = {}) {
  const fetchImpl = createFetchMock(rest);
  const apiFactory = (memberId) => createPortalClient({ store, memberId, config: CONFIG, fetchImpl });
  const res = handleRobotRequest(body, { store, config: CONFIG, apiFactory, log: silentLog });
  return { res, fetchImpl, store };
}

test('робот: верный application_token → маржа считается и уходит в bizproc.event.send', async () => {
  const { res, fetchImpl } = run(robotBody(), dealRest());
  assert.equal(res.status, 200);
  await res.work;

  assert.deepEqual(fetchImpl.rest('crm.deal.productrows.get')[0].params, { id: '17' });
  assert.deepEqual(fetchImpl.rest('crm.deal.update')[0].params, {
    id: '17',
    fields: { UF_CRM_MARGIN_PCT: 30 },
  });
  assert.equal(fetchImpl.rest('tasks.task.add').length, 0); // маржа выше порога

  const send = fetchImpl.rest('bizproc.event.send')[0];
  assert.equal(send.params.EVENT_TOKEN, 'ev-token-1');
  assert.deepEqual(send.params.RETURN_VALUES, {
    MARGIN_PCT: 30,
    NEED_APPROVAL: 'N',
    REASON: 'Маржа 30% не ниже порога 20%',
  });
  // работаем токеном портала из хранилища, а не токеном из тела запроса
  assert.ok(fetchImpl.calls.every((c) => c.auth === 'AT-1'));
});

test('робот: маржа ниже порога → NEED_APPROVAL=Y и задача руководителю', async () => {
  const { res, fetchImpl } = run(
    robotBody(),
    dealRest({ 'crm.product.list': () => [{ ID: '1', UF_CRM_PURCHASE_PRICE: '900' }] }), // маржа 10%
  );
  await res.work;
  const send = fetchImpl.rest('bizproc.event.send')[0];
  assert.equal(send.params.RETURN_VALUES.NEED_APPROVAL, 'Y');
  assert.match(send.params.RETURN_VALUES.REASON, /10%/);
  const task = fetchImpl.rest('tasks.task.add')[0];
  assert.equal(task.params.fields.RESPONSIBLE_ID, '7');
  assert.deepEqual(task.params.fields.UF_CRM_TASK, ['D_17']);
});

test('робот: сбой REST → fail-safe, NEED_APPROVAL=Y с причиной', async () => {
  const { res, fetchImpl } = run(
    robotBody(),
    dealRest({ 'crm.deal.productrows.get': () => ({ __error: 'ERROR_CORE', __status: 500, __description: 'boom' }) }),
  );
  await res.work;
  const send = fetchImpl.rest('bizproc.event.send')[0];
  assert.equal(send.params.RETURN_VALUES.NEED_APPROVAL, 'Y');
  assert.match(send.params.RETURN_VALUES.REASON, /Ошибка проверки.*ERROR_CORE/);
});

test('робот: без properties.DEAL_ID берём ID из document_id', async () => {
  const { res, fetchImpl } = run(robotBody({ properties: {} }), dealRest());
  await res.work;
  assert.deepEqual(fetchImpl.rest('crm.deal.productrows.get')[0].params, { id: '17' });
});

test('робот: портал находится по domain, если member_id в запросе нет', async () => {
  const { res } = run(robotBody({}, { member_id: undefined }), dealRest());
  assert.equal(res.status, 200);
  await res.work;
});

test('робот: неверный/отсутствующий application_token или неизвестный портал → 403, REST не вызывается', () => {
  for (const body of [
    robotBody({}, { application_token: 'forged' }),
    robotBody({}, { application_token: undefined }),
    robotBody({}, { member_id: 'unknown-member' }),
    robotBody({}, { member_id: undefined, domain: 'other.bitrix24.ru' }),
    robotBody({ auth: undefined }),
    {},
  ]) {
    const { res, fetchImpl } = run(body, {});
    assert.equal(res.status, 403);
    assert.equal(res.work, undefined);
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test('робот: без event_token → 400', () => {
  const { res } = run(robotBody({ event_token: undefined }), {});
  assert.equal(res.status, 400);
});

test('робот: access_token истёк → токены продлеваются, запрос повторяется, новые токены сохранены', async () => {
  let first = true;
  const store = newStore();
  const fetchImpl = createFetchMock(
    dealRest({
      'crm.deal.productrows.get': ({ auth }) => {
        if (auth === 'AT-1' && first) {
          first = false;
          return { __error: 'expired_token', __status: 401, __description: 'The access token provided has expired' };
        }
        return [{ PRODUCT_ID: '1', PRICE: 1000, QUANTITY: 2 }];
      },
    }),
    () => ({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600, member_id: PORTAL.member_id }),
  );
  const apiFactory = (m) => createPortalClient({ store, memberId: m, config: CONFIG, fetchImpl });
  const res = handleRobotRequest(robotBody(), { store, config: CONFIG, apiFactory, log: silentLog });
  await res.work;

  const oauth = fetchImpl.calls.filter((c) => c.kind === 'oauth');
  assert.equal(oauth.length, 1);
  assert.equal(oauth[0].params.grant_type, 'refresh_token');
  assert.equal(oauth[0].params.refresh_token, 'RT-1');
  assert.equal(oauth[0].params.client_id, 'local.client.id');
  assert.equal(store.get(PORTAL.member_id).access_token, 'AT-2');
  assert.equal(store.get(PORTAL.member_id).refresh_token, 'RT-2');
  assert.equal(fetchImpl.rest('bizproc.event.send')[0].auth, 'AT-2');
  assert.equal(fetchImpl.rest('bizproc.event.send')[0].params.RETURN_VALUES.NEED_APPROVAL, 'N');
});

test('HTTP /robot/margin-check: form-urlencoded, 200 accepted и результат в bizproc.event.send; чужой токен → 403', async () => {
  const store = newStore();
  const fetchImpl = createFetchMock(dealRest());
  const server = createServer(CONFIG, { store, fetchImpl, log: silentLog });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, params) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    });
  try {
    const params = {
      event_token: 'ev-http',
      'properties[DEAL_ID]': '17',
      'document_id[0]': 'crm',
      'document_id[1]': 'CCrmDocumentDeal',
      'document_id[2]': 'DEAL_17',
      'auth[domain]': PORTAL.domain,
      'auth[member_id]': PORTAL.member_id,
      'auth[application_token]': 'app-token-secret',
      'auth[access_token]': 'req-token',
    };
    const ok = await post('/robot/margin-check', params);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'accepted');
    await server.idle();
    assert.equal(fetchImpl.rest('bizproc.event.send')[0].params.EVENT_TOKEN, 'ev-http');

    const before = fetchImpl.calls.length;
    const forged = await post('/robot/margin-check', { ...params, 'auth[application_token]': 'forged' });
    assert.equal(forged.status, 403);
    assert.equal(fetchImpl.calls.length, before);

    assert.equal((await post('/nope', params)).status, 404);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  } finally {
    server.close();
  }
});
