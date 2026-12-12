// HTTP-сервер приложения Битрикс24:
//   GET|POST /app              — страница настроек (handler приложения, iframe портала), см. src/settings-page.js
//   POST /app/save             — сохранение настроек (только администратор портала, user.admin)
//   GET  /app/icon.png         — иконка приложения
//   POST /install              — первоначальная установка (ONAPPINSTALL с auth), см. src/install.js
//   POST /uninstall            — удаление (ONAPPUNINSTALL): данные портала стираются
//   POST /robot/margin-check   — обработчик бизнес-робота (HANDLER)
//   GET  /health
// Битрикс24 шлёт form-urlencoded (auth[...], properties[...]) — разбираем и JSON тоже.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadDotEnv } from './env.js';
import { createPortalClient } from './bitrix.js';
import { handleInstall, handleUninstall, ROBOT_PATH, UNINSTALL_PATH } from './install.js';
import { APP_PATH, handleSettingsPage, handleSettingsSave } from './settings-page.js';
import { handleRobotRequest } from './robot.js';
import { createFileStore } from './store.js';
import { DEFAULT_OAUTH_URL, normalizeOauthUrl } from './oauth.js';

export const INSTALL_PATH = '/install';
export const DEFAULT_THRESHOLD_PCT = 20;
export const DEFAULT_APPROVER_USER_ID = '1'; // администратор портала
const MAX_BODY = 1024 * 1024;

export function loadConfig(env = process.env) {
  const threshold = Number(String(env.MARGIN_THRESHOLD_PCT ?? '').trim());
  const approver = String(env.APPROVER_USER_ID ?? '').trim();
  const oauthFromEnv = normalizeOauthUrl(env.OAUTH_SERVER_URL);
  return {
    port: Number(env.PORT) || 3000,
    thresholdPct: String(env.MARGIN_THRESHOLD_PCT ?? '').trim() !== '' && Number.isFinite(threshold) ? threshold : DEFAULT_THRESHOLD_PCT,
    purchaseField: env.PURCHASE_PRICE_FIELD || 'UF_CRM_PURCHASE_PRICE',
    marginField: env.MARGIN_FIELD || 'UF_CRM_MARGIN_PCT',
    approverId: /^\d+$/.test(approver) ? approver : DEFAULT_APPROVER_USER_ID,
    // OAuth-приложение (из формы локального приложения). Только из окружения/.env.
    clientId: env.BITRIX_CLIENT_ID || '',
    clientSecret: env.BITRIX_CLIENT_SECRET || '',
    oauthUrl: oauthFromEnv || DEFAULT_OAUTH_URL, // по умолчанию https://oauth.bitrix24.tech/oauth/token/
    oauthUrlFromEnv: Boolean(oauthFromEnv), // задан явно — refresh идёт только туда
    publicUrl: env.APP_PUBLIC_URL || '', // https-адрес туннеля/сервера без пути
    allowedDomain: env.BITRIX_DOMAIN || '', // если задан — установка принимается только с этого портала
    allowReinstall: env.ALLOW_REINSTALL === '1',
    dataFile: env.DATA_FILE || 'data/portals.json',
  };
}

/** "auth[access_token]=x&properties[DEAL_ID]=5" -> {auth:{access_token:'x'}, properties:{DEAL_ID:'5'}} */
export function parseNested(params) {
  const out = {};
  for (const [key, value] of params) {
    const path = key.split(/[[\]]+/).filter(Boolean);
    if (path.length === 0) continue;
    let node = out;
    for (let i = 0; i < path.length - 1; i++) {
      node[path[i]] = node[path[i]] && typeof node[path[i]] === 'object' ? node[path[i]] : {};
      node = node[path[i]];
    }
    node[path[path.length - 1]] = value;
  }
  return out;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseBody(raw, contentType = '') {
  if (/json/i.test(contentType)) return JSON.parse(raw || '{}');
  return parseNested(new URLSearchParams(raw));
}

const ICON = (() => {
  try {
    return readFileSync(new URL('../public/icon.png', import.meta.url));
  } catch {
    return null;
  }
})();

/**
 * @param {object} config
 * @param {{store?: object, fetchImpl?: Function, log?: object}} [deps]
 */
export function createServer(config, deps = {}) {
  const store = deps.store ?? createFileStore(config.dataFile);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? console;
  const apiFactory = (memberId) => createPortalClient({ store, memberId, config, fetchImpl });
  const pending = new Set(); // фоновая работа роботов (нужна тестам и корректной остановке)
  const ctx = { store, config, fetchImpl, apiFactory, log };

  const server = http.createServer(async (req, res) => {
    const [path, query = ''] = (req.url || '').split('?');
    const send = (status, text = '', type = 'text/plain; charset=utf-8', extra = {}) => {
      res.writeHead(status, { 'Content-Type': type, ...extra });
      res.end(text);
    };
    const sendHtml = (status, html) =>
      send(status, html, 'text/html; charset=utf-8', {
        'Cache-Control': 'no-store', // в странице токен пользователя (AUTH_ID)
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
    const sendJson = (status, obj) => send(status, JSON.stringify(obj), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });

    if (req.method === 'GET' && path === '/health') return send(200, 'ok');
    if (req.method === 'GET' && path === `${APP_PATH}/icon.png`) {
      return ICON ? send(200, ICON, 'image/png', { 'Cache-Control': 'public, max-age=86400' }) : send(404);
    }

    const isPage = path === APP_PATH || path === `${APP_PATH}/`;
    if (isPage && req.method !== 'GET' && req.method !== 'POST') return send(405);
    const known = isPage || [`${APP_PATH}/save`, INSTALL_PATH, UNINSTALL_PATH, ROBOT_PATH].includes(path);
    if (!known || (!isPage && req.method !== 'POST')) return send(404);

    let body = {};
    try {
      if (req.method === 'POST') body = parseBody(await readBody(req), req.headers['content-type']);
    } catch (err) {
      return isPage ? sendHtml(err.status || 400, 'bad request') : send(err.status || 400, 'bad request');
    }

    try {
      if (isPage) {
        // Битрикс24 открывает handler POST-запросом (AUTH_ID, DOMAIN, member_id...); GET — параметры в query.
        const params = { ...parseNested(new URLSearchParams(query)), ...body };
        const r = await handleSettingsPage(params, ctx);
        return sendHtml(r.status, r.html);
      }
      if (path === `${APP_PATH}/save`) {
        const r = await handleSettingsSave(body, ctx);
        return sendJson(r.status, r.body);
      }
      if (path === INSTALL_PATH) {
        const r = await handleInstall(body, { store, config, fetchImpl, log });
        return send(r.status, r.status === 200 ? '' : r.error); // при успехе тело пустое (требование Битрикс24)
      }
      if (path === UNINSTALL_PATH) {
        const r = handleUninstall(body, { store, log });
        return send(r.status, r.status === 200 ? '' : r.error);
      }

      const r = handleRobotRequest(body, { store, config, apiFactory, log });
      if (r.work) {
        pending.add(r.work);
        r.work.finally(() => pending.delete(r.work));
      }
      return send(r.status, r.status === 200 ? 'accepted' : r.error);
    } catch (err) {
      log.error?.('unhandled error:', err.message);
      return send(500, 'error');
    }
  });

  server.idle = () => Promise.allSettled([...pending]);
  return server;
}

// Запуск как точки входа.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  loadDotEnv();
  const config = loadConfig();
  createServer(config).listen(config.port, () => {
    console.log(`bitrix-margin-guard listening on :${config.port}`);
    if (!config.clientId || !config.clientSecret) console.warn('BITRIX_CLIENT_ID/BITRIX_CLIENT_SECRET не заданы: токены продлеваться не будут');
    if (!config.publicUrl) console.warn('APP_PUBLIC_URL не задан: робот не сможет зарегистрироваться');
  });
}
