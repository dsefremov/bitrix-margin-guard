// Адрес REST портала (client_endpoint). Берём из данных установки / события / ответа refresh,
// но принимаем только адрес того же хоста, что и домен портала: токены уходят на этот адрес.

/** Запасной адрес для записей без client_endpoint (старые установки). */
export function fallbackEndpoint(domain) {
  return `https://${domain}/rest/`;
}

/**
 * @param {unknown} candidate  auth.client_endpoint из payload
 * @param {string} domain      домен портала (auth.domain / portal.domain)
 * @returns {string|null} нормализованный адрес (с завершающим "/") или null, если адрес не годится
 */
export function pickClientEndpoint(candidate, domain) {
  if (typeof candidate !== 'string' || !candidate.trim() || !domain) return null;
  let u;
  try {
    u = new URL(candidate.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.hostname.toLowerCase() !== String(domain).toLowerCase().replace(/:\d+$/, '')) return null;
  const path = u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`;
  if (!path.endsWith('/rest/')) return null;
  return `${u.protocol}//${u.host}${path}`;
}
