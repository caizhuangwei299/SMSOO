'use strict';

const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('adminToken') || '';
let cardType = 1;
let useMode = 'multi';
let multiUsePref = 3;
const CARD_TYPE_NAMES = { 1: '首次激活', 2: '重启卡', 3: '续期卡' };
function cardTypeName(t) {
  return CARD_TYPE_NAMES[Number(t)] || CARD_TYPE_NAMES[1];
}
let appsState = { search: '', page: 1, pageSize: 30, count: 0, list: [], loading: false };
let selectedApp = null;
let ordersCache = [];
let refreshTimer = null;
let lastCreatedLink = '';

function escapeHtml(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' ' + type : '');
  el.textContent = msg;
  $('toastWrap').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 2200);
  setTimeout(() => el.remove(), 2600);
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtMoney(v) {
  if (v === null || v === undefined || v === '' || isNaN(Number(v))) return '-';
  return '$' + Number(v).toFixed(2);
}

function appKey(p) {
  const t = (p.type === null || p.type === undefined) ? '' : p.type;
  return String(p.appId) + '|' + String(p.cateId) + '|' + String(t);
}

async function api(path, options = {}) {
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  if (token) headers['x-admin-token'] = token;
  let res;
  try {
    res = await fetch(path, { ...options, headers });
  } catch (e) {
    throw new Error('网络异常，请检查服务是否可访问');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { throw new Error('服务端返回异常'); }
  if (res.status === 401) {
    showLogin();
    throw new Error(data.msg || '登录已失效，请重新登录');
  }
  return data;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

/* ---------------- 登录 ---------------- */

function showLogin() {
  token = '';
  sessionStorage.removeItem('adminToken');
  if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
  $('adminView').style.display = 'none';
  $('loginView').style.display = 'flex';
  setTimeout(() => $('loginPwd').focus(), 50);
}

function showAdmin() {
  $('loginView').style.display = 'none';
  $('adminView').style.display = 'block';
  loadApiKey(true);
  if (!refreshTimer) {
    refreshTimer = setInterval(() => { loadOrders(true); loadAccount(true); }, 15000);
  }
}

async function doLogin() {
  const pwd = $('loginPwd').value;
  if (!pwd) return toast('请输入管理员密码', 'error');
  const btn = $('loginBtn');
  btn.disabled = true;
  btn.textContent = '登录中...';
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.msg || '登录失败');
    token = pwd;
    sessionStorage.setItem('adminToken', token);
    $('loginPwd').value = '';
    showAdmin();
    loadOrders();
    loadAccount();
    toast('登录成功', 'success');
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '登 录';
  }
}

/* ---------------- 余额 ---------------- */

async function loadAccount(silent) {
  try {
    const data = await api('/api/admin/account');
    const badge = $('balanceBadge');
    if (data.ok && data.balance !== null && data.balance !== undefined) {
      badge.textContent = '余额 ' + fmtMoney(data.balance);
      badge.className = 'badge green';
    } else {
      badge.textContent = '余额 ' + (data.msg || '未获取');
      badge.className = 'badge orange';
    }
  } catch (e) {
    if (!silent) toast(e.message, 'error');
  }
}

/* ---------------- 应用目录 ---------------- */

function renderApps() {
  const box = $('projectResults');
  const list = appsState.list;
  box.style.display = 'block';
  if (!list.length) {
    box.innerHTML = '<div class="empty-tip">没有找到相关应用，换个关键词，或确认 API Key 有权限（可点右上角「API 诊断」）</div>';
  } else {
    box.innerHTML = list.map((p, idx) => {
      const stockText = (p.stock === null || p.stock === undefined) ? '' : `库存 ${p.stock}`;
      const sel = selectedApp && appKey(selectedApp) === appKey(p) ? ' selected' : '';
      return `<div class="project-item${sel}" data-idx="${idx}">
        <div style="min-width:0">
          <div class="pname">${escapeHtml(p.name || '-')}</div>
          <div class="pmeta"><span>app_id ${escapeHtml(String(p.appId))}</span><span>cate_id ${escapeHtml(String(p.cateId))}</span>${p.country ? `<span>${escapeHtml(p.country)}</span>` : ''}${stockText ? `<span>${escapeHtml(stockText)}</span>` : ''}<span>${escapeHtml(cardTypeName(cardType))}</span></div>
        </div>
        <div class="price">${fmtMoney(p.price)}</div>
      </div>`;
    }).join('');
    box.querySelectorAll('.project-item').forEach((el) => {
      el.addEventListener('click', () => {
        selectedApp = list[Number(el.dataset.idx)];
        renderApps();
        renderSelected();
      });
    });
  }
  const totalPages = Math.max(1, Math.ceil((appsState.count || 0) / appsState.pageSize));
  if (appsState.count > appsState.pageSize) {
    $('projectPager').style.display = 'flex';
    $('pagerInfo').textContent = `第 ${appsState.page} / ${totalPages} 页，共 ${appsState.count} 个应用`;
    $('prevPageBtn').disabled = appsState.page <= 1;
    $('nextPageBtn').disabled = appsState.page >= totalPages;
  } else {
    $('projectPager').style.display = 'none';
  }
}

function renderSelected() {
  const box = $('selectedBox');
  if (!selectedApp) {
    box.style.display = 'none';
    $('createBtn').disabled = true;
    return;
  }
  box.style.display = 'flex';
  $('selName').textContent = selectedApp.name || ('App ' + selectedApp.appId);
  const parts = [`app_id ${selectedApp.appId}`, `cate_id ${selectedApp.cateId}`];
  if (selectedApp.country) parts.push(selectedApp.country);
  parts.push('单价 ' + fmtMoney(selectedApp.price));
  parts.push('卡片类型 ' + cardTypeName(cardType) + '（type=' + cardType + '）');
  $('selMeta').textContent = parts.join(' · ');
  $('createBtn').disabled = false;
}

async function searchApps(page) {
  const search = $('projectSearch').value.trim();
  appsState.search = search;
  appsState.page = page || 1;
  if (appsState.loading) return;
  appsState.loading = true;
  const btn = $('projectSearchBtn');
  btn.disabled = true;
  btn.textContent = '搜索中';
  try {
    const qs = new URLSearchParams({ search, page: appsState.page, pageSize: appsState.pageSize, type: String(cardType) });
    const data = await api('/api/admin/apps?' + qs.toString());
    if (!data.ok) throw new Error(data.msg || '搜索失败');
    appsState.list = data.list || [];
    appsState.count = data.count || 0;
    renderApps();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    appsState.loading = false;
    btn.disabled = false;
    btn.textContent = '搜索';
  }
}


/* ---------------- 创建订单 ---------------- */

async function createOrder() {
  if (!selectedApp) return toast('请先选择应用', 'error');
  let totalUses = 1;
  if (useMode === 'multi') {
    totalUses = parseInt($('totalUses').value, 10);
    if (!Number.isInteger(totalUses) || totalUses < 2 || totalUses > 100) {
      return toast('「可多次使用」时，请把可用次数填成 2~100 的整数', 'error');
    }
  }
  const btn = $('createBtn');
  btn.disabled = true;
  btn.textContent = '生成中...';
  try {
    const payload = {
      appId: selectedApp.appId,
      cateId: selectedApp.cateId,
      appName: selectedApp.name,
      country: selectedApp.country,
      price: selectedApp.price,
      type: cardType,
      totalUses,
      expiresInHours: Number($('expiresInHours').value),
      note: $('note').value.trim(),
    };
    const data = await api('/api/admin/orders', { method: 'POST', body: JSON.stringify(payload) });
    if (!data.ok) throw new Error(data.msg || '创建失败');
    lastCreatedLink = data.order.link;
    $('resultLink').value = lastCreatedLink;
    $('resultBox').style.display = 'block';
    $('resultBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    toast('订单链接已生成', 'success');
    loadOrders();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '生成订单链接';
  }
}

/* ---------------- 订单列表 ---------------- */

function orderStatusBadge(o) {
  if (o.status !== 'active') return '<span class="badge gray">已停用</span>';
  if (o.expired) return '<span class="badge orange">已过期</span>';
  if (o.waiting) return '<span class="badge blue">接码中</span>';
  if (o.remainingUses <= 0) return '<span class="badge orange">次数用完</span>';
  return '<span class="badge green">可接码</span>';
}

function recordStatusText(r) {
  if (r.status === 'waiting') return '等待短信';
  if (r.status === 'received') return r.code ? ('验证码 ' + r.code) : '已收到短信';
  if (r.status === 'expired') return '已超时停用';
  if (r.status === 'failed') return '取号异常';
  return r.status;
}

function renderOrders() {
  const wrap = $('orderList');
  const list = ordersCache;
  $('ordersCount').textContent = '共 ' + list.length + ' 个';
  if (!list.length) {
    wrap.innerHTML = '';
    $('orderEmpty').style.display = 'block';
    return;
  }
  $('orderEmpty').style.display = 'none';
  wrap.innerHTML = list.map((o) => {
    const records = (o.records || []).slice(-4).reverse().map((r) => {
      const cls = r.status === 'received' ? 'green' : r.status === 'waiting' ? 'blue' : (r.status === 'failed' || r.status === 'expired') ? 'orange' : 'gray';
      const txt = r.status === 'received' && r.code ? r.code : recordStatusText(r);
      const tail = r.phone ? r.phone.slice(-4) : '—';
      const title = [r.phone, r.errorMsg].filter(Boolean).join(' · ');
      return `<span class="badge ${cls}" title="${escapeHtml(title)}">${escapeHtml(tail)} · ${escapeHtml(txt)}</span>`;
    }).join('');
    const expireText = o.expiresAt ? fmtTime(o.expiresAt) : '永久有效';
    const meta = ['创建于 ' + fmtTime(o.createdAt)];
    if (o.country) meta.push('国家 ' + o.country);
    if (o.price !== null && o.price !== undefined) meta.push('单价 ' + fmtMoney(o.price));
    meta.push('卡片 ' + cardTypeName(o.type));
    if (o.note) meta.push('备注：' + o.note);
    return `<div class="order-card" data-id="${escapeHtml(o.id)}">
      <div class="order-head">
        <div style="min-width:0">
          <div class="order-title">${escapeHtml(o.appName)} <span class="mini-tag">app ${escapeHtml(o.appId)}</span> <span class="mini-tag">cate ${escapeHtml(o.cateId)}</span> ${orderStatusBadge(o)} <span class="badge ${o.totalUses > 1 ? 'blue' : 'gray'}">${o.totalUses > 1 ? '可多次使用 ' + o.totalUses + ' 次' : '仅可使用 1 次'}</span></div>
          <div class="order-sub">${escapeHtml(meta.join(' · '))}</div>
        </div>
      </div>
      <div class="order-link-line">
        <code title="${escapeHtml(o.link)}">${escapeHtml(o.link)}</code>
        <button class="btn btn-soft btn-sm" data-act="copy">复制链接</button>
        <button class="btn btn-ghost btn-sm" data-act="open">打开</button>
      </div>
      <div class="order-stats">
        <span>已用次数：<b>${o.usedUses}</b> / ${o.totalUses}</span>
        <span>剩余：<b>${o.remainingUses}</b></span>
        <span>有效期至：<b>${escapeHtml(expireText)}</b></span>
      </div>
      ${records ? `<div class="order-records">${records}</div>` : ''}
      <div class="order-actions">
        <button class="btn btn-ghost btn-sm" data-act="uses">修改次数</button>
        <button class="btn btn-ghost btn-sm" data-act="toggle">${o.status === 'active' ? '停用' : '启用'}</button>
        <button class="btn btn-danger btn-sm" data-act="delete">删除</button>
      </div>
    </div>`;
  }).join('');

  wrap.querySelectorAll('.order-card').forEach((card) => {
    const id = card.dataset.id;
    const order = list.find((x) => x.id === id);
    if (!order) return;
    card.querySelector('[data-act="copy"]').addEventListener('click', async () => {
      const ok = await copyText(order.link);
      toast(ok ? '链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'error');
    });
    card.querySelector('[data-act="open"]').addEventListener('click', () => window.open(order.link, '_blank'));
    card.querySelector('[data-act="uses"]').addEventListener('click', async () => {
      const used = order.usedUses || 0;
      const raw = prompt('设置该链接总共可使用几次（1~100，已用 ' + used + ' 次）：', String(order.totalUses));
      if (raw === null) return;
      const n = Number(String(raw).trim());
      if (!Number.isInteger(n) || n < 1 || n > 100) return toast('请输入 1~100 的整数', 'error');
      if (n < used) return toast('不能小于已使用次数（' + used + ' 次）', 'error');
      try {
        const data = await api('/api/admin/orders/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: JSON.stringify({ totalUses: n }),
        });
        if (!data.ok) throw new Error(data.msg || '修改失败');
        toast('已设置：本链接最多可用 ' + data.order.totalUses + ' 次（已用 ' + data.order.usedUses + '，剩余 ' + data.order.remainingUses + '）', 'success');
        loadOrders();
      } catch (e) { toast(e.message, 'error'); }
    });
    card.querySelector('[data-act="toggle"]').addEventListener('click', async () => {
      try {
        const data = await api('/api/admin/orders/' + encodeURIComponent(id), {
          method: 'PATCH',
          body: JSON.stringify({ status: order.status === 'active' ? 'disabled' : 'active' }),
        });
        if (!data.ok) throw new Error(data.msg || '操作失败');
        toast(order.status === 'active' ? '订单已停用' : '订单已启用', 'success');
        loadOrders();
      } catch (e) { toast(e.message, 'error'); }
    });
    card.querySelector('[data-act="delete"]').addEventListener('click', async () => {
      if (!confirm('确定删除这个订单吗？删除后买家链接立即失效。')) return;
      try {
        const data = await api('/api/admin/orders/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!data.ok) throw new Error(data.msg || '删除失败');
        toast('订单已删除', 'success');
        loadOrders();
      } catch (e) { toast(e.message, 'error'); }
    });
  });
}

async function loadOrders(silent) {
  try {
    const data = await api('/api/admin/orders');
    if (!data.ok) throw new Error(data.msg || '加载失败');
    ordersCache = data.list || [];
    renderOrders();
  } catch (e) {
    if (!silent) toast(e.message, 'error');
  }
}

/* ---------------- API 密钥设置 ---------------- */

let apiKeyVisible = false;

function renderApiKeyInfo(data) {
  const badge = $('apiKeyStatus');
  const info = $('apiKeyInfo');
  const clearBtn = $('apiKeyClearBtn');
  const testBtn = $('apiKeyTestBtn');
  if (data && data.configured) {
    badge.textContent = data.source === 'env' ? '已配置（环境变量）' : '已配置（已保存）';
    badge.className = 'badge green';
    let line = '当前密钥：' + (data.masked || '') + '（长度 ' + (data.length || 0) + '）';
    line += data.source === 'env'
      ? ' · 来自 Cloudflare 环境变量 API_KEY；在下方保存新密钥会优先使用新密钥'
      : ' · 保存在服务端数据库';
    info.textContent = line;
  } else {
    badge.textContent = '未配置';
    badge.className = 'badge red';
    info.textContent = '尚未配置 API 密钥，搜索应用、购买号码都会失败。请在下方粘贴密钥并点「保存密钥」';
  }
  clearBtn.style.display = (data && data.source === 'store') ? '' : 'none';
  testBtn.style.display = (data && data.configured) ? '' : 'none';
}

async function loadApiKey(silent) {
  try {
    const data = await api('/api/admin/api-key');
    if (!data.ok) throw new Error(data.msg || '读取 API 密钥状态失败');
    renderApiKeyInfo(data);
  } catch (e) {
    if (!silent) toast(e.message, 'error');
  }
}

async function saveApiKey() {
  const input = $('apiKeyInput');
  const key = input.value.trim();
  if (!key) return toast('请先粘贴 API 密钥', 'error');
  const btn = $('apiKeySaveBtn');
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    const data = await api('/api/admin/api-key', { method: 'POST', body: JSON.stringify({ apiKey: key }) });
    if (!data.ok) throw new Error(data.msg || '保存失败');
    input.value = '';
    if (apiKeyVisible) {
      apiKeyVisible = false;
      $('apiKeyInput').type = 'password';
      $('apiKeyToggleBtn').textContent = '显示';
    }
    renderApiKeyInfo(data);
    toast(data.msg || 'API 密钥已保存', 'success');
    testApiKey();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '保存密钥';
  }
}

async function clearApiKey() {
  if (!confirm('确定清除服务端保存的 API 密钥吗？如果环境变量 API_KEY 也没配置，管理台将无法搜索和购买。')) return;
  const btn = $('apiKeyClearBtn');
  btn.disabled = true;
  try {
    const data = await api('/api/admin/api-key', { method: 'DELETE' });
    if (!data.ok) throw new Error(data.msg || '清除失败');
    renderApiKeyInfo(data);
    toast(data.msg || '已清除保存的密钥', 'success');
    loadAccount();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function testApiKey() {
  const btn = $('apiKeyTestBtn');
  btn.disabled = true;
  btn.textContent = '测试中...';
  try {
    const data = await api('/api/admin/account');
    const badge = $('balanceBadge');
    if (data.ok && data.balance !== null && data.balance !== undefined) {
      badge.textContent = '余额 ' + fmtMoney(data.balance);
      badge.className = 'badge green';
      toast('连接成功，当前余额 ' + fmtMoney(data.balance), 'success');
    } else {
      badge.textContent = '余额 ' + ((data && data.msg) || '未获取');
      badge.className = 'badge orange';
      toast('连接失败：' + ((data && data.msg) || '未获取到余额，可点「API 诊断」查看原始返回'), 'error');
    }
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
}

/* ---------------- API 诊断 ---------------- */

async function showDiagnostics() {
  const btn = $('diagBtn');
  btn.disabled = true;
  try {
    const data = await api('/api/admin/diagnostics');
    if (!data.ok) throw new Error(data.msg || '诊断失败');
    $('diagPre').textContent = JSON.stringify(data, null, 2);
    $('diagCard').style.display = 'block';
    $('diagCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- 链接使用方式 ---------------- */

function setUseMode(mode) {
  useMode = mode === 'single' ? 'single' : 'multi';
  document.querySelectorAll('#useModeChips .chip').forEach((c) => c.classList.toggle('on', c.dataset.mode === useMode));
  const input = $('totalUses');
  input.disabled = useMode === 'single';
  if (useMode === 'single') {
    const cur = parseInt(input.value, 10);
    if (cur >= 2 && cur <= 100) multiUsePref = cur;
    input.value = '1';
  } else {
    input.value = String(multiUsePref || 3);
  }
  $('useModeHint').textContent = useMode === 'single'
    ? '链接只能使用 1 次：买家取号并收到短信后，本链接剩余次数为 0；需要新号码请新建订单链接。'
    : '买家可以反复打开同一个链接，每次点击「再获取一个新号码」都会获取一个全新号码（每次从 SMS Duo 余额扣 1 个号码的费用）；用满设定次数后链接不能再取号。建单后也可以点订单卡片上的「修改次数」随时调整。';
}

/* ---------------- 初始化 ---------------- */

function init() {
  $('loginBtn').addEventListener('click', doLogin);
  $('loginPwd').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
  $('logoutBtn').addEventListener('click', showLogin);
  $('diagBtn').addEventListener('click', showDiagnostics);
  $('diagCloseBtn').addEventListener('click', () => { $('diagCard').style.display = 'none'; });

  $('apiKeySaveBtn').addEventListener('click', saveApiKey);
  $('apiKeyInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveApiKey(); });
  $('apiKeyClearBtn').addEventListener('click', clearApiKey);
  $('apiKeyTestBtn').addEventListener('click', testApiKey);
  $('apiKeyToggleBtn').addEventListener('click', () => {
    apiKeyVisible = !apiKeyVisible;
    $('apiKeyInput').type = apiKeyVisible ? 'text' : 'password';
    $('apiKeyToggleBtn').textContent = apiKeyVisible ? '隐藏' : '显示';
  });

  $('totalUses').addEventListener('input', () => {
    if (useMode !== 'multi') return;
    const n = parseInt($('totalUses').value, 10);
    if (Number.isInteger(n) && n >= 2 && n <= 100) multiUsePref = n;
  });
  document.querySelectorAll('#useModeChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => setUseMode(chip.dataset.mode));
  });
  setUseMode('multi');

  document.querySelectorAll('#cardTypeChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const ct = Number(chip.dataset.ct) || 1;
      if (ct === cardType) return;
      cardType = ct;
      document.querySelectorAll('#cardTypeChips .chip').forEach((x) => x.classList.toggle('on', x === chip));
      selectedApp = null;
      renderSelected();
      appsState.list = [];
      appsState.count = 0;
      $('projectResults').style.display = 'none';
      $('projectPager').style.display = 'none';
      searchApps(1);
    });
  });

  $('projectSearchBtn').addEventListener('click', () => searchApps(1));
  $('projectSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchApps(1); });
  $('prevPageBtn').addEventListener('click', () => searchApps(appsState.page - 1));
  $('nextPageBtn').addEventListener('click', () => searchApps(appsState.page + 1));

  $('createBtn').addEventListener('click', createOrder);
  $('copyResultBtn').addEventListener('click', async () => {
    const ok = await copyText(lastCreatedLink);
    toast(ok ? '链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'error');
  });
  $('openResultBtn').addEventListener('click', () => window.open(lastCreatedLink, '_blank'));
  $('newOrderBtn').addEventListener('click', () => {
    $('resultBox').style.display = 'none';
    selectedApp = null;
    renderSelected();
    renderApps();
  });
  $('refreshOrdersBtn').addEventListener('click', () => { loadOrders(); loadAccount(); toast('已刷新'); });

  if (token) {
    fetch('/api/admin/orders', { headers: { 'x-admin-token': token } })
      .then((r) => {
        if (r.ok) { showAdmin(); loadOrders(); loadAccount(); }
        else showLogin();
      })
      .catch(() => showLogin());
  } else {
    showLogin();
  }
}

init();
