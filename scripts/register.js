// Одноразовая настройка портала: создаёт поле маржи в сделке и регистрирует робота.
// Запуск: BITRIX_WEBHOOK_URL=https://<portal>/rest/<user>/<token>/ ROBOT_HANDLER_URL=https://<host>/robot/margin-check node scripts/register.js
import { createClient } from '../src/bitrix.js';

const webhook = process.env.BITRIX_WEBHOOK_URL;
const handler = process.env.ROBOT_HANDLER_URL;
if (!webhook || !handler) {
  console.error('Нужны BITRIX_WEBHOOK_URL и ROBOT_HANDLER_URL');
  process.exit(1);
}

const api = createClient({ baseUrl: webhook });

// 1. Поле «Маржа, %» в сделке (UF_CRM_MARGIN_PCT). Если уже есть — пропускаем.
try {
  await api.call('crm.deal.userfield.add', {
    fields: {
      FIELD_NAME: 'MARGIN_PCT',
      USER_TYPE_ID: 'double',
      ENTITY_ID: 'CRM_DEAL',
      EDIT_FORM_LABEL: { ru: 'Маржа, %', en: 'Margin, %' },
      LIST_COLUMN_LABEL: { ru: 'Маржа, %', en: 'Margin, %' },
    },
  });
  console.log('Поле UF_CRM_MARGIN_PCT создано');
} catch (err) {
  console.log(`Поле не создано (возможно, уже есть): ${err.message}`);
}

// 2. Робот «Проверка маржи сделки».
await api.call('bizproc.robot.add', {
  CODE: 'margin_check',
  HANDLER: handler,
  AUTH_USER_ID: 1,
  NAME: { ru: 'Проверка маржи сделки', en: 'Check deal margin' },
  PROPERTIES: {
    DEAL_ID: { Name: { ru: 'ID сделки' }, Type: 'string', Required: 'Y' },
  },
  RETURN_PROPERTIES: {
    MARGIN_PCT: { Name: { ru: 'Маржа, %' }, Type: 'double' },
    NEED_APPROVAL: { Name: { ru: 'Нужно согласование (Y/N)' }, Type: 'string' },
    REASON: { Name: { ru: 'Причина' }, Type: 'string' },
  },
});
console.log('Робот margin_check зарегистрирован');
