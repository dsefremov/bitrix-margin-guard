import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeMargin, decideApproval } from '../src/margin.js';
import { parseNested } from '../src/server.js';

test('маржа считается по всем позициям', () => {
  const rows = [
    { productId: '1', price: 1000, quantity: 2 }, // выручка 2000
    { productId: '2', price: 500, quantity: 1 }, // выручка 500
  ];
  const costs = new Map([
    ['1', 700], // себестоимость 1400
    ['2', 300], // себестоимость 300
  ]);
  const m = computeMargin(rows, costs);
  assert.equal(m.revenue, 2500);
  assert.equal(m.cost, 1700);
  assert.equal(m.marginPct, 32); // (2500-1700)/2500
  assert.deepEqual(m.missingCost, []);
});

test('товар без закупочной цены делает маржу неизвестной', () => {
  const rows = [{ productId: '5', price: 100, quantity: 1 }];
  const m = computeMargin(rows, new Map());
  assert.equal(m.marginPct, null);
  assert.equal(m.cost, null);
  assert.deepEqual(m.missingCost, ['5']);
});

test('пустая сделка не требует согласования', () => {
  const m = computeMargin([], new Map());
  const d = decideApproval({ ...m, thresholdPct: 20 });
  assert.equal(d.needApproval, false);
});

test('маржа ниже порога требует согласования', () => {
  const d = decideApproval({ revenue: 1000, marginPct: 15, missingCost: [], thresholdPct: 20 });
  assert.equal(d.needApproval, true);
  assert.match(d.reason, /15%/);
});

test('маржа равна порогу — согласование не нужно', () => {
  const d = decideApproval({ revenue: 1000, marginPct: 20, missingCost: [], thresholdPct: 20 });
  assert.equal(d.needApproval, false);
});

test('нет закупочной цены — согласование обязательно (fail-safe)', () => {
  const d = decideApproval({ revenue: 1000, marginPct: null, missingCost: ['7'], thresholdPct: 20 });
  assert.equal(d.needApproval, true);
  assert.match(d.reason, /7/);
});

test('parseNested разбирает вложенные ключи формы Битрикс24', () => {
  const params = new URLSearchParams(
    'auth%5Baccess_token%5D=abc&auth%5Bdomain%5D=portal.bitrix24.ru&properties%5BDEAL_ID%5D=42&event_token=ev1',
  );
  const parsed = parseNested(params);
  assert.equal(parsed.auth.access_token, 'abc');
  assert.equal(parsed.auth.domain, 'portal.bitrix24.ru');
  assert.equal(parsed.properties.DEAL_ID, '42');
  assert.equal(parsed.event_token, 'ev1');
});
