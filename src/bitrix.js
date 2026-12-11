// Клиент REST API Битрикс24.
// createClient — низкоуровневый (вебхук или готовый access_token).
// createPortalClient — клиент приложения: берёт токены портала из хранилища и сам продлевает их
// при ошибке expired_token (один повтор запроса).
import { refreshTokens, resolveOauthUrl } from './oauth.js';

export class BitrixApiError extends Error {
  constructor(method, code, description, status) {
    super(`Bitrix24 ${method}: ${code}${description ? ` — ${description}` : ''}`);
    this.code = code;
    this.status = status;
  }
}

export function createClient({ baseUrl, accessToken, fetchImpl = fetch }) {
  return {
    async call(method, params = {}) {
      const body = accessToken ? { ...params, auth: accessToken } : params;
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        throw new BitrixApiError(method, data.error || `HTTP ${res.status}`, data.error_description, res.status);
      }
      return data.result;
    },
  };
}

const refreshLocks = new Map();

/**
 * @param {object} opts
 * @param {object} opts.store     хранилище порталов (src/store.js)
 * @param {string} opts.memberId
 * @param {{clientId: string, clientSecret: string, oauthUrl: string}} opts.config
 */
export function createPortalClient({ store, memberId, config, fetchImpl = fetch, now = Date.now }) {
  async function refresh(staleToken) {
    // Один refresh на портал одновременно: refresh_token одноразовый.
    if (refreshLocks.has(memberId)) return refreshLocks.get(memberId);
    const job = (async () => {
      const portal = store.get(memberId);
      if (portal.access_token !== staleToken) return portal; // уже обновили параллельно
      const fresh = await refreshTokens({
        oauthUrl: resolveOauthUrl(portal.server_endpoint, config.oauthUrl),
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        refreshToken: portal.refresh_token,
        fetchImpl,
        now,
      });
      return store.save(memberId, fresh);
    })().finally(() => refreshLocks.delete(memberId));
    refreshLocks.set(memberId, job);
    return job;
  }

  async function once(portal, method, params) {
    return createClient({ baseUrl: portal.client_endpoint, accessToken: portal.access_token, fetchImpl }).call(
      method,
      params,
    );
  }

  return {
    async call(method, params = {}) {
      const portal = store.get(memberId);
      if (!portal) throw new BitrixApiError(method, 'no_install_app', 'портал не установлен', 0);
      try {
        return await once(portal, method, params);
      } catch (err) {
        if (err.code !== 'expired_token') throw err;
        const fresh = await refresh(portal.access_token);
        return once(fresh, method, params);
      }
    },
  };
}
