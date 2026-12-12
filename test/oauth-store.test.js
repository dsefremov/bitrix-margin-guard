import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileStore, verifyApplicationToken, safeEqual } from '../src/store.js';
import { refreshTokens, resolveOauthUrl, DEFAULT_OAUTH_URL } from '../src/oauth.js';
import { createPortalClient } from '../src/bitrix.js';
import { parseDotEnv } from '../src/env.js';
import { loadConfig } from '../src/server.js';
import { CONFIG, PORTAL, newStore, createFetchMock } from './helpers.js';

test('файловое хранилище: сохраняет, читает после перезапуска, права 0600', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'mg-')), 'data', 'portals.json');
  const s1 = createFileStore(file);
  s1.save('m1', { domain: 'a.bitrix24.ru', application_token: 't' });
  s1.save('m1', { access_token: 'x' }); // объединяется с существующей записью
  const s2 = createFileStore(file);
  assert.deepEqual(s2.get('m1'), { member_id: 'm1', domain: 'a.bitrix24.ru', application_token: 't', access_token: 'x' });
  assert.equal(s2.findByDomain('A.bitrix24.ru').member_id, 'm1');
  assert.equal(s2.get('nope'), null);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).m1);
});

test('verifyApplicationToken: совпадение, несовпадение, пустое значение', () => {
  const store = newStore();
  const auth = { member_id: PORTAL.member_id, application_token: 'app-token-secret' };
  assert.equal(verifyApplicationToken(store, auth).domain, PORTAL.domain);
  assert.equal(verifyApplicationToken(store, { ...auth, application_token: 'x' }), null);
  assert.equal(verifyApplicationToken(store, { ...auth, application_token: '' }), null);
  assert.equal(verifyApplicationToken(store, null), null);
  assert.equal(safeEqual('', ''), false);
});

test('resolveOauthUrl: client_secret уходит только на доверенные хосты сервера авторизации', () => {
  assert.equal(resolveOauthUrl('https://oauth.bitrix24.tech/rest/'), 'https://oauth.bitrix24.tech/oauth/token/');
  assert.equal(resolveOauthUrl('https://oauth.bitrix.info/rest/'), 'https://oauth.bitrix.info/oauth/token/'); // прежний адрес, доверенный
  assert.equal(resolveOauthUrl('https://evil.example.com/rest/'), DEFAULT_OAUTH_URL);
  assert.equal(resolveOauthUrl('http://oauth.bitrix.info/rest/'), DEFAULT_OAUTH_URL);
  assert.equal(resolveOauthUrl(undefined), DEFAULT_OAUTH_URL);
});

test('refreshTokens: GET с grant_type=refresh_token; ошибка сервера → исключение с кодом', async () => {
  const ok = createFetchMock({}, () => ({ access_token: 'A', refresh_token: 'R', expires_in: 60 }));
  const r = await refreshTokens({
    oauthUrl: DEFAULT_OAUTH_URL,
    clientId: 'cid',
    clientSecret: 'sec',
    refreshToken: 'old',
    fetchImpl: ok,
    now: () => 1000,
  });
  assert.deepEqual(r, { access_token: 'A', refresh_token: 'R', expires_at: 61000 });
  assert.deepEqual(ok.calls[0].params, {
    grant_type: 'refresh_token',
    client_id: 'cid',
    client_secret: 'sec',
    refresh_token: 'old',
  });

  const bad = createFetchMock({}, () => ({ __status: 400, error: 'invalid_grant' }));
  await assert.rejects(
    refreshTokens({ oauthUrl: DEFAULT_OAUTH_URL, clientId: 'c', clientSecret: 's', refreshToken: 'r', fetchImpl: bad }),
    (e) => e.code === 'invalid_grant',
  );
  await assert.rejects(
    refreshTokens({ oauthUrl: DEFAULT_OAUTH_URL, clientId: '', clientSecret: '', refreshToken: 'r', fetchImpl: ok }),
    (e) => e.code === 'no_client_credentials',
  );
});

test('параллельные вызовы с истёкшим токеном делают один refresh', async () => {
  const store = newStore();
  const fetchImpl = createFetchMock(
    {
      'crm.deal.get': ({ auth }) =>
        auth === 'AT-1' ? { __error: 'expired_token', __status: 401 } : { ID: '1' },
    },
    () => ({ access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 3600 }),
  );
  const api = createPortalClient({ store, memberId: PORTAL.member_id, config: CONFIG, fetchImpl });
  const results = await Promise.all([api.call('crm.deal.get'), api.call('crm.deal.get'), api.call('crm.deal.get')]);
  assert.deepEqual(results, [{ ID: '1' }, { ID: '1' }, { ID: '1' }]);
  assert.equal(fetchImpl.calls.filter((c) => c.kind === 'oauth').length, 1);
});

test('refresh с недоверенным server_endpoint идёт на oauthUrl из конфига, а не на адрес из запроса', async () => {
  const store = newStore();
  store.save(PORTAL.member_id, { server_endpoint: 'https://evil.example.com/rest/' });
  const fetchImpl = createFetchMock(
    { 'crm.deal.get': ({ auth }) => (auth === 'AT-1' ? { __error: 'expired_token', __status: 401 } : { ID: '1' }) },
    () => ({ access_token: 'AT-2', refresh_token: 'RT-2' }),
  );
  await createPortalClient({ store, memberId: PORTAL.member_id, config: CONFIG, fetchImpl }).call('crm.deal.get');
  assert.equal(fetchImpl.calls.find((c) => c.kind === 'oauth').host, 'oauth.bitrix24.tech');
});

test('не-auth ошибки REST пробрасываются без refresh', async () => {
  const fetchImpl = createFetchMock({
    'crm.deal.get': () => ({ __error: 'insufficient_scope', __status: 401, __description: 'no scope' }),
  });
  const api = createPortalClient({ store: newStore(), memberId: PORTAL.member_id, config: CONFIG, fetchImpl });
  await assert.rejects(api.call('crm.deal.get'), (e) => e.code === 'insufficient_scope');
  assert.equal(fetchImpl.calls.length, 1);
});

test('.env: разбор и значения по умолчанию при пустых переменных', () => {
  const env = parseDotEnv('# c\nBITRIX_CLIENT_ID=abc\nBITRIX_CLIENT_SECRET="s e c"\nPORT=\nexport X=1 # note\n');
  assert.deepEqual(env, { BITRIX_CLIENT_ID: 'abc', BITRIX_CLIENT_SECRET: 's e c', PORT: '', X: '1' });
  const cfg = loadConfig({ ...env, MARGIN_THRESHOLD_PCT: '' });
  assert.equal(cfg.port, 3000);
  assert.equal(cfg.thresholdPct, 20);
  assert.equal(cfg.clientSecret, 's e c');
});
