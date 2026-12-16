const express = require('express');
const fetch   = require('node-fetch');
const fsBot   = require('fs');
const app     = express();

/* ── ЗАЩИЩЁННЫЙ КАНАЛ ДЛЯ ОБЛАЧНЫХ БОТОВ ──
   Telegram-токен чат-бота остаётся только на этом сервере. Отдельный ключ
   BOT_RELAY_KEY защищает relay и файлы состояния от публичного доступа.
   Маршруты не пересекаются со старым TG_BOT_TOKEN (вход в приложение). */
const BOT_STATE_DIR = process.env.BOT_STATE_DIR ||
  (fsBot.existsSync('/data') ? '/data/bot-state' : __dirname + '/.bot-state');
const BOT_STATE_FILES = new Set(['support_state.json', 'tg_support_state.json']);
const TG_RELAY_METHODS = new Set([
  'getMe', 'getUpdates', 'setMyCommands', 'sendMessage', 'editMessageText',
  'sendMediaGroup', 'answerCallbackQuery'
]);

app.use('/bot-relay', express.raw({ type: '*/*', limit: '20mb' }));

function botRelayAllowed(req, res) {
  const expected = process.env.BOT_RELAY_KEY;
  if (!expected) {
    res.status(503).json({ ok: false, error: 'relay_not_configured' });
    return false;
  }
  if (req.get('x-bot-relay-key') !== expected) {
    res.status(403).json({ ok: false, error: 'forbidden' });
    return false;
  }
  return true;
}

app.get('/bot-relay/health', (req, res) => {
  if (!botRelayAllowed(req, res)) return;
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, telegramConfigured: !!process.env.TG_SHOP_BOT_TOKEN });
});

app.post('/bot-relay/telegram/:method', async (req, res) => {
  if (!botRelayAllowed(req, res)) return;
  const method = req.params.method;
  const token = process.env.TG_SHOP_BOT_TOKEN;
  if (!token) return res.status(503).json({ ok: false, error: 'telegram_not_configured' });
  if (!TG_RELAY_METHODS.has(method)) {
    return res.status(403).json({ ok: false, error: 'method_not_allowed' });
  }
  try {
    const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': req.get('content-type') || 'application/json' },
      body: req.body && req.body.length ? req.body : '{}',
      signal: AbortSignal.timeout(method === 'getUpdates' ? 45000 : 50000)
    });
    const body = await response.text();
    res.status(response.status)
      .set('Cache-Control', 'no-store')
      .type(response.headers.get('content-type') || 'application/json')
      .send(body);
  } catch (e) {
    console.error('TG shop relay:', method, e.message);
    res.status(502).json({ ok: false, error: 'telegram_upstream_unavailable' });
  }
});

function botStatePath(name) {
  return BOT_STATE_DIR + '/' + name;
}

app.get('/bot-relay/state/:name', (req, res) => {
  if (!botRelayAllowed(req, res)) return;
  if (!BOT_STATE_FILES.has(req.params.name)) {
    return res.status(403).json({ ok: false, error: 'state_not_allowed' });
  }
  res.set('Cache-Control', 'no-store');
  const file = botStatePath(req.params.name);
  if (!fsBot.existsSync(file)) return res.status(404).json({ ok: false, error: 'not_found' });
  res.type('application/json').send(fsBot.readFileSync(file, 'utf8'));
});

app.put('/bot-relay/state/:name', (req, res) => {
  if (!botRelayAllowed(req, res)) return;
  if (!BOT_STATE_FILES.has(req.params.name)) {
    return res.status(403).json({ ok: false, error: 'state_not_allowed' });
  }
  try {
    const text = Buffer.isBuffer(req.body)
      ? req.body.toString('utf8')
      : (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
    const parsed = JSON.parse(text);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('object_required');
    fsBot.mkdirSync(BOT_STATE_DIR, { recursive: true });
    const file = botStatePath(req.params.name);
    const tmp = file + '.tmp';
    fsBot.writeFileSync(tmp, JSON.stringify(parsed), { mode: 0o600 });
    fsBot.renameSync(tmp, file);
    res.json({ ok: true });
  } catch (e) {
    console.error('Bot state PUT failed:', e.code || 'parse', e.message);
    res.status(400).json({ ok: false, error: 'invalid_state' });
  }
});

// Timeweb проксирует запросы: без этого все клиенты имеют IP reverse proxy,
// а ограничения попыток входа и запросов работают неправильно. Если число
// промежуточных proxy отличается, задайте TRUST_PROXY_HOPS в окружении.
const configuredProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS || '1', 10);
app.set('trust proxy', Number.isInteger(configuredProxyHops) && configuredProxyHops >= 0 ? configuredProxyHops : 1);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ── Безопасность: CORS только с разрешённых доменов ──
const ALLOWED_ORIGINS = ['https://kompas87.ru', 'https://www.kompas87.ru'];
// Локальная разработка: приложение, открытое через http://localhost:*/http://127.0.0.1:*
const isLocalDevOrigin = o => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin) || isLocalDevOrigin(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
  } else if (!origin && (req.path.startsWith('/payment/') || req.path.startsWith('/proxy/'))) {
    // Разрешаем без Origin только для внутренних запросов с сервера
    res.header('Access-Control-Allow-Origin', '*');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── АВАРИЙНЫЙ РЕЖИМ БЕЗОПАСНОСТИ ──
// Старые маршруты не проверяют владельца заказа и роль сотрудника. Пока они не
// заменены на авторизованные API, наружу оставляем только публичный каталог,
// остатки, изображения и прайс. НЕ отключать этот режим на боевом сервере:
// SECURITY_LOCKDOWN=0 предназначен исключительно для локального тестирования.
// Основной пакет работает в совместимом режиме: приём заказов НЕ останавливается.
// Аварийный lockdown сохранён отдельно вне деплойной папки. Здесь он будет
// заменён на поэтапное закрытие legacy после перевода клиентов на защищённые API.
const SECURITY_LOCKDOWN = false;
const PUBLIC_PROXY_PATHS = new Set([
  '/entity/assortment',
  '/entity/discount',
  '/report/stock/bystore',
]);
const PUBLIC_PRODUCT_IMAGES = /^\/entity\/product\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/images$/i;
function validPublicInteger(params, name, min, max) {
  const values = params.getAll(name);
  if (!values.length) return true;
  if (values.length !== 1 || !/^\d+$/.test(values[0])) return false;
  const value = Number(values[0]);
  return Number.isSafeInteger(value) && value >= min && value <= max;
}
function isPublicProxyRead(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!req.path.startsWith('/proxy/')) return false;
  const path = req.path.slice('/proxy'.length);
  const isImages = PUBLIC_PRODUCT_IMAGES.test(path);
  if (!PUBLIC_PROXY_PATHS.has(path) && !isImages) return false;

  // Не даём подставлять произвольные filter/search/expand и создавать бесконечное
  // число тяжёлых cache-miss запросов к МойСклад. Разрешены только параметры,
  // которые реально использует текущий публичный каталог.
  const rawUrl = String(req.originalUrl || req.url || req.path);
  const queryPos = rawUrl.indexOf('?');
  const params = new URLSearchParams(queryPos >= 0 ? rawUrl.slice(queryPos + 1) : '');
  const allowedKeys = isImages ? ['limit'] : (path === '/entity/assortment' ? ['limit', 'offset', 'expand'] : ['limit', 'offset']);
  for (const key of params.keys()) if (!allowedKeys.includes(key)) return false;
  if (!validPublicInteger(params, 'limit', 1, 1000)) return false;
  if (!validPublicInteger(params, 'offset', 0, 1000000)) return false;
  if (params.has('expand') && (params.getAll('expand').length !== 1 ||
      params.get('expand') !== 'productFolder,salePrices,salePrices.priceType')) return false;
  return true;
}
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    'Strict-Transport-Security': 'max-age=31536000',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  if (!SECURITY_LOCKDOWN) return next();
  const isPublic = req.path === '/' || req.path.startsWith('/price/') ||
    req.path.startsWith('/miniature/') || isPublicProxyRead(req);
  if (isPublic) return next();
  res.set('Cache-Control', 'no-store');
  return res.status(403).json({
    error: 'security_lockdown',
    message: 'Операция временно недоступна во время обновления защиты. Каталог и прайс продолжают работать.',
  });
});
if (SECURITY_LOCKDOWN) console.warn('SECURITY LOCKDOWN: включён — заказы, оплата, бонусы и рабочие API закрыты');

// Health-check объявлен ПОСЛЕ общего middleware, чтобы получать те же заголовки.
app.get('/', (req, res) => res.json({ ok: true, service: 'kompas-proxy' }));

// ── Rate limiting: защита от злоупотреблений ──
// Лимит 1000/мин: фотографии товаров грузятся сотнями запросов за сессию,
// прежние 200/мин резали их (HTTP 429) и ломали загрузку фото и каталога.
// /miniature/* (картинки, кэшируются браузером на сутки) вообще не считаем.
const rateLimitMap = new Map();
const RATE_WINDOW_MS = 60000;
const RATE_MAX_PER_IP = 1000;
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [ip, times] of rateLimitMap) {
    const active = times.filter(t => t >= cutoff);
    if (active.length) rateLimitMap.set(ip, active);
    else rateLimitMap.delete(ip);
  }
}, RATE_WINDOW_MS).unref(); // не даём Map бесконечно накапливать старые IP
app.use((req, res, next) => {
  if (req.path.startsWith('/miniature/')) return next();
  const ip  = req.ip || req.connection.remoteAddress;
  const now = Date.now();
  if (!rateLimitMap.has(ip)) rateLimitMap.set(ip, []);
  const requests = rateLimitMap.get(ip).filter(t => now - t < RATE_WINDOW_MS);
  requests.push(now);
  rateLimitMap.set(ip, requests);
  if (requests.length > RATE_MAX_PER_IP) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'Too many requests' });
  }
  next();
});

// ── Код-замок приложения УДАЛЁН (19.10.2026) ──
// Приложение открывается свободно, эндпоинты /app-lock/* больше не существуют.
// Диагностические эндпоинты защищены DIAG_KEY из переменных окружения.
// Ключ принимаем только в заголовке: query-параметр попадает в историю и логи URL.
function diagGate(req, res) {
  const key = process.env.DIAG_KEY;
  if (!key) {
    res.status(503).json({ error: 'diag_disabled' });
    return false;
  }
  const supplied = String(req.get('x-diag-key') || '');
  if (supplied !== String(key)) { res.status(403).json({ error: 'forbidden' }); return false; }
  return true;
}

// ── Серверная блокировка заказов между сборщиками ──
// Заказ одновременно собирает только один ТСД. Хранится в памяти: перезапуск сервиса
// сбрасывает блокировки, TTL 2 часа страхует от «зависших» (ТСД разрядился и т.п.).
const SBORKA_LOCK_TTL = 2 * 3600 * 1000;
const sborkaLocks = new Map(); // orderId → { name, t }
function cleanSborkaLocks() {
  const cutoff = Date.now() - SBORKA_LOCK_TTL;
  for (const [id, l] of sborkaLocks) if (!l || !l.t || l.t < cutoff) sborkaLocks.delete(id);
}
app.post('/sborka/lock', (req, res) => {
  cleanSborkaLocks();
  const orderId = String(req.body.orderId || '');
  const name = String(req.body.picker || '').slice(0, 60);
  if (!orderId || !name) return res.status(400).json({ error: 'orderId и picker обязательны' });
  const cur = sborkaLocks.get(orderId);
  if (cur && cur.name !== name) return res.json({ ok: false, by: cur.name, since: cur.t });
  sborkaLocks.set(orderId, { name, t: Date.now() });
  res.json({ ok: true });
});
app.post('/sborka/unlock', (req, res) => {
  const orderId = String(req.body.orderId || '');
  const name = String(req.body.picker || '');
  const cur = sborkaLocks.get(orderId);
  if (cur && cur.name === name) sborkaLocks.delete(orderId);
  res.json({ ok: true });
});
app.get('/sborka/locks', (req, res) => {
  cleanSborkaLocks();
  const out = {};
  for (const [id, l] of sborkaLocks) out[id] = { name: l.name, t: l.t };
  res.json(out);
});

// Заказы, видимые сборщику прямо сейчас — лёгкий опрос для нативной службы APK-обёртки ТСД.
// Кэш наполняется наблюдателем watchOrderStatuses (раз в 30 сек), лишней нагрузки на МС нет.
let pickerPendingCache = { at: 0, orders: [] };
app.get('/sborka/pending', (req, res) => {
  res.json(pickerPendingCache);
});

// ── ТВ-ТАБЛО ДАРКСТОРА ──
// Активные заказы для экрана в дарксторе (как табло в McDonald's):
// показываем всё, что ещё не доставлено/не отменено; выполненные пропадают сами.
// Кэш 10 сек — телевизор опрашивает часто, МойСклад при этом не нагружается.
const ST_ASSEMBLY = '6b95126d-02a8-11ed-0a80-073c00232c3a';
const ST_COURIER  = '6b951305-02a8-11ed-0a80-073c00232c3b';
function boardStage(o) {
  const stId = o.state && o.state.id;
  // Известные ID статусов: 1 — готовится (новый/принят/оплачен), 2 — сборка, 3 — у курьера
  if (stId === ST_NEW || stId === ST_ACCEPTED || stId === ST_AUTHORIZED || stId === ST_PAID) {
    // Неоплаченный онлайн-заказ в статусе «Новый» — ещё не заказ, на табло не выводим
    if (stId === ST_NEW && (o.description || '').indexOf('Картой онлайн') !== -1) return 0;
    return 1;
  }
  if (stId === ST_ASSEMBLY) return 2;
  if (stId === ST_COURIER)  return 3;
  // Запасной путь — по имени статуса (если в МС появятся новые статусы)
  const s = stageFromStateName(o.state && o.state.name);
  return (s >= 1 && s <= 3) ? s : 0; // 0/4/5/6/-1 — не показываем
}
let boardCache = { at: 0, payload: { at: null, orders: [] } };
app.get('/board/orders', async (req, res) => {
  try {
    if (Date.now() - boardCache.at < 10000) return res.json(boardCache.payload);
    const r = await msFetchLimited(MS_API + '/entity/customerorder?limit=100&order=created,desc&expand=state', { headers: msAuthHeaders() });
    if (!r.ok) { const t = await r.text(); console.warn('board MS', r.status, t.slice(0,150)); return res.status(502).json({ error: 'moysklad_' + r.status }); }
    const data = await r.json();
    const now = Date.now();
    const orders = [];
    for (const o of (data.rows || [])) {
      const stage = boardStage(o);
      if (!stage) continue;
      // moment в МойСклад — московское время без таймзоны; возраст считаем на сервере
      let ageMin = null;
      if (o.moment) {
        const t = Date.parse(String(o.moment).replace(' ', 'T') + '+03:00');
        if (!isNaN(t)) ageMin = Math.max(0, Math.round((now - t) / 60000));
      }
      orders.push({
        id: o.id, name: o.name || '', stage,
        moment: o.moment || '',
        ageMin,
        sum: o.sum != null ? Math.round(o.sum / 100) : null,
        positions: (o.positions && o.positions.meta && o.positions.meta.size) || 0
      });
    }
    orders.sort((a, b) => (a.moment || '').localeCompare(b.moment || '')); // старые первыми — очередь
    boardCache = { at: Date.now(), payload: { at: new Date().toISOString(), orders } };
    res.json(boardCache.payload);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── WEB PUSH УВЕДОМЛЕНИЯ ──
// Требует: пакет web-push в package.json + env VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY
// (сгенерировать: npx web-push generate-vapid-keys). Подписки живут в /data — переживают рестарты.
let webpush = null;
try { webpush = require('web-push'); } catch(e) { console.warn('Пакет web-push не установлен — пуш-уведомления отключены'); }
const fs = require('fs');
const PUSH_STORE = process.env.PUSH_STORE || (fs.existsSync('/data') ? '/data/push-subs.json' : './push-subs.json');
let pushSubs = {}; // clientId (контрагент МС) → [{ sub, t }]
try { pushSubs = JSON.parse(fs.readFileSync(PUSH_STORE, 'utf8')) || {}; } catch(e) {}
function savePushSubs() {
  try { fs.writeFileSync(PUSH_STORE, JSON.stringify(pushSubs)); } catch(e) { console.warn('push store:', e.message); }
}
function pushEnabled() {
  return !!(webpush && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}
if (pushEnabled()) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:info@kompas87.ru',
    process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY
  );
  console.log('Web Push: включён,', Object.keys(pushSubs).length, 'клиентов с подписками');
} else {
  console.log('Web Push: выключен (нужны пакет web-push и VAPID-ключи в env)');
}

app.get('/push/vapid-public-key', (req, res) => {
  res.json({ key: pushEnabled() ? process.env.VAPID_PUBLIC_KEY : null });
});

app.post('/push/subscribe', (req, res) => {
  try {
    const clientId = String(req.body.clientId || '').slice(0, 64);
    const sub = req.body.subscription;
    if (!clientId || !sub || typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://')) {
      return res.status(400).json({ error: 'clientId и subscription обязательны' });
    }
    const list = (pushSubs[clientId] || []).filter(s => s.sub.endpoint !== sub.endpoint);
    list.push({ sub, t: Date.now() });
    pushSubs[clientId] = list.slice(-5); // максимум 5 устройств на клиента
    savePushSubs();
    console.log('PUSH subscribe:', clientId, 'устройств:', pushSubs[clientId].length);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/push/unsubscribe', (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (endpoint) {
    let changed = false;
    for (const cid of Object.keys(pushSubs)) {
      const filtered = pushSubs[cid].filter(s => s.sub.endpoint !== endpoint);
      if (filtered.length !== pushSubs[cid].length) changed = true;
      if (filtered.length) pushSubs[cid] = filtered; else delete pushSubs[cid];
    }
    if (changed) savePushSubs();
  }
  res.json({ ok: true });
});

// Отправка пуша на все устройства клиента; умершие подписки (404/410) вычищаются
async function sendPushToClient(clientId, title, body) {
  if (!pushEnabled() || !clientId) return 0;
  const list = pushSubs[clientId] || [];
  let sent = 0, changed = false;
  for (const item of list.slice()) {
    try {
      await webpush.sendNotification(item.sub, JSON.stringify({ title, body, url: '/' }), { TTL: 3600 });
      sent++;
    } catch(e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        pushSubs[clientId] = (pushSubs[clientId] || []).filter(s => s.sub.endpoint !== item.sub.endpoint);
        if (!pushSubs[clientId].length) delete pushSubs[clientId];
        changed = true;
      } else console.warn('push send:', e.statusCode || e.message);
    }
  }
  if (changed) savePushSubs();
  return sent;
}
function agentIdFromOrder(o) {
  const href = (o.agent && o.agent.meta && o.agent.meta.href) || '';
  return href.split('/').pop().split('?')[0] || null;
}

// ── MAX-БОТ «Компас.Курьеры»: карточки заказов в закрытый канал курьеров ──
// Новый заказ → сообщение с кнопкой «Принять заказ». Первый нажавший курьер
// забирает заказ: кнопка пропадает у всех, в канал уходит «Заказ № … принят
// курьером ФИО», клиенту — «В пути» (общее ядро acceptOrderCore).
// Callback-кнопки принимаем long polling'ом (GET /updates) — публичный вебхук
// и открытый входящий порт не нужны, работает из любого контейнера.
// Токен задаётся только в защищённых переменных окружения. Ранее встроенное
// значение считается скомпрометированным и должно быть перевыпущено в MAX.
const MAX_BOT_TOKEN = process.env.MAX_BOT_TOKEN || '';
const MAX_CHAT_ID   = process.env.MAX_CHAT_ID   || '-79168565055513'; // канал «Компас.Курьеры»
const MAX_API       = 'https://botapi.max.ru';
function maxEnabled() { return !!MAX_BOT_TOKEN && !!MAX_CHAT_ID; }
async function maxApi(method, path, query, body) {
  const qs = new URLSearchParams(query || {}).toString();
  const r = await fetch(MAX_API + path + (qs ? '?' + qs : ''), {
    method,
    headers: Object.assign({ Authorization: MAX_BOT_TOKEN }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error('MAX ' + method + ' ' + path + ' → HTTP ' + r.status + ' ' + JSON.stringify(data).slice(0, 200));
    err.status = r.status;
    throw err;
  }
  return data;
}

// На Timeweb рабочая директория контейнера может быть доступна только для чтения.
// Если постоянный том /data не подключён, используем гарантированно доступный /tmp;
// для сохранения между перевыпусками контейнера можно задать MAX_STATE_DIR на том.
const MAX_STATE_DIR = process.env.MAX_STATE_DIR ||
  (fs.existsSync('/data') ? '/data' : require('path').join(require('os').tmpdir(), 'kompas-proxy-max'));
try { fs.mkdirSync(MAX_STATE_DIR, { recursive: true }); } catch(e) { console.warn('MAX state dir:', e.message); }

// Кто какой заказ принял — переживает перезапуск процесса в том же контейнере.
const MAX_ACCEPT_STORE = process.env.MAX_ACCEPT_STORE || (MAX_STATE_DIR + '/max-accepted.json');
let maxAccepted = {}; // msOrderId → { by, at, msgId }
try { maxAccepted = JSON.parse(fs.readFileSync(MAX_ACCEPT_STORE, 'utf8')) || {}; } catch(e) {}
function saveMaxAccepted() {
  try {
    const tmp = MAX_ACCEPT_STORE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(maxAccepted), { mode: 0o600 });
    fs.renameSync(tmp, MAX_ACCEPT_STORE);
  } catch(e) { console.warn('max accept store:', e.message); }
}

// ID карточек заказов сохраняем отдельно от принятых заказов: удалить карточку
// при отмене нужно даже тогда, когда курьер ещё не нажимал «Принять заказ».
const MAX_CARD_STORE = process.env.MAX_CARD_STORE || (MAX_STATE_DIR + '/max-order-cards.json');
let maxOrderCards = {}; // msOrderId → { mid, name, at }
try { maxOrderCards = JSON.parse(fs.readFileSync(MAX_CARD_STORE, 'utf8')) || {}; } catch(e) {}
function saveMaxOrderCards() {
  try {
    const tmp = MAX_CARD_STORE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(maxOrderCards), { mode: 0o600 });
    fs.renameSync(tmp, MAX_CARD_STORE);
  } catch(e) { console.warn('max card store:', e.message); }
}

// Адрес доставки: сначала поле shipmentAddress, запасной вариант — строка «Адрес:» из комментария
function orderAddress(o) {
  if (o.shipmentAddress) return o.shipmentAddress;
  const m = (o.description || '').match(/Адрес:\s*(.+)/);
  return m ? m[1].trim() : 'Адрес не указан';
}

// Способ оплаты и сумма к оплате: из комментария заказа, запасной вариант — сумма документа (копейки)
function orderPayInfo(o) {
  const desc = o.description || '';
  const pm = desc.match(/Оплата:\s*(.+)/);
  const sm = desc.match(/К оплате[^:]*:\s*([\d\s]+)\s*₽/);
  const method = pm ? pm[1].trim() : '';
  let total = sm ? sm[1].replace(/\s+/g, ' ').trim() : '';
  if (!total && o.sum != null) total = String(Math.round(o.sum / 100));
  return { method, total };
}

// Строка оплаты для карточки. После сборки сюда передаём фактическую сумму
// отгрузки — курьер видит актуальную сумму в исходной карточке заказа.
function orderPayLine(o, actualKop) {
  const pay = orderPayInfo(o);
  const hasActual = typeof actualKop === 'number';
  const total = hasActual ? formatOrderMoney(actualKop) : pay.total;
  const actualMark = hasActual ? ' · фактическая' : '';
  if (/налич/i.test(pay.method)) {
    return '💵 Оплата: наличными' + (total ? ' — взять с клиента ' + total + ' ₽' + actualMark : '');
  }
  if (pay.method) {
    return '💳 Оплата: ' + pay.method + (total ? ' (' + total + ' ₽' + actualMark + ')' : '');
  }
  if (total) return '💰 К оплате: ' + total + ' ₽' + actualMark;
  return '💳 Оплата: не указана';
}

// Точное время доставки, которое клиент указал в чат-боте.
function orderDeliveryTime(o) {
  const m = (o.description || '').match(/(?:^|\n)Время доставки:[ \t]*([^\r\n]+)/);
  return m ? m[1].trim() : 'Как можно скорее';
}

// Комментарий клиента может состоять из нескольких строк; служебные отметки не захватываем.
function orderClientComment(o) {
  const m = (o.description || '').match(/(?:^|\n)Комментарий клиента:[ \t]*([\s\S]*?)(?=\n(?:❌ Причина отмены|🛵 Курьер:)|$)/);
  return m ? m[1].trim() : '';
}

function orderCardText(o, actualKop) {
  const agent = o.agent || {};
  const comment = orderClientComment(o);
  return '🆕 Новый заказ № ' + (o.name || '—') + '\n\n' +
         '👤 ' + (agent.name || 'Клиент') + '\n' +
         '📞 ' + (agent.phone || '—') + '\n' +
         '📍 ' + orderAddress(o) + '\n' +
         '🕒 Время доставки: ' + orderDeliveryTime(o) + '\n' +
         (comment ? '💬 Комментарий: ' + comment + '\n' : '') +
         orderPayLine(o, actualKop);
}

function orderCardAttachments(orderId, accepted) {
  if (accepted && accepted.delivered) return [];
  if (accepted && accepted.by) {
    return [{ type: 'inline_keyboard', payload: { buttons: [[
      { type: 'callback', text: '📦 Заказ доставлен', payload: 'delivered:' + orderId }
    ]] } }];
  }
  return [{ type: 'inline_keyboard', payload: { buttons: [[
    { type: 'callback', text: '✅ Принять заказ', payload: 'accept:' + orderId }
  ]] } }];
}

// Карточка нового заказа в канал курьеров с кнопкой «Принять заказ»
async function maxSendNewOrder(o) {
  if (!maxEnabled()) return false;
  const text = orderCardText(o);
  const resp = await maxApi('POST', '/messages', { chat_id: MAX_CHAT_ID }, {
    text,
    attachments: orderCardAttachments(o.id)
  });
  const mid = resp && resp.message && resp.message.body && resp.message.body.mid;
  if (mid) {
    maxOrderCards[o.id] = { mid, name: o.name || '', at: Date.now(), text, actualSum: null };
    // Храним только последние 2000 карточек, чтобы файл не рос бесконечно.
    const ids = Object.keys(maxOrderCards);
    if (ids.length > 2000) {
      ids.sort((a, b) => (maxOrderCards[a].at || 0) - (maxOrderCards[b].at || 0));
      for (const id of ids.slice(0, ids.length - 2000)) delete maxOrderCards[id];
    }
    saveMaxOrderCards();
  }
  console.log('MAX: карточка заказа', o.name, 'отправлена, mid', mid);
  return true;
}

// Отменённый или удалённый в МойСклад заказ исчезает из канала курьеров вместе с кнопками.
async function maxDeleteOrderCard(o) {
  if (!maxEnabled()) return false;
  const card = maxOrderCards[o.id] || {};
  const accepted = maxAccepted[o.id] || {};
  const mid = card.mid || accepted.msgId;
  if (!mid) {
    console.log('MAX cancel: карточка заказа', o.name || o.id, 'была отправлена до сохранения ID');
    return false;
  }
  try {
    const resp = await maxApi('DELETE', '/messages', { message_id: mid });
    if (resp && resp.success === false && !/not[._]found/i.test(resp.code || resp.message || '')) {
      throw new Error('MAX delete: ' + JSON.stringify(resp).slice(0, 200));
    }
  } catch(e) {
    if (e.status !== 404) throw e; // 404 — сообщение уже удалено вручную
  }
  delete maxOrderCards[o.id];
  saveMaxOrderCards();
  delete maxAccepted[o.id];
  saveMaxAccepted();
  console.log('MAX: карточка заказа', o.name || o.id, 'удалена из канала курьеров');
  return true;
}

// Фактическая сумма всех отгрузок заказа. МойСклад хранит денежные суммы в копейках.
async function orderShipmentSum(o) {
  const r = await msFetchLimited(MS_API + '/entity/customerorder/' + o.id + '?expand=demands', { headers: msAuthHeaders() });
  if (!r.ok) throw new Error('MS demands HTTP ' + r.status);
  const full = await r.json();
  const demands = full.demands || [];
  if (!demands.length) return null;
  for (const d of demands) {
    if (typeof d.sum !== 'number' && d.meta && d.meta.href) {
      const dr = await msFetchLimited(d.meta.href, { headers: msAuthHeaders() });
      if (dr.ok) {
        const dd = await dr.json();
        if (typeof dd.sum === 'number') d.sum = dd.sum;
      }
    }
  }
  return {
    actual: demands.reduce((sum, d) => sum + (typeof d.sum === 'number' ? d.sum : 0), 0),
    original: typeof full.sum === 'number' ? full.sum : (o.sum || 0)
  };
}

function formatOrderMoney(kop) {
  const rub = Math.floor(kop / 100);
  const remainder = Math.abs(Math.round(kop)) % 100;
  return String(rub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + (remainder ? ',' + String(remainder).padStart(2, '0') : '');
}

// Обновляем сумму в исходной карточке, сохраняя принятие/доставку и её кнопки.
async function maxUpdateShipmentSumOnCard(o, shipment) {
  const card = maxOrderCards[o.id] || {};
  const accepted = maxAccepted[o.id] || {};
  const mid = card.mid || accepted.msgId;
  if (!mid || card.actualSum === shipment.actual) return false;
  let text = orderCardText(o, shipment.actual);
  if (accepted.by) text += '\n\n✅ Заказ принят курьером ' + accepted.by;
  if (accepted.delivered) text += '\n📦 Доставлен курьером ' + accepted.delivered.by;
  await maxApi('PUT', '/messages', { message_id: mid }, {
    text,
    attachments: orderCardAttachments(o.id, accepted)
  });
  maxOrderCards[o.id] = Object.assign({}, card, {
    mid, name: o.name || card.name || '', at: card.at || Date.now(),
    text, actualSum: shipment.actual
  });
  saveMaxOrderCards();
  console.log('MAX: сумма в карточке заказа', o.name || o.id, 'обновлена →', shipment.actual);
  return true;
}

// После сборки обновляем карточку; отдельное сообщение добавляем только при изменении суммы.
async function maxNotifyShipmentSum(o) {
  if (!maxEnabled()) return false;
  const shipment = await orderShipmentSum(o);
  if (!shipment) return false;
  const previousActual = (maxOrderCards[o.id] || {}).actualSum;
  const cardUpdated = await maxUpdateShipmentSumOnCard(o, shipment);
  if (shipment.actual === shipment.original || previousActual === shipment.actual) return cardUpdated;
  await maxApi('POST', '/messages', { chat_id: MAX_CHAT_ID }, {
    text: '📦 Заказ № ' + (o.name || '—') + ' собран\n' +
          '💰 Фактическая сумма отгрузки: ' + formatOrderMoney(shipment.actual) + ' ₽\n' +
          'Первоначальная сумма заказа: ' + formatOrderMoney(shipment.original) + ' ₽'
  });
  console.log('MAX: фактическая сумма заказа', o.name, shipment.original, '→', shipment.actual);
  return true;
}

// Разбор нажатий кнопок в канале: «Принять заказ» и «Заказ доставлен»
async function maxHandleCallback(cb, message) {
  const callbackId = cb && cb.callback_id;
  const payload    = String((cb && cb.payload) || '');
  const u   = (cb && cb.user) || {};
  const fio = [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || ('user_' + (u.user_id || '?'));
  const mid = message && message.body && message.body.mid;
  const isAccept    = payload.indexOf('accept:') === 0;
  const isDelivered = payload.indexOf('delivered:') === 0;
  if (!callbackId || (!isAccept && !isDelivered)) return;
  const msOrderId = payload.slice(payload.indexOf(':') + 1);
  const answer = notification =>
    maxApi('POST', '/answers', {}, { callback_id: callbackId, notification })
      .catch(e => console.warn('MAX answer:', e.message));

  // Тестовая кнопка из /max/test — в МойСклад не ходим
  if (msOrderId === 'TEST') {
    await answer('Тестовая кнопка работает ✅');
    if (mid) await maxApi('PUT', '/messages', { message_id: mid }, { text: '✅ Тест: кнопка нажата — ' + fio, attachments: [] })
      .catch(e => console.warn('MAX edit:', e.message));
    return;
  }

  // ── «📦 Заказ доставлен» ──
  if (isDelivered) {
    const rec = maxAccepted[msOrderId];
    if (!rec) { await answer('Сначала нужно принять заказ'); return; }
    if (rec.delivered) { await answer('Заказ уже отмечен доставленным (' + rec.delivered.by + ')'); return; }
    // Отметить доставку может только тот курьер, который принял заказ
    if (rec.uid && u.user_id && String(rec.uid) !== String(u.user_id)) {
      await answer('Заказ везёт курьер ' + rec.by);
      return;
    }
    rec.delivered = { by: fio, at: Date.now() }; // бронируем синхронно — повторный клик не пройдёт
    saveMaxAccepted();
    await answer('Заказ доставлен ✅');

    // Убираем кнопку, помечаем карточку
    if (mid) {
      const oldText = (message.body && message.body.text) || '';
      await maxApi('PUT', '/messages', { message_id: mid }, {
        text: oldText + '\n📦 Доставлен курьером ' + fio,
        attachments: []
      }).catch(e => console.warn('MAX edit:', e.message));
    }

    // Уведомление в канал + статус «Доставлен» в МойСклад
    // (клиенту «Заказ доставлен» пришлёт наблюдатель watchOrderStatuses по смене статуса)
    let orderName = '';
    try {
      const oRes = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, { headers: msAuthHeaders() });
      if (oRes.ok) { const o = await oRes.json(); orderName = o.name || ''; }
    } catch(e) {}
    await maxApi('POST', '/messages', { chat_id: MAX_CHAT_ID },
      { text: '📦 Заказ № ' + (orderName || msOrderId) + ' доставлен. Курьер: ' + fio })
      .catch(e => console.warn('MAX notify:', e.message));
    try {
      await msSetOrderState(msOrderId, ST_DELIVERED);
    } catch(e) { console.warn('MAX delivered state:', e.message); }
    console.log('MAX: заказ', orderName || msOrderId, 'доставлен курьером', fio);
    return;
  }

  // ── «✅ Принять заказ» ──
  // Заказ уже принят ранее — честно отвечаем нажавшему
  if (maxAccepted[msOrderId]) {
    await answer('Заказ уже принят курьером ' + maxAccepted[msOrderId].by);
    return;
  }
  // Постоплата: нельзя принять заказ до оплаты клиентом (проверяем ДО бронирования)
  try {
    const chk = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId + '?expand=state', { headers: msAuthHeaders() });
    if (chk.ok) {
      const co = await chk.json();
      const cst = co.state && co.state.id;
      if ((co.description || '').indexOf(POSTPAY_MARK) !== -1 && cst !== ST_PAID && cst !== ST_COURIER) {
        await answer('💳 Заказ ещё не оплачен клиентом — дождитесь оплаты');
        return;
      }
    }
  } catch(e) { console.warn('MAX accept precheck:', e.message); }
  // Бронируем заказ СРАЗУ (синхронно) — второй клик уже не пройдёт
  maxAccepted[msOrderId] = { by: fio, uid: u.user_id || null, at: Date.now(), msgId: mid || null };
  saveMaxAccepted();

  // Всплывающее подтверждение нажавшему курьеру
  await answer('Вы приняли заказ ✅');

  // Помечаем карточку и меняем кнопку на «Заказ доставлен»
  if (mid) {
    const oldText = (message.body && message.body.text) || '';
    await maxApi('PUT', '/messages', { message_id: mid }, {
      text: oldText + '\n\n✅ Заказ принят курьером ' + fio,
      attachments: [{ type: 'inline_keyboard', payload: { buttons: [[
        { type: 'callback', text: '📦 Заказ доставлен', payload: 'delivered:' + msOrderId }
      ]] } }]
    }).catch(e => console.warn('MAX edit:', e.message));
  }

  // Отдельное уведомление в канал
  let orderName = '';
  try {
    const oRes = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, { headers: msAuthHeaders() });
    if (oRes.ok) { const o = await oRes.json(); orderName = o.name || ''; }
  } catch(e) {}
  await maxApi('POST', '/messages', { chat_id: MAX_CHAT_ID },
    { text: '🛵 Заказ № ' + (orderName || msOrderId) + ' принят курьером ' + fio })
    .catch(e => console.warn('MAX notify:', e.message));

  // Фиксируем курьера в МойСклад и уведомляем клиента («В пути»)
  const r = await acceptOrderCore(msOrderId, fio, '');
  if (!r.ok) console.warn('MAX accept core:', r.error);
  console.log('MAX: заказ', orderName || msOrderId, 'принят курьером', fio);
}

// Long polling callback-кнопок: публичный вебхук не нужен
let maxMarker = null;
const maxPollState = { running: false, lastError: null, lastUpdateAt: null, startedAt: null };
async function maxPollLoop() {
  if (!maxEnabled() || maxPollState.running) return;
  maxPollState.running = true;
  maxPollState.startedAt = new Date().toISOString();
  console.log('MAX: polling запущен, чат', MAX_CHAT_ID);
  while (maxEnabled()) {
    try {
      const q = { types: 'message_callback', timeout: 30, limit: 100 };
      if (maxMarker != null) q.marker = maxMarker;
      const data = await maxApi('GET', '/updates', q);
      const updates = data.updates || [];
      if (data.marker != null) maxMarker = data.marker;
      for (const upd of updates) {
        if (upd.update_type !== 'message_callback') continue;
        maxPollState.lastUpdateAt = new Date().toISOString();
        try { await maxHandleCallback(upd.callback || {}, upd.message || {}); }
        catch(e) { console.warn('MAX callback:', e.message); }
      }
    } catch(e) {
      maxPollState.lastError = e.message;
      console.warn('MAX polling:', e.message);
      await new Promise(r => setTimeout(r, 5000)); // backoff при сбое сети/API
    }
  }
  maxPollState.running = false;
}

// Диагностика MAX-интеграции (ключ DIAG_KEY)
app.get('/max/diag', async (req, res) => {
  if (!diagGate(req, res)) return;
  const out = { enabled: maxEnabled(), chatId: MAX_CHAT_ID, polling: maxPollState, acceptedCount: Object.keys(maxAccepted).length };
  try {
    const me = await maxApi('GET', '/me');
    out.bot = { name: me.name, username: me.username, user_id: me.user_id };
  } catch(e) { out.botError = e.message; }
  res.json(out);
});

// Тестовая карточка с кнопкой — проверка канала без реального заказа
app.post('/max/test', async (req, res) => {
  if (!diagGate(req, res)) return;
  try {
    await maxApi('POST', '/messages', { chat_id: MAX_CHAT_ID }, {
      text: '🆕 Тестовый заказ № TEST\n\n👤 Тестов Тест Тестович\n📞 +7 000 000-00-00\n📍 Билибино, ул. Тестовая, 1\n💵 Оплата: наличными — взять с клиента 1 250 ₽',
      attachments: [{ type: 'inline_keyboard', payload: { buttons: [[
        { type: 'callback', text: '✅ Принять заказ', payload: 'accept:TEST' }
      ]] } }]
    });
    res.json({ ok: true });
  } catch(e) { res.status(502).json({ error: e.message }); }
});

// Credentials только из переменных окружения — не из кода.
// Если пароль содержит символы, которые панель не принимает (например «!»),
// задайте ALFA_PASS_B64 = пароль в base64 — он имеет приоритет над ALFA_PASS.
function alfaCredentials() {
  const user = process.env.ALFA_USER;
  const pass = process.env.ALFA_PASS_B64
    ? Buffer.from(process.env.ALFA_PASS_B64, 'base64').toString('utf8').trim()
    : process.env.ALFA_PASS;
  if (!user || !pass) throw new Error('Alfa-Bank credentials not configured');
  return { userName: user, password: pass };
}

// ── Сертификаты УЦ Минцифры («Russian Trusted CA») ──
// payment.alfabank.ru работает на сертификате российского УЦ, которого нет в
// стандартном хранилище Node.js — без него все запросы к Альфе падают с ошибкой
// «self-signed certificate in certificate chain». Добавляем корневой и промежуточный
// сертификаты Минцифры к стандартным доверенным для всех исходящих HTTPS-запросов.
// Источник: https://www.gosuslugi.ru/crt (проверены по официальным отпечаткам).
const https = require('https');
const tls   = require('tls');
const RUSSIAN_TRUSTED_CA = `-----BEGIN CERTIFICATE-----
MIIFwjCCA6qgAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwcDELMAkGA1UEBhMCUlUx
PzA9BgNVBAoMNlRoZSBNaW5pc3RyeSBvZiBEaWdpdGFsIERldmVsb3BtZW50IGFu
ZCBDb21tdW5pY2F0aW9uczEgMB4GA1UEAwwXUnVzc2lhbiBUcnVzdGVkIFJvb3Qg
Q0EwHhcNMjIwMzAxMjEwNDE1WhcNMzIwMjI3MjEwNDE1WjBwMQswCQYDVQQGEwJS
VTE/MD0GA1UECgw2VGhlIE1pbmlzdHJ5IG9mIERpZ2l0YWwgRGV2ZWxvcG1lbnQg
YW5kIENvbW11bmljYXRpb25zMSAwHgYDVQQDDBdSdXNzaWFuIFRydXN0ZWQgUm9v
dCBDQTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAMfFOZ8pUAL3+r2n
qqE0Zp52selXsKGFYoG0GM5bwz1bSFtCt+AZQMhkWQheI3poZAToYJu69pHLKS6Q
XBiwBC1cvzYmUYKMYZC7jE5YhEU2bSL0mX7NaMxMDmH2/NwuOVRj8OImVa5s1F4U
zn4Kv3PFlDBjjSjXKVY9kmjUBsXQrIHeaqmUIsPIlNWUnimXS0I0abExqkbdrXbX
YwCOXhOO2pDUx3ckmJlCMUGacUTnylyQW2VsJIyIGA8V0xzdaeUXg0VZ6ZmNUr5Y
Ber/EAOLPb8NYpsAhJe2mXjMB/J9HNsoFMBFJ0lLOT/+dQvjbdRZoOT8eqJpWnVD
U+QL/qEZnz57N88OWM3rabJkRNdU/Z7x5SFIM9FrqtN8xewsiBWBI0K6XFuOBOTD
4V08o4TzJ8+Ccq5XlCUW2L48pZNCYuBDfBh7FxkB7qDgGDiaftEkZZfApRg2E+M9
G8wkNKTPLDc4wH0FDTijhgxR3Y4PiS1HL2Zhw7bD3CbslmEGgfnnZojNkJtcLeBH
BLa52/dSwNU4WWLubaYSiAmA9IUMX1/RpfpxOxd4Ykmhz97oFbUaDJFipIggx5sX
ePAlkTdWnv+RWBxlJwMQ25oEHmRguNYf4Zr/Rxr9cS93Y+mdXIZaBEE0KS2iLRqa
OiWBki9IMQU4phqPOBAaG7A+eP8PAgMBAAGjZjBkMB0GA1UdDgQWBBTh0YHlzlpf
BKrS6badZrHF+qwshzAfBgNVHSMEGDAWgBTh0YHlzlpfBKrS6badZrHF+qwshzAS
BgNVHRMBAf8ECDAGAQH/AgEEMA4GA1UdDwEB/wQEAwIBhjANBgkqhkiG9w0BAQsF
AAOCAgEAALIY1wkilt/urfEVM5vKzr6utOeDWCUczmWX/RX4ljpRdgF+5fAIS4vH
tmXkqpSCOVeWUrJV9QvZn6L227ZwuE15cWi8DCDal3Ue90WgAJJZMfTshN4OI8cq
W9E4EG9wglbEtMnObHlms8F3CHmrw3k6KmUkWGoa+/ENmcVl68u/cMRl1JbW2bM+
/3A+SAg2c6iPDlehczKx2oa95QW0SkPPWGuNA/CE8CpyANIhu9XFrj3RQ3EqeRcS
AQQod1RNuHpfETLU/A2gMmvn/w/sx7TB3W5BPs6rprOA37tutPq9u6FTZOcG1Oqj
C/B7yTqgI7rbyvox7DEXoX7rIiEqyNNUguTk/u3SZ4VXE2kmxdmSh3TQvybfbnXV
4JbCZVaqiZraqc7oZMnRoWrXRG3ztbnbes/9qhRGI7PqXqeKJBztxRTEVj8ONs1d
WN5szTwaPIvhkhO3CO5ErU2rVdUr89wKpNXbBODFKRtgxUT70YpmJ46VVaqdAhOZ
D9EUUn4YaeLaS8AjSF/h7UkjOibNc4qVDiPP+rkehFWM66PVnP1Msh93tc+taIfC
EYVMxjh8zNbFuoc7fzvvrFILLe7ifvEIUqSVIC/AzplM/Jxw7buXFeGP1qVCBEHq
391d/9RAfaZ12zkwFsl+IKwE/OZxW8AHa9i1p4GO0YSNuczzEm4=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIHQjCCBSqgAwIBAgICEAIwDQYJKoZIhvcNAQELBQAwcDELMAkGA1UEBhMCUlUx
PzA9BgNVBAoMNlRoZSBNaW5pc3RyeSBvZiBEaWdpdGFsIERldmVsb3BtZW50IGFu
ZCBDb21tdW5pY2F0aW9uczEgMB4GA1UEAwwXUnVzc2lhbiBUcnVzdGVkIFJvb3Qg
Q0EwHhcNMjIwMzAyMTEyNTE5WhcNMjcwMzA2MTEyNTE5WjBvMQswCQYDVQQGEwJS
VTE/MD0GA1UECgw2VGhlIE1pbmlzdHJ5IG9mIERpZ2l0YWwgRGV2ZWxvcG1lbnQg
YW5kIENvbW11bmljYXRpb25zMR8wHQYDVQQDDBZSdXNzaWFuIFRydXN0ZWQgU3Vi
IENBMIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEA9YPqBKOk19NFymrE
wehzrhBEgT2atLezpduB24mQ7CiOa/HVpFCDRZzdxqlh8drku408/tTmWzlNH/br
HuQhZ/miWKOf35lpKzjyBd6TPM23uAfJvEOQ2/dnKGGJbsUo1/udKSvxQwVHpVv3
S80OlluKfhWPDEXQpgyFqIzPoxIQTLZ0deirZwMVHarZ5u8HqHetRuAtmO2ZDGQn
vVOJYAjls+Hiueq7Lj7Oce7CQsTwVZeP+XQx28PAaEZ3y6sQEt6rL06ddpSdoTMp
BnCqTbxW+eWMyjkIn6t9GBtUV45yB1EkHNnj2Ex4GwCiN9T84QQjKSr+8f0psGrZ
vPbCbQAwNFJjisLixnjlGPLKa5vOmNwIh/LAyUW5DjpkCx004LPDuqPpFsKXNKpa
L2Dm6uc0x4Jo5m+gUTVORB6hOSzWnWDj2GWfomLzzyjG81DRGFBpco/O93zecsIN
3SL2Ysjpq1zdoS01CMYxie//9zWvYwzI25/OZigtnpCIrcd2j1Y6dMUFQAzAtHE+
qsXflSL8HIS+IJEFIQobLlYhHkoE3avgNx5jlu+OLYe0dF0Ykx1PGNjbwqvTX37R
Cn32NMjlotW2QcGEZhDKj+3urZizp5xdTPZitA+aEjZM/Ni71VOdiOP0igbw6asZ
2fxdozZ1TnSSYNYvNATwthNmZysCAwEAAaOCAeUwggHhMBIGA1UdEwEB/wQIMAYB
Af8CAQAwDgYDVR0PAQH/BAQDAgGGMB0GA1UdDgQWBBTR4XENCy2BTm6KSo9MI7NM
XqtpCzAfBgNVHSMEGDAWgBTh0YHlzlpfBKrS6badZrHF+qwshzCBxwYIKwYBBQUH
AQEEgbowgbcwOwYIKwYBBQUHMAKGL2h0dHA6Ly9yb3N0ZWxlY29tLnJ1L2NkcC9y
b290Y2Ffc3NsX3JzYTIwMjIuY3J0MDsGCCsGAQUFBzAChi9odHRwOi8vY29tcGFu
eS5ydC5ydS9jZHAvcm9vdGNhX3NzbF9yc2EyMDIyLmNydDA7BggrBgEFBQcwAoYv
aHR0cDovL3JlZXN0ci1wa2kucnUvY2RwL3Jvb3RjYV9zc2xfcnNhMjAyMi5jcnQw
gbAGA1UdHwSBqDCBpTA1oDOgMYYvaHR0cDovL3Jvc3RlbGVjb20ucnUvY2RwL3Jv
b3RjYV9zc2xfcnNhMjAyMi5jcmwwNaAzoDGGL2h0dHA6Ly9jb21wYW55LnJ0LnJ1
L2NkcC9yb290Y2Ffc3NsX3JzYTIwMjIuY3JsMDWgM6Axhi9odHRwOi8vcmVlc3Ry
LXBraS5ydS9jZHAvcm9vdGNhX3NzbF9yc2EyMDIyLmNybDANBgkqhkiG9w0BAQsF
AAOCAgEARBVzZls79AdiSCpar15dA5Hr/rrT4WbrOfzlpI+xrLeRPrUG6eUWIW4v
Sui1yx3iqGLCjPcKb+HOTwoRMbI6ytP/ndp3TlYua2advYBEhSvjs+4vDZNwXr/D
anbwIWdurZmViQRBDFebpkvnIvru/RpWud/5r624Wp8voZMRtj/cm6aI9LtvBfT9
cfzhOaexI/99c14dyiuk1+6QhdwKaCRTc1mdfNQmnfWNRbfWhWBlK3h4GGE9JK33
Gk8ZS8DMrkdAh0xby4xAQ/mSWAfWrBmfzlOqGyoB1U47WTOeqNbWkkoAP2ys94+s
Jg4NTkiDVtXRF6nr6fYi0bSOvOFg0IQrMXO2Y8gyg9ARdPJwKtvWX8VPADCYMiWH
h4n8bZokIrImVKLDQKHY4jCsND2HHdJfnrdL2YJw1qFskNO4cSNmZydw0Wkgjv9k
F+KxqrDKlB8MZu2Hclph6v/CZ0fQ9YuE8/lsHZ0Qc2HyiSMnvjgK5fDc3TD4fa8F
E8gMNurM+kV8PT8LNIM+4Zs+LKEV8nqRWBaxkIVJGekkVKO8xDBOG/aN62AZKHOe
GcyIdu7yNMMRihGVZCYr8rYiJoKiOzDqOkPkLOPdhtVlgnhowzHDxMHND/E2WA5p
ZHuNM/m0TXt2wTTPL7JH2YC0gPz/BvvSzjksgzU5rLbRyUKQkgU=
-----END CERTIFICATE-----`;
https.globalAgent.options.ca = [...tls.rootCertificates, RUSSIAN_TRUSTED_CA];

// Среда Альфа-Банка: без ALFA_API_BASE — тестовая (rbsuat), боевая задаётся в env Amvera:
// ALFA_API_BASE=https://payment.alfabank.ru/payment/rest (+ боевые ALFA_USER/ALFA_PASS)
const ALFA_API = (process.env.ALFA_API_BASE || 'https://alfa.rbsuat.com/payment/rest').replace(/\/+$/, '');
console.log('Alfa API среда:', ALFA_API.includes('rbsuat') ? 'ТЕСТОВАЯ (' + ALFA_API + ')' : 'БОЕВАЯ (' + ALFA_API + ')');

// ── МойСклад API ──
const ALLOWED_MS_PATHS = [
  '/entity/assortment',
  '/entity/customerorder',
  '/entity/counterparty',
  '/entity/store',
  '/entity/retailstore',
  '/entity/product',
  '/entity/demand',
  '/entity/employee',
  '/entity/organization',
  '/entity/currency',
  '/entity/discount',
  '/report/stock',
  '/context/employee',
];

// Валидация суммы платежа (не менее 100 копеек = 1 рубль)
const MIN_PAYMENT = 100;
const MAX_PAYMENT = 99999900; // 999 999 ₽

// ── Кэш тяжёлых GET-ответов МойСклад ──
// /entity/assortment (~6 МБ) и /report/stock/bystore (~3.5 МБ) отдаются медленно,
// а канал Amvera ограничен (~16 КБ/с под нагрузкой) — 6 МБ ехали бы 6 минут.
// Поэтому: 1) выкидываем из ответа всё, что клиент не использует (в 3-4 раза меньше);
//          2) жмём gzip (ещё в ~8-10 раз меньше);
//          3) кэшируем на 60 сек — МойСклад дёргается один раз в минуту максимум.
// Одновременные «холодные» запросы объединяются в один (in-flight дедупликация).
const zlib = require('zlib');
const MS_CACHE_TTL = 60 * 1000;
const MS_CACHEABLE = ['/entity/assortment', '/report/stock', '/entity/discount'];
const msCache = new Map(); // key → { t, status, body, gz } | { t, pending: Promise }

// ── Справочник единиц измерения МойСклад ──
// /entity/assortment НЕ раскрывает uom (приходит только meta без name),
// поэтому без этого справочника все товары выглядят штучными и весовой
// шаг/счётчик веса ломаются. Справочник маленький — кэшируем на час.
let uomDict = null, uomDictT = 0;
async function ensureUomDict() {
  if (uomDict && Date.now() - uomDictT < 60 * 60 * 1000) return;
  try {
    const r = await msFetchLimited(MS_API + '/entity/uom?limit=100', { headers: msAuthHeaders() });
    const d = await r.json();
    const map = {};
    (d.rows || []).forEach(u => {
      const href = u.meta && u.meta.href;
      if (href) map[href] = u.name;
    });
    if (Object.keys(map).length) { uomDict = map; uomDictT = Date.now(); }
  } catch(e) { console.warn('uom dict unavailable:', e.message); }
}
function uomName(uom) {
  if (!uom) return undefined;
  if (uom.name) return uom.name;
  const href = uom.meta && uom.meta.href;
  return (uomDict && href && uomDict[href]) || undefined;
}

// Клиенту из строки ассортимента нужны только эти поля
function slimAssortRow(p) {
  const o = {
    name: p.name, archived: p.archived, pathName: p.pathName,
    volume: p.volume, weight: p.weight, meta: p.meta
  };
  if (p.productFolder) o.productFolder = { name: p.productFolder.name };
  const un = uomName(p.uom);
  if (un)                o.uom = { name: un };
  if (p.images) {
    o.images = { meta: p.images.meta };
    // При expand=images отдаём клиенту только ссылку на первую миниатюру —
    // это избавляет приложение от сотен отдельных запросов /images на каждый товар
    const firstImg = (p.images.rows || [])[0];
    if (firstImg) {
      o.images.rows = [{
        miniature: firstImg.miniature ? { downloadHref: firstImg.miniature.downloadHref } : undefined,
        tiny: firstImg.tiny ? { href: firstImg.tiny.href } : undefined
      }];
    }
  }
  if (p.attributes)    o.attributes = p.attributes.map(a => ({ name: a.name, value: a.value }));
  if (p.salePrices)    o.salePrices = p.salePrices.map(sp => ({
    value: sp.value,
    priceType: sp.priceType ? { name: sp.priceType.name, meta: sp.priceType.meta } : undefined
  }));
  if (p.discounts)     o.discounts = p.discounts;
  return o;
}
function slimStockRow(r) {
  return {
    name: r.name, meta: r.meta,
    stockByStore: (r.stockByStore || []).map(s => ({ meta: s.meta, stock: s.stock, reserve: s.reserve }))
  };
}
// Оставляем в ответе только нужное клиенту (6 МБ → ~1.5 МБ до сжатия)
function slimMsJson(path, text) {
  try {
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.rows)) return text;
    let rows = data.rows;
    if (path.startsWith('/entity/assortment')) rows = rows.map(slimAssortRow);
    else if (path.startsWith('/report/stock')) rows = rows.map(slimStockRow);
    else return text;
    return JSON.stringify({ meta: { size: (data.meta && data.meta.size) || rows.length }, rows });
  } catch(e) { return text; } // не JSON — отдаём как есть
}
function clientAcceptsGzip(req) {
  return String(req.headers['accept-encoding'] || '').includes('gzip');
}
function sendMsPayload(req, res, status, body, gz) {
  if (gz && clientAcceptsGzip(req)) {
    return res.status(status)
      .header('Content-Type', 'application/json')
      .header('Content-Encoding', 'gzip')
      .send(gz);
  }
  return res.status(status).header('Content-Type', 'application/json').send(body);
}

function msCacheableKey(req, path, query) {
  if (req.method !== 'GET') return null;
  if (!MS_CACHEABLE.some(p => path.startsWith(p))) return null;
  return path + query;
}

app.all('/proxy/*', async (req, res) => {
  const path  = req.path.replace('/proxy', '');
  const query = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';

  // Проверяем что путь разрешён
  const allowed = ALLOWED_MS_PATHS.some(p => path.startsWith(p));
  if (!allowed) {
    console.warn('BLOCKED path:', path, 'from:', req.ip);
    return res.status(403).json({ error: 'Forbidden' });
  }

  const cacheKey = msCacheableKey(req, path, query);
  if (cacheKey) {
    const hit = msCache.get(cacheKey);
    if (hit && Date.now() - hit.t < MS_CACHE_TTL && hit.body !== undefined) {
      return sendMsPayload(req, res, hit.status, hit.body, hit.gz);
    }
    if (hit && hit.pending) {
      // Уже есть запрос к МойСкладу в полёте — ждём его результат
      const done = await hit.pending;
      if (done) {
        const cached = msCache.get(cacheKey);
        if (cached && cached.body !== undefined) return sendMsPayload(req, res, cached.status, cached.body, cached.gz);
        return sendMsPayload(req, res, done.status, done.body, null);
      }
      // pending завершился ошибкой — падаем в основной путь и пробуем сами
    }
  }

  const msUrl = 'https://api.moysklad.ru/api/remap/1.2' + path + query;
  try {
    const headers = { 'Authorization': 'Bearer ' + process.env.MS_TOKEN };
    if (req.method === 'POST' || req.method === 'PUT') headers['Content-Type'] = 'application/json';
    const options = { method: req.method, headers };
    if ((req.method === 'POST' || req.method === 'PUT') && req.body) options.body = JSON.stringify(req.body);
    // Query может содержать телефон, email или адрес в filter/search — в логи
    // пишем только метод и путь, без персональных данных и параметров.
    console.log('MS proxy:', req.method, path);

    const doFetch = async () => {
      const response = await msFetchLimited(msUrl, options);
      const text = await response.text();
      return { status: response.status, body: text };
    };

    if (cacheKey) {
      const pending = doFetch().then(async r => {
        if (r.status === 200) {
          if (path.startsWith('/entity/assortment')) await ensureUomDict();
          const slim = slimMsJson(path, r.body);
          let gz = null;
          try { gz = zlib.gzipSync(slim, { level: 6 }); } catch(e) {}
          msCache.set(cacheKey, { t: Date.now(), status: r.status, body: slim, gz });
        } else {
          msCache.delete(cacheKey);
        }
        return r;
      }).catch(e => { msCache.delete(cacheKey); throw e; });
      msCache.set(cacheKey, { t: Date.now(), pending });
      const result = await pending;
      const cached = msCache.get(cacheKey);
      if (cached && cached.body !== undefined) return sendMsPayload(req, res, cached.status, cached.body, cached.gz);
      return sendMsPayload(req, res, result.status, result.body, null);
    }
    const result = await doFetch();
    res.status(result.status).header('Content-Type', 'application/json').send(result.body);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── БОНУСНАЯ ПРОГРАММА «ОСНОВНАЯ бонусная программа КоДо» ──
// Баланс хранится в МоёмСкладе (bonusPoints контрагента),
// операции начисления/списания — документы /entity/bonustransaction.
let _bonusProgramMeta = null;
async function getBonusProgramMeta() {
  if (_bonusProgramMeta) return _bonusProgramMeta;
  const r = await msFetchLimited(MS_API + '/entity/bonusprogram?limit=50', { headers: msAuthHeaders() });
  if (!r.ok) throw new Error('bonusprogram: HTTP ' + r.status);
  const d = await r.json();
  const rows = d.rows || [];
  // Ищем по названию «КоДо»; если не нашли — берём первую активную программу
  const prog = rows.find(p => /КоДо/i.test(p.name || '')) || rows.find(p => p.active) || rows[0];
  if (!prog) throw new Error('Бонусная программа не найдена в МоёмСкладе');
  _bonusProgramMeta = prog.meta;
  console.log('Бонусная программа:', prog.name, '(' + prog.id + ')');
  return _bonusProgramMeta;
}
function msDateTimeNow() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// Баланс бонусов покупателя: GET /bonus/balance?agentId=<uuid контрагента>
app.get('/bonus/balance', async (req, res) => {
  const agentId = String(req.query.agentId || '').trim();
  if (!agentId) return res.status(400).json({ error: 'agentId required' });
  try {
    const r = await msFetchLimited(MS_API + '/entity/counterparty/' + agentId, { headers: msAuthHeaders() });
    if (!r.ok) return res.status(r.status).json({ error: 'counterparty HTTP ' + r.status });
    const cp = await r.json();
    res.json({ balance: Math.round(cp.bonusPoints || 0) });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Бонусная операция: POST /bonus/transaction { agentId, value, type: 'earn'|'spend', orderId? }
app.post('/bonus/transaction', async (req, res) => {
  try {
    const { agentId, value, type, orderId } = req.body || {};
    const v = Math.round(Number(value));
    if (!agentId || !v || v <= 0) return res.status(400).json({ error: 'agentId и value > 0 обязательны' });
    if (type !== 'earn' && type !== 'spend') return res.status(400).json({ error: 'type: earn | spend' });

    const progMeta = await getBonusProgramMeta();
    const body = {
      agent:        { meta: { href: MS_API + '/entity/counterparty/' + agentId, type: 'counterparty', mediaType: 'application/json' } },
      bonusProgram: { meta: progMeta },
      bonusValue:   v,
      transactionType: type === 'spend' ? 'SPENDING' : 'EARNING'
    };
    // executionDate допустима только у начисления (EARNING) — у списания МойСклад её отклоняет (412)
    if (type !== 'spend') body.executionDate = msDateTimeNow();
    // ВАЖНО: parentDocument у bonustransaction принимает только retaildemand/
    // retailsalesreturn (розничные продажи). Наш заказ — customerorder: привязка
    // к нему даёт HTTP 400 и операция молча не проходит. Поэтому orderId от клиента
    // принимаем (совместимость), но в МойСклад НЕ передаём.
    const r = await msFetchLimited(MS_API + '/entity/bonustransaction', {
      method: 'POST', headers: msAuthHeaders(true), body: JSON.stringify(body)
    });
    const txt = await r.text();
    if (!r.ok) {
      console.error('bonustransaction error:', r.status, txt.slice(0, 400));
      // Отдаём текст ошибки МойСклад наружу — иначе 412 диагностируется вслепую
      let msMsg = '';
      try { msMsg = (JSON.parse(txt).errors || []).map(e => e.error).filter(Boolean).join('; '); } catch(e) {}
      return res.status(r.status).json({ error: 'bonustransaction HTTP ' + r.status, msError: msMsg || txt.slice(0, 300) });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ── ПРОМО «Первый заказ — бесплатная доставка»: серверная проверка ──
// Клиентская проверка по localStorage ненадёжна (другое устройство, переустановка,
// устаревшая кэшированная версия приложения). Здесь — истина из МойСклад.
// GET /promo/first-order?agentId=<uuid>&excludeId=<uuid заказа, который не считаем>
// Отменённые заказы промо НЕ сжигают.
app.get('/promo/first-order', async (req, res) => {
  const agentId   = String(req.query.agentId || '').trim();
  const excludeId = String(req.query.excludeId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(agentId)) return res.status(400).json({ error: 'agentId required' });
  try {
    const r = await msFetchLimited(MS_API + '/entity/customerorder?limit=100&expand=state&filter=' +
      encodeURIComponent('agent=' + MS_API + '/entity/counterparty/' + agentId), { headers: msAuthHeaders() });
    if (!r.ok) return res.status(r.status).json({ error: 'customerorder HTTP ' + r.status });
    const rows = (await r.json()).rows || [];
    const real = rows.filter(o => {
      if (excludeId && o.id === excludeId) return false;
      const st = (o.state && o.state.name) || '';
      return !/отмен/i.test(st);
    });
    res.json({ first: real.length === 0, counted: real.length });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Диагностика конфигурации Альфы (без секретов — только наличие и длины).
// Защищено ключом DIAG_KEY: /payment/env-check?pin=<DIAG_KEY>
app.get('/payment/env-check', (req, res) => {
  if (!diagGate(req, res)) return;
  let b64ok = null, passSrc = 'none', passLen = 0;
  if (process.env.ALFA_PASS_B64) {
    try {
      const decoded = Buffer.from(process.env.ALFA_PASS_B64, 'base64').toString('utf8').trim();
      b64ok = decoded.length > 0;
      passSrc = 'ALFA_PASS_B64';
      passLen = decoded.length;
    } catch(e) { b64ok = false; }
  } else if (process.env.ALFA_PASS) {
    passSrc = 'ALFA_PASS';
    passLen = process.env.ALFA_PASS.length;
  }
  res.json({
    alfaApi:  ALFA_API,
    userSet:  !!process.env.ALFA_USER,
    userLen:  (process.env.ALFA_USER || '').length,
    passSrc:  passSrc,   // какая переменная используется для пароля
    passLen:  passLen,   // длина пароля после декодирования/как есть
    b64ok:    b64ok,     // true = ALFA_PASS_B64 декодировалась без ошибок
    push: {
      module:    !!webpush,                          // false = пакет web-push не установился (package.json?)
      vapidPub:  !!process.env.VAPID_PUBLIC_KEY,
      vapidPriv: !!process.env.VAPID_PRIVATE_KEY,
      pubLen:    (process.env.VAPID_PUBLIC_KEY || '').length,   // должно быть 87
      privLen:   (process.env.VAPID_PRIVATE_KEY || '').length,  // должно быть 43
      enabled:   pushEnabled(),
      clients:   Object.keys(pushSubs).length,
      store:     PUSH_STORE
    }
  });
});

// ── Карта привязки платежей: msOrderId → { alfaOrderId, formUrl, ts } ──
// Решает проблему «клиент открыл оплату дважды»: повторный заход возвращает
// ТОТ ЖЕ платёж, а не регистрирует новый (иначе клиент оплачивает «вторую»
// страницу, а приложение следит за первой — оплата не фиксируется).
// Хранится на диске рядом с прокси — переживает рестарт.
const PAYMAP_FILE = __dirname + '/paymap.json';
let payMap = {};
try { payMap = JSON.parse(fs.readFileSync(PAYMAP_FILE, 'utf8')); } catch(e) { payMap = {}; }
function payMapSave() { try { fs.writeFileSync(PAYMAP_FILE, JSON.stringify(payMap)); } catch(e) {} }
function payMapPrune() {
  const cut = Date.now() - 86400000; // записи старше суток не нужны
  let changed = false;
  for (const k in payMap) { if (!payMap[k] || !payMap[k].ts || payMap[k].ts < cut) { delete payMap[k]; changed = true; } }
  if (changed) payMapSave();
}

// ── Альфа-Банк: регистрация платежа ──
app.post('/payment/register.do', async (req, res) => {
  try {
    const creds = alfaCredentials();
    // Валидация суммы
    const amount = parseInt(req.body.amount || 0);
    if (!amount || amount < MIN_PAYMENT || amount > MAX_PAYMENT) {
      console.warn('PAYMENT invalid amount:', amount);
      return res.status(400).json({ error: 'Invalid amount' });
    }
    const msOrderId = req.body.msOrderId ? String(req.body.msOrderId) : '';
    payMapPrune();

    // Повторный заход в оплату того же заказа МойСклад: сначала смотрим,
    // что стало с прошлой регистрацией
    if (msOrderId && payMap[msOrderId]) {
      const prev = payMap[msOrderId];
      try {
        const stRes = await fetch(ALFA_API + '/getOrderStatusExtended.do', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ orderId: prev.alfaOrderId, ...creds }).toString()
        });
        const st = await stRes.json();
        const os = st.orderStatus ?? st.OrderStatus;
        if (os === 1 || os === 2) {
          // Клиент уже оплатил (возможно, с «другой» страницы) — сообщаем приложению
          console.log('PAYMENT already paid:', msOrderId, '→', prev.alfaOrderId);
          return res.json({ alreadyPaid: true, orderId: prev.alfaOrderId });
        }
        if (os === 0 && prev.formUrl) {
          // Платёж жив и не оплачен — отдаём ТУ ЖЕ платёжную страницу
          console.log('PAYMENT reuse:', msOrderId, '→', prev.alfaOrderId);
          return res.json({ orderId: prev.alfaOrderId, formUrl: prev.formUrl, reused: true });
        }
        // os 3/6/прочее — сессия истекла/отклонена: проваливаемся ниже и регистрируем новый
      } catch(e) { console.warn('PAYMENT reuse check:', e.message); }
    }

    // msOrderId — наш служебный параметр, Альфе он не нужен
    const fwd = { ...req.body };
    delete fwd.msOrderId;
    const params = new URLSearchParams({ ...fwd, ...creds });
    console.log('PAYMENT register:', req.body.orderNumber, amount);
    const response = await fetch(ALFA_API + '/register.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString()
    });
    const data = await response.json();
    console.log('PAYMENT result:', data.errorCode || 'OK');
    if (msOrderId && data.orderId && data.formUrl && String(data.errorCode || '0') === '0') {
      payMap[msOrderId] = { alfaOrderId: data.orderId, formUrl: data.formUrl, ts: Date.now() };
      payMapSave();
    }
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Альфа-Банк: ХОЛД (двухстадийная оплата — преавторизация) ──
app.post('/payment/registerPreAuth.do', async (req, res) => {
  try {
    const creds = alfaCredentials();
    const amount = parseInt(req.body.amount || 0);
    if (!amount || amount < MIN_PAYMENT || amount > MAX_PAYMENT) {
      console.warn('PREAUTH invalid amount:', amount);
      return res.status(400).json({ error: 'Invalid amount' });
    }
    const params = new URLSearchParams({ ...req.body, ...creds });
    console.log('PREAUTH register:', req.body.orderNumber, amount);
    const response = await fetch(ALFA_API + '/registerPreAuth.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString()
    });
    const data = await response.json();
    console.log('PREAUTH result:', data.errorCode || 'OK');
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Альфа-Банк: статус платежа ──
app.post('/payment/getOrderStatus.do', async (req, res) => {
  try {
    const creds = alfaCredentials();
    const params = new URLSearchParams({ ...req.body, ...creds });
    const response = await fetch(ALFA_API + '/getOrderStatus.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString()
    });
    const data = await response.json();
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Альфа-Банк: подтверждение списания ──
app.post('/payment/deposit.do', async (req, res) => {
  try {
    const creds = alfaCredentials();
    const params = new URLSearchParams({ ...req.body, ...creds });
    console.log('DEPOSIT:', req.body.orderId);
    const response = await fetch(ALFA_API + '/deposit.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString()
    });
    const data = await response.json();
    console.log('DEPOSIT result:', data.errorCode || 'OK');
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Альфа-Банк: ОТМЕНА ХОЛДА (заказ отменён до списания) ──
app.post('/payment/reverse.do', async (req, res) => {
  try {
    const creds = alfaCredentials();
    const params = new URLSearchParams({ ...req.body, ...creds });
    console.log('REVERSE:', req.body.orderId);
    const response = await fetch(ALFA_API + '/reverse.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params.toString()
    });
    const data = await response.json();
    console.log('REVERSE result:', data.errorCode || 'OK');
    res.json(data);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Двухстадийная оплата: сохранение alfaOrderId в заказ и списание холда ──
// meta доп.поля «Alfa orderId» у заказа покупателя (ищем по имени)
let _alfaAttrMeta = null;
async function getAlfaAttrMeta() {
  if (_alfaAttrMeta) return _alfaAttrMeta;
  try {
    const r = await msFetchLimited(MS_API + '/entity/customerorder/metadata/attributes', { headers: msAuthHeaders() });
    const data = await r.json();
    const attr = (data.rows || []).find(a => a.name === 'Alfa orderId');
    if (attr) _alfaAttrMeta = attr.meta;
    else console.warn('Доп.поле «Alfa orderId» не найдено у заказа покупателя');
  } catch(e) { console.error('getAlfaAttrMeta:', e.message); }
  return _alfaAttrMeta;
}

// Атрибут «Alfa orderId» хранит значение вида "alfaOrderId|baseAmountKop":
// baseAmount — сумма заказа БЕЗ буфера холда (+15%), в копейках.
// Старые заказы хранят просто orderId — base тогда равен 0.
function parseAlfaAttr(v) {
  const parts = String(v || '').split('|');
  return { id: parts[0] || '', base: parseInt(parts[1]) || 0 };
}

// Приложение клиента вызывает после оплаты — сохраняем alfaOrderId в заказ
app.post('/payment/save-order-id', async (req, res) => {
  try {
    const msOrderId = req.body.msOrderId, alfaOrderId = req.body.alfaOrderId;
    if (!msOrderId || !alfaOrderId) return res.status(400).json({ error: 'msOrderId и alfaOrderId обязательны' });
    const baseAmount = Math.round(parseFloat(req.body.baseAmount) || 0); // копейки, без буфера
    const meta = await getAlfaAttrMeta();
    if (!meta) return res.status(500).json({ error: 'attr_not_found' });
    const r = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, {
      method: 'PUT', headers: msAuthHeaders(true),
      body: JSON.stringify({ attributes: [{ meta, value: String(alfaOrderId) + (baseAmount > 0 ? '|' + baseAmount : '') }] })
    });
    if (!r.ok) { const t = await r.text(); console.warn('save-order-id MS', r.status, t.slice(0,150)); return res.status(502).json({ error: 'moysklad_' + r.status }); }
    // Дублируем привязку в карту платежей: сторож смотрит и в атрибут, и в карту
    if (!payMap[msOrderId] || payMap[msOrderId].alfaOrderId !== String(alfaOrderId)) {
      payMap[msOrderId] = { alfaOrderId: String(alfaOrderId), formUrl: (payMap[msOrderId] && payMap[msOrderId].formUrl) || null, ts: Date.now() };
      payMapSave();
    }
    console.log('Saved alfaOrderId', alfaOrderId, 'base', baseAmount, '→ order', msOrderId);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Приложение сборщика вызывает на «Заказ собран» — списываем удержанную сумму
app.post('/payment/capture', async (req, res) => {
  try {
    const creds = alfaCredentials();
    const msOrderId = req.body.msOrderId;
    if (!msOrderId) return res.status(400).json({ error: 'msOrderId обязателен' });
    // 1. находим alfaOrderId в заказе (+ отгрузки для расчёта фактической суммы)
    const oRes = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId + '?expand=demands', { headers: msAuthHeaders() });
    const order = await oRes.json();
    const attr = (order.attributes || []).find(a => a.name === 'Alfa orderId');
    const parsed = parseAlfaAttr(attr && attr.value);
    const alfaOrderId = parsed.id;
    if (!alfaOrderId) return res.json({ ok: false, reason: 'no_online_payment' }); // наличные — нечего списывать
    // 2. узнаём удержанную сумму и статус
    const stParams = new URLSearchParams({ orderId: alfaOrderId, ...creds });
    const stRes = await fetch(ALFA_API + '/getOrderStatusExtended.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: stParams.toString()
    });
    const st = await stRes.json();
    const os = st.orderStatus ?? st.OrderStatus;          // устойчиво к регистру поля
    const amount = parseInt(st.amount ?? st.Amount ?? 0); // холд (с буфером +15% для новых заказов)
    if (os === 2) return res.json({ ok: true, already: true });   // уже списан (идемпотентность)
    if (os !== 1 || !amount) return res.json({ ok: false, reason: 'not_held', status: st });
    // 3. Фактическая сумма списания = база заказа (без буфера) + Δ отгрузки.
    //    Δ < 0 — сборка дешевле (замена/нет товара): списываем меньше, остаток холда
    //    банк разблокирует автоматически. Δ > 0 — сборка дороже: списываем больше,
    //    но НЕ выше холда (буфер +15% покрывает перевес; больше холда банк не даст).
    //    Заказы без сохранённой базы (старые): база = холд — поведение как раньше.
    let captureAmount = amount;
    try {
      const demands = order.demands || [];
      // demands могли прийти meta-ссылками без sum — дозагружаем
      for (const d of demands) {
        if (typeof d.sum !== 'number' && d.meta && d.meta.href) {
          const dr = await fetch(d.meta.href, { headers: msAuthHeaders() });
          if (dr.ok) { const dd = await dr.json(); if (typeof dd.sum === 'number') d.sum = dd.sum; }
        }
      }
      const demandSum = demands.reduce((s, d) => s + (typeof d.sum === 'number' ? d.sum : 0), 0);
      const orderSum = order.sum || 0;
      const base = parsed.base || amount; // нет базы → холд = база (старые заказы)
      if (demandSum > 0 && orderSum > 0) {
        const delta = demandSum - orderSum; // копейки
        captureAmount = Math.max(MIN_PAYMENT, Math.min(amount, base + delta));
        if (delta !== 0) console.log('CAPTURE Δ: заказ', orderSum, 'отгружено', demandSum, 'база', base, 'холд', amount, '→ списание', captureAmount);
      } else if (parsed.base) {
        captureAmount = Math.max(MIN_PAYMENT, Math.min(amount, base)); // отгрузку не прочитали — списываем базу, буфер отпускаем
      }
    } catch(e) { console.warn('CAPTURE: не удалось уточнить сумму отгрузки —', e.message); captureAmount = Math.max(MIN_PAYMENT, Math.min(amount, parsed.base || amount)); }
    const depParams = new URLSearchParams({ orderId: alfaOrderId, amount: String(captureAmount), ...creds });
    const depRes = await fetch(ALFA_API + '/deposit.do', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: depParams.toString()
    });
    const dep = await depRes.json();
    const okDep = !dep.errorCode || dep.errorCode === '0';
    console.log('CAPTURE order', msOrderId, 'amount', captureAmount, 'of', amount, okDep ? 'OK' : dep.errorMessage);
    res.json({ ok: okDep, amount: captureAmount, held: amount, deposit: dep });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Отмена заказа: снять холд (reverse) или вернуть деньги (refund) + статус «Отменён»
const CANCELLED_STATE = '6b95153d-02a8-11ed-0a80-073c00232c3e';
app.post('/payment/cancel', async (req, res) => {
  try {
    const creds = alfaCredentials();
    const msOrderId = req.body.msOrderId;
    if (!msOrderId) return res.status(400).json({ error: 'msOrderId обязателен' });
    // alfaOrderId из заказа (атрибут хранит "orderId|baseAmount" — берём id)
    const oRes = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, { headers: msAuthHeaders() });
    const order = await oRes.json();
    const attr = (order.attributes || []).find(a => a.name === 'Alfa orderId');
    const alfaOrderId = parseAlfaAttr(attr && attr.value).id;
    let payment = { action: 'none', reason: 'no_online_payment' };
    if (alfaOrderId) {
      const stParams = new URLSearchParams({ orderId: alfaOrderId, ...creds });
      const stRes = await fetch(ALFA_API + '/getOrderStatusExtended.do', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: stParams.toString()
      });
      const st = await stRes.json();
      const os = st.orderStatus ?? st.OrderStatus;
      const amount = parseInt(st.amount ?? st.Amount ?? 0);
      if (os === 1) {                                   // холд не списан → снимаем
        const p = new URLSearchParams({ orderId: alfaOrderId, ...creds });
        const r = await fetch(ALFA_API + '/reverse.do', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString()
        });
        payment = { action: 'reverse', result: await r.json() };
      } else if (os === 2) {                            // уже списан → полный возврат
        const p = new URLSearchParams({ orderId: alfaOrderId, amount: String(amount), ...creds });
        const r = await fetch(ALFA_API + '/refund.do', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString()
        });
        payment = { action: 'refund', result: await r.json() };
      } else {
        payment = { action: 'none', orderStatus: os };
      }
    }
    // статус «Отменён» + причина отмены в Комментарий заказа
    const updBody = { state: { meta: { href: MS_API + '/entity/customerorder/metadata/states/' + CANCELLED_STATE, type: 'state', mediaType: 'application/json' } } };
    const reason = (req.body.reason || '').toString().trim().slice(0, 500);
    if (reason) {
      const who = req.body.by ? (' (' + String(req.body.by).slice(0, 40) + ')') : '';
      updBody.description = '❌ Причина отмены' + who + ': ' + reason + (order.description ? '\n\n' + order.description : '');
    }
    const upd = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, {
      method: 'PUT', headers: msAuthHeaders(true),
      body: JSON.stringify(updBody)
    });
    console.log('CANCEL order', msOrderId, '→', payment.action, '| MS', upd.status, '| reason:', reason || '—');
    res.json({ ok: upd.ok, payment });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Серверная смена статуса заказа (надёжнее прямого браузерного PUT)
app.post('/order/set-state', async (req, res) => {
  try {
    const msOrderId = req.body.msOrderId, stateId = req.body.stateId;
    if (!msOrderId || !stateId) return res.status(400).json({ error: 'msOrderId и stateId обязательны' });
    const r = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, {
      method: 'PUT', headers: msAuthHeaders(true),
      body: JSON.stringify({ state: { meta: { href: MS_API + '/entity/customerorder/metadata/states/' + stateId, type: 'state', mediaType: 'application/json' } } })
    });
    if (!r.ok) { const t = await r.text(); console.warn('set-state MS', r.status, t.slice(0,150)); return res.status(502).json({ error: 'moysklad_' + r.status }); }
    console.log('SET-STATE order', msOrderId, '→', stateId);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Общее ядро «курьер принял заказ»: комментарий в МС + уведомление клиенту «В пути».
// Телефон может быть пустым — у MAX-профиля курьера телефона нет.
async function acceptOrderCore(msOrderId, courierName, courierPhone) {
  const oRes = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId + '?expand=agent,state', { headers: msAuthHeaders() });
  if (!oRes.ok) { const t = await oRes.text(); console.warn('accept read MS', oRes.status, t.slice(0,150)); return { ok: false, error: 'moysklad_' + oRes.status }; }
  const order = await oRes.json();
  // Постоплата: заказ с пометкой «Онлайн после сборки» курьер может принять
  // ТОЛЬКО после оплаты клиентом (статус «Оплачен онлайн»). Иначе заказ уехал бы
  // до оплаты — а при постоплате деньги списываются на этапе «заказ собран».
  const stId = order.state && order.state.id;
  if ((order.description || '').indexOf(POSTPAY_MARK) !== -1 && stId !== ST_PAID && stId !== ST_COURIER) {
    console.warn('ACCEPT rejected (postpay not paid):', order.name);
    return { ok: false, error: 'not_paid' };
  }
  // дописываем курьера в комментарий (прежнюю строку курьера, если была, заменяем)
  const baseDesc = (order.description || '').replace(/^🛵 Курьер:.*(\r?\n)?/m, '').trim();
  const courierLine = '🛵 Курьер: ' + courierName + (courierPhone ? ' | ' + courierPhone : '');
  const upd = await msFetchLimited(MS_API + '/entity/customerorder/' + msOrderId, {
    method: 'PUT', headers: msAuthHeaders(true),
    body: JSON.stringify({ description: courierLine + (baseDesc ? '\n\n' + baseDesc : '') })
  });
  if (!upd.ok) { const t = await upd.text(); console.warn('accept MS', upd.status, t.slice(0,150)); return { ok: false, error: 'moysklad_' + upd.status }; }
  // Уведомление клиенту «В пути» с контактами курьера: Telegram + web push
  const inTransitMsg = '🛵 Заказ ' + (order.name || '') + ' уже в пути!\nКурьер: ' + courierName +
    (courierPhone ? '\nТелефон: ' + courierPhone : '');
  const chatId = await getChatIdForOrder(order);
  if (chatId && process.env.TG_BOT_TOKEN) {
    await tgSend(process.env.TG_BOT_TOKEN, chatId, inTransitMsg);
  }
  sendPushToClient(agentIdFromOrder(order), 'Компас.Доставка', inTransitMsg).catch(() => {});
  console.log('ACCEPT order', msOrderId, 'courier', courierName);
  return { ok: true };
}

// Курьер принимает заказ из приложения курьера: имя + телефон обязательны
app.post('/order/accept', async (req, res) => {
  try {
    const msOrderId = req.body.msOrderId;
    const courierName  = (req.body.courierName  || '').toString().trim().slice(0, 80);
    const courierPhone = (req.body.courierPhone || '').toString().trim().slice(0, 30);
    if (!msOrderId || !courierName || !courierPhone) return res.status(400).json({ error: 'msOrderId, courierName, courierPhone обязательны' });
    const r = await acceptOrderCore(msOrderId, courierName, courierPhone);
    if (!r.ok) return res.status(502).json({ error: r.error });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Подсказки адресов DaData через прокси ──
// Токен живёт на сервере (env DADATA_TOKEN): в клиенте он был доступен любому,
// кто открыл исходник, — и бесплатную дневную квоту могли сжечь извне, тогда
// подсказки адресов пропадали у всех пользователей до конца суток.
// Заодно снимаем зависимость от доступности suggestions.dadata.ru из сети клиента.
app.post('/addr/suggest', async (req, res) => {
  try {
    const token = process.env.DADATA_TOKEN;
    if (!token) return res.status(503).json({ error: 'dadata_not_configured' });
    const query = String((req.body && req.body.query) || '').trim().slice(0, 120);
    if (query.length < 2) return res.json({ suggestions: [] });
    const r = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/address', {
      method: 'POST',
      headers: { 'Authorization': 'Token ' + token, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ query, count: 7, locations: [{ city: 'Билибино' }], restrict_value: true })
    });
    if (!r.ok) { const t = await r.text(); console.warn('dadata suggest', r.status, t.slice(0,150)); return res.status(502).json({ error: 'dadata_' + r.status }); }
    const data = await r.json();
    res.json({ suggestions: data.suggestions || [] });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── Проксирование изображений МоегоСклада с дисковым кэшем ──
// Каждое фото скачивается из МойСклад ровно один раз, дальше отдаём с диска.
// При одновременных запросах одного фото — склеиваем их в одну загрузку.
const fsMini   = require('fs');
const fspMini  = require('fs/promises');
const pathMini = require('path');
const cryptoMini = require('crypto');
const MINI_CACHE_DIR = process.env.MINI_CACHE_DIR || pathMini.join(process.cwd(), 'miniature-cache');
const MINI_CACHE_MAX_BYTES = 500 * 1024 * 1024; // 500 МБ на кэш фото
try { fsMini.mkdirSync(MINI_CACHE_DIR, { recursive: true }); } catch (e) {}
const miniPending = new Map(); // key → Promise загрузки (защита от дублей)

// ── Слой памяти: LRU-кэш фото в RAM (главный ускоритель; диск — резерв) ──
const MINI_MEM_MAX_BYTES = 150 * 1024 * 1024; // до 150 МБ в памяти
const miniMem = new Map(); // key → { buf, ct, t, size }
let miniMemBytes = 0;
function miniMemSet(key, buf, ct) {
  const size = buf.length;
  if (size > MINI_MEM_MAX_BYTES / 4) return; // гигантов не кэшируем в RAM
  const old = miniMem.get(key);
  if (old) miniMemBytes -= old.size;
  miniMem.set(key, { buf, ct, t: Date.now(), size });
  miniMemBytes += size;
  // Вытесняем самые старые, пока не влезем в лимит
  if (miniMemBytes > MINI_MEM_MAX_BYTES) {
    const byAge = [...miniMem.entries()].sort((a, b) => a[1].t - b[1].t);
    for (const [k, v] of byAge) {
      if (miniMemBytes <= MINI_MEM_MAX_BYTES * 0.8) break;
      miniMem.delete(k); miniMemBytes -= v.size;
    }
  }
}
// Ошибки записи на диск — в лог (видно в консоли Timeweb), но не роняем ответы
let _miniDiskErrShown = 0;
function miniDiskErr(where, e) {
  if (_miniDiskErrShown < 5) { _miniDiskErrShown++; console.error('[mini-cache] диск недоступен (' + where + '):', e && e.message); }
}

// LRU-очистка: если кэш разросся — удаляем самые старые файлы
async function miniCacheCleanup() {
  try {
    const names = (await fspMini.readdir(MINI_CACHE_DIR)).filter(n => !n.endsWith('.json'));
    const items = [];
    let total = 0;
    for (const n of names) {
      try {
        const st = await fspMini.stat(pathMini.join(MINI_CACHE_DIR, n));
        items.push({ n, size: st.size, mtime: st.mtimeMs });
        total += st.size;
      } catch (e) {}
    }
    if (total <= MINI_CACHE_MAX_BYTES) return;
    items.sort((a, b) => a.mtime - b.mtime);
    for (const it of items) {
      if (total <= MINI_CACHE_MAX_BYTES * 0.8) break;
      await fspMini.unlink(pathMini.join(MINI_CACHE_DIR, it.n)).catch(() => {});
      await fspMini.unlink(pathMini.join(MINI_CACHE_DIR, it.n + '.json')).catch(() => {});
      total -= it.size;
    }
  } catch (e) {}
}
setInterval(miniCacheCleanup, 60 * 60 * 1000).unref();
miniCacheCleanup();

const MINI_DOWNLOAD_MAX_BYTES = 8 * 1024 * 1024;
const MINI_DOWNLOAD_TIMEOUT_MS = 15000;
async function fetchMiniWithLimits(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MINI_DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: ctrl.signal });
    if (!response.ok) { const err = new Error('upstream'); err.status = response.status; throw err; }
    const declaredSize = Number(response.headers.get('content-length') || 0);
    if (declaredSize > MINI_DOWNLOAD_MAX_BYTES) { const err = new Error('image_too_large'); err.status = 413; throw err; }
    const ct = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ct.startsWith('image/')) { const err = new Error('not_an_image'); err.status = 502; throw err; }
    // Читаем поток с ограничением: response.buffer() раньше позволял ответу без
    // Content-Length занять неограниченный объём памяти процесса.
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MINI_DOWNLOAD_MAX_BYTES) {
        response.body.destroy();
        const err = new Error('image_too_large'); err.status = 413; throw err;
      }
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks, size), ct };
  } catch (e) {
    if (e && e.name === 'AbortError') e.status = 504;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

app.get('/miniature/*', async (req, res) => {
  const path  = req.path.replace('/miniature', '');
  const query = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
  const key  = cryptoMini.createHash('sha1').update(path + query).digest('hex');
  const file = pathMini.join(MINI_CACHE_DIR, key);
  const meta = file + '.json';

  // 1) Память — самый быстрый слой (работает всегда, даже если диск недоступен)
  const memHit = miniMem.get(key);
  if (memHit) {
    memHit.t = Date.now(); // LRU-метка
    res.set('Content-Type', memHit.ct);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Cache', 'MEM');
    res.send(memHit.buf);
    return;
  }

  // 2) Диск — переживает перезапуск контейнера
  try {
    const buf = await fspMini.readFile(file);
    let ct = 'image/jpeg';
    try { ct = JSON.parse(await fspMini.readFile(meta, 'utf8')).ct || ct; } catch (e) {}
    miniMemSet(key, buf, ct);
    res.set('Content-Type', ct);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Cache', 'DISK');
    fspMini.utimes(file, new Date(), new Date()).catch(() => {}); // обновить LRU-метку
    res.send(buf);
    return;
  } catch (e) { /* промах кэша — идём в МойСклад */ }

  // 3) Загрузка из МойСклад (одновременные запросы того же фото склеиваются)
  const imgUrl = 'https://miniature-prod.moysklad.ru' + path + query;
  try {
    if (!miniPending.has(key)) {
      const p = (async () => {
        // ВАЖНО: downloadHref миниатюр — публичная ссылка. Сервис миниатюр МойСклад
        // отвечает 400 на любой запрос С заголовком Authorization — не добавляем его.
        const { buffer, ct } = await fetchMiniWithLimits(imgUrl);
        miniMemSet(key, buffer, ct);
        fspMini.writeFile(file, buffer).catch(e => miniDiskErr('write img', e));
        fspMini.writeFile(meta, JSON.stringify({ ct })).catch(e => miniDiskErr('write meta', e));
        return { buffer, ct };
      })().finally(() => miniPending.delete(key));
      miniPending.set(key, p);
    }
    const { buffer, ct } = await miniPending.get(key);
    res.set('Content-Type', ct);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Cache', 'MISS');
    res.send(buffer);
  } catch (e) {
    res.status(e.status || 500).send('');
  }
});


// ── VK ID: данные пользователя по access_token ──
// Токен приходит с клиента после VKID.Auth.exchangeCode (PKCE, секрет не нужен).
// user_info возвращает имя, телефон и email (при scope 'phone email' в виджете).
const VK_APP_ID = process.env.VK_APP_ID || '54713637';

app.post('/vk/userinfo', async (req, res) => {
  const token = (req.body.access_token || '').trim();
  if (!token) return res.status(400).json({ error: 'Нет access_token' });
  try {
    const r = await fetch('https://id.vk.com/oauth2/user_info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'client_id=' + encodeURIComponent(VK_APP_ID) + '&access_token=' + encodeURIComponent(token),
      signal: AbortSignal.timeout(10000)
    });
    const data = await r.json();
    if (data.error || !data.user) {
      console.error('VK user_info:', data.error || 'нет user', data.error_description || '');
      return res.status(401).json({ error: 'VK не подтвердил вход. Попробуйте ещё раз.' });
    }
    res.json({ user: data.user });
  } catch (e) {
    console.error('VK user_info error:', e.message);
    res.status(500).json({ error: 'Не удалось получить данные VK' });
  }
});


// ── Восстановление пароля по email ──
const nodemailer = require('nodemailer');
const recoveryAttempts = new Map(); // ip → { n, t } — анти-перебор сброса пароля

// ── ОТПРАВКА ПИСЕМ — два канала ──
// Основной: HTTP API Unisender (порт 443 — работает даже там, где хостинг
// блокирует исходящий SMTP). Переменные: UNISENDER_API_KEY,
// UNISENDER_FROM_EMAIL (подтверждённый отправитель), UNISENDER_FROM_NAME.
// Запасной: SMTP mail.ru (MAIL_USER/MAIL_PASS) — если Unisender не настроен.
let lastMailError = null; // последняя ошибка отправки — видна в /mail/diag
async function sendAppMail({ to, subject, text, html }) {
  if (process.env.UNISENDER_API_KEY && process.env.UNISENDER_FROM_EMAIL) {
    const r = await fetch('https://go1.unisender.ru/ru/transactional/api/v1/email/send.json?api_key=' + encodeURIComponent(process.env.UNISENDER_API_KEY), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({
        message: {
          recipients: [{ email: to }],
          body: { html: html, plaintext: text },
          subject: subject,
          from_email: process.env.UNISENDER_FROM_EMAIL,
          from_name: process.env.UNISENDER_FROM_NAME || 'Компас.Доставка'
        }
      }),
      signal: AbortSignal.timeout(20000)
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.status !== 'success') {
      lastMailError = new Date().toISOString() + ' Unisender HTTP ' + r.status + ': ' + String(d.message || JSON.stringify(d)).slice(0, 300);
      throw new Error('Unisender HTTP ' + r.status + ': ' + String(d.message || JSON.stringify(d)).slice(0, 200));
    }
    lastMailError = null;
    return 'unisender';
  }
  if (process.env.MAIL_USER && process.env.MAIL_PASS) {
    const transporter = nodemailer.createTransport({
      host: 'smtp.mail.ru', port: 465, secure: true,
      auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS }
    });
    await transporter.sendMail({
      from: '"Компас.Доставка" <' + process.env.MAIL_USER + '>',
      to, subject, text, html
    });
    return 'smtp';
  }
  const err = new Error('Почта не настроена: задайте UNISENDER_API_KEY+UNISENDER_FROM_EMAIL или MAIL_USER+MAIL_PASS');
  err.code = 'NO_MAIL_CHANNEL';
  throw err;
}

app.post('/mail/recovery', async (req, res) => {
  const email   = (req.body.email || '').trim().toLowerCase();
  const agentId = req.body.agentId;
  if (!email || !agentId) {
    return res.status(400).json({ error: 'Не указан email' });
  }

  // Анти-перебор: не более 5 сбросов с одного IP за 15 минут
  const ip = req.ip || req.connection.remoteAddress || '';
  const now = Date.now();
  const ra = recoveryAttempts.get(ip) || { n: 0, t: now };
  if (now - ra.t > 15 * 60000) { ra.n = 0; ra.t = now; }
  if (ra.n >= 5) return res.status(429).json({ error: 'Слишком много попыток. Попробуйте позже.' });

  try {
    // Получаем контрагента из МоегоСклада
    const agentR = await msFetchLimited('https://api.moysklad.ru/api/remap/1.2/entity/counterparty/' + agentId, {
      headers: { 'Authorization': 'Bearer ' + process.env.MS_TOKEN }
    });
    const agent = await agentR.json();
    const passAttr = agent.attributes && agent.attributes.find(a => a.name === 'Пароль');

    // ПИСЬМО УХОДИТ ТОЛЬКО НА EMAIL ИЗ КАРТОЧКИ КЛИЕНТА в МойСклад.
    // Раньше письмо с новым паролем уходило на email из запроса — зная agentId,
    // можно было сбросить чужой пароль и получить его на СВОЮ почту.
    const agentEmail = (agent.email || '').trim().toLowerCase();
    if (!agentEmail || agentEmail !== email) {
      // Не раскрываем, что именно не совпало — одинаковый ответ в обоих случаях
      ra.n++;
      recoveryAttempts.set(ip, ra);
      return res.status(404).json({ error: 'Аккаунт с таким email не найден' });
    }
    ra.n = 0; recoveryAttempts.set(ip, ra);

    // Пароль хранится в виде хеша — восстановить нельзя, генерируем новый
    // Генерируем временный пароль
    const newPass = Math.random().toString(36).slice(-8);

    // Обновляем пароль контрагента (хеш на стороне приложения, тут простой)
    // Сохраняем новый пароль как есть в атрибут (приложение хеширует при входе — нужен сырой)
    // Поэтому отправляем сырой пароль и сохраняем его хеш
    function hashPass(pass) {
      let h = 0; const str = 'kompas87_' + pass;
      for (let i = 0; i < str.length; i++) { h = ((h << 5) - h) + str.charCodeAt(i); h |= 0; }
      return 'h' + Math.abs(h).toString(36);
    }

    if (passAttr) {
      await msFetchLimited('https://api.moysklad.ru/api/remap/1.2/entity/counterparty/' + agentId, {
        method: 'PUT',
        headers: { 'Authorization': 'Bearer ' + process.env.MS_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ attributes: [{ meta: passAttr.meta, value: hashPass(newPass) }] })
      });
    }

    // Отправляем письмо (Unisender HTTP API → запасной SMTP)
    await sendAppMail({
      to: email,
      subject: 'Восстановление доступа — Компас.Доставка',
      text: 'Здравствуйте!\n\nВаш новый пароль для входа в приложение Компас.Доставка:\n\n' + newPass +
            '\n\n⚠️ Никому не сообщайте свой пароль от аккаунта.\n\nЕсли вы не запрашивали восстановление — проигнорируйте это письмо.\n\nС уважением,\nКоманда Компас.Доставка',
      html: '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto">' +
            '<div style="background:#1F9B5E;color:#fff;padding:20px;border-radius:12px 12px 0 0;text-align:center">' +
            '<h2 style="margin:0">Компас.Доставка</h2></div>' +
            '<div style="padding:24px;background:#f9f9f9;border-radius:0 0 12px 12px">' +
            '<p>Здравствуйте!</p>' +
            '<p>Ваш новый пароль для входа в приложение:</p>' +
            '<div style="background:#fff;border:2px solid #1F9B5E;border-radius:10px;padding:16px;text-align:center;font-size:24px;font-weight:bold;letter-spacing:2px;color:#1F9B5E;margin:16px 0">' + newPass + '</div>' +
            '<p style="color:#E24B4A;font-weight:bold">⚠️ Никому не сообщайте свой пароль от аккаунта.</p>' +
            '<p style="color:#888;font-size:13px">Если вы не запрашивали восстановление — проигнорируйте это письмо.</p>' +
            '</div></div>'
    });

    console.log('Письмо восстановления отправлено на', email);
    res.json({ ok: true });
  } catch(e) {
    console.error('Mail recovery error:', e.message);
    res.status(500).json({ error: 'Не удалось отправить письмо' });
  }
});


// ── ВХОД ПО КОДУ НА EMAIL ──
// 1) /auth/email/start — шлём 6-значный код (живёт 10 мин, храним только хеш)
// 2) /auth/email/verify — сверяем код, ищем контрагента по email в МойСклад.
//    Код никогда не покидает сервер, в ответе — только ok и данные клиента.
const crypto = require('crypto');

// ── СЕРВЕРНЫЕ СЕССИИ v2 ──
// В ответ клиенту уходит случайный токен один раз; в файле хранится только его
// SHA-256. Старые клиенты продолжают работать на этапе совместимости, а новые
// API никогда не принимают agentId/роль как доказательство личности.
const SESSION_STORE = process.env.SESSION_STORE || (fs.existsSync('/data') ? '/data/kompas-sessions.json' : './kompas-sessions.json');
const SESSION_CUSTOMER_TTL = 30 * 24 * 3600 * 1000;
const SESSION_STAFF_TTL = 12 * 3600 * 1000;
let appSessions = Object.create(null);
try {
  const saved = JSON.parse(fs.readFileSync(SESSION_STORE, 'utf8') || '{}');
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) appSessions = saved;
} catch (e) {}
function sessionHash(token) { return crypto.createHash('sha256').update(String(token || '')).digest('hex'); }
function saveAppSessions() {
  try {
    const tmp = SESSION_STORE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(appSessions), { mode: 0o600 });
    fs.renameSync(tmp, SESSION_STORE);
  } catch (e) { console.error('SESSION store:', e.message); }
}
function pruneAppSessions() {
  const now = Date.now();
  for (const [hash, s] of Object.entries(appSessions)) {
    if (!s || !s.expiresAt || s.expiresAt <= now) delete appSessions[hash];
  }
  const hashes = Object.keys(appSessions);
  if (hashes.length > 10000) {
    hashes.sort((a, b) => (appSessions[a].createdAt || 0) - (appSessions[b].createdAt || 0));
    for (const hash of hashes.slice(0, hashes.length - 10000)) delete appSessions[hash];
  }
}
function createAppSession(data) {
  pruneAppSessions();
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = sessionHash(token);
  const now = Date.now();
  appSessions[hash] = Object.assign({}, data, {
    createdAt: now,
    expiresAt: now + (data.kind === 'staff' ? SESSION_STAFF_TTL : SESSION_CUSTOMER_TTL),
  });
  saveAppSessions();
  return token;
}
function sessionFromRequest(req) {
  const value = String(req.get('authorization') || '');
  const match = value.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const hash = sessionHash(match[1].trim());
  const session = appSessions[hash];
  if (!session || session.expiresAt <= Date.now()) {
    if (session) { delete appSessions[hash]; saveAppSessions(); }
    return null;
  }
  return Object.assign({ tokenHash: hash }, session);
}
function requireCustomer(req, res, next) {
  const session = sessionFromRequest(req);
  if (!session || session.kind !== 'customer') return res.status(401).json({ error: 'auth_required', message: 'Подтвердите вход заново' });
  req.appSession = session;
  next();
}
function requireAgent(req, res, next) {
  const session = sessionFromRequest(req);
  if (!session || session.kind !== 'customer') return res.status(401).json({ error: 'auth_required', message: 'Подтвердите вход заново' });
  if (!session.agentId) return res.status(403).json({ error: 'registration_required', message: 'Завершите регистрацию' });
  req.appSession = session;
  next();
}
function requireStaff(req, res, next) {
  const session = sessionFromRequest(req);
  if (!session || session.kind !== 'staff' || !['picker', 'courier', 'admin'].includes(session.role)) {
    return res.status(401).json({ error: 'staff_auth_required', message: 'Введите PIN сотрудника заново' });
  }
  req.appSession = session;
  next();
}
function bindAgentToSession(session, agentId) {
  if (!session || !session.tokenHash || !appSessions[session.tokenHash]) return;
  appSessions[session.tokenHash].agentId = agentId;
  session.agentId = agentId;
  saveAppSessions();
}
function publicAgent(agent) {
  if (!agent) return null;
  const id = agent.id || String(agent.meta && agent.meta.href || '').split('/').pop();
  const attributes = Array.isArray(agent.attributes)
    ? agent.attributes.filter(a => a && a.name === 'Адреса').map(a => ({ name: 'Адреса', value: a.value }))
    : undefined;
  return { id, name: agent.name || '', phone: agent.phone || '', email: agent.email || '', attributes };
}
async function fetchAgentById(agentId) {
  const r = await msFetchLimited(MS_API + '/entity/counterparty/' + encodeURIComponent(agentId), { headers: msAuthHeaders() });
  if (!r.ok) { const err = new Error('agent_fetch_' + r.status); err.status = r.status; throw err; }
  return r.json();
}
app.get('/api/v2/auth/session', requireCustomer, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let agent = null;
  if (req.appSession.agentId) {
    try { agent = publicAgent(await fetchAgentById(req.appSession.agentId)); }
    catch (e) { return res.status(502).json({ error: 'agent_unavailable' }); }
  }
  res.json({ ok: true, agentId: req.appSession.agentId || null, email: req.appSession.email || '', agent });
});
app.post('/api/v2/auth/logout', (req, res) => {
  const session = sessionFromRequest(req);
  if (session) { delete appSessions[session.tokenHash]; saveAppSessions(); }
  res.json({ ok: true });
});
app.post('/api/v2/account/register', requireCustomer, async (req, res) => {
  try {
    const fio = String(req.body.fio || '').trim().slice(0, 120);
    const phone = String(req.body.phone || '').replace(/\D/g, '');
    const email = String(req.body.email || '').trim().toLowerCase();
    const birthDate = String(req.body.birthDate || '').trim().slice(0, 30);
    if (fio.length < 3 || phone.length !== 11) return res.status(400).json({ error: 'Проверьте ФИО и телефон' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email !== req.appSession.email) {
      return res.status(403).json({ error: 'Email должен совпадать с подтверждённым кодом' });
    }
    if (req.appSession.agentId) {
      const existing = publicAgent(await fetchAgentById(req.appSession.agentId));
      return res.json({ ok: true, clientId: req.appSession.agentId, agent: existing });
    }
    const phone10 = phone.slice(-10);
    const foundR = await msFetchLimited(MS_API + '/entity/counterparty?search=' + encodeURIComponent(phone10) + '&limit=20', { headers: msAuthHeaders() });
    const found = await foundR.json();
    const duplicate = (found.rows || []).find(a => String(a.phone || '').replace(/\D/g, '').slice(-10) === phone10);
    let agent;
    if (duplicate) {
      const oldEmail = String(duplicate.email || '').trim().toLowerCase();
      if (oldEmail && oldEmail !== email) return res.status(409).json({ error: 'Этот телефон уже привязан к другому аккаунту. Войдите по email аккаунта.' });
      const update = await msFetchLimited(MS_API + '/entity/counterparty/' + duplicate.id, {
        method: 'PUT', headers: msAuthHeaders(true), body: JSON.stringify({ name: fio, phone, email })
      });
      if (!update.ok) return res.status(502).json({ error: 'Не удалось привязать существующий аккаунт' });
      agent = await update.json();
    } else {
      const created = await msFetchLimited(MS_API + '/entity/counterparty', {
        method: 'POST', headers: msAuthHeaders(true),
        body: JSON.stringify({ name: fio, companyType: 'individual', phone, email, description: 'Зарегистрирован через приложение Компас. Дата рождения: ' + (birthDate || 'не указана') })
      });
      if (!created.ok) return res.status(502).json({ error: 'Не удалось создать аккаунт' });
      agent = await created.json();
    }
    const agentId = agent.id || String(agent.meta && agent.meta.href || '').split('/').pop();
    if (!agentId) return res.status(502).json({ error: 'Аккаунт создан без идентификатора' });
    bindAgentToSession(req.appSession, agentId);
    appSessions[req.appSession.tokenHash].phone = phone;
    saveAppSessions();
    res.json({ ok: true, clientId: agentId, agent: publicAgent(agent) });
  } catch (e) {
    console.error('ACCOUNT register:', e.message);
    res.status(500).json({ error: 'Не удалось завершить регистрацию' });
  }
});
app.get('/api/v2/account/profile', requireAgent, async (req, res) => {
  try { res.json({ ok: true, agent: publicAgent(await fetchAgentById(req.appSession.agentId)) }); }
  catch (e) { res.status(502).json({ error: 'profile_unavailable' }); }
});
app.put('/api/v2/account/profile', requireAgent, async (req, res) => {
  try {
    const name = String(req.body.fio || '').trim().slice(0, 120);
    const phone = String(req.body.phone || '').replace(/\D/g, '');
    const email = String(req.body.email || req.appSession.email || '').trim().toLowerCase();
    if (name.length < 3 || phone.length !== 11) return res.status(400).json({ error: 'Проверьте ФИО и телефон' });
    if (email !== String(req.appSession.email || '').toLowerCase()) return res.status(403).json({ error: 'Для смены email нужно новое подтверждение кодом' });
    const r = await msFetchLimited(MS_API + '/entity/counterparty/' + req.appSession.agentId, {
      method: 'PUT', headers: msAuthHeaders(true), body: JSON.stringify({ name, phone, email })
    });
    if (!r.ok) return res.status(502).json({ error: 'profile_update_failed' });
    appSessions[req.appSession.tokenHash].phone = phone;
    saveAppSessions();
    res.json({ ok: true, agent: publicAgent(await r.json()) });
  } catch (e) { res.status(500).json({ error: 'profile_update_failed' }); }
});
setInterval(() => { pruneAppSessions(); saveAppSessions(); }, 3600000).unref();

const emailCodes   = new Map(); // email → { hash, expires, attempts }
const emailSendLog = new Map(); // 'em:'+email / 'ip:'+ip → [timestamps]

function emailCodeHash(email, code) {
  return crypto.createHash('sha256').update('kompas87:' + email + ':' + code).digest('hex');
}
function authRateHit(key, max, windowMs) {
  const now = Date.now();
  const arr = (emailSendLog.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { emailSendLog.set(key, arr); return true; }
  arr.push(now);
  emailSendLog.set(key, arr);
  return false;
}
// Периодическая чистка протухших кодов и логов — чтобы Map не росли бесконечно
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of emailCodes)   if (!v || v.expires < now) emailCodes.delete(k);
  for (const [k, v] of emailSendLog) if (!v.length || now - v[v.length - 1] > 3600000) emailSendLog.delete(k);
}, 10 * 60000);

app.post('/auth/email/start', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ error: 'Введите корректный email' });
    }
    // Явно сообщаем о не настроенной почте, а не маскируем под общую 500
    const mailConfigured = (process.env.UNISENDER_API_KEY && process.env.UNISENDER_FROM_EMAIL)
      || (process.env.MAIL_USER && process.env.MAIL_PASS);
    if (!mailConfigured) {
      console.error('EMAIL AUTH start: не заданы UNISENDER_API_KEY/UNISENDER_FROM_EMAIL или MAIL_USER/MAIL_PASS');
      return res.status(503).json({ error: 'Почтовая служба временно недоступна. Попробуйте позже.' });
    }
    const ip = req.ip || req.connection.remoteAddress || '';
    // Анти-спам: 3 письма на email и 10 писем с IP за 15 минут
    if (authRateHit('em:' + email, 3, 15 * 60000) || authRateHit('ip:' + ip, 10, 15 * 60000)) {
      return res.status(429).json({ error: 'Слишком много отправок. Попробуйте через 15 минут.' });
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    emailCodes.set(email, { hash: emailCodeHash(email, code), expires: Date.now() + 10 * 60000, attempts: 0 });

    const mailChannel = await sendAppMail({
      to: email,
      subject: 'Код входа — Компас.Доставка',
      text: 'Здравствуйте!\n\nВаш код для входа в приложение Компас.Доставка:\n\n' + code +
            '\n\nКод действует 10 минут. Никому не сообщайте его.\n' +
            'Если вы не запрашивали код — просто проигнорируйте это письмо.',
      html: '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto">' +
            '<div style="background:#1F9B5E;color:#fff;padding:20px;border-radius:12px 12px 0 0;text-align:center">' +
            '<h2 style="margin:0">Компас.Доставка</h2></div>' +
            '<div style="padding:24px;background:#f9f9f9;border-radius:0 0 12px 12px;text-align:center">' +
            '<p style="text-align:left">Здравствуйте!</p>' +
            '<p style="text-align:left">Ваш код для входа в приложение:</p>' +
            '<div style="background:#fff;border:2px solid #1F9B5E;border-radius:10px;padding:16px;font-size:32px;font-weight:bold;letter-spacing:6px;color:#1F9B5E;margin:16px 0">' + code + '</div>' +
            '<p style="color:#888;font-size:13px">Код действует 10 минут. Никому не сообщайте его.</p>' +
            '<p style="color:#888;font-size:13px">Если вы не запрашивали код — просто проигнорируйте это письмо.</p>' +
            '</div></div>'
    });
    console.log('EMAIL AUTH: код отправлен на', email, 'канал:', mailChannel);
    res.json({ ok: true });
  } catch(e) {
    console.error('EMAIL AUTH start:', e.message);
    // Частые причины: неверный пароль приложения mail.ru (535), сеть/порт (ETIMEDOUT, ECONNREFUSED)
    let hint = 'Не удалось отправить письмо. Попробуйте позже.';
    if (e && e.responseCode === 535) hint = 'Почтовый сервер отклонил логин/пароль. Нужен пароль приложения mail.ru.';
    else if (e && (e.code === 'ETIMEDOUT' || e.code === 'ECONNREFUSED' || e.code === 'ESOCKET')) hint = 'Серверу не удаётся подключиться к почте (smtp.mail.ru:465).';
    else if (e && /Unisender/.test(e.message || '')) hint = 'Сервис отправки писем отклонил запрос. Проверьте UNISENDER_API_KEY и подтверждённый адрес отправителя.';
    res.status(500).json({ error: hint });
  }
});

// Диагностика почтовых настроек. Защищено ключом DIAG_KEY: /mail/diag?pin=<DIAG_KEY>
// Не отправляет писем. Показывает активный канал: Unisender (HTTP API) или SMTP.
app.get('/mail/diag', async (req, res) => {
  if (!diagGate(req, res)) return;
  const uniSet  = !!(process.env.UNISENDER_API_KEY && process.env.UNISENDER_FROM_EMAIL);
  const userSet = !!process.env.MAIL_USER;
  const passSet = !!process.env.MAIL_PASS;
  if (uniSet) {
    return res.json({
      channel: 'unisender',
      apiKeySet: !!process.env.UNISENDER_API_KEY,
      fromEmail: String(process.env.UNISENDER_FROM_EMAIL).replace(/^(.{2}).+(@.+)$/, '$1***$2'),
      fromName: process.env.UNISENDER_FROM_NAME || 'Компас.Доставка',
      verify: 'configured',
      lastError: lastMailError,
      hint: 'Основной канал — Unisender HTTP API (порт 443). Если lastError не пуст — это точный ответ Unisender о причине отказа.'
    });
  }
  if (!userSet || !passSet) {
    return res.json({
      channel: 'none',
      userSet, passSet,
      user: userSet ? String(process.env.MAIL_USER).replace(/^(.{2}).+(@.+)$/, '$1***$2') : null,
      verify: 'not_configured',
      hint: 'Задайте UNISENDER_API_KEY + UNISENDER_FROM_EMAIL (рекомендуется) или MAIL_USER + MAIL_PASS (пароль приложения mail.ru) в переменных окружения Timeweb и перезапустите приложение.'
    });
  }
  try {
    const t = nodemailer.createTransport({
      host: 'smtp.mail.ru', port: 465, secure: true,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
      auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS }
    });
    await t.verify();
    res.json({ channel: 'smtp', userSet, passSet, user: String(process.env.MAIL_USER).replace(/^(.{2}).+(@.+)$/, '$1***$2'), verify: 'ok' });
  } catch (e) {
    let hint = '';
    if (e && e.responseCode === 535) hint = 'Ящик/пароль отклонены. Для mail.ru нужен «пароль приложения»: Почта → Настройки → Безопасность → Пароли для внешних приложений. Обычный пароль не подойдёт.';
    else if (e && (e.code === 'ETIMEDOUT' || e.code === 'ECONNREFUSED' || e.code === 'ESOCKET')) hint = 'Нет соединения с smtp.mail.ru:465 — хостинг блокирует исходящий SMTP. Решение без заявок в поддержку: настройте канал Unisender (UNISENDER_API_KEY + UNISENDER_FROM_EMAIL).';
    res.json({
      channel: 'smtp',
      userSet, passSet,
      user: String(process.env.MAIL_USER).replace(/^(.{2}).+(@.+)$/, '$1***$2'),
      verify: 'error',
      code: e.code || null, responseCode: e.responseCode || null,
      message: String(e.message || e).slice(0, 300),
      hint
    });
  }
});

app.post('/auth/email/verify', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const code  = String((req.body && req.body.code) || '').replace(/\D/g, '');
    const rec = emailCodes.get(email);
    if (!rec || Date.now() > rec.expires) {
      emailCodes.delete(email);
      return res.status(400).json({ error: 'Код устарел. Запросите новый.' });
    }
    rec.attempts++;
    if (rec.attempts > 5) {
      emailCodes.delete(email);
      return res.status(429).json({ error: 'Слишком много неверных попыток. Запросите новый код.' });
    }
    if (code.length !== 6 || emailCodeHash(email, code) !== rec.hash) {
      return res.status(400).json({ error: 'Неверный код. Осталось попыток: ' + (5 - rec.attempts) });
    }
    emailCodes.delete(email); // код одноразовый

    // Код верный — ищем клиента в МойСклад по email
    const r = await msFetchLimited(MS_API + '/entity/counterparty?filter=email=' + encodeURIComponent(email) + '&limit=5', {
      headers: msAuthHeaders()
    });
    const data = await r.json().catch(() => ({}));
    const agent = (data.rows || []).find(a => (a.email || '').trim().toLowerCase() === email) || null;
    const agentId = agent && (agent.id || String(agent.meta && agent.meta.href || '').split('/').pop().split('?')[0]);
    const sessionToken = createAppSession({
      kind: 'customer', email,
      agentId: agentId || null,
      phone: agent && agent.phone || ''
    });
    console.log('EMAIL AUTH: вход', email, agent ? '→ клиент ' + agent.id : '→ новый пользователь');
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, agent: publicAgent(agent), sessionToken });
  } catch(e) {
    console.error('EMAIL AUTH verify:', e.message);
    res.status(500).json({ error: 'Ошибка проверки кода. Попробуйте ещё раз.' });
  }
});


// ── TELEGRAM ВХОД (вариант Б — запрос контакта) ──
const tgSessions = new Map(); // sessionId → { phone, status, tgPhone, expires }

// 1. Приложение создаёт сессию подтверждения
app.post('/tg/start', (req, res) => {
  const phone = (req.body.phone || '').replace(/\D/g, '');
  if (!phone || phone.length < 10) return res.status(400).json({ error: 'Неверный номер' });
  const sessionId = Math.random().toString(36).slice(2, 10);
  tgSessions.set(sessionId, { phone, status: 'pending', expires: Date.now() + 10*60*1000 });
  res.json({ ok: true, sessionId, botUrl: 'https://t.me/kompas87_bot?start=' + sessionId });
});

// 2. Приложение опрашивает статус подтверждения
app.get('/tg/status/:sessionId', (req, res) => {
  const s = tgSessions.get(req.params.sessionId);
  if (!s) return res.json({ status: 'expired' });
  if (Date.now() > s.expires) { tgSessions.delete(req.params.sessionId); return res.json({ status: 'expired' }); }
  res.json({ status: s.status, phone: s.phone, chatId: s.status === 'confirmed' ? (s.chatId || null) : null });
});

// 3. POLLING — прокси сам опрашивает Telegram (webhook не работает на Amvera)
let tgOffset = 0;
async function tgPoll() {
  const TG_TOKEN = process.env.TG_BOT_TOKEN;
  if (!TG_TOKEN) return;
  try {
    const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/getUpdates?offset=' + tgOffset + '&timeout=20', {
      signal: AbortSignal.timeout(25000)
    });
    const data = await r.json();
    if (!data.ok || !data.result) return;
    for (const update of data.result) {
      tgOffset = update.update_id + 1;
      await tgHandleUpdate(update, TG_TOKEN);
    }
  } catch(e) {
    // таймаут long-polling — нормально
  }
}

async function tgHandleUpdate(update, TG_TOKEN) {
  try {
    const msg = update.message;
    if (!msg) return;
    const chatId = msg.chat && msg.chat.id;
    const SUPPORT_CHAT_ID = process.env.SUPPORT_CHAT_ID;

    // Служебная команда: узнать chat_id текущего чата (для настройки группы поддержки)
    if (msg.text && msg.text.trim() === '/chatid') {
      await tgSend(TG_TOKEN, chatId, 'chat_id этого чата: ' + chatId);
      return;
    }

    // Ответ оператора из группы поддержки → пересылаем клиенту
    if (SUPPORT_CHAT_ID && String(chatId) === String(SUPPORT_CHAT_ID) && msg.reply_to_message) {
      const quoted = msg.reply_to_message.text || '';
      const m = quoted.match(/#from:(\d+)/);
      if (m && msg.text) {
        await tgSend(TG_TOKEN, m[1], '💬 Поддержка Компас:\n\n' + msg.text);
        await tgSend(TG_TOKEN, chatId, '✅ Отправлено клиенту');
      }
      return;
    }

    if (msg.text && msg.text.startsWith('/start')) {
      const parts = msg.text.split(' ');
      const sessionId = parts[1] || '';
      const s = tgSessions.get(sessionId);
      if (s) s.chatId = chatId;
      await tgSend(TG_TOKEN, chatId,
        'Здравствуйте! Для входа в Компас.Доставка подтвердите свой номер телефона.\n\nНажмите кнопку ниже 👇',
        {
          keyboard: [[{ text: '📱 Поделиться контактом', request_contact: true }]],
          resize_keyboard: true, one_time_keyboard: true
        });
      return;
    }

    if (msg.contact && msg.contact.phone_number) {
      const tgPhone = msg.contact.phone_number.replace(/\D/g, '');
      let matched = null;
      for (const [sid, s] of tgSessions.entries()) {
        if (s.chatId === chatId && s.status === 'pending') { matched = { sid, s }; break; }
      }
      if (!matched) {
        await tgSend(TG_TOKEN, chatId, 'Сессия не найдена. Вернитесь в приложение и начните заново.');
        return;
      }
      if (tgPhone.slice(-10) === matched.s.phone.slice(-10)) {
        matched.s.status = 'confirmed';
        matched.s.tgPhone = tgPhone;
        await tgSend(TG_TOKEN, chatId, '✅ Номер подтверждён! Вход выполнен.\n\nМожете вернуться обратно в приложение. Приятных вам покупок! 🛒', { remove_keyboard: true });
      } else {
        await tgSend(TG_TOKEN, chatId,
          '❌ Номер не совпадает с тем, что вы ввели в приложении.\n\nВы ввели: +' + matched.s.phone +
          '\nВ Telegram: +' + tgPhone + '\n\nПроверьте номер в приложении.', { remove_keyboard: true });
      }
      return;
    }

    // Обычное текстовое сообщение в личке боту = обращение в поддержку
    if (msg.text && msg.chat && msg.chat.type === 'private') {
      if (!SUPPORT_CHAT_ID) return;          // группа поддержки не настроена
      const u = msg.from || {};
      const who = ([u.first_name, u.last_name].filter(Boolean).join(' ') || 'Клиент') +
        (u.username ? ' (@' + u.username + ')' : '');
      await tgSend(TG_TOKEN, SUPPORT_CHAT_ID,
        '📨 Обращение в поддержку\nОт: ' + who + '\n\n' + msg.text +
        '\n\n↩️ Ответьте на это сообщение, чтобы написать клиенту\n#from:' + chatId);
      await tgSend(TG_TOKEN, chatId, '✅ Ваше сообщение получено, оператор скоро ответит.');
      return;
    }
  } catch(e) {
    console.error('TG update error:', e.message);
  }
}

// Запускаем цикл polling ПОСЛЕДОВАТЕЛЬНО: long-poll длится до 20 сек,
// а setInterval(1 сек) запускал ~20 параллельных getUpdates с одинаковым
// offset — одно сообщение от клиента обрабатывалось несколько раз подряд.
(async function tgPollLoop() {
  while (true) {
    await tgPoll();
    await new Promise(r => setTimeout(r, 1000));
  }
})();

// Отправка сообщения в Telegram
async function tgSend(token, chatId, text, replyMarkup) {
  try {
    await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, reply_markup: replyMarkup || undefined })
    });
  } catch(e) { console.error('tgSend:', e.message); }
}


// ── TELEGRAM-УВЕДОМЛЕНИЯ О СТАТУСЕ ЗАКАЗА ──
const MS_API = 'https://api.moysklad.ru/api/remap/1.2';
function msAuthHeaders(json) {
  const h = { 'Authorization': 'Bearer ' + process.env.MS_TOKEN };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

/* ── ОГРАНИЧИТЕЛЬ НАГРУЗКИ НА МОЙСКЛАД ──
   Лимиты API МойСклад на аккаунт: не более 5 одновременных запросов
   и ~45 запросов за 3 секунды. При пике заказов (несколько десятков человек
   одновременно) без ограничителя МойСклад отвечает 429 и часть заказов падала.
   Держим максимум 4 запроса в полёте (остальные ждут очереди) и повторяем
   с нарастающей паузой при 429 (для GET — и при 5xx). POST при 5xx НЕ
   повторяем, чтобы не создать дубль заказа. */
const MS_CONCURRENCY = 4;
let msInFlight = 0;
const msQueue = [];
function msAcquire() {
  if (msInFlight < MS_CONCURRENCY) { msInFlight++; return Promise.resolve(); }
  return new Promise(resolve => msQueue.push(resolve));
}
function msRelease() {
  msInFlight--;
  const next = msQueue.shift();
  if (next) { msInFlight++; next(); }
}
const msSleep = ms => new Promise(r => setTimeout(r, ms));
async function msFetchLimited(url, options) {
  const method = ((options && options.method) || 'GET').toUpperCase();
  await msAcquire();
  try {
    let r = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        r = await fetch(url, options);
      } catch(e) {
        // Сетевой сбой: GET можно повторить, POST — нет (риск дубля)
        if (method === 'GET' && attempt < 2) { await msSleep(700 * (attempt + 1)); continue; }
        throw e;
      }
      const retryable = r.status === 429 || (method === 'GET' && r.status >= 500);
      if (!retryable || attempt === 2) return r;
      await msSleep(700 * (attempt + 1));
    }
    return r;
  } finally {
    msRelease();
  }
}

// meta доп.поля «Telegram chatId» у контрагента — ищем по имени, ID не хардкодим
let _tgAttrMeta = null;
async function getTgChatAttrMeta() {
  if (_tgAttrMeta) return _tgAttrMeta;
  try {
    const r = await msFetchLimited(MS_API + '/entity/counterparty/metadata/attributes', { headers: msAuthHeaders() });
    const data = await r.json();
    const attr = (data.rows || []).find(a => a.name === 'Telegram chatId');
    if (attr) _tgAttrMeta = attr.meta;
    else console.warn('Доп.поле «Telegram chatId» не найдено в МоёмСкладе');
  } catch(e) { console.error('getTgChatAttrMeta:', e.message); }
  return _tgAttrMeta;
}

// Приложение вызывает после входа — сохраняем chatId в контрагента
app.post('/tg/link', async (req, res) => {
  try {
    const clientId = req.body.clientId;
    const chatId   = req.body.chatId;
    if (!clientId || !chatId) return res.status(400).json({ error: 'clientId и chatId обязательны' });
    const meta = await getTgChatAttrMeta();
    if (!meta) return res.status(500).json({ error: 'attr_not_found' });
    const r = await msFetchLimited(MS_API + '/entity/counterparty/' + clientId, {
      method: 'PUT', headers: msAuthHeaders(true),
      body: JSON.stringify({ attributes: [{ meta, value: String(chatId) }] })
    });
    if (!r.ok) {
      const t = await r.text();
      console.warn('tg/link MS error', r.status, t.slice(0, 200));
      return res.status(502).json({ error: 'moysklad_' + r.status });
    }
    console.log('TG link: client', clientId, '→ chat', chatId);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// chatId из контрагента (по его attributes)
function chatIdFromAgent(agent) {
  if (!agent || !agent.attributes) return null;
  const a = agent.attributes.find(x => x.name === 'Telegram chatId');
  return a && a.value ? String(a.value) : null;
}
async function getChatIdForOrder(o) {
  let chatId = chatIdFromAgent(o.agent);          // из expand=agent
  if (chatId) return chatId;
  const href = o.agent && o.agent.meta && o.agent.meta.href;
  if (!href) return null;
  try {                                            // fallback — подтягиваем контрагента целиком
    const r = await fetch(href, { headers: msAuthHeaders() });
    return chatIdFromAgent(await r.json());
  } catch(e) { return null; }
}

// Стадия по названию статуса — та же логика, что в приложении
function stageFromStateName(name) {
  const s = (name || '').toLowerCase();
  if (s.includes('отмен')) return 0;
  if (s.includes('возврат')) return 6;
  if (s.includes('доставлен') || s.includes('выполнен') || s.includes('завершён')) return 4;
  if (s.includes('пути') || s.includes('доставка') || s.includes('курьер')) return 3;
  if (s.includes('сбор')) return 2;
  if (s.includes('подтвердить оплату')) return 5;  // постоплата: собран — ждёт оплаты
  if (s.includes('принят') || s.includes('новый')) return 1;
  return -1;
}

const ORDER_MSG = {
  1: num => `✅ Ваш заказ ${num} принят! Мы скоро начнём его собирать.`,
  2: num => `🛒 Заказ ${num} собирается на складе.`,
  // 3 (В пути) НЕ шлём из наблюдателя — уведомление с контактами курьера уходит при принятии заказа (/order/accept)
  4: num => `✓ Заказ ${num} доставлен. Спасибо, что выбрали Компас.Доставку! 💚`,
  // Постоплата: заказ собран — просим оплатить (кнопка «Оплатить» уже в корзине приложения)
  5: num => `💳 Заказ ${num} собран! Откройте корзину в приложении и оплатите заказ — курьер выедет сразу после оплаты.`,
  0: num => `❌ Заказ ${num} отменён. Если это ошибка — напишите нам.`,
  6: num => `↩️ По заказу ${num} оформлен возврат.`,
};

// Следим за сменой статуса активных заказов и шлём уведомление в Telegram
const orderStageSeen = new Map(); // orderId → последняя замеченная стадия
const maxShipmentSumPending = new Set(); // повторяем сообщение о сумме после временного сбоя
let previousWatchOrderIds = new Set(); // ID из прошлой выборки — для обнаружения удалённых заказов

// Если заказ исчез из последних 100, уточняем его напрямую: удалять карточку можно
// только после подтверждённого 404. Заказ, который просто вышел за пределы выборки, не трогаем.
async function maxReconcileDisappearedOrders(rows) {
  const currentIds = new Set(rows.map(o => o.id));
  const disappeared = [...previousWatchOrderIds].filter(id => !currentIds.has(id));
  const nextIds = new Set(currentIds);
  for (const id of disappeared) {
    try {
      const r = await msFetchLimited(MS_API + '/entity/customerorder/' + id + '?expand=state,agent', { headers: msAuthHeaders() });
      if (r.status === 404) {
        const name = (maxOrderCards[id] || {}).name || id;
        await maxDeleteOrderCard({ id, name });
        orderStageSeen.delete(id);
        console.log('MAX: заказ', name, 'удалён в МойСклад — карточка удалена');
        continue;
      }
      if (r.ok) {
        const o = await r.json();
        if (stageFromStateName(o.state && o.state.name) === 0) {
          await maxDeleteOrderCard(o);
          orderStageSeen.set(id, 0);
          continue;
        }
      }
    } catch(e) {
      console.warn('MAX deleted-order check:', id, e.message);
    }
    // Сетевую ошибку или выпавший из выборки активный заказ проверим ещё раз.
    nextIds.add(id);
  }
  previousWatchOrderIds = nextIds;
}

let orderWatchBaseline = false;   // первый прогон — базовая линия (без рассылки)
// Push сборщикам о новых заказах: помним, о каких уже уведомили
const ST_ACCEPTED = '6b9511c9-02a8-11ed-0a80-073c00232c39';
const ST_DELIVERED = '6b95140d-02a8-11ed-0a80-073c00232c3c'; // ставит курьер (кнопка в MAX)
const pickerNotified = new Set();
let _lastWatch = { at: null, rows: 0, changed: 0, sent: 0, error: null };
async function watchOrderStatuses() {
  // Старые подписки могли быть созданы без авторизации — во время lockdown
  // не отправляем по ним данные заказов и не запускаем рабочие уведомления.
  if (SECURITY_LOCKDOWN || !process.env.MS_TOKEN) return;
  if (!process.env.TG_BOT_TOKEN && !pushEnabled() && !maxEnabled()) return; // ни одного канала уведомлений
  try {
    const r = await msFetchLimited(MS_API + '/entity/customerorder?limit=100&order=updated,desc&expand=state,agent', { headers: msAuthHeaders() });
    const data = await r.json();
    const rows = data.rows || [];
    let changed = 0, sent = 0;
    const pendingNow = []; // для /sborka/pending (нативная служба APK)
    for (const o of rows) {
      const stage = stageFromStateName(o.state && o.state.name);
      const prev  = orderStageSeen.get(o.id);
      orderStageSeen.set(o.id, stage);

      // Push на ТСД сборщиков: заказ впервые стал видимым для сборки
      // (наличные — сразу «Новый»; онлайн — только после оплаты, статус «Оплачен онлайн»)
      const stId = o.state && o.state.id;
      const pickerVisible = stId === ST_ACCEPTED || stId === ST_AUTHORIZED ||
        (stId === ST_NEW && (o.description || '').indexOf('Картой онлайн') === -1);
      if (pickerVisible) pendingNow.push({ id: o.id, name: o.name || '' });
      if (pickerVisible && !pickerNotified.has(o.id)) {
        pickerNotified.add(o.id);
        if (pickerNotified.size > 2000) pickerNotified.clear(); // страховка от роста памяти
        if (orderWatchBaseline) {
          const pn = await sendPushToClient('sborka-pickers', '🔔 Компас.Сборка',
            'Новый заказ ' + (o.name || '') + ' на сборку');
          if (pn) console.log('PUSH sborka: новый заказ', o.name, '×' + pn);
          // Карточка заказа в MAX-канал курьеров с кнопкой «Принять заказ»
          try {
            if (await maxSendNewOrder(o)) console.log('MAX: заказ', o.name, '→ канал курьеров');
          } catch(e) { console.warn('MAX send:', e.message); }
        }
      }

      // Отмена приоритетнее обычных уведомлений. Если удаление ранее не удалось,
      // сохранённая карточка заставит нас повторить попытку на следующем проходе.
      const hasCourierCard = !!((maxOrderCards[o.id] || {}).mid || (maxAccepted[o.id] || {}).msgId);
      if (stage === 0 && (prev !== 0 || hasCourierCard)) {
        try { await maxDeleteOrderCard(o); }
        catch(e) { console.warn('MAX cancel:', e.message); }
      }

      if (!orderWatchBaseline) continue;                  // первый прогон — только запоминаем

      // После сборки сверяем сумму отгрузки не только при смене статуса, но и
      // на следующих проходах: если состав/сумму исправят позже, карточка тоже обновится.
      // При сбое API заказ остаётся в очереди и повторяется на следующем проходе.
      const assemblyDone = stage === 3 || stage === 5;
      if (assemblyDone && hasCourierCard) maxShipmentSumPending.add(o.id);
      if (!assemblyDone) maxShipmentSumPending.delete(o.id);
      if (maxShipmentSumPending.has(o.id)) {
        try {
          await maxNotifyShipmentSum(o);
          maxShipmentSumPending.delete(o.id);
        } catch(e) { console.warn('MAX shipment sum:', o.name, e.message); }
      }

      if (prev === undefined || prev === stage) continue; // нет смены статуса
      changed++;
      const make = ORDER_MSG[stage];
      if (!make) continue;                                // эту стадию не уведомляем
      const text = make(o.name || '');
      if (process.env.TG_BOT_TOKEN) {
        const chatId = await getChatIdForOrder(o);
        if (chatId) {
          await tgSend(process.env.TG_BOT_TOKEN, chatId, text);
          sent++;
          console.log('TG notify:', o.name, '→ stage', stage, 'chat', chatId);
        }
      }
      const pushed = await sendPushToClient(agentIdFromOrder(o), 'Компас.Доставка', text);
      if (pushed) { sent += pushed; console.log('PUSH notify:', o.name, '→ stage', stage, '×' + pushed); }
    }
    await maxReconcileDisappearedOrders(rows);
    orderWatchBaseline = true;
    // Чистим карту от заказов, которые вышли за пределы последних 100 — иначе росла бесконечно
    if (orderStageSeen.size > 500) {
      const alive = new Set(rows.map(o => o.id));
      for (const id of orderStageSeen.keys()) if (!alive.has(id)) orderStageSeen.delete(id);
    }
    pickerPendingCache = { at: Date.now(), orders: pendingNow };
    _lastWatch = { at: new Date().toISOString(), rows: rows.length, changed, sent, error: rows.length ? null : 'no rows' };
  } catch(e) {
    _lastWatch = { at: new Date().toISOString(), rows: 0, changed: 0, sent: 0, error: e.message };
    console.error('watchOrderStatuses:', e.message);
  }
}
setInterval(watchOrderStatuses, 30000);
// Внешние рабочие операции закрыты — старые callback-кнопки MAX тоже не должны
// принимать/завершать заказы до появления серверной авторизации сотрудников.
if (!SECURITY_LOCKDOWN) maxPollLoop();

// MAX-бот каталога для покупателей (отдельный токен, только публичные цены/остатки)
if (process.env.MAX_CATALOG_BOT_TOKEN) {
  try {
    require('./max-catalog-bot').start({
      token: process.env.MAX_CATALOG_BOT_TOKEN,
      getCatalog: () => (priceCatalogCache && priceCatalogCache.payload) || null,
      getStock: () => (priceStockCache && priceStockCache.payload) || null,
    });
  } catch (e) { console.warn('MAX catalog bot:', e.message); }
}

// ── СТОРОЖ БРОШЕННЫХ ОПЛАТ ──
// Заказ создаётся в МС до оплаты (иначе при сбое возврата из банка были бы «деньги без заказа»).
// Если клиент ушёл со страницы оплаты и не вернулся, приложение его не отменит — делаем это здесь:
// «Новый» + «Картой онлайн» → оплачен у банка = ставим «Оплачен онлайн»; не оплачен за 25 мин = отменяем.
const ST_NEW        = '6b950fea-02a8-11ed-0a80-073c00232c38';
const ST_AUTHORIZED = 'beee8bc0-5a0d-11f1-0a80-1ae90004ebf1';
const ST_PAID       = 'bef10ed6-5a0d-11f1-0a80-1ae90004ebf4';
// Постоплата: «Подтвердить оплату» — заказ собран, ждёт оплаты клиентом
const ST_CONFIRM_PAY = 'c97e6308-5f8e-11f1-0a80-10ed00018c22';
// Метка постоплаты в описании заказа (НЕ содержит «Картой онлайн» — иначе
// сборщик и табло скрывали бы такие заказы как неоплаченные)
const POSTPAY_MARK = 'Онлайн после сборки';
async function msSetOrderState(orderId, stateId) {
  const r = await msFetchLimited(MS_API + '/entity/customerorder/' + orderId, {
    method: 'PUT', headers: msAuthHeaders(true),
    body: JSON.stringify({ state: { meta: {
      href: MS_API + '/entity/customerorder/metadata/states/' + stateId,
      type: 'state', mediaType: 'application/json'
    } } })
  });
  if (!r.ok) console.warn('msSetOrderState', orderId, '→', stateId, 'HTTP', r.status);
  return r.ok;
}
let _abandonedBusy = false;
async function reconcileAbandonedPayments() {
  // Старая сверка не проверяет сумму и валюту платежа. До исправления этого
  // правила она не должна сама переводить заказы в оплаченные/к курьеру.
  if (SECURITY_LOCKDOWN || _abandonedBusy || !process.env.MS_TOKEN) return;
  let creds; try { creds = alfaCredentials(); } catch(e) { return; }
  _abandonedBusy = true;
  try {
    const r = await msFetchLimited(MS_API + '/entity/customerorder?limit=50&order=created,desc&expand=state', { headers: msAuthHeaders() });
    const rows = (await r.json()).rows || [];
    const now = Date.now();
    for (const o of rows) {
      const stId = o.state && o.state.id;
      const desc = o.description || '';

      // ── ПОСТОПЛАТА: заказ собран и ждёт оплаты («Подтвердить оплату») ──
      // Клиент мог оплатить и не вернуться в приложение — сверяемся с банком
      if (stId === ST_CONFIRM_PAY) {
        const attr = (o.attributes || []).find(a => a.name === 'Alfa orderId');
        const alfaOrderId = parseAlfaAttr(attr && attr.value).id;
        // Проверяем ВСЕ известные платежи заказа: и привязанный в атрибуте,
        // и последний из карты регистраций — клиент мог открыть оплату дважды
        // и оплатить «не ту» страницу (атрибут тогда смотрит на протухший платёж)
        const idsToCheck = [];
        if (alfaOrderId) idsToCheck.push(alfaOrderId);
        const mapEntry = payMap[o.id];
        if (mapEntry && mapEntry.alfaOrderId && idsToCheck.indexOf(mapEntry.alfaOrderId) === -1) idsToCheck.push(mapEntry.alfaOrderId);
        if (!idsToCheck.length) continue; // клиент ещё не нажимал «Оплатить» — ждём
        let paidAny = false;
        for (const pid of idsToCheck) {
          try {
            const stRes = await fetch(ALFA_API + '/getOrderStatusExtended.do', {
              method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ orderId: pid, ...creds }).toString()
            });
            const st = await stRes.json();
            const os = st.orderStatus ?? st.OrderStatus;
            if (os === 2) { paidAny = true; break; }
          } catch(e) { console.warn('POSTPAY status check', pid, e.message); }
        }
        if (paidAny) { // одностадийная оплата прошла — отмечаем и СРАЗУ передаём курьеру,
          // не дожидаясь следующего цикла (иначе заказ минуту «висит» в «Оплачен онлайн»)
          await msSetOrderState(o.id, ST_PAID);
          console.log('POSTPAY paid:', o.name, '→ PAID');
          try {
            const od = await (await msFetchLimited(MS_API + '/entity/customerorder/' + o.id + '?expand=demands', { headers: msAuthHeaders() })).json();
            if (od && (od.demands || []).length) {
              await msSetOrderState(o.id, ST_COURIER);
              console.log('POSTPAY handoff:', o.name, '→ COURIER');
            }
          } catch(e) { console.warn('POSTPAY handoff check:', o.name, e.message); }
        }
        // платёж не состоялся: клиент может нажать «Оплатить» ещё раз,
        // заказ НЕ отменяем автоматически (он уже собран, товар списан отгрузкой)
        continue;
      }

      // ── ПОСТОПЛАТА: оплаченный собранный заказ автоматически уходит курьеру ──
      if (stId === ST_PAID && desc.indexOf(POSTPAY_MARK) !== -1) {
        // Страховка: передаём курьеру только если есть отгрузка (заказ точно собран)
        try {
          const od = await (await msFetchLimited(MS_API + '/entity/customerorder/' + o.id + '?expand=demands', { headers: msAuthHeaders() })).json();
          if (od && (od.demands || []).length) {
            await msSetOrderState(o.id, ST_COURIER);
            console.log('POSTPAY handoff:', o.name, '→ COURIER');
          }
        } catch(e) { console.warn('POSTPAY handoff check:', o.name, e.message); }
        continue;
      }

      if (stId !== ST_NEW) continue;                                         // только «Новый»
      if (desc.indexOf('Картой онлайн') === -1) continue;                    // наличные и постоплату не трогаем
      const attr = (o.attributes || []).find(a => a.name === 'Alfa orderId');
      const alfaOrderId = parseAlfaAttr(attr && attr.value).id; // формат "orderId|baseAmount"
      if (!alfaOrderId) continue;                                            // платёж не привязан — не рискуем
      const created = Date.parse((o.created || '').replace(' ', 'T') + '+03:00'); // время МС — московское
      const ageMin = created ? (now - created) / 60000 : 0;
      if (ageMin < 2) continue;                                              // даём оплате завершиться
      const stRes = await fetch(ALFA_API + '/getOrderStatusExtended.do', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ orderId: alfaOrderId, ...creds }).toString()
      });
      const st = await stRes.json();
      const os = st.orderStatus ?? st.OrderStatus;
      if (os === 1 || os === 2) {
        // оплачен, но клиент не вернулся в приложение — отмечаем оплату сами
        await msSetOrderState(o.id, os === 2 ? ST_PAID : ST_AUTHORIZED);
        console.log('ABANDONED paid:', o.name, '→', os === 2 ? 'PAID' : 'AUTHORIZED');
      } else if (ageMin >= 25 && (os === 0 || os === 3 || os === 6)) {
        // сессия оплаты (20 мин) истекла, платежа нет — заказ не состоялся
        await msSetOrderState(o.id, CANCELLED_STATE);
        console.log('ABANDONED cancel:', o.name, 'alfa status', os);
      }
    }
  } catch(e) {
    console.warn('reconcileAbandonedPayments:', e.message);
  } finally { _abandonedBusy = false; }
}
setInterval(reconcileAbandonedPayments, 60000);

// Диагностика уведомлений доступна только с DIAG_KEY в заголовке x-diag-key.
app.get('/tg/debug', async (req, res) => {
  if (!diagGate(req, res)) return;
  var sborka = getSborkaUsers();
  const out = {
    baseline: orderWatchBaseline,
    trackedOrders: orderStageSeen.size,
    attrFound: !!_tgAttrMeta,
    hasBotToken: !!process.env.TG_BOT_TOKEN,
    sborkaUsersCount: Object.keys(sborka).length,        // сколько сборщиков реально загружено
    sborkaPinLengths: Object.keys(sborka).map(p => p.length), // длины PIN (5 = кавычка попала в значение)
    sborkaEnvKeys: Object.keys(process.env).filter(k => k.toUpperCase().indexOf('SBORKA') === 0), // имена SBORKA*-переменных (без значений)
    lastWatch: _lastWatch
  };
  res.json(out);
});


// ── ВХОД СБОРЩИКОВ ПО PIN ──
// Сборщики хранятся в env SBORKA_USERS в формате: PIN:Имя,PIN:Имя
// Пример: 1234:Иван Петров,5678:Мария Сидорова
// Разбор пользователей из env: одна переменная со списком через запятую ИЛИ
// отдельные переменные с префиксом (SBORKA_USER1, COURIER_USER1, ...). Формат PIN:Имя.
function parseUsersFrom(singleEnv, prefix) {
  const users = {};
  function addPair(raw) {
    const [pin, ...nameParts] = (raw || '').split(':');
    if (pin && pin.trim() && nameParts.length) users[pin.trim()] = nameParts.join(':').trim();
  }
  (process.env[singleEnv] || '').split(',').forEach(addPair);
  Object.keys(process.env).forEach(function(key) {
    if (key.indexOf(prefix) === 0 && key !== singleEnv) addPair(process.env[key]);
  });
  return users;
}
function getSborkaUsers()  { return parseUsersFrom('SBORKA_USERS',  'SBORKA_USER');  }
function getCourierUsers() { return parseUsersFrom('COURIER_USERS', 'COURIER_USER'); }

const sborkaLoginAttempts = new Map(); // ip → { n, t } — анти-перебор PIN
app.post('/sborka/login', (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || '';
  const now = Date.now();
  const a = sborkaLoginAttempts.get(ip) || { n: 0, t: now };
  if (now - a.t > 15 * 60000) { a.n = 0; a.t = now; }
  if (a.n >= 10) return res.status(429).json({ error: 'Слишком много попыток. Подождите 15 минут.' });
  const pin = (req.body.pin || '').trim();
  const pickers = getSborkaUsers();
  const couriers = getCourierUsers();
  const role = pickers[pin] ? 'picker' : (couriers[pin] ? 'courier' : null);
  const name = role === 'picker' ? pickers[pin] : (role === 'courier' ? couriers[pin] : null);
  if (role) {
    a.n = 0;
    sborkaLoginAttempts.set(ip, a);
    const sessionToken = createAppSession({ kind: 'staff', role, name });
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true, name, role, sessionToken });
  }
  a.n++;
  sborkaLoginAttempts.set(ip, a);
  res.status(401).json({ error: 'Неверный PIN-код' });
});
app.get('/api/v2/staff/session', requireStaff, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, name: req.appSession.name, role: req.appSession.role });
});

/* ── ПУБЛИЧНЫЙ ПРАЙС-ЛИСТ ──────────────────────────────────────────────
   /price/catalog — названия и актуальные цены, кэш 60 секунд.
   /price/stock   — только признак наличия на складе «Компас.Доставка», кэш 10 секунд.
   Запросы посетителей НЕ идут напрямую в МойСклад: отдаётся готовый снапшот,
   а обновление выполняется в фоне одним процессом (in-flight дедупликация).
   При сбое МойСклад продолжаем отдавать последний корректный снапшот.
   ?v=<version> — если версия не изменилась, ответ 304 без тела (экономит трафик). */
const PRICE_STORE_ID = process.env.PRICE_STORE_ID || '6b6acb8d-02a8-11ed-0a80-073c00232c14';
const PRICE_TYPE_ID = process.env.PRICE_TYPE_ID || '6b6b9d45-02a8-11ed-0a80-073c00232c1a';
const PRICE_MS_API = (process.env.MS_API_BASE || MS_API).replace(/\/+$/, '');
const PRICE_CATALOG_TTL = Math.max(15000, parseInt(process.env.PRICE_CATALOG_TTL_MS || '60000', 10));
const PRICE_STOCK_TTL = Math.max(1000, parseInt(process.env.PRICE_STOCK_TTL_MS || '10000', 10));
const PRICE_SNAPSHOT_FILE = process.env.PRICE_SNAPSHOT_FILE ||
  (fs.existsSync('/data') ? '/data/price-snapshot.json' : __dirname + '/price-snapshot.json');
let priceCatalogCache = null;
let priceStockCache = null;
let priceCatalogPending = null;
let priceStockPending = null;
let priceCatalogError = '';
let priceStockError = '';
// Диагностика обновлений для /price/health: сколько попыток, когда последний
// успех, когда и какая была последняя ошибка. 16.11.2026 прайс молча замёрз
// на сутки — с этими полями такое видно сразу.
const priceStats = {
  catalog: { attempts: 0, lastOkAt: null, lastErrorAt: null },
  stock:   { attempts: 0, lastOkAt: null, lastErrorAt: null }
};

function priceVersion(data) {
  return crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex').slice(0, 16);
}
function priceWrap(payload) {
  const body = JSON.stringify(payload);
  let gz = null;
  try { gz = zlib.gzipSync(body, { level: 6 }); } catch(e) {}
  return { payload, body, gz };
}
function pricePersist() {
  try {
    const data = JSON.stringify({
      catalog: priceCatalogCache && priceCatalogCache.payload,
      stock: priceStockCache && priceStockCache.payload
    });
    const tmp = PRICE_SNAPSHOT_FILE + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, PRICE_SNAPSHOT_FILE);
  } catch(e) { console.warn('PRICE snapshot save:', e.message); }
}
try {
  const saved = JSON.parse(fs.readFileSync(PRICE_SNAPSHOT_FILE, 'utf8'));
  if (saved.catalog && Array.isArray(saved.catalog.items) && saved.catalog.version) {
    priceCatalogCache = priceWrap(saved.catalog);
  }
  if (saved.stock && saved.stock.items && typeof saved.stock.items === 'object' && saved.stock.version) {
    priceStockCache = priceWrap(saved.stock);
  }
  console.log('PRICE snapshot loaded:', priceCatalogCache ? priceCatalogCache.payload.items.length : 0, 'items');
} catch(e) {}

async function priceMsPage(path, offset) {
  const sep = path.includes('?') ? '&' : '?';
  const url = PRICE_MS_API + path + sep + 'limit=1000&offset=' + (offset || 0);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await msFetchLimited(url, { headers: msAuthHeaders(), signal: ctrl.signal });
    if (!r.ok) {
      const text = await r.text();
      throw new Error('МойСклад HTTP ' + r.status + ': ' + text.slice(0, 120));
    }
    return r.json();
  } finally { clearTimeout(timer); }
}
async function priceMsAll(path) {
  const first = await priceMsPage(path, 0);
  const rows = (first.rows || []).slice();
  const total = (first.meta && first.meta.size) || rows.length;
  const offsets = [];
  for (let offset = 1000; offset < total; offset += 1000) offsets.push(offset);
  // Не более двух тяжёлых страниц параллельно; общий лимитер МойСклад тоже действует.
  for (let i = 0; i < offsets.length; i += 2) {
    const parts = await Promise.all(offsets.slice(i, i + 2).map(offset => priceMsPage(path, offset)));
    parts.forEach(part => rows.push(...(part.rows || [])));
  }
  return rows;
}
function priceHrefId(meta) {
  return ((meta && meta.href) || '').split('/').pop().split('?')[0];
}
function priceUuid(meta) {
  const uuid = ((meta && meta.uuidHref) || '').split('id=').pop().split('?')[0];
  return uuid || priceHrefId(meta);
}
function priceSaleMap(rows) {
  const map = {};
  (rows || []).forEach(d => {
    if (d.active === false || d.allProducts) return;
    const items = Array.isArray(d.assortment) ? d.assortment : [];
    if (!items.length) return;
    let percent = parseFloat(d.discount != null ? d.discount : d.discountPercent) || 0;
    if (!percent) {
      const m = (d.name || '').match(/(\d+)\s*%/);
      if (m) percent = parseFloat(m[1]);
    }
    const special = d.specialPrice && (d.specialPrice.value || 0) > 0 ? d.specialPrice.value / 100 : 0;
    items.forEach(a => {
      const id = priceHrefId(a.meta);
      const uuid = priceUuid(a.meta);
      [id, uuid].filter(Boolean).forEach(key => {
        if (!map[key] || percent > map[key].percent) map[key] = { percent, special, name: String(d.name || '') };
      });
    });
  });
  return map;
}
async function priceLoadCatalog() {
  const [assortment, discounts] = await Promise.all([
    priceMsAll('/entity/assortment?expand=productFolder,salePrices,salePrices.priceType'),
    priceMsAll('/entity/discount')
  ]);
  const saleMap = priceSaleMap(discounts);
  const items = [];
  assortment.forEach(p => {
    if (p.archived === true || (p.meta && p.meta.type === 'service')) return;
    const id = priceUuid(p.meta);
    const hrefId = priceHrefId(p.meta) || id;
    if (!id) return;
    // Публичный прайс использует только заполненное «Название для приложения».
    // Складское сокращённое наименование не подставляем даже как временный fallback.
    let name = '';
    (p.attributes || []).forEach(a => {
      if (a.name === 'Название для приложения' && String(a.value || '').trim()) {
        name = String(a.value).replace(/\s+/g, ' ').trim();
      }
    });
    if (!name) return;
    const categoryPath = String(p.pathName || (p.productFolder && p.productFolder.pathName) || '')
      .split('/').map(part => part.trim()).filter(Boolean);
    const category = categoryPath[0] || 'Без категории';
    const subcategory = categoryPath.slice(1).join(' → ');
    let price = 0;
    if (Array.isArray(p.salePrices) && p.salePrices.length) {
      const retail = p.salePrices.find(sp => priceHrefId(sp.priceType && sp.priceType.meta) === PRICE_TYPE_ID) || p.salePrices[0];
      price = (retail.value || 0) / 100;
    }
    const originalPrice = price;
    const discount = saleMap[hrefId] || saleMap[id];
    if (discount && price > 0) {
      const discounted = discount.special > 0 ? discount.special :
        (discount.percent > 0 ? Math.round(price * (1 - discount.percent / 100)) : 0);
      if (discounted > 0 && discounted < price) price = discounted;
    }
    items.push({
      id, hrefId, name, sourceName: String(p.name || ''), category, subcategory,
      article: String(p.article || '').trim(),
      originalPrice: Math.round(originalPrice * 100) / 100,
      price: Math.round(price * 100) / 100,
      discountPercent: discount ? discount.percent : 0,
      discountName: discount ? discount.name : ''
    });
  });
  if (!items.length) throw new Error('МойСклад вернул пустой каталог');
  items.sort((a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base' }));
  return items;
}
async function priceLoadStock() {
  const rows = await priceMsAll('/report/stock/bystore');
  const quantities = {};
  rows.forEach(row => {
    const storeRow = (row.stockByStore || []).find(s => priceHrefId(s.meta) === PRICE_STORE_ID);
    // Наличие для покупателя = физический остаток минус резерв под заказы:
    // полностью зарезервированный товар не должен светиться в прайсе.
    const qty = storeRow ? Math.max(0, (parseFloat(storeRow.stock) || 0) - (parseFloat(storeRow.reserve) || 0)) : 0;
    [priceUuid(row.meta), priceHrefId(row.meta)].filter(Boolean).forEach(id => {
      quantities[id] = (quantities[id] || 0) + qty;
    });
    const name = String(row.name || '');
    if (name) quantities['name:' + name] = (quantities['name:' + name] || 0) + qty;
  });
  const items = {};
  Object.keys(quantities).forEach(id => { items[id] = quantities[id] > 0; });
  return items;
}
// Жёсткий таймаут на загрузку данных МойСклад: 16.11.2026 фоновое обновление
// зависло навсегда (pending-promise не завершился и не упал), и прайс замёрз
// на сутки без единой ошибки в /price/health. Теперь загрузка обязана
// завершиться: либо данными, либо видимой ошибкой — и цикл пойдёт дальше.
const PRICE_LOAD_TIMEOUT_MS = Math.max(30000, parseInt(process.env.PRICE_LOAD_TIMEOUT_MS || '120000', 10));
function priceLoadWithTimeout(isCatalog) {
  const loader = isCatalog ? priceLoadCatalog() : priceLoadStock();
  return Promise.race([
    loader,
    msSleep(PRICE_LOAD_TIMEOUT_MS).then(() => {
      throw new Error('МойСклад не ответил за ' + Math.round(PRICE_LOAD_TIMEOUT_MS / 1000) + ' с (таймаут загрузки прайса)');
    })
  ]);
}
function priceRefresh(kind, force) {
  const isCatalog = kind === 'catalog';
  let cache = isCatalog ? priceCatalogCache : priceStockCache;
  const pending = isCatalog ? priceCatalogPending : priceStockPending;
  const ttl = isCatalog ? PRICE_CATALOG_TTL : PRICE_STOCK_TTL;
  if (!force && cache && Date.now() - cache.payload.checkedAt < ttl) return Promise.resolve();
  if (pending) return pending;
  const stats = isCatalog ? priceStats.catalog : priceStats.stock;
  stats.attempts++;
  const p = (async () => {
    const items = await priceLoadWithTimeout(isCatalog);
    const version = priceVersion(items);
    const now = Date.now();
    cache = isCatalog ? priceCatalogCache : priceStockCache;
    if (cache && cache.payload.version === version) {
      // Данные не изменились: версия остаётся, клиенты продолжат получать 304.
      cache.payload.checkedAt = now;
    } else {
      const payload = {
        version,
        updatedAt: new Date(now).toISOString(),
        checkedAt: now,
        items
      };
      if (isCatalog) priceCatalogCache = priceWrap(payload);
      else priceStockCache = priceWrap(payload);
      pricePersist();
      console.log('PRICE', kind, 'updated:', version, 'entries:', Array.isArray(items) ? items.length : Object.keys(items).length);
    }
    if (isCatalog) priceCatalogError = '';
    else priceStockError = '';
    stats.lastOkAt = new Date(now).toISOString();
  })().catch(e => {
    // Важно: старый кэш НЕ очищаем — посетители не увидят пустую страницу.
    if (isCatalog) priceCatalogError = e.message;
    else priceStockError = e.message;
    stats.lastErrorAt = new Date().toISOString();
    console.warn('PRICE', kind, 'refresh failed:', e.message);
  }).finally(() => {
    // Снимаем блокировку, только если pending — всё ещё НАШ запрос,
    // чтобы случайно не сбросить более свежий.
    if (isCatalog) { if (priceCatalogPending === p) priceCatalogPending = null; }
    else { if (priceStockPending === p) priceStockPending = null; }
  });
  if (isCatalog) priceCatalogPending = p;
  else priceStockPending = p;
  return p;
}
async function priceSend(req, res, kind) {
  const isCatalog = kind === 'catalog';
  let cache = isCatalog ? priceCatalogCache : priceStockCache;
  const refreshing = priceRefresh(kind, false);
  if (!cache) {
    // Только самый первый холодный запрос ждёт коротко; дальше работает снапшот.
    await Promise.race([refreshing, msSleep(12000)]);
    cache = isCatalog ? priceCatalogCache : priceStockCache;
  }
  if (!cache) {
    res.header('Retry-After', '3');
    return res.status(503).json({ error: 'price_warming', message: 'Прайс обновляется, повторите через несколько секунд' });
  }
  if (req.query.v && String(req.query.v) === cache.payload.version) {
    return res.status(304).end();
  }
  res.header('Cache-Control', 'no-store');
  res.header('Content-Type', 'application/json; charset=utf-8');
  res.header('Vary', 'Accept-Encoding');
  if (cache.gz && clientAcceptsGzip(req)) {
    return res.header('Content-Encoding', 'gzip').send(cache.gz);
  }
  return res.send(cache.body);
}
app.get('/price/catalog', (req, res) => priceSend(req, res, 'catalog'));
app.get('/price/stock', (req, res) => priceSend(req, res, 'stock'));

app.get('/price/health', (req, res) => res.json({
  ok: !!(priceCatalogCache && priceStockCache),
  catalogCount: priceCatalogCache ? priceCatalogCache.payload.items.length : 0,
  stockCount: priceStockCache ? Object.keys(priceStockCache.payload.items).length : 0,
  catalogVersion: priceCatalogCache && priceCatalogCache.payload.version,
  stockVersion: priceStockCache && priceStockCache.payload.version,
  catalogUpdatedAt: priceCatalogCache && priceCatalogCache.payload.updatedAt,
  stockUpdatedAt: priceStockCache && priceStockCache.payload.updatedAt,
  catalogError: priceCatalogError || null,
  stockError: priceStockError || null,
  catalogStats: priceStats.catalog,
  stockStats: priceStats.stock,
  refreshing: { catalog: !!priceCatalogPending, stock: !!priceStockPending },
  store: 'Компас.Доставка'
}));
// Ручной перезапуск обновления прайса. Данные публичные, ключ не нужен.
// Полезно после списаний и приходов, чтобы не ждать TTL. ?kind=stock|catalog
app.get('/price/refresh', async (req, res) => {
  const kind = String(req.query.kind || 'both');
  const jobs = [];
  if (kind === 'both' || kind === 'catalog') jobs.push(priceRefresh('catalog', true));
  if (kind === 'both' || kind === 'stock') jobs.push(priceRefresh('stock', true));
  if (!jobs.length) return res.status(400).json({ error: 'kind: stock | catalog | both' });
  // Загрузка из МойСклад может занять десятки секунд — не держим HTTP-ответ дольше.
  await Promise.race([Promise.all(jobs), msSleep(30000)]);
  res.json({
    ok: !priceCatalogError && !priceStockError,
    catalogVersion: priceCatalogCache && priceCatalogCache.payload.version,
    stockVersion: priceStockCache && priceStockCache.payload.version,
    catalogUpdatedAt: priceCatalogCache && priceCatalogCache.payload.updatedAt,
    stockUpdatedAt: priceStockCache && priceStockCache.payload.updatedAt,
    catalogError: priceCatalogError || null,
    stockError: priceStockError || null
  });
});
// Фоновые часы: TTL проверяется каждые 3 секунды, сами данные обновляются реже.
setInterval(() => { priceRefresh('catalog', false); }, 3000);
setInterval(() => { priceRefresh('stock', false); }, 3000);
priceRefresh('catalog', true);
priceRefresh('stock', true);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Kompas Proxy running on port ' + PORT));
