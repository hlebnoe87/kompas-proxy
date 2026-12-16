const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const source = fs.readFileSync(__dirname + '/index.js', 'utf8');

function extractFunction(name) {
  const markers = [`function ${name}(`, `async function ${name}(`];
  const start = markers.map(marker => source.indexOf(marker)).filter(index => index >= 0).sort((a, b) => a - b)[0];
  assert(start >= 0, `Функция ${name} не найдена`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Функция ${name} не завершена`);
}

const calls = { sent: [], deleted: [], edited: [], fetched: [] };
const context = {
  console: { log() {}, warn() {} },
  MAX_CHAT_ID: 'couriers-test',
  maxEnabled: () => true,
  maxOrderCards: {},
  maxAccepted: {},
  saveMaxOrderCards() {},
  saveMaxAccepted() {},
  maxApi: async (method, path, query, body) => {
    if (method === 'POST' && path === '/messages') {
      calls.sent.push(body.text);
      return { message: { body: { mid: 'message-new-' + calls.sent.length } } };
    }
    if (method === 'PUT' && path === '/messages') {
      calls.edited.push({ mid: query.message_id, ...body });
      return { success: true };
    }
    if (method === 'DELETE') {
      calls.deleted.push(query.message_id);
      return { success: true };
    }
    throw new Error('Неожиданный MAX API');
  },
  MS_API: 'https://example.test',
  msAuthHeaders: () => ({}),
  previousWatchOrderIds: new Set(),
  orderStageSeen: new Map(),
  msFetchLimited: async url => {
    calls.fetched.push(url);
    return { ok: false, status: 500, json: async () => ({}) };
  },
};
vm.createContext(context);
for (const name of [
  'orderAddress', 'orderDeliveryTime', 'orderClientComment', 'orderPayInfo',
  'orderPayLine', 'orderCardText', 'orderCardAttachments', 'maxSendNewOrder',
  'maxDeleteOrderCard', 'orderShipmentSum', 'formatOrderMoney',
  'maxUpdateShipmentSumOnCard', 'maxNotifyShipmentSum',
  'stageFromStateName', 'maxReconcileDisappearedOrders',
]) vm.runInContext(extractFunction(name), context);

(async () => {
  const order = {
    id: 'order-1', name: '1001', sum: 250000,
    shipmentAddress: 'ул. Ленина, 10',
    agent: { name: 'Тестовый клиент', phone: '+7 900 000-00-00' },
    description: [
      'Клиент: Тестовый клиент', 'Телефон: +7 900 000-00-00',
      'Адрес: ул. Ленина, 10', 'Время доставки: 18:30',
      'Оплата: Наличными курьеру', 'К оплате: 2500 ₽',
      'Комментарий клиента: Позвонить за 10 минут.', 'Код домофона 12.',
    ].join('\n'),
  };

  assert.strictEqual(context.orderDeliveryTime(order), '18:30');
  assert.strictEqual(context.orderClientComment(order), 'Позвонить за 10 минут.\nКод домофона 12.');
  assert.strictEqual(context.orderDeliveryTime({ description: '' }), 'Как можно скорее');

  await context.maxSendNewOrder(order);
  const cardText = calls.sent[0];
  assert(cardText.includes('🕒 Время доставки: 18:30'));
  assert(cardText.includes('💬 Комментарий: Позвонить за 10 минут.\nКод домофона 12.'));
  assert(!cardText.includes('оплачено'));

  context.maxAccepted['order-1'] = { msgId: context.maxOrderCards['order-1'].mid, by: 'Курьер' };
  await context.maxDeleteOrderCard(order);
  assert(calls.deleted.includes(context.maxAccepted['order-1']?.msgId || 'message-new-1'));
  assert(!context.maxOrderCards['order-1']);
  assert(!context.maxAccepted['order-1']);

  // Физическое удаление: 404 удаляет карточку, активный заказ вне выборки остаётся.
  context.maxOrderCards.deleted = { mid: 'mid-deleted', name: '1002' };
  context.maxOrderCards.active = { mid: 'mid-active', name: '1003' };
  context.previousWatchOrderIds = new Set(['deleted', 'active']);
  context.msFetchLimited = async url => {
    if (url.includes('/deleted')) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ id: 'active', state: { name: 'Новый' } }) };
  };
  await context.maxReconcileDisappearedOrders([]);
  assert(!context.maxOrderCards.deleted);
  assert(context.maxOrderCards.active);
  assert(context.previousWatchOrderIds.has('active'));
  assert(!context.previousWatchOrderIds.has('deleted'));

  // Отменённый заказ, который уже вышел из последних 100, тоже удаляется.
  context.maxOrderCards.cancelled = { mid: 'mid-cancelled', name: '1004' };
  context.previousWatchOrderIds = new Set(['cancelled']);
  context.msFetchLimited = async () => ({
    ok: true, status: 200,
    json: async () => ({ id: 'cancelled', name: '1004', state: { name: 'Отменён' } }),
  });
  await context.maxReconcileDisappearedOrders([]);
  assert(!context.maxOrderCards.cancelled);

  // Сетевая ошибка не должна удалять карточку и должна оставить заказ для повторной проверки.
  context.maxOrderCards.retry = { mid: 'mid-retry', name: '1005' };
  context.previousWatchOrderIds = new Set(['retry']);
  context.msFetchLimited = async () => { throw new Error('network'); };
  await context.maxReconcileDisappearedOrders([]);
  assert(context.maxOrderCards.retry);
  assert(context.previousWatchOrderIds.has('retry'));

  // После сборки суммируем все отгрузки и обновляем сумму прямо в исходной карточке.
  context.msFetchLimited = async url => {
    calls.fetched.push(url);
    if (url.includes('/order-sum?')) return {
      ok: true, status: 200,
      json: async () => ({
        id: 'order-sum', name: '1006', sum: 250000,
        demands: [{ sum: 200000 }, { meta: { href: 'https://example.test/entity/demand/2' } }],
      }),
    };
    if (url === 'https://example.test/entity/demand/2') return {
      ok: true, status: 200, json: async () => ({ sum: 37550 }),
    };
    throw new Error('Неожиданный запрос отгрузки: ' + url);
  };
  const sumOrder = {
    id: 'order-sum', name: '1006', sum: 250000,
    shipmentAddress: 'ул. Ленина, 10',
    agent: { name: 'Тестовый клиент', phone: '+7 900 000-00-00' },
    description: 'Время доставки: 18:30\nОплата: Наличными курьеру\nК оплате: 2500 ₽',
  };
  await context.maxSendNewOrder(sumOrder);
  context.maxAccepted['order-sum'] = { msgId: context.maxOrderCards['order-sum'].mid, by: 'Курьер' };
  assert.strictEqual(context.formatOrderMoney(250050), '2 500,50');
  assert.strictEqual(context.formatOrderMoney(250000), '2 500');
  assert.strictEqual(await context.maxNotifyShipmentSum(sumOrder), true);
  const edited = calls.edited[calls.edited.length - 1];
  assert(edited.text.includes('взять с клиента 2 375,50 ₽ · фактическая'));
  assert(edited.text.includes('✅ Заказ принят курьером Курьер'));
  assert.strictEqual(edited.attachments[0].payload.buttons[0][0].payload, 'delivered:order-sum');
  const shipmentText = calls.sent[calls.sent.length - 1];
  assert(shipmentText.includes('Заказ № 1006 собран'));
  assert(shipmentText.includes('Фактическая сумма отгрузки: 2 375,50 ₽'));
  assert(shipmentText.includes('Первоначальная сумма заказа: 2 500 ₽'));
  assert(calls.fetched.includes('https://example.test/entity/demand/2'));

  // Повторная сверка той же отгрузки не редактирует карточку и не дублирует уведомление.
  const editsBeforeRepeat = calls.edited.length;
  const sentBeforeRepeat = calls.sent.length;
  assert.strictEqual(await context.maxNotifyShipmentSum(sumOrder), false);
  assert.strictEqual(calls.edited.length, editsBeforeRepeat);
  assert.strictEqual(calls.sent.length, sentBeforeRepeat);

  context.msFetchLimited = async () => ({
    ok: true, status: 200,
    json: async () => ({ sum: 250000, demands: [{ sum: 250000 }] }),
  });
  const sentBeforeSameSum = calls.sent.length;
  assert.strictEqual(await context.maxNotifyShipmentSum({ id: 'same-sum', name: '1007' }), false);
  assert.strictEqual(calls.sent.length, sentBeforeSameSum);

  context.msFetchLimited = async () => ({
    ok: true, status: 200, json: async () => ({ sum: 250000, demands: [] }),
  });
  assert.strictEqual(await context.maxNotifyShipmentSum({ id: 'no-demand', name: '1008' }), false);
  assert.strictEqual(calls.sent.length, sentBeforeSameSum);
  assert(source.includes('if (assemblyDone && hasCourierCard) maxShipmentSumPending.add(o.id);'));

  console.log('OK: обновление суммы в карточке, сохранение кнопок, отмена и удаление проверены.');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
