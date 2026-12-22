/**
 * SMS Duo 接码订单服务 — Cloudflare Pages Functions 版本
 * 路径：functions/api/[[path]].js，接管 /api/* 请求。
 * 上游：https://www.smsduo.com，认证请求头 X-Api-Key。
 * 存储：D1（优先）或 KV，绑定名不限，表 orders 自动创建。
 * 环境变量：API_KEY、ADMIN_PASSWORD，可选 API_BASE、PUBLIC_BASE_URL。
 */

const CATALOG_CACHE_TTL = 60 * 1000;
const catalogCache = new Map();
const orderLocks = new Set();
const NUMBER_TTL_SECONDS = 180;
const NUMBER_TTL_MS = NUMBER_TTL_SECONDS * 1000;
const NUMBER_TIMEOUT_MSG = '超过 180 秒未收到短信，号码已自动停用';

/* ------------------------------ 基础工具 ------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function getConfig(env) {
  return {
    apiBase: String(env.API_BASE || 'https://www.smsduo.com').replace(/\/+$/, ''),
    apiKey: String(env.API_KEY || '').trim(),
    adminPassword: env.ADMIN_PASSWORD || 'admin123',
    publicBaseUrl: String(env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  };
}

function timingSafeEqualText(a, b) {
  const ea = new TextEncoder().encode(String(a || ''));
  const eb = new TextEncoder().encode(String(b || ''));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

function randomId() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function getBaseUrl(req, env) {
  const cfg = getConfig(env);
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl;
  return new URL(req.url).origin;
}

function isExpired(order) {
  return !!(order.expiresAt && Date.now() > order.expiresAt);
}

function remainingUses(order) {
  return Math.max(0, (order.totalUses || 0) - (order.usedUses || 0));
}

// 每个号码从获取成功起只有 180 秒有效期；到期未收到短信则自动停用（仅本系统停用并停止轮询，上游无释放接口）
function recordDeadlineAt(record) {
  const t = Number(record && record.acquiredAt) || 0;
  return t > 0 ? t + NUMBER_TTL_MS : 0;
}

function expireTimedOutRecords(order, now = Date.now()) {
  let changed = false;
  for (const r of (order && order.records) || []) {
    if (r.status !== 'waiting') continue;
    const deadline = recordDeadlineAt(r);
    if (deadline && now >= deadline) {
      r.status = 'expired';
      r.expiredAt = now;
      r.errorMsg = r.errorMsg || NUMBER_TIMEOUT_MSG;
      changed = true;
    }
  }
  if (changed) order.lastActionAt = now;
  return changed;
}

// 卡片类型：对应 SMS Duo 接口的 type 参数（1 首次激活 / 2 重启卡 / 3 续期卡）
const CARD_TYPE_LABELS = { 1: '首次激活', 2: '重启卡', 3: '续期卡' };
function normalizeCardType(v) {
  const n = Number(v);
  return (n === 2 || n === 3) ? n : 1;
}

async function withOrderLock(orderId, fn) {
  if (orderLocks.has(orderId)) {
    const err = new Error('操作进行中，请稍后再试');
    err.statusCode = 429;
    throw err;
  }
  orderLocks.add(orderId);
  try {
    return await fn();
  } finally {
    orderLocks.delete(orderId);
  }
}

/* ------------------------------ 存储层（D1 优先，兼容 KV） ------------------------------ */

const isD1 = (b) => !!b && typeof b === 'object' && typeof b.fetch !== 'function'
  && typeof b.prepare === 'function' && typeof b.batch === 'function' && typeof b.exec === 'function' && typeof b.dump === 'function';
const isKV = (b) => !!b && typeof b === 'object' && typeof b.fetch !== 'function'
  && typeof b.get === 'function' && typeof b.put === 'function' && typeof b.list === 'function' && typeof b.prepare !== 'function';
const NO_STORE_MSG = '服务端未绑定存储：请在 Cloudflare Pages 的绑定里添加 D1 数据库（或 KV 命名空间），变量名建议填 ORDERS，然后重新部署';

function resolveStore(env) {
  if (!env) return null;
  const prefer = ['ORDERS', 'DB', 'D1', 'DATABASE', 'orders', 'db', 'd1'];
  for (const name of prefer) if (isD1(env[name])) return env[name];
  for (const name of prefer) if (isKV(env[name])) return env[name];
  const values = Object.entries(env).filter(([name]) => name !== 'ASSETS').map(([, b]) => b);
  return values.find(isD1) || values.find(isKV) || null;
}

const D1_ORDERS_SCHEMA = 'CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)';
const D1_SETTINGS_SCHEMA = 'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)';
let d1SchemaReady = false;

// 自动建表 + 修复旧表结构（例如 orders 表存在但缺少 data/created_at 列时自动补列）
async function ensureD1Schema(db) {
  if (d1SchemaReady) return;
  await db.prepare(D1_ORDERS_SCHEMA).run();
  await db.prepare(D1_SETTINGS_SCHEMA).run();
  let cols = new Set();
  try {
    const info = await db.prepare('PRAGMA table_info(orders)').all();
    cols = new Set(((info && info.results) || []).map((r) => r && r.name).filter(Boolean));
  } catch (e) {
    console.error('[d1] 读取 orders 表结构失败:', e && e.message ? e.message : e);
  }
  if (!cols.has('id')) {
    // 表结构与预期完全不同（没有 id 主键）：改名备份后重建，避免数据丢失
    const backup = 'orders_backup_' + Date.now();
    console.warn('[d1] orders 表结构不兼容（缺少 id 列），已改名为 ' + backup + ' 并重建');
    await db.prepare('ALTER TABLE orders RENAME TO ' + backup).run();
    await db.prepare(D1_ORDERS_SCHEMA).run();
  } else {
    if (!cols.has('data')) await db.prepare('ALTER TABLE orders ADD COLUMN data TEXT').run();
    if (!cols.has('created_at')) await db.prepare('ALTER TABLE orders ADD COLUMN created_at INTEGER DEFAULT 0').run();
  }
  d1SchemaReady = true;
}

const settingKey = (k) => `setting:${k}`;

async function getSetting(env, key) {
  const store = resolveStore(env);
  if (isD1(store)) {
    await ensureD1Schema(store);
    const row = await store.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
    return row && typeof row.value === 'string' ? row.value : '';
  }
  if (isKV(store)) {
    const raw = await store.get(settingKey(key));
    return raw ? String(raw) : '';
  }
  return '';
}

async function setSetting(env, key, value) {
  const store = resolveStore(env);
  const text = String(value === undefined || value === null ? '' : value);
  if (isD1(store)) {
    await ensureD1Schema(store);
    if (!text) {
      await store.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
      return;
    }
    await store.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
    ).bind(key, text, Date.now()).run();
    return;
  }
  if (isKV(store)) {
    if (!text) {
      await store.delete(settingKey(key));
      return;
    }
    await store.put(settingKey(key), text);
    return;
  }
  throw new Error(NO_STORE_MSG);
}

// API 密钥优先级：管理台保存的密钥（存储） > 环境变量 API_KEY
async function getApiKeyInfo(env) {
  const cfg = getConfig(env);
  try {
    const stored = String(await getSetting(env, 'api_key') || '').trim();
    if (stored) return { key: stored, source: 'store' };
  } catch (e) {
    console.error('[settings] 读取 API 密钥失败:', e && e.message ? e.message : e);
  }
  if (cfg.apiKey) return { key: cfg.apiKey, source: 'env' };
  return { key: '', source: 'none' };
}

function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 1) + '••••' + s.slice(-1);
  return s.slice(0, 4) + '••••••' + s.slice(-4);
}

const orderKey = (id) => `order:${id}`;

async function getOrder(env, id) {
  const store = resolveStore(env);
  if (isD1(store)) {
    await ensureD1Schema(store);
    const row = await store.prepare('SELECT data FROM orders WHERE id = ?').bind(id).first();
    if (!row) return null;
    try { return JSON.parse(row.data); } catch (e) { return null; }
  }
  if (isKV(store)) {
    const raw = await store.get(orderKey(id));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  throw new Error(NO_STORE_MSG);
}

async function putOrder(env, order) {
  const store = resolveStore(env);
  const text = JSON.stringify(order);
  if (isD1(store)) {
    await ensureD1Schema(store);
    await store.prepare(
      'INSERT INTO orders (id, data, created_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET data = excluded.data, created_at = excluded.created_at'
    ).bind(order.id, text, order.createdAt || Date.now()).run();
    return;
  }
  if (isKV(store)) {
    await store.put(orderKey(order.id), text);
    return;
  }
  throw new Error(NO_STORE_MSG);
}

async function deleteOrder(env, id) {
  const store = resolveStore(env);
  if (isD1(store)) {
    await ensureD1Schema(store);
    await store.prepare('DELETE FROM orders WHERE id = ?').bind(id).run();
    return;
  }
  if (isKV(store)) {
    await store.delete(orderKey(id));
    return;
  }
  throw new Error(NO_STORE_MSG);
}

async function listOrders(env) {
  const store = resolveStore(env);
  if (isD1(store)) {
    await ensureD1Schema(store);
    const res = await store.prepare('SELECT data FROM orders ORDER BY created_at DESC').all();
    const rows = (res && res.results) || [];
    return rows
      .map((r) => { try { return JSON.parse(r.data); } catch (e) { return null; } })
      .filter(Boolean);
  }
  if (isKV(store)) {
    const keys = [];
    let cursor;
    do {
      const res = await store.list({ prefix: 'order:', cursor });
      keys.push(...res.keys.map((k) => k.name));
      cursor = res.list_complete ? undefined : res.cursor;
    } while (cursor);
    const orders = await Promise.all(keys.map((k) => getOrder(env, k.slice(6))));
    return orders.filter(Boolean);
  }
  throw new Error(NO_STORE_MSG);
}

/* ------------------------------ 解析工具 ------------------------------ */

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function toNumberOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function asList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const k of ['list', 'items', 'rows', 'records', 'apps', 'orders', 'order_list', 'orderList', 'numbers', 'number_list', 'numberList', 'sms', 'messages', 'results', 'data', 'details', 'history']) {
    if (Array.isArray(data[k])) return data[k];
  }
  return [];
}

// 从短信文本提取验证码：兼容 G-123456、验证码是 123456、code: 123456
function extractOtp(text) {
  const s = String(text || '');
  if (!s) return '';
  const g = s.match(/\b[A-Z]{1,3}-(\d{4,8})\b/);
  if (g) return g[1];
  const kw = /(?:验证码|校验码|动态码|安全码|确认码|激活码|登录码|code|otp|passcode|verification\s*code|pin)\D{0,16}(\d{4,8})/i.exec(s);
  if (kw) return kw[1];
  const all = s.match(/(?:^|\D)(\d{4,8})(?!\d)/g) || [];
  const tokens = all.map((x) => (x.match(/\d+/) || [''])[0]).filter(Boolean);
  return tokens.find((x) => x.length === 6) || tokens.find((x) => x.length >= 4) || '';
}

function normalizeCatalogItem(x) {
  if (!x || typeof x !== 'object') return null;
  const appId = pick(x, ['app_id', 'appId', 'appid', 'id']);
  if (appId === undefined) return null;
  const cateId = pick(x, ['cate_id', 'cateId', 'cateid', 'category_id', 'categoryId', 'cid', 'category']);
  const name = pick(x, ['name', 'app_name', 'appName', 'title', 'service_name', 'serviceName', 'service']);
  let country = pick(x, ['country', 'country_name', 'countryName', 'region', 'region_name', 'regionName', 'area', 'nation']);
  if (country && typeof country === 'object') country = pick(country, ['name', 'cn_name', 'title', 'code']) || '';
  const type = pick(x, ['type', 'types', 'num_type', 'numType']);
  const price = toNumberOrNull(pick(x, ['price', 'cost', 'amount', 'sale_price', 'salePrice', 'fee']));
  const stockRaw = pick(x, ['stock', 'count', 'quantity', 'available', 'inventory', 'remain', 'left']);
  return {
    appId,
    cateId: cateId === undefined ? '' : cateId,
    name: String(name === undefined ? ('App ' + String(appId)) : name),
    country: String(country === undefined ? '' : country),
    price,
    stock: stockRaw === undefined ? null : toNumberOrNull(stockRaw),
    type: type === undefined ? null : type,
  };
}

// 只接受看起来像手机号的 7~15 位数字（可带 + 号/空格/横线），避免把数量 num=1 之类误当号码
function cleanPhone(v) {
  if (typeof v === 'number') {
    const s = String(v);
    return /^\d{7,15}$/.test(s) ? s : undefined;
  }
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s || s.length > 24) return undefined;
  const compact = s.replace(/[\s\-().]/g, '');
  if (/^\+?\d{7,15}$/.test(compact)) return compact;
  return undefined;
}

const PHONE_KEYS = [
  'phone_number', 'phoneNumber', 'phone_num', 'phoneNo', 'phone_no', 'phoneno', 'number',
  'phone', 'mobile_number', 'mobileNumber', 'mobile', 'receive_phone', 'virtual_number',
  'virtualNumber', 'msisdn', 'tel', 'telephone', 'wa_number', 'waNumber', 'whatsapp',
];

function getPhone(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    const p = cleanPhone(obj[k]);
    if (p !== undefined) return p;
  }
  return undefined;
}

function extractOrderEntry(x) {
  if (!x || typeof x !== 'object') return null;
  const itemId = pick(x, ['item_id', 'itemId', 'itemid', 'item_no', 'itemNo', 'order_item_id', 'orderItemId',
    'number_id', 'numberId', 'record_id', 'recordId', 'sms_id', 'smsId', 'activation_id', 'activationId']);
  return {
    itemId: itemId !== undefined ? itemId : pick(x, ['id']),
    number: getPhone(x, PHONE_KEYS),
    orderId: pick(x, ['order_id', 'orderId', 'oid', 'order_no', 'orderNo']),
    appId: pick(x, ['app_id', 'appId', 'appid']),
    appName: pick(x, ['app_name', 'appName', 'name']),
    createdAt: pick(x, ['created_at', 'createdAt', 'time', 'create_time']),
  };
}

// 递归（广度优先、限制深度）在购买返回里寻找号码 / 条目 ID / 订单号，兼容嵌套很深的返回结构
function deepFindPurchase(data) {
  const result = { itemId: undefined, number: undefined, orderId: undefined, price: null, appId: undefined };
  const seen = new Set();
  const queue = [{ v: data, depth: 0 }];
  let visited = 0;
  while (queue.length && visited < 120) {
    const cur = queue.shift();
    const v = cur.v;
    if (!v || typeof v !== 'object' || cur.depth > 6 || seen.has(v)) continue;
    seen.add(v);
    visited++;
    if (Array.isArray(v)) {
      for (const item of v.slice(0, 10)) queue.push({ v: item, depth: cur.depth + 1 });
      continue;
    }
    if (result.number === undefined) {
      const p = getPhone(v, PHONE_KEYS);
      if (p !== undefined) result.number = p;
    }
    if (result.itemId === undefined) {
      const id = pick(v, ['item_id', 'itemId', 'itemid', 'item_no', 'itemNo', 'order_item_id', 'orderItemId',
        'number_id', 'numberId', 'record_id', 'recordId', 'sms_id', 'smsId', 'activation_id', 'activationId']);
      if (id !== undefined && (typeof id === 'string' || typeof id === 'number')) result.itemId = id;
      else if (result.number !== undefined && (typeof v.id === 'string' || typeof v.id === 'number')) result.itemId = v.id;
    }
    if (result.orderId === undefined) {
      const oid = pick(v, ['order_id', 'orderId', 'oid', 'order_no', 'orderNo']);
      if (oid !== undefined && (typeof oid === 'string' || typeof oid === 'number')) result.orderId = oid;
    }
    if (result.appId === undefined) {
      const aid = pick(v, ['app_id', 'appId', 'appid']);
      if (aid !== undefined) result.appId = aid;
    }
    if (result.price === null) {
      const pr = toNumberOrNull(pick(v, ['price', 'cost', 'unit_price', 'unitPrice', 'pay_price', 'payPrice']));
      if (pr !== null && pr > 0) result.price = pr;
    }
    for (const val of Object.values(v)) {
      if (val && typeof val === 'object' && !seen.has(val) && queue.length < 90) {
        queue.push({ v: val, depth: cur.depth + 1 });
      }
    }
  }
  return result;
}

function extractPurchase(data) {
  const deep = deepFindPurchase(data);
  let d = Array.isArray(data) ? data[0] : data;
  let base = {};
  if (d && typeof d === 'object') {
    const direct = pick(d, ['item_id', 'itemId', 'number', 'phone', 'phone_number', 'phoneNumber', 'id']);
    if (direct === undefined) {
      for (const k of ['item', 'order', 'record', 'result', 'number_info', 'data']) {
        if (d[k] && typeof d[k] === 'object' && !Array.isArray(d[k])) { d = d[k]; break; }
      }
    }
    base = extractOrderEntry(d) || {};
  }
  const itemId = base.itemId !== undefined ? base.itemId : deep.itemId;
  const number = base.number !== undefined ? base.number : deep.number;
  const orderId = base.orderId !== undefined ? base.orderId : deep.orderId;
  const appId = base.appId !== undefined ? base.appId : deep.appId;
  const price = toNumberOrNull(d && typeof d === 'object' ? pick(d, ['price', 'cost', 'unit_price', 'unitPrice', 'pay_price', 'payPrice']) : undefined);
  return {
    itemId,
    number: number === undefined ? undefined : String(number),
    orderId,
    appId,
    appName: base.appName,
    price: price !== null ? price : deep.price,
  };
}

// 诊断用：裁剪过长的字符串/数组/嵌套，避免保存的调试 JSON 过大
function pruneForDebug(v, depth = 0) {
  if (typeof v === 'string') return v.length > 800 ? v.slice(0, 800) + '...[truncated]' : v;
  if (v === null || typeof v !== 'object') return v;
  if (depth > 6) return '[deep]';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => pruneForDebug(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = pruneForDebug(val, depth + 1);
  return out;
}

function normalizeSmsList(data) {
  return asList(data).map((m) => {
    if (typeof m === 'string') return { content: m, code: extractOtp(m), time: '' };
    if (!m || typeof m !== 'object') return null;
    let contentRaw = pick(m, ['content', 'text', 'body', 'sms', 'message', 'sms_content', 'smsContent', 'content_text']);
    if (contentRaw && typeof contentRaw === 'object') contentRaw = pick(contentRaw, ['content', 'text', 'body']) || '';
    const content = String(contentRaw === undefined ? '' : contentRaw);
    let codeRaw = pick(m, ['code', 'otp', 'verify_code', 'verifyCode', 'otp_code', 'otpCode', 'sms_code', 'smsCode', 'extracted_code']);
    codeRaw = (typeof codeRaw === 'string' || typeof codeRaw === 'number') ? String(codeRaw).trim() : '';
    let code = '';
    if (/^[0-9A-Za-z-]{3,10}$/.test(codeRaw) && /\d/.test(codeRaw) && !['0', '1', '200'].includes(codeRaw)) code = codeRaw;
    if (!code) code = extractOtp(content) || extractOtp(codeRaw);
    const time = pick(m, ['time', 'created_at', 'createdAt', 'receive_time', 'receiveTime', 'send_time', 'sendTime', 'date', 'timestamp']);
    return { content: content || codeRaw, code, time: time === undefined ? '' : String(time) };
  }).filter((m) => m && (m.content || m.code));
}

function parseLooseTime(v) {
  if (v === undefined || v === null || v === '') return NaN;
  const s = String(v).trim();
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (/^\d{13}$/.test(s)) return Number(s);
  let t = Date.parse(s);
  if (isNaN(t)) t = Date.parse(s.replace(/(\.\d{3})\d+/, '$1'));
  if (isNaN(t)) t = Date.parse(s.replace(/-/g, '/'));
  return t;
}

const digitsOnly = (s) => String(s || '').replace(/\D+/g, '');

/* ------------------------------ 上游 API ------------------------------ */

function isUpstreamOk(data, httpStatus) {
  if (httpStatus < 200 || httpStatus >= 300) return false;
  if (typeof data.ok === 'boolean') return data.ok;
  if (typeof data.success === 'boolean') return data.success;
  if (data.code !== undefined) return [0, 200, '0', '200', 'OK', 'ok', 'success'].includes(data.code);
  return true;
}

async function duo(env, method, pathname, opts = {}) {
  const cfg = getConfig(env);
  const keyInfo = await getApiKeyInfo(env);
  if (!keyInfo.key) return { ok: false, status: 500, msg: '服务端未配置 API_KEY（SMS Duo API 密钥），请在管理台「API 密钥」面板中添加', data: null, raw: null };
  const url = new URL(cfg.apiBase + pathname);
  for (const [k, v] of Object.entries(opts.query || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
  }
  const headers = { 'X-Api-Key': keyInfo.key, Accept: 'application/json' };
  if (opts.body) headers['Content-Type'] = 'application/json';
  let resp;
  let text;
  try {
    resp = await fetch(url.toString(), {
      method,
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    text = await resp.text();
  } catch (e) {
    const msg = e && e.name === 'TimeoutError' ? '上游接口超时，请稍后重试' : ('上游接口请求失败: ' + (e && e.message ? e.message : e));
    return { ok: false, status: 0, msg, data: null, raw: null };
  }
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  if (!data || typeof data !== 'object') {
    return { ok: false, status: resp.status, msg: '上游返回非 JSON 内容 (HTTP ' + resp.status + ')', data: null, raw: String(text || '').slice(0, 300) };
  }
  const ok = isUpstreamOk(data, resp.status);
  const msg = String(pick(data, ['msg', 'message', 'error', 'errmsg', 'err']) || (ok ? '成功' : ('请求失败 (HTTP ' + resp.status + ')')));
  const payload = data.data !== undefined ? data.data : (data.result !== undefined ? data.result : data);
  return { ok, status: resp.status, msg, data: payload, raw: data };
}

function flattenOrderEntries(data) {
  const out = [];
  for (const entry of asList(data)) {
    if (!entry || typeof entry !== 'object') continue;
    const base = extractOrderEntry(entry) || {};
    let nested = null;
    for (const k of ['items', 'numbers', 'number_list', 'item_list', 'list']) {
      if (Array.isArray(entry[k])) { nested = entry[k]; break; }
    }
    if (nested && nested.length) {
      for (const sub of nested) {
        const e = Object.assign({}, base, extractOrderEntry(sub) || {});
        if (e.itemId !== undefined || e.number !== undefined) out.push(e);
      }
    } else {
      out.push(base);
    }
  }
  return out;
}

async function fetchRecentOrdersRaw(env, limit) {
  const r = await duo(env, 'GET', '/api/reseller/orders', { query: { limit: limit || 50 } });
  if (!r.ok) return null;
  return flattenOrderEntries(r.data);
}

async function fetchRecentOrders(env, limit) {
  const list = await fetchRecentOrdersRaw(env, limit);
  return list || [];
}

const entryKey = (e) => String(e && e.itemId !== undefined ? e.itemId : '') + '|' + digitsOnly(e && e.number);

async function snapshotOrderKeys(env) {
  const list = await fetchRecentOrdersRaw(env, 100);
  if (!list) return null;
  return new Set(list.map(entryKey));
}

async function findNewOrder(env, beforeKeys, hint) {
  if (!beforeKeys) return null;
  const hintPhone = digitsOnly(hint && hint.number);
  const hintItem = hint && hint.itemId !== undefined ? String(hint.itemId) : '';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((res) => setTimeout(res, 600 * attempt));
    const after = await fetchRecentOrdersRaw(env, 100);
    if (!after) continue;
    const fresh = after.filter((e) => !beforeKeys.has(entryKey(e)));
    let hit = null;
    if (hintPhone) hit = fresh.find((e) => digitsOnly(e.number) === hintPhone && e.itemId !== undefined);
    if (!hit && hintItem) hit = fresh.find((e) => String(e.itemId) === hintItem);
    if (!hit) hit = fresh.find((e) => e.itemId !== undefined && e.number !== undefined);
    if (hit) return hit;
    // 列表里原本就有的条目（例如翻页/缓存导致没出现在差集里）：按提示的号码或条目 ID 直接匹配
    let direct = null;
    if (hintPhone) direct = after.find((e) => digitsOnly(e.number) === hintPhone && e.itemId !== undefined);
    if (!direct && hintItem) direct = after.find((e) => String(e.itemId) === hintItem);
    if (direct) return direct;
  }
  return null;
}

/* ------------------------------ 订单视图 ------------------------------ */

function publicRecord(r) {
  return {
    phone: r.phone || '',
    status: r.status,
    code: r.code || '',
    content: r.content || '',
    receiveTime: r.receiveTime || '',
    acquiredAt: r.acquiredAt || null,
    deadlineAt: recordDeadlineAt(r) || null,
    expiredAt: r.expiredAt || null,
    price: r.price === undefined ? null : r.price,
    country: r.country || '',
    errorMsg: r.errorMsg || '',
  };
}

function publicOrder(order) {
  const expired = isExpired(order);
  const waiting = (order.records || []).find((r) => r.status === 'waiting') || null;
  return {
    id: order.id,
    appId: String(order.appId === undefined ? '' : order.appId),
    cateId: String(order.cateId === undefined ? '' : order.cateId),
    appName: order.appName,
    country: order.country || '',
    price: order.price === undefined ? null : order.price,
    type: normalizeCardType(order.type),
    typeLabel: CARD_TYPE_LABELS[normalizeCardType(order.type)],
    note: order.note || '',
    totalUses: order.totalUses,
    usedUses: order.usedUses || 0,
    remainingUses: expired ? 0 : remainingUses(order),
    status: order.status,
    expired,
    expiresAt: order.expiresAt || null,
    createdAt: order.createdAt,
    numberTtlSeconds: NUMBER_TTL_SECONDS,
    serverNow: Date.now(),
    waiting: waiting ? publicRecord(waiting) : null,
    records: (order.records || []).map(publicRecord),
  };
}

function adminOrder(order, req, env) {
  return {
    ...publicOrder(order),
    link: getBaseUrl(req, env) + '/o/' + order.id,
    lastActionAt: order.lastActionAt || null,
  };
}

function requireAdmin(request, env) {
  const token = request.headers.get('x-admin-token');
  return !!token && timingSafeEqualText(token, getConfig(env).adminPassword);
}

/* ------------------------------ 管理员接口 ------------------------------ */

async function fetchCatalog(env, search, cateId, type) {
  const s = String(search || '').trim();
  const c = String(cateId || '').trim();
  const t = String(type || '').trim();
  const key = [s, c, t].join('|');
  const cached = catalogCache.get(key);
  if (cached && Date.now() - cached.at < CATALOG_CACHE_TTL) return cached.value;
  const query = { search: s };
  if (c !== '') query.cate_id = c;
  if (t !== '') query.type = t;
  const r = await duo(env, 'GET', '/api/reseller/apps', { query });
  if (!r.ok) return { ok: false, msg: r.msg, raw: r.raw };
  const list = asList(r.data).map(normalizeCatalogItem).filter(Boolean);
  const value = { ok: true, list };
  catalogCache.set(key, { at: Date.now(), value });
  if (catalogCache.size > 200) catalogCache.clear();
  return value;
}

async function handleAdminApps(env, url) {
  const search = url.searchParams.get('search') || url.searchParams.get('name') || '';
  const cateId = url.searchParams.get('cate_id') || '';
  const type = url.searchParams.get('type') || '';
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(url.searchParams.get('pageSize') || '30', 10) || 30));
  const r = await fetchCatalog(env, search, cateId, type);
  if (!r.ok) return json({ ok: false, msg: r.msg || '获取应用目录失败', raw: r.raw || undefined }, 502);
  const total = r.list.length;
  const list = r.list.slice((page - 1) * pageSize, page * pageSize);
  return json({ ok: true, count: total, page, pageSize, list });
}

function readBalance(data) {
  if (typeof data === 'number' || typeof data === 'string') return toNumberOrNull(data);
  if (!data || typeof data !== 'object') return null;
  const direct = toNumberOrNull(pick(data, ['balance', 'money', 'amount', 'wallet', 'available', 'balance_usd', 'usd']));
  if (direct !== null) return direct;
  for (const k of ['user', 'account', 'wallet', 'info']) {
    if (data[k] && typeof data[k] === 'object') {
      const n = readBalance(data[k]);
      if (n !== null) return n;
    }
  }
  return null;
}

async function handleAdminAccount(env) {
  const results = await Promise.all([
    duo(env, 'GET', '/api/reseller/balance'),
    duo(env, 'GET', '/api/reseller/me'),
  ]);
  const bal = results[0];
  const me = results[1];
  let name = '';
  let email = '';
  let balance = null;
  if (bal.ok) balance = readBalance(bal.data);
  if (me.ok && me.data && typeof me.data === 'object') {
    const d = me.data;
    const u = (d.user && typeof d.user === 'object') ? d.user : d;
    name = String(pick(u, ['name', 'username', 'nickname', 'account']) || '');
    email = String(pick(u, ['email', 'mail']) || '');
    if (balance === null) balance = readBalance(d);
  }
  return json({ ok: true, name, email, balance, msg: (!bal.ok && !me.ok) ? (bal.msg || me.msg) : '' });
}

async function handleAdminDiagnostics(env) {
  const cfg = getConfig(env);
  const store = resolveStore(env);
  const keyInfo = await getApiKeyInfo(env);
  const results = await Promise.all([
    duo(env, 'GET', '/api/reseller/me'),
    duo(env, 'GET', '/api/reseller/balance'),
    duo(env, 'GET', '/api/reseller/apps', { query: { search: '', type: '1' } }),
    duo(env, 'GET', '/api/reseller/orders', { query: { limit: 10 } }),
  ]);
  const me = results[0];
  const bal = results[1];
  const apps = results[2];
  const orders = results[3];
  let lastBuy = null;
  try {
    const rawDebug = await getSetting(env, 'last_buy_debug');
    if (rawDebug) { try { lastBuy = JSON.parse(rawDebug); } catch (e) { lastBuy = { rawText: String(rawDebug).slice(0, 4000) }; } }
  } catch (e) { /* ignore */ }
  const brief = (r) => ({ ok: r.ok, status: r.status, msg: r.msg });
  return json({
    ok: true,
    config: {
      apiBase: cfg.apiBase,
      apiKeyConfigured: !!keyInfo.key,
      apiKeySource: keyInfo.source,
      apiKeyMasked: keyInfo.key ? maskKey(keyInfo.key) : '',
      apiKeyLength: keyInfo.key.length,
      storage: isD1(store) ? 'd1' : isKV(store) ? 'kv' : 'none',
    },
    me: { ...brief(me), payload: me.raw },
    balance: { ...brief(bal), payload: bal.raw },
    apps: { ...brief(apps), count: asList(apps.data).length, first: asList(apps.data).slice(0, 2), payload: apps.ok ? undefined : apps.raw },
    orders: { ...brief(orders), count: asList(orders.data).length, first: asList(orders.data).slice(0, 3), payload: orders.raw },
    lastBuy,
  });
}

async function handleAdminApiKey(request, env) {
  if (request.method === 'GET') {
    const info = await getApiKeyInfo(env);
    return json({
      ok: true,
      configured: !!info.key,
      source: info.source,
      masked: info.key ? maskKey(info.key) : '',
      length: info.key.length,
    });
  }
  if (request.method === 'POST' || request.method === 'PUT') {
    const body = await request.json().catch(() => ({}));
    const raw = String(body.apiKey === undefined ? (body.key === undefined ? '' : body.key) : body.apiKey)
      .replace(/[\s\u200b-\u200d\ufeff]+/g, '');
    if (!raw) return json({ ok: false, msg: '请填写 API 密钥' }, 400);
    if (raw.length < 8) return json({ ok: false, msg: 'API 密钥长度过短，请检查是否复制完整' }, 400);
    if (raw.length > 512) return json({ ok: false, msg: 'API 密钥过长，请检查是否粘贴了多余内容' }, 400);
    await setSetting(env, 'api_key', raw);
    catalogCache.clear();
    const info = await getApiKeyInfo(env);
    return json({
      ok: true,
      msg: 'API 密钥已保存，立即生效',
      configured: !!info.key,
      source: info.source,
      masked: info.key ? maskKey(info.key) : '',
      length: info.key.length,
    });
  }
  if (request.method === 'DELETE') {
    await setSetting(env, 'api_key', '');
    catalogCache.clear();
    const info = await getApiKeyInfo(env);
    return json({
      ok: true,
      msg: info.key ? '已清除保存的密钥，当前改用环境变量 API_KEY' : '已清除保存的密钥',
      configured: !!info.key,
      source: info.source,
      masked: info.key ? maskKey(info.key) : '',
      length: info.key.length,
    });
  }
  return json({ ok: false, msg: '不支持的请求方法' }, 405);
}

async function handleAdminOrders(request, env, url, pathname) {
  if (request.method === 'GET' && pathname === '/api/admin/orders') {
    const all = await listOrders(env);
    for (const o of all) {
      if (expireTimedOutRecords(o)) {
        try { await putOrder(env, o); } catch (e) { /* 过期标记写入失败不影响返回 */ }
      }
    }
    const list = all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((o) => adminOrder(o, request, env));
    return json({ ok: true, list });
  }

  if (request.method === 'POST' && pathname === '/api/admin/orders') {
    const body = await request.json().catch(() => ({}));
    const appId = body.appId;
    const cateId = body.cateId;
    const appName = String(body.appName || '').trim();
    const country = String(body.country || '').trim().slice(0, 60);
    const price = toNumberOrNull(body.price);
    const rawType = body.type !== undefined ? body.type : body.cardType;
    const type = normalizeCardType(rawType);
    if (appId === undefined || appId === null || appId === '' || cateId === undefined || cateId === null || cateId === '') {
      return json({ ok: false, msg: '请先选择应用（缺少 app_id / cate_id）' }, 400);
    }
    const totalUses = Math.min(100, Math.max(1, parseInt(body.totalUses, 10) || 1));
    const expiresInHours = Math.min(24 * 90, Math.max(0, Number(body.expiresInHours) || 0));
    const note = String(body.note || '').trim().slice(0, 200);
    const order = {
      id: randomId(),
      appId,
      cateId,
      appName: appName || ('App ' + String(appId)),
      country,
      price,
      type,
      note,
      totalUses,
      usedUses: 0,
      status: 'active',
      createdAt: Date.now(),
      expiresAt: expiresInHours > 0 ? Date.now() + expiresInHours * 3600000 : null,
      records: [],
    };
    await putOrder(env, order);
    return json({ ok: true, order: adminOrder(order, request, env) });
  }

  const m = pathname.match(/^\/api\/admin\/orders\/([A-Za-z0-9_-]+)$/);
  if (!m) return json({ ok: false, msg: '接口不存在' }, 404);
  const id = m[1];
  const order = await getOrder(env, id);
  if (!order) return json({ ok: false, msg: '订单不存在' }, 404);

  if (request.method === 'GET') {
    if (expireTimedOutRecords(order)) await putOrder(env, order);
    return json({ ok: true, order: adminOrder(order, request, env) });
  }

  if (request.method === 'PATCH') {
    const body = await request.json().catch(() => ({}));
    expireTimedOutRecords(order);
    if (body.status === 'active' || body.status === 'disabled') order.status = body.status;
    if (body.totalUses !== undefined) {
      const n = Number(body.totalUses);
      const used = order.usedUses || 0;
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        return json({ ok: false, msg: '可用次数必须是 1~100 的整数' }, 400);
      }
      if (n < used) {
        return json({ ok: false, msg: '可用次数不能小于已使用次数（' + used + ' 次）' }, 400);
      }
      order.totalUses = n;
    }
    if (body.note !== undefined) order.note = String(body.note || '').trim().slice(0, 200);
    order.lastActionAt = Date.now();
    await putOrder(env, order);
    return json({ ok: true, order: adminOrder(order, request, env) });
  }

  if (request.method === 'DELETE') {
    await deleteOrder(env, id);
    return json({ ok: true });
  }

  return json({ ok: false, msg: '不支持的请求方法' }, 405);
}

async function resolveRecordItemId(env, record, force) {
  if (record.itemId && !force) return true;
  const list = await fetchRecentOrders(env, 100);
  const phone = digitsOnly(record.phone);
  const hit = list.find((e) => phone && digitsOnly(e.number) === phone && e.itemId !== undefined);
  if (!hit) return false;
  const id = String(hit.itemId);
  const changed = id !== String(record.itemId || '');
  record.itemId = id;
  return changed;
}

/* ------------------------------ 买家接口 ------------------------------ */

async function handleOrderApi(request, env, url, pathname) {
  let m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)$/);
  if (m && request.method === 'GET') {
    const order = await getOrder(env, m[1]);
    if (!order) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    if (expireTimedOutRecords(order)) await putOrder(env, order);
    return json({ ok: true, order: publicOrder(order) });
  }

  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/phone$/);
  if (m && request.method === 'POST') {
    const id = m[1];
    const initial = await getOrder(env, id);
    if (!initial) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    if (initial.status !== 'active') return json({ ok: false, msg: '订单已停用，请联系卖家' }, 400);
    if (isExpired(initial)) return json({ ok: false, msg: '订单已过期，请联系卖家' }, 400);
    if (remainingUses(initial) <= 0) return json({ ok: false, msg: '可用次数已用完，请联系卖家' }, 400);
    try {
      let resultOrder = null;
      await withOrderLock(id, async () => {
        const order = await getOrder(env, id);
        if (!order || order.status !== 'active' || isExpired(order)) {
          throw Object.assign(new Error('订单已失效'), { statusCode: 400 });
        }
        if (expireTimedOutRecords(order)) await putOrder(env, order);
        if ((order.records || []).some((r) => r.status === 'waiting')) {
          const err = new Error('当前已有正在接收验证码的号码');
          err.statusCode = 409;
          err.extra = { order: publicOrder(order) };
          throw err;
        }
        if (remainingUses(order) <= 0) {
          throw Object.assign(new Error('可用次数已用完，请联系卖家'), { statusCode: 400 });
        }

        const beforeKeys = await snapshotOrderKeys(env).catch(() => null);
        const buyType = normalizeCardType(order.type);
        const buyBody = { app_id: order.appId, app_name: order.appName, cate_id: order.cateId, num: 1, type: buyType };
        const r = await duo(env, 'POST', '/api/reseller/buy', { body: buyBody });
        if (!r.ok) throw Object.assign(new Error(r.msg || '购买号码失败'), { statusCode: 502 });

        let p = extractPurchase(r.data);
        let foundByOrders = false;
        if (!p.itemId || p.number === undefined) {
          const found = await findNewOrder(env, beforeKeys, p).catch(() => null);
          if (found) {
            foundByOrders = true;
            if (p.itemId === undefined) p.itemId = found.itemId;
            if (p.number === undefined && found.number !== undefined) p.number = String(found.number);
            if (p.orderId === undefined) p.orderId = found.orderId;
          }
        }
        // 保存最近一次购买的上游原始返回，供管理台「API 诊断」核对字段结构（仅管理员可见，不含 API 密钥）
        try {
          const debugPayload = pruneForDebug({
            at: Date.now(),
            orderId: order.id,
            ok: r.ok,
            status: r.status,
            msg: r.msg,
            request: buyBody,
            parsed: p,
            foundByOrders,
            response: r.raw,
          });
          await setSetting(env, 'last_buy_debug', JSON.stringify(debugPayload));
        } catch (e) { /* 调试信息保存失败不影响主流程 */ }
        const recPrice = (p.price !== null && p.price !== undefined) ? p.price : (order.price === undefined ? null : order.price);

        if (!p.itemId || p.number === undefined || p.number === '') {
          // 已扣费却拿不到号码/条目：记为失败记录，避免重复扣费
          order.usedUses = (order.usedUses || 0) + 1;
          order.records = order.records || [];
          order.records.push({
            phone: p.number === undefined ? '' : String(p.number),
            itemId: p.itemId === undefined ? '' : String(p.itemId),
            status: 'failed',
            code: '',
            content: '',
            receiveTime: '',
            acquiredAt: Date.now(),
            price: recPrice,
            country: order.country || '',
            errorMsg: '上游购买已返回，但无法识别号码或条目 ID',
          });
          order.lastActionAt = Date.now();
          await putOrder(env, order);
          throw Object.assign(new Error('上游购买已返回，但无法识别号码或条目 ID（已扣一次次数）。请管理员打开「API 诊断」查看返回结构'), { statusCode: 502, extra: { order: publicOrder(order) } });
        }

        order.usedUses = (order.usedUses || 0) + 1;
        order.records = order.records || [];
        order.records.push({
          phone: String(p.number),
          itemId: String(p.itemId),
          orderId: p.orderId === undefined ? '' : String(p.orderId),
          status: 'waiting',
          code: '',
          content: '',
          receiveTime: '',
          acquiredAt: Date.now(),
          price: recPrice,
          country: order.country || '',
        });
        order.lastActionAt = Date.now();
        await putOrder(env, order);
        resultOrder = publicOrder(order);
      });
      return json({ ok: true, order: resultOrder });
    } catch (e) {
      const payload = { ok: false, msg: e.message || '获取号码失败' };
      if (e.extra && e.extra.order) payload.order = e.extra.order;
      return json(payload, e.statusCode || 500);
    }
  }

  // GET /api/order/:id/code?phone=xxx
  m = pathname.match(/^\/api\/order\/([A-Za-z0-9_-]+)\/code$/);
  if (m && request.method === 'GET') {
    const id = m[1];
    const order = await getOrder(env, id);
    if (!order) return json({ ok: false, msg: '订单不存在或链接已失效' }, 404);
    if (order.status !== 'active') return json({ ok: false, msg: '订单已停用，请联系卖家' }, 400);
    const phone = String(url.searchParams.get('phone') || '').trim();
    const records = order.records || [];
    let record = records.find((r) => r.phone === phone && r.status === 'waiting') || records.find((r) => r.phone === phone) || null;
    if (!record) return json({ ok: false, msg: '号码不属于该订单' }, 404);
    if (record.status === 'waiting') {
      const deadline = recordDeadlineAt(record);
      if (deadline && Date.now() >= deadline) {
        record.status = 'expired';
        record.expiredAt = Date.now();
        record.errorMsg = record.errorMsg || NUMBER_TIMEOUT_MSG;
        order.lastActionAt = Date.now();
        await putOrder(env, order);
        return json({ ok: true, found: false, timedOut: true, record: publicRecord(record), order: publicOrder(order) });
      }
    }
    if (record.status === 'received') {
      return json({ ok: true, found: true, record: publicRecord(record), order: publicOrder(order) });
    }
    if (record.status !== 'waiting') {
      return json({ ok: true, found: false, record: publicRecord(record), order: publicOrder(order) });
    }

    if (!record.itemId) {
      const resolved = await resolveRecordItemId(env, record).catch(() => false);
      if (resolved) await putOrder(env, order);
    }
    if (!record.itemId) {
      return json({ ok: true, found: false, upstreamMsg: '缺少短信条目 ID（item_id），请管理员查看 API 诊断', record: publicRecord(record), order: publicOrder(order) });
    }

    let r = await duo(env, 'GET', '/api/reseller/sms/' + encodeURIComponent(record.itemId), {});
    if (!r.ok && (r.status === 404 || /不存在|not\s*found/i.test(r.msg || ''))) {
      const changed = await resolveRecordItemId(env, record, true).catch(() => false);
      if (changed) {
        await putOrder(env, order);
        r = await duo(env, 'GET', '/api/reseller/sms/' + encodeURIComponent(record.itemId), {});
      }
    }
    if (!r.ok) {
      return json({ ok: true, found: false, upstreamMsg: r.msg, record: publicRecord(record), order: publicOrder(order) });
    }

    const msgs = normalizeSmsList(r.data);
    if (!msgs.length) {
      return json({ ok: true, found: false, record: publicRecord(record), order: publicOrder(order) });
    }
    let chosen = msgs.find((x) => x.code) || msgs[0];
    if (msgs.length > 1) {
      const withTs = msgs.map((x) => ({ x, t: parseLooseTime(x.time) })).filter((o) => !isNaN(o.t));
      if (withTs.length === msgs.length) {
        withTs.sort((a, b) => a.t - b.t);
        const latest = withTs[withTs.length - 1];
        chosen = latest.x.code ? latest.x : ((withTs.slice().reverse().find((o) => o.x.code) || latest).x);
      }
    }
    record.code = chosen.code || '';
    record.content = chosen.content || '';
    record.receiveTime = chosen.time || new Date().toISOString();
    record.status = 'received';
    order.lastActionAt = Date.now();
    await putOrder(env, order);
    return json({ ok: true, found: true, record: publicRecord(record), order: publicOrder(order) });
  }

  return json({ ok: false, msg: '接口不存在' }, 404);
}

/* ------------------------------ Pages Function 入口 ------------------------------ */

async function handleApi(request, env) {
  const url = new URL(request.url);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (e) {
    return json({ ok: false, msg: '非法请求' }, 400);
  }

  try {
    if (pathname === '/api/health') {
      const store = resolveStore(env);
      const keyInfo = await getApiKeyInfo(env);
      return json({
        ok: true,
        time: Date.now(),
        storage: isD1(store) ? 'd1' : isKV(store) ? 'kv' : 'none',
        apiKeyConfigured: !!keyInfo.key,
        apiKeySource: keyInfo.source,
      });
    }

    if (pathname === '/api/admin/login' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      if (timingSafeEqualText(body.password, getConfig(env).adminPassword)) return json({ ok: true });
      return json({ ok: false, msg: '密码错误' }, 401);
    }

    if (!resolveStore(env)) return json({ ok: false, msg: NO_STORE_MSG }, 500);

    if (pathname.startsWith('/api/admin/')) {
      if (!requireAdmin(request, env)) return json({ ok: false, msg: '管理员密码错误或未登录' }, 401);
      if (pathname === '/api/admin/apps' && request.method === 'GET') {
        return await handleAdminApps(env, url);
      }
      if (pathname === '/api/admin/account' && request.method === 'GET') {
        return await handleAdminAccount(env);
      }
      if (pathname === '/api/admin/diagnostics' && request.method === 'GET') {
        return await handleAdminDiagnostics(env);
      }
      if (pathname === '/api/admin/api-key' || pathname === '/api/admin/apikey') {
        return await handleAdminApiKey(request, env);
      }
      if (pathname === '/api/admin/orders' || pathname.startsWith('/api/admin/orders/')) {
        return await handleAdminOrders(request, env, url, pathname);
      }
      return json({ ok: false, msg: '接口不存在' }, 404);
    }

    if (pathname.startsWith('/api/order/')) {
      return await handleOrderApi(request, env, url, pathname);
    }

    return json({ ok: false, msg: '接口不存在' }, 404);
  } catch (e) {
    console.error('[pages-fn] 未处理异常:', e && e.stack ? e.stack : e);
    return json({ ok: false, msg: '服务端内部错误：' + (e && e.message ? e.message : '未知错误') }, 500);
  }
}

export async function onRequest(context) {
  return handleApi(context.request, context.env);
}
