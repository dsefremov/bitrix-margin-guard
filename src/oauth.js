// Продление OAuth-токенов (refresh_token) на сервере авторизации Битрикс24.
// Док: https://apidocs.bitrix24.ru/settings/oauth/auto-renewal.html
// client_secret уходит ТОЛЬКО на доверенный хост сервера авторизации (из allowlist), а не на адрес из запроса.

// Сервер авторизации по документации: https://apidocs.bitrix24.ru/settings/oauth/index.html
// ("сервер авторизации https://oauth.bitrix24.tech/ — держатель авторизации приложения, только он выдает и продлевает токены").
export const DEFAULT_OAUTH_SERVER = 'https://oauth.bitrix24.tech';
export const DEFAULT_OAUTH_URL = `${DEFAULT_OAUTH_SERVER}/oauth/token/`;
// oauth.bitrix.info — прежний адрес: порталы, установленные давно, могут присылать его в server_endpoint.
export const TRUSTED_OAUTH_HOSTS = new Set(['oauth.bitrix24.tech', 'oauth.bitrix.info']);

/**
 * OAUTH_SERVER_URL из окружения: адрес сервера ("https://oauth.bitrix24.tech") или полный адрес токена
 * ("https://oauth.bitrix24.tech/oauth/token/") -> адрес /oauth/token/. Пусто -> null. Не https -> ошибка.
 */
export function normalizeOauthUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`OAUTH_SERVER_URL: некорректный адрес`);
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new Error('OAUTH_SERVER_URL: нужен https-адрес без логина и пароля');
  }
  return `https://${u.host}/oauth/token/`;
}

/**
 * Куда отправлять refresh (там же уходит client_secret).
 * Если сервер задан в OAUTH_SERVER_URL (preferFallback) — только он. Иначе server_endpoint из auth
 * ("https://oauth.bitrix24.tech/rest/") -> адрес /oauth/token/, если хост доверенный; иначе fallback.
 */
export function resolveOauthUrl(serverEndpoint, fallback = DEFAULT_OAUTH_URL, preferFallback = false) {
  if (preferFallback) return fallback;
  try {
    const u = new URL(serverEndpoint);
    if (u.protocol === 'https:' && TRUSTED_OAUTH_HOSTS.has(u.hostname)) {
      return `https://${u.hostname}/oauth/token/`;
    }
  } catch {
    // невалидный адрес — используем запасной
  }
  return fallback;
}

export class BitrixAuthError extends Error {
  constructor(code, description) {
    super(`OAuth: ${code}${description ? ` — ${description}` : ''}`);
    this.code = code;
  }
}

/**
 * @returns {Promise<{access_token, refresh_token, expires_at, scope?}>}
 */
export async function refreshTokens({ oauthUrl, clientId, clientSecret, refreshToken, fetchImpl = fetch, now = Date.now }) {
  if (!clientId || !clientSecret) {
    throw new BitrixAuthError('no_client_credentials', 'BITRIX_CLIENT_ID / BITRIX_CLIENT_SECRET не заданы в .env');
  }
  const url = new URL(oauthUrl);
  url.search = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  }).toString();

  const res = await fetchImpl(url, { method: 'GET' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error || !data.access_token || !data.refresh_token) {
    throw new BitrixAuthError(data.error || `HTTP ${res.status}`, data.error_description);
  }
  const expiresIn = Number(data.expires_in) || 3600;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: now() + expiresIn * 1000,
    ...(data.scope ? { scope: data.scope } : {}),
    // client_endpoint портала приходит и в ответе на refresh (документация auto-renewal)
    ...(typeof data.client_endpoint === 'string' ? { client_endpoint: data.client_endpoint } : {}),
  };
}
