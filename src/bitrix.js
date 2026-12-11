// Минимальный клиент REST API Битрикс24.
// Работает либо с входящим вебхуком (baseUrl содержит токен),
// либо с OAuth-токеном приложения (передаётся в поле auth).

export function createClient({ baseUrl, accessToken }) {
  return {
    async call(method, params = {}) {
      const body = accessToken ? { ...params, auth: accessToken } : params;
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) {
        const details = data.error_description ? ` — ${data.error_description}` : '';
        throw new Error(`Bitrix24 ${method}: ${data.error || `HTTP ${res.status}`}${details}`);
      }
      return data.result;
    },
  };
}

/** Клиент для OAuth-вызова из обработчика робота (домен и токен приходят в запросе). */
export function clientFromAuth(auth) {
  return createClient({ baseUrl: `https://${auth.domain}/rest`, accessToken: auth.access_token });
}
