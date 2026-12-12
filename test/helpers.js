// Моки REST Битрикс24 и сервера авторизации: никакой сети, любой неожиданный запрос — ошибка теста.
import { createMemoryStore } from '../src/store.js';

export const PORTAL = {
  member_id: 'a223c6b3710f85df22e9377d6c4f7553',
  domain: 'demo.bitrix24.ru',
  client_endpoint: 'https://demo.bitrix24.ru/rest/',
  server_endpoint: 'https://oauth.bitrix24.tech/rest/',
  access_token: 'AT-1',
  refresh_token: 'RT-1',
  expires_at: Date.now() + 3600_000,
  scope: 'crm,bizproc,task',
  application_token: 'app-token-secret',
  purchase_property: { id: 101, iblock_id: 25, code: 'UF_CRM_PURCHASE_PRICE', name: 'Закупочная цена', created_by_app: true },
};

/** Ответ catalog.product.list: закупочные цены в свойстве property101 (как в документации: {value, valueId}). */
export const catalogProducts = (prices) => ({
  products: Object.entries(prices).map(([id, value]) => ({ id: Number(id), iblockId: 25, property101: { value, valueId: Number(id) } })),
});

export const CONFIG = {
  port: 0,
  thresholdPct: 20,
  purchaseField: 'UF_CRM_PURCHASE_PRICE',
  marginField: 'UF_CRM_MARGIN_PCT',
  approverId: '7',
  clientId: 'local.client.id',
  clientSecret: 'client-secret-value',
  oauthUrl: 'https://oauth.bitrix24.tech/oauth/token/',
  oauthUrlFromEnv: false,
  publicUrl: 'https://example-tunnel.trycloudflare.com',
  allowedDomain: '',
  allowReinstall: false,
  dataFile: 'unused',
};

export const silentLog = { log() {}, warn() {}, error() {} };

export function installBody(overrides = {}) {
  return {
    event: 'ONAPPINSTALL',
    data: { VERSION: '1', ACTIVE: 'Y', INSTALLED: 'Y', LANGUAGE_ID: 'ru' },
    ts: '1696527000',
    auth: {
      domain: PORTAL.domain,
      scope: PORTAL.scope,
      access_token: 'AT-install',
      refresh_token: 'RT-install',
      expires_in: '3600',
      server_endpoint: 'https://oauth.bitrix24.tech/rest/',
      status: 'L',
      client_endpoint: `https://${PORTAL.domain}/rest/`,
      member_id: PORTAL.member_id,
      application_token: 'app-token-secret',
      ...overrides,
    },
  };
}

export function newStore(withPortal = true) {
  return createMemoryStore(withPortal ? { [PORTAL.member_id]: { ...PORTAL } } : {});
}

const json = (status, obj) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * @param {Record<string, (call: {method: string, params: object, auth: string}) => any>} rest
 *   обработчики REST-методов: вернуть result, либо {__error, __status, __description}
 * @param {(url: URL) => object|undefined} [oauth]  обработчик GET на сервер авторизации
 */
export function createFetchMock(rest = {}, oauth) {
  const calls = [];
  async function fetchImpl(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.href ?? input.url);
    if (/\/oauth\/token\/$/.test(url.pathname)) {
      calls.push({ kind: 'oauth', host: url.host, params: Object.fromEntries(url.searchParams) });
      const out = oauth?.(url);
      if (!out) throw new Error(`unexpected oauth request: ${url.host}`);
      return json(out.__status || 200, out.__status ? { error: out.error } : out);
    }
    const method = url.pathname.split('/').pop();
    const body = init.body ? JSON.parse(init.body) : {};
    const { auth, ...params } = body;
    calls.push({ kind: 'rest', host: url.host, url: url.href, method, params, auth });
    const handler = rest[method];
    if (!handler) throw new Error(`unexpected REST call: ${url.host} ${method}`);
    const result = await handler({ method, params, auth });
    if (result && result.__error) {
      return json(result.__status || 400, { error: result.__error, error_description: result.__description });
    }
    return json(200, { result });
  }
  fetchImpl.calls = calls;
  fetchImpl.rest = (method) => calls.filter((c) => c.kind === 'rest' && c.method === method);
  return fetchImpl;
}
