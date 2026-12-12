// Страница настроек приложения (handler приложения, открывается в iframe портала).
// Битрикс24 открывает handler POST-запросом с AUTH_ID, REFRESH_ID, DOMAIN, member_id, PLACEMENT и т.п.
// Права: менять может только администратор портала. Проверка на сервере — user.admin с токеном
// пользователя из запроса (AUTH_ID), вызов идёт на сохранённый client_endpoint портала, а не на DOMAIN из запроса.
import { createClient } from './bitrix.js';
import { fallbackEndpoint } from './endpoint.js';
import { effectiveSettings, parseSettingsInput } from './settings.js';
import { findProductIblock, listProductProperties, toProperty } from './catalog.js';

export const APP_PATH = '/app';
const BX24_SRC = 'https://api.bitrix24.com/api/v1/';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const jsonForScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, '');

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}

function userClient(portal, authId, fetchImpl) {
  return createClient({ baseUrl: portal.client_endpoint || fallbackEndpoint(portal.domain), accessToken: authId, fetchImpl });
}

/** true/false — администратор ли пользователь; исключение — токен не принят порталом. */
async function isPortalAdmin(portal, authId, fetchImpl) {
  const res = await userClient(portal, authId, fetchImpl).call('user.admin');
  return res === true || res === 'true' || res === 1;
}

async function userName(api, id) {
  try {
    const res = await api.call('user.get', { ID: id });
    const u = Array.isArray(res) ? res[0] : null;
    const name = u ? [u.NAME, u.LAST_NAME].filter(Boolean).join(' ').trim() : '';
    return name || (u?.EMAIL ?? '');
  } catch {
    return '';
  }
}

async function availableProperties(api, current) {
  let list = [];
  try {
    const iblockId = current?.iblock_id || (await findProductIblock(api));
    if (iblockId) list = (await listProductProperties(api, iblockId)).map((p) => toProperty(p));
  } catch {
    list = [];
  }
  if (current && !list.some((p) => p.id === current.id)) list.unshift(current);
  return list.map((p) => ({ ...p, created_by_app: current && p.id === current.id ? Boolean(current.created_by_app) : p.created_by_app }));
}

function page({ title, body, script = '' }) {
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style></head>
<body><div class="app">
<div class="ahead"><img src="${APP_PATH}/icon.png" alt=""><div><h1>Проверка маржи сделки</h1><div class="sub">Настройки приложения</div></div></div>
<div class="body" id="body">${body}</div></div>${script}</body></html>`;
}

/** Страница-сообщение (нет параметров портала, приложение не установлено, токен не принят). */
export function renderMessage(text, hint = '') {
  return page({
    title: 'Проверка маржи сделки',
    body: `<div class="noacc"><span class="ic">!</span><div><b>${esc(text)}</b>${hint ? `<span>${esc(hint)}</span>` : ''}</div></div>`,
  });
}

/**
 * @param {{admin: boolean, memberId: string, authId: string, threshold: number, approver: {id: string, name: string},
 *   defaultApprover: {id: string, name: string}, properties: object[], propertyId: number|null}} d
 */
export function renderSettingsPage(d) {
  const lock = !d.admin;
  const current = d.properties.find((p) => p.id === d.propertyId) || null;
  const propLabel = (p) => `${p.name || 'Свойство'} (${p.code || `ID ${p.id}`})`;
  const badge = (show) => `<span class="badge" id="propBadge"${show ? '' : ' hidden'}>создано приложением</span>`;
  const chev = '<svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 4.2 6 8l4-3.8" fill="none" stroke="#828b95" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  const propField = lock
    ? `<div class="inp sel"><span class="nowrap">${current ? esc(propLabel(current)) : 'Не выбрано'}${badge(Boolean(current?.created_by_app))}</span></div>`
    : `<div class="selwrap"><select id="prop" class="inp sel" aria-label="Поле закупочной цены товара">${
        d.properties.length === 0 ? '<option value="">Свойства товаров не найдены</option>' : ''
      }${d.properties
        .map((p) => `<option value="${p.id}" data-created="${p.created_by_app ? 'Y' : 'N'}"${p.id === d.propertyId ? ' selected' : ''}>${esc(propLabel(p))}</option>`)
        .join('')}</select>${badge(Boolean(current?.created_by_app))}${chev}</div>`;

  const user = `<div class="user" id="user"><span class="a" id="uIni">${esc(initials(d.approver.name))}</span><span id="uName">${esc(
    d.approver.name || `Сотрудник #${d.approver.id}`,
  )}</span>${lock ? '' : '<button type="button" class="x" id="uReset" title="Вернуть ответственного по умолчанию">✕</button><button type="button" class="ch" id="uChange">изменить</button>'}</div>`;

  const body = `${
    lock
      ? '<div class="noacc"><span class="ic">!</span><div><b>Настройки доступны только администратору портала</b><span>Вы можете посмотреть текущие значения. Чтобы изменить их, обратитесь к администратору портала.</span></div></div>'
      : '<div class="ok" id="ok" hidden><span class="ic"><svg width="13" height="13" viewBox="0 0 12 12"><path d="M2.5 6.3 5 8.8 9.6 3.6" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>Настройки сохранены</div><div class="err" id="err" hidden></div>'
  }
<form class="card${lock ? ' dis' : ''}" id="form" novalidate>
 <div class="row"><label class="lab" for="thr">Порог маржи, %</label><div class="fld"><div class="inp num"><input id="thr" type="number" min="0" max="100" step="0.01" value="${esc(d.threshold)}"${lock ? ' disabled' : ''}><span class="pct">%</span></div><div class="hint">Ниже порога робот создаёт задачу на согласование</div></div></div>
 <div class="row"><div class="lab">Ответственный за согласование</div><div class="fld">${user}<div class="hint">По умолчанию — администратор, установивший приложение. Задача на согласование ставится этому сотруднику.</div></div></div>
 <div class="row"><div class="lab">Поле закупочной цены товара</div><div class="fld">${propField}<div class="hint">Поле товара, из которого робот берёт закупочную цену для расчёта маржи.</div></div></div>
 ${lock ? '' : '<div class="foot"><button type="submit" class="btn pri" id="save">Сохранить</button><button type="button" class="btn sec" id="cancel">Отменить</button></div>'}
</form>
<div class="how"><span class="ic"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1c9fd0" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5 M12 8v.2"/></svg></span>
 <div><h3>Как подключить робота</h3><div class="path"><b>CRM</b><span class="ar">→</span><b>Сделки</b><span class="ar">→</span><b>Роботы</b><span class="ar">→</span><b>«Проверка маржи сделки»</b></div></div></div>`;

  const state = {
    admin: d.admin,
    memberId: d.memberId,
    authId: d.authId,
    threshold: d.threshold,
    approver: d.approver,
    defaultApprover: d.defaultApprover,
    propertyId: d.propertyId,
  };
  const script = `<script src="${BX24_SRC}"><\/script><script>window.MG_STATE=${jsonForScript(state)};<\/script><script>${CLIENT_JS}<\/script>`;
  return page({ title: 'Проверка маржи сделки — настройки', body, script });
}

/**
 * Открытие страницы настроек (GET/POST /app).
 * @returns {Promise<{status: number, html: string}>}
 */
export async function handleSettingsPage(params, { store, config, fetchImpl = fetch, apiFactory }) {
  const memberId = String(params?.member_id || '');
  const authId = String(params?.AUTH_ID || params?.auth_id || '');
  if (!memberId || !authId) {
    return { status: 400, html: renderMessage('Откройте приложение из Битрикс24', 'Страница настроек работает только внутри портала.') };
  }
  const portal = store.get(memberId);
  if (!portal) {
    return { status: 404, html: renderMessage('Приложение не установлено на этом портале', 'Переустановите приложение из Маркета.') };
  }
  let admin;
  try {
    admin = await isPortalAdmin(portal, authId, fetchImpl);
  } catch {
    return { status: 403, html: renderMessage('Не удалось проверить пользователя', 'Обновите страницу портала и откройте приложение снова.') };
  }

  const api = apiFactory(memberId);
  const s = effectiveSettings(portal, config);
  const defaultId = portal.installer_user_id || config.approverId;
  const approverName = s.approverName || (await userName(api, s.approverId));
  const defaultName = defaultId === s.approverId ? approverName : await userName(api, defaultId);
  const properties = admin ? await availableProperties(api, s.purchaseProperty) : s.purchaseProperty ? [s.purchaseProperty] : [];

  return {
    status: 200,
    html: renderSettingsPage({
      admin,
      memberId,
      authId,
      threshold: s.thresholdPct,
      approver: { id: s.approverId, name: approverName },
      defaultApprover: { id: defaultId, name: defaultName },
      properties,
      propertyId: s.purchaseProperty?.id ?? null,
    }),
  };
}

/**
 * Сохранение настроек (POST /app/save, JSON {member_id, auth_id, settings}).
 * @returns {Promise<{status: number, body: object}>}
 */
export async function handleSettingsSave(body, { store, config, fetchImpl = fetch, apiFactory }) {
  const memberId = String(body?.member_id || '');
  const authId = String(body?.auth_id || '');
  if (!memberId || !authId) return { status: 400, body: { error: 'no_auth' } };
  const portal = store.get(memberId);
  if (!portal) return { status: 404, body: { error: 'not_installed' } };

  let admin;
  try {
    admin = await isPortalAdmin(portal, authId, fetchImpl);
  } catch {
    return { status: 403, body: { error: 'auth_failed' } };
  }
  if (!admin) return { status: 403, body: { error: 'admin_required' } };

  const parsed = parseSettingsInput(body.settings);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  const v = parsed.value;

  const api = apiFactory(memberId);
  const current = effectiveSettings(portal, config).purchaseProperty;
  let purchase = current;
  if (v.purchase_property_id !== null && v.purchase_property_id !== current?.id) {
    const list = await availableProperties(api, null);
    const found = list.find((p) => p.id === v.purchase_property_id);
    if (!found) return { status: 400, body: { error: 'unknown_property' } };
    const created = portal.purchase_property?.id === found.id && portal.purchase_property.created_by_app;
    purchase = { ...found, created_by_app: Boolean(created) };
  }

  store.save(memberId, {
    settings: {
      threshold_pct: v.threshold_pct,
      approver_id: v.approver_id,
      approver_name: v.approver_name,
      purchase_property: purchase || null,
      updated_at: new Date().toISOString(),
    },
  });
  const s = effectiveSettings(store.get(memberId), config);
  return {
    status: 200,
    body: { ok: true, settings: { threshold_pct: s.thresholdPct, approver_id: s.approverId, purchase_property_id: s.purchaseProperty?.id ?? null } },
  };
}

const CSS = `*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{font-family:"Open Sans","Helvetica Neue",Arial,sans-serif;color:#333;font-size:14px;background:#eef2f4}
[hidden]{display:none!important}
.app{min-height:100vh;background:#eef2f4}
.ahead{height:76px;background:#fff;border-bottom:1px solid #e3e8ec;display:flex;align-items:center;padding:0 32px;gap:16px}
.ahead img{width:44px;height:44px;border-radius:10px;display:block}
.ahead h1{margin:0;font-size:22px;font-weight:400;color:#333}
.ahead .sub{font-size:13px;color:#828b95;margin-top:2px}
.body{padding:26px 32px;max-width:1300px}
.ok{display:flex;align-items:center;gap:12px;background:#e6f6dc;border:1px solid #b7df9c;color:#3c6b1e;border-radius:8px;padding:13px 18px;margin-bottom:18px}
.ok .ic{width:22px;height:22px;border-radius:50%;background:#7fbf3f;display:flex;align-items:center;justify-content:center;flex:none}
.err{background:#ffe8e8;border:1px solid #f5b5b5;color:#8a1f1f;border-radius:8px;padding:13px 18px;margin-bottom:18px}
.card{background:#fff;border-radius:10px;box-shadow:0 1px 2px rgba(0,0,0,.06);padding:8px 32px 28px;margin:0}
.row{display:flex;padding:22px 0;border-bottom:1px solid #eef1f3}
.row:last-of-type{border-bottom:none}
.lab{width:330px;flex:none;padding-top:10px;font-size:14px;color:#525c69}
.fld{flex:1;min-width:0}
.inp{height:40px;border:1px solid #c6cdd3;border-radius:4px;background:#fff;display:flex;align-items:center;padding:0 12px;color:#333;font-size:15px;font-family:inherit}
.inp.num{width:120px;justify-content:space-between}
.inp.num input{border:0;outline:0;width:70px;font:inherit;color:inherit;background:transparent;padding:0;-moz-appearance:textfield}
.inp.num input::-webkit-inner-spin-button,.inp.num input::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
.inp.num:focus-within,.selwrap select:focus{border-color:#3bc8f5;box-shadow:0 0 0 2px rgba(59,200,245,.2)}
.pct{color:#a8b1b8;font-size:13px}
.inp.sel{width:520px;justify-content:space-between}
.selwrap{position:relative;width:520px}
.selwrap select{width:520px;appearance:none;-webkit-appearance:none;padding-right:170px;cursor:pointer;outline:0;white-space:nowrap;text-overflow:ellipsis}
.selwrap .badge{position:absolute;top:10px;right:34px;margin:0;pointer-events:none}
.selwrap .chev{position:absolute;right:12px;top:14px;pointer-events:none}
.nowrap{white-space:nowrap}
.hint{font-size:12.5px;color:#828b95;margin-top:8px}
.user{display:inline-flex;align-items:center;gap:10px;height:40px;border:1px solid #c6cdd3;border-radius:20px;padding:0 14px 0 4px;background:#f7fafb;font-size:14px}
.user .a{width:32px;height:32px;border-radius:50%;background:#3bc8f5;color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600}
.user button{border:0;background:none;font:inherit;cursor:pointer;padding:0}
.user .x{color:#a8b1b8;margin-left:4px}
.user .ch{margin-left:14px;color:#2067b0;font-size:13px}
.badge{display:inline-block;white-space:nowrap;margin-left:10px;background:#e5f9ff;color:#1c8fbf;border:1px solid #b6e8f8;border-radius:10px;font-size:11.5px;padding:2px 9px;vertical-align:1px}
.foot{display:flex;align-items:center;gap:12px;padding-top:24px;border-top:1px solid #eef1f3;margin-top:4px}
.btn{height:40px;padding:0 26px;border-radius:4px;display:inline-flex;align-items:center;font-size:13px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;font-family:inherit;cursor:pointer}
.btn.pri{background:#3bc8f5;color:#fff;border:1px solid #3bc8f5}
.btn.pri:hover{background:#3eddff}
.btn.pri[disabled]{opacity:.6;cursor:default}
.btn.sec{background:#fff;border:1px solid #c6cdd3;color:#525c69}
.how{margin-top:18px;background:#fff;border-radius:10px;box-shadow:0 1px 2px rgba(0,0,0,.06);padding:20px 32px;display:flex;gap:16px;align-items:flex-start}
.how .ic{width:36px;height:36px;border-radius:50%;background:#e5f9ff;display:flex;align-items:center;justify-content:center;flex:none}
.how h3{margin:0 0 6px;font-size:15px;font-weight:600;color:#333}
.path{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:14px;color:#525c69}
.path b{font-weight:600;color:#333;background:#f2f5f7;border-radius:4px;padding:4px 10px}
.path .ar{color:#a8b1b8}
.dis .inp,.dis .user{background:#f5f7f8;color:#a0a8ae;border-color:#dfe4e7}
.dis .inp input{color:#a0a8ae}
.dis .lab{color:#a0a8ae}
.dis .badge{opacity:.6}
.noacc{display:flex;gap:16px;align-items:flex-start;background:#fff6e5;border:1px solid #f3d9a4;border-radius:8px;padding:16px 20px;margin-bottom:18px}
.noacc .ic{width:26px;height:26px;border-radius:50%;background:#f0a93b;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;flex:none}
.noacc b{display:block;font-size:15px;color:#6b4a10;margin-bottom:3px}
.noacc span{color:#7a6134;font-size:13.5px}`;

const CLIENT_JS = `(function(){
var S=window.MG_STATE; if(!S||!S.admin)return;
var $=function(id){return document.getElementById(id)};
var initial={threshold:S.threshold,approver:S.approver,propertyId:S.propertyId};
var approver=S.approver;
function ini(n){var p=String(n||'').trim().split(/\\s+/);return ((p[0]||'?')[0]+((p[1]||'')[0]||'')).toUpperCase()}
function setApprover(u){approver={id:String(u.id),name:u.name||('Сотрудник #'+u.id)};$('uName').textContent=approver.name;$('uIni').textContent=ini(approver.name)}
function syncBadge(){var sel=$('prop');if(!sel)return;var o=sel.options[sel.selectedIndex];$('propBadge').hidden=!(o&&o.getAttribute('data-created')==='Y')}
function auth(){try{if(window.BX24&&BX24.getAuth){var a=BX24.getAuth();if(a&&a.access_token)return a.access_token}}catch(e){}return S.authId}
function msg(ok,text){$('ok').hidden=!ok;$('err').hidden=ok;if(!ok)$('err').textContent=text}
if(window.BX24&&BX24.init){try{BX24.init(function(){if(BX24.fitWindow)BX24.fitWindow()})}catch(e){}}
$('uChange').onclick=function(){if(window.BX24&&BX24.selectUser){BX24.selectUser(function(u){if(u&&u.id)setApprover(u)})}};
$('uReset').onclick=function(){setApprover(S.defaultApprover)};
if($('prop'))$('prop').onchange=syncBadge;
$('cancel').onclick=function(){$('thr').value=initial.threshold;setApprover(initial.approver);if($('prop')&&initial.propertyId!==null)$('prop').value=String(initial.propertyId);syncBadge();$('ok').hidden=true;$('err').hidden=true};
$('form').onsubmit=function(ev){ev.preventDefault();
 var raw=String($('thr').value).replace(',','.');var thr=Number(raw);
 if(raw===''||!isFinite(thr)||thr<0||thr>100){msg(false,'Порог маржи — число от 0 до 100');return}
 var sel=$('prop');var btn=$('save');btn.disabled=true;
 var payload={member_id:S.memberId,auth_id:auth(),settings:{threshold_pct:thr,approver_id:approver.id,approver_name:approver.name,purchase_property_id:sel&&sel.value?Number(sel.value):null}};
 fetch(location.pathname.replace(/\\/$/,'')+'/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})
 .then(function(r){return r.json().catch(function(){return{}}).then(function(b){return{status:r.status,body:b}})})
 .then(function(r){btn.disabled=false;if(r.status===200){initial={threshold:thr,approver:approver,propertyId:payload.settings.purchase_property_id};msg(true)}else if(r.status===403){msg(false,'Сохранять настройки может только администратор портала')}else{msg(false,'Не удалось сохранить настройки ('+((r.body&&r.body.error)||r.status)+')')}})
 .catch(function(){btn.disabled=false;msg(false,'Нет связи с сервером приложения')});
};
})();`;
