// HTTP-сервер: обработчик бизнес-робота Битрикс24.
// Битрикс24 шлёт POST (form-urlencoded) с auth[...] и properties[...] и ждёт ответа
// через bizproc.event.send, поэтому отвечаем сразу и считаем асинхронно.
import http from 'node:http';
import { createClient } from './bitrix.js';
import { checkDealMargin } from './robot.js';

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT) || 3000,
    thresholdPct: Number(env.MARGIN_THRESHOLD_PCT ?? 20),
    purchaseField: env.PURCHASE_PRICE_FIELD || 'UF_CRM_PURCHASE_PRICE',
    marginField: env.MARGIN_FIELD || 'UF_CRM_MARGIN_PCT',
    approverId: env.APPROVER_USER_ID || null,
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
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** Отправляет результат робота обратно в бизнес-процесс. */
async function returnToBizproc(auth, eventToken, returnValues, logMessage) {
  const api = createClient({
    baseUrl: `https://${auth.domain}/rest`,
    accessToken: auth.access_token,
  });
  await api.call('bizproc.event.send', {
    EVENT_TOKEN: eventToken,
    RETURN_VALUES: returnValues,
    LOG_MESSAGE: logMessage,
  });
}

export function createServer(config) {
  return http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }

    if (req.method !== 'POST' || req.url !== '/robot/margin-check') {
      res.writeHead(404);
      return res.end();
    }

    const raw = await readBody(req);
    const body = parseNested(new URLSearchParams(raw));
    const auth = body.auth || {};
    const eventToken = body.event_token;
    const dealId = body.properties?.DEAL_ID;

    // Отвечаем сразу, чтобы не упереться в таймаут Битрикс24.
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('accepted');

    try {
      const result = await checkDealMargin({ auth, dealId, config });
      await returnToBizproc(
        auth,
        eventToken,
        {
          MARGIN_PCT: result.marginPct ?? '',
          NEED_APPROVAL: result.needApproval ? 'Y' : 'N',
          REASON: result.reason,
        },
        `Маржа сделки ${dealId}: ${result.marginPct ?? 'н/д'}%. ${result.reason}`,
      );
    } catch (err) {
      console.error('margin-check failed:', err);
      // Сбой — требуем согласования, чтобы не пропустить сделку без проверки.
      await returnToBizproc(
        auth,
        eventToken,
        { MARGIN_PCT: '', NEED_APPROVAL: 'Y', REASON: `Ошибка проверки: ${err.message}` },
        `Ошибка проверки маржи: ${err.message}`,
      ).catch((e) => console.error('bizproc.event.send failed:', e));
    }
  });
}

// Запуск как точки входа.
if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  createServer(config).listen(config.port, () => {
    console.log(`bitrix-margin-guard listening on :${config.port}`);
  });
}
