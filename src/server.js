// HTTP-сервер серверного локального приложения Битрикс24:
//   POST /install              — первоначальная установка (ONAPPINSTALL с auth), см. src/install.js
//   POST /robot/margin-check   — обработчик бизнес-робота (HANDLER)
//   GET  /health
// Битрикс24 шлёт form-urlencoded (auth[...], properties[...]) — разбираем и JSON тоже.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadDotEnv } from './env.js';
import { createPortalClient } from './bitrix.js';
import { handleInstall, ROBOT_PATH } from './install.js';
import { handleRobotRequest } from './robot.js';
import { createFileStore } from './store.js';
import { DEFAULT_OAUTH_URL } from './oauth.js';

export const INSTALL_PATH = '/install';
const MAX_BODY = 1024 * 1024;

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT) || 3000,
    thresholdPct: env.MARGIN_THRESHOLD_PCT ? Number(env.MARGIN_THRESHOLD_PCT) : 20,
    purchaseField: env.PURCHASE_PRICE_FIELD || 'UF_CRM_PURCHASE_PRICE',
    marginField: env.MARGIN_FIELD || 'UF_CRM_MARGIN_PCT',
    approverId: env.APPROVER_USER_ID || null,
    // OAuth-приложение (из формы локального приложения). Только из окружения/.env.
    clientId: env.BITRIX_CLIENT_ID || '',
    clientSecret: env.BITRIX_CLIENT_SECRET || '',
    oauthUrl: env.BITRIX_OAUTH_URL || DEFAULT_OAUTH_URL,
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

  const server = http.createServer(async (req, res) => {
    const path = (req.url || '').split('?')[0];
    const send = (status, text = '') => {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(text);
    };

    if (req.method === 'GET' && path === '/health') return send(200, 'ok');
    if (req.method !== 'POST' || (path !== ROBOT_PATH && path !== INSTALL_PATH)) return send(404);

    let body;
    try {
      body = parseBody(await readBody(req), req.headers['content-type']);
    } catch (err) {
      return send(err.status || 400, 'bad request');
    }

    try {
      if (path === INSTALL_PATH) {
        const r = await handleInstall(body, { store, config, fetchImpl, log });
        return send(r.status, r.status === 200 ? '' : r.error); // при успехе тело пустое (требование Битрикс24)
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
