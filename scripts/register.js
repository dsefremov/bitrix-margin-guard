// Повторная настройка уже установленного портала (поле UF_CRM_MARGIN_PCT, свойство товара «Закупочная цена»,
// робот margin_check, обработчик ONAPPUNINSTALL).
// Нужна, когда изменился APP_PUBLIC_URL (например, новый адрес cloudflared quick tunnel) —
// обновляет HANDLER робота. Работает в контексте приложения (токены OAuth из data/portals.json):
// через входящий вебхук bizproc.robot.add не работает.
// Запуск: npm run register [-- <member_id>]
import { loadDotEnv } from '../src/env.js';
import { loadConfig } from '../src/server.js';
import { createFileStore } from '../src/store.js';
import { createPortalClient } from '../src/bitrix.js';
import { configurePortal } from '../src/install.js';

loadDotEnv();
const config = loadConfig();
const store = createFileStore(config.dataFile);

const wanted = process.argv[2];
const portals = store.list();
let portal = wanted ? store.get(wanted) : portals.length === 1 ? portals[0] : null;
if (!wanted && portals.length > 1) {
  console.error(`Установлено несколько порталов, укажите member_id: ${portals.map((p) => p.member_id).join(', ')}`);
  process.exit(1);
}
if (!portal) {
  console.error('Портал не найден: сначала установите локальное приложение (см. README).');
  process.exit(1);
}

const api = createPortalClient({ store, memberId: portal.member_id, config });
const result = await configurePortal({ api, store, memberId: portal.member_id, config });
console.log(
  `Портал ${portal.domain}: поле — ${result.field}, свойство товара — ${result.property?.status}, робот — ${result.robot}, ONAPPUNINSTALL — ${result.uninstallEvent}`,
);
