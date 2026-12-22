'use strict';

const ORDER_ID = location.pathname.split('/').filter(Boolean).pop();
const $ = (id) => document.getElementById(id);

let order = null;
let acquireLoading = false;
let pollTimer = null;
let pollBusy = false;
let tickTimer = null;
let syncTimer = null;
let lastViewKey = '';
let clockSkew = 0;
let timeoutHandledKey = '';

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

async function copyText(text, okMsg) {
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (e) { /* fallback */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy');
      ta.remove();
    } catch (e) { ok = false; }
  }
  toast(ok ? (okMsg || '已复制') : '复制失败，请长按手动复制', ok ? 'success' : 'error');
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  let data = null;
  try { data = await res.json(); } catch (e) { throw new Error('服务返回异常，请稍后重试'); }
  if (res.status === 404) {
    const err = new Error(data.msg || '订单不存在或链接已失效');
    err.notFound = true;
    throw err;
  }
  return data;
}

function fmtClock(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDateTime(v) {
  if (!v) return '';
  const d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function recordStatusLabel(r) {
  if (r.status === 'waiting') return '等待短信';
  if (r.status === 'received') return '已收到验证码';
  if (r.status === 'expired') return '已超时停用';
  if (r.status === 'failed') return '取号异常';
  return r.status || '-';
}

function numberTtlSeconds() {
  return Number(order && order.numberTtlSeconds) || 180;
}

function waitingDeadline(w) {
  if (w && typeof w.deadlineAt === 'number' && w.deadlineAt > 0) return w.deadlineAt - clockSkew;
  return ((w && w.acquiredAt) || Date.now()) + numberTtlSeconds() * 1000 - clockSkew;
}

function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

/* ---------------- 渲染 ---------------- */

function renderHeader() {
  $('projectName').textContent = order.appName || '接码订单';
  const parts = [];
  if (order.appId) parts.push('app_id ' + order.appId);
  if (order.cateId) parts.push('cate_id ' + order.cateId);
  if (order.country) parts.push(order.country);
  $('projectCode').textContent = parts.join(' · ');
  const noteEl = $('orderNote');
  if (order.note) {
    noteEl.style.display = 'block';
    noteEl.textContent = order.note;
  } else {
    noteEl.style.display = 'none';
  }

  const badges = [];
  if (order.status !== 'active') badges.push('<span class="badge gray">订单已停用</span>');
  else if (order.expired) badges.push('<span class="badge orange">订单已过期</span>');
  else badges.push('<span class="badge green">订单有效</span>');
  badges.push(`<span class="badge blue">剩余次数 ${order.remainingUses} / ${order.totalUses}</span>`);
  if (order.typeLabel) badges.push(`<span class="badge gray">${escapeHtml(order.typeLabel)}</span>`);
  if (order.expiresAt && !order.expired) {
    const left = Math.max(0, order.expiresAt - Date.now());
    const h = Math.floor(left / 3600000);
    const m = Math.floor((left % 3600000) / 60000);
    badges.push(`<span class="badge gray">${h >= 24 ? '剩余 ' + Math.floor(h / 24) + ' 天' : '剩余 ' + (h > 0 ? h + ' 小时 ' : '') + m + ' 分钟'}</span>`);
  }
  $('orderMeta').innerHTML = badges.join('');
}

function renderWaiting(w) {
  const phone = w.phone;
  const sub = [];
  if (w.country) sub.push(w.country);
  if (w.price !== null && w.price !== undefined) sub.push('$' + Number(w.price).toFixed(2));
  $('actionArea').innerHTML = `
    <div class="number-box">
      <div class="number-label">你的手机号</div>
      <div class="phone-number" id="phoneText">${escapeHtml(phone)}</div>
      ${sub.length ? `<div class="phone-sub">${escapeHtml(sub.join(' · '))}</div>` : ''}
    </div>
    <div class="countdown-box">
      <div class="countdown-head">
        <span class="countdown-label">号码有效期倒计时</span>
        <span class="countdown-value" id="countdownText">03:00</span>
      </div>
      <div class="countdown-track"><div class="countdown-bar" id="countdownBar"></div></div>
      <div class="countdown-tip">倒计时结束号码自动停用，需手动获取新号码</div>
    </div>
    <div class="waiting-line"><span class="spinner"></span><span>正在等待短信验证码<span class="dots"></span></span></div>
    <div style="text-align:center;margin-top:8px;font-size:12px;color:var(--muted)">
      已等待 <span id="elapsedText" style="font-weight:700;color:var(--primary)">0</span> 秒 · 每 5 秒自动查询一次
    </div>
    <div class="action-grid" style="margin-top:12px">
      <button id="copyPhoneBtn" class="btn btn-soft span-2">复制号码</button>
    </div>
  `;
  $('copyPhoneBtn').addEventListener('click', () => copyText(phone, '号码已复制'));
  updateWaitingTick();
}

function renderReceived(r) {
  const canGetMore = order.status === 'active' && !order.expired && order.remainingUses > 0;
  $('actionArea').innerHTML = `
    <div class="number-box">
      <div class="number-label">已使用的手机号</div>
      <div class="phone-number" style="font-size:28px">${escapeHtml(r.phone)}</div>
      <div class="phone-sub"><button id="copyPhoneBtn" class="btn btn-ghost btn-sm" style="margin-top:6px">复制号码</button></div>
    </div>
    <div class="code-box">
      <div class="code-label">✓ 已收到短信</div>
      ${r.code ? `<div class="code-value">${escapeHtml(r.code)}</div>` : ''}
      ${r.content ? `<div class="sms-content">${escapeHtml(r.content)}</div>` : ''}
      <div class="code-time">${r.receiveTime ? '接收时间：' + escapeHtml(fmtDateTime(r.receiveTime)) : ''}</div>
      <div style="display:flex;gap:8px;margin-top:12px">
        ${r.code ? '<button id="copyCodeBtn" class="btn btn-primary" style="flex:1">复制验证码</button>' : ''}
        ${r.content ? '<button id="copySmsBtn" class="btn btn-ghost" style="flex:1">复制短信</button>' : ''}
      </div>
    </div>
    ${canGetMore
      ? `<div class="action-stack"><div style="text-align:center;font-size:12px;color:var(--muted)">本链接共可使用 ${order.totalUses} 次（已用 ${order.usedUses} 次）</div><button id="againBtn" class="btn btn-primary btn-lg btn-block">再获取一个新号码（剩余 ${order.remainingUses} 次）</button></div>`
      : `<div class="status-banner ${order.remainingUses <= 0 ? 'warn' : 'gray'}" style="margin-top:14px">${order.remainingUses <= 0 ? '本链接共 ${order.totalUses} 次已用 ${order.usedUses} 次，可用次数已用完；如需继续取新号码请联系卖家增加次数' : (order.expired ? '订单已过期' : '订单已停用')}</div>`}
  `;
  $('copyPhoneBtn').addEventListener('click', () => copyText(r.phone, '号码已复制'));
  if (r.code) $('copyCodeBtn').addEventListener('click', () => copyText(r.code, '验证码已复制'));
  if (r.content) $('copySmsBtn').addEventListener('click', () => copyText(r.content, '短信内容已复制'));
  if (canGetMore) $('againBtn').addEventListener('click', acquirePhone);
}

function renderAcquire(last) {
  const active = order.status === 'active' && !order.expired;
  const hasLeft = order.remainingUses > 0;
  let html = '';
  if (last && last.status === 'failed') {
    html += `<div class="status-banner warn" style="margin-top:14px">上一次取号出现异常（${escapeHtml(last.errorMsg || '未取得号码')}），已计入一次使用次数，请联系卖家处理。</div>`;
  }
  if (!active || !hasLeft) {
    let title = '次数已用完';
    let reason = '本链接已取满 ' + (order.totalUses || 0) + ' 个号码，可用次数已用完，请联系卖家增加次数。';
    if (order.status !== 'active') { title = '订单已停用'; reason = '订单已被停用，请联系卖家。'; }
    else if (order.expired) { title = '订单已过期'; reason = '订单已过期，请联系卖家重新获取链接。'; }
    html += `<div class="center-box" style="padding:26px 8px 10px">
      <div class="big-icon">${order.expired ? '⌛' : order.status !== 'active' ? '⛔' : '✅'}</div>
      <h3>${title}</h3>
      <p>${reason}</p>
    </div>`;
    $('actionArea').innerHTML = html;
    return;
  }
  if (last && last.status === 'expired') {
    html += `<div class="center-box" style="padding:22px 6px 6px">
      <div class="big-icon">⏱️</div>
      <h3>号码已超时停用</h3>
      <p>该号码在 ${numberTtlSeconds()} 秒内未收到短信，已自动停用<br>如需继续接码，请点击下方按钮手动获取一个新号码<br>（会消耗 1 次可用次数）</p>
    </div>
    <div class="action-stack">
      <button id="acquireBtn" class="btn btn-primary btn-lg btn-block">手动获取新号码（剩余 ${order.remainingUses} 次）</button>
    </div>`;
    $('actionArea').innerHTML = html;
    $('acquireBtn').addEventListener('click', acquirePhone);
    return;
  }
  html += `<div class="center-box" style="padding:22px 6px 6px">
      <div class="big-icon">📱</div>
      <h3>点击下方按钮获取手机号</h3>
      <p>获取号码后，请把它填到需要注册/登录的平台<br>每个号码有效期 ${numberTtlSeconds()} 秒，倒计时结束会自动停用<br>本页面会每 5 秒自动查询并显示短信验证码<br>同一个链接最多还可获取 ${order.remainingUses} 个新号码</p>
    </div>
    <div class="action-stack">
      <button id="acquireBtn" class="btn btn-primary btn-lg btn-block">获取新号码（剩余 ${order.remainingUses} 次）</button>
    </div>`;
  $('actionArea').innerHTML = html;
  $('acquireBtn').addEventListener('click', acquirePhone);
}

function renderHistory() {
  const records = (order.records || []).slice().reverse();
  if (!records.length) {
    $('historyCard').style.display = 'none';
    return;
  }
  $('historyCard').style.display = 'block';
  $('historyCount').textContent = '共 ' + records.length + ' 条';
  $('historyList').innerHTML = records.map((r) => {
    const badgeCls = r.status === 'received' ? 'green' : r.status === 'waiting' ? 'blue' : (r.status === 'failed' || r.status === 'expired') ? 'orange' : 'gray';
    const sub = [fmtTime(r.acquiredAt)];
    if (r.status === 'received' && r.content) sub.push(r.content);
    if ((r.status === 'failed' || r.status === 'expired') && r.errorMsg) sub.push(r.errorMsg);
    const right = r.code ? `<div class="history-code">${escapeHtml(r.code)}</div>` : `<span class="badge ${badgeCls}">${escapeHtml(recordStatusLabel(r))}</span>`;
    return `<div class="history-item">
      <div style="min-width:0">
        <div class="history-phone">${escapeHtml(r.phone || '—')}</div>
        <div class="history-sub" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:250px">${escapeHtml(sub.join(' · '))}</div>
      </div>
      <div style="text-align:right;flex-shrink:0">${right}</div>
    </div>`;
  }).join('');
}

function updateWaitingTick() {
  if (!order || !order.waiting) return;
  const w = order.waiting;
  const now = Date.now();
  const ttlMs = numberTtlSeconds() * 1000;
  const deadline = waitingDeadline(w);
  const leftMs = deadline - now;
  const elapsed = Math.max(0, Math.floor((now - (w.acquiredAt || now)) / 1000));
  const e = $('elapsedText');
  if (e) e.textContent = String(elapsed);
  const cd = $('countdownText');
  if (cd) cd.textContent = fmtCountdown(leftMs);
  const bar = $('countdownBar');
  if (bar) {
    const pct = ttlMs > 0 ? Math.max(0, Math.min(1, leftMs / ttlMs)) : 0;
    bar.style.width = (pct * 100).toFixed(2) + '%';
    bar.style.background = leftMs <= 30000 ? 'var(--red)' : 'var(--primary)';
  }
  if (leftMs <= 0) setTimeout(handleNumberTimeout, 0);
}

function handleNumberTimeout() {
  if (!order || !order.waiting) return;
  const w = order.waiting;
  const key = String(w.phone || '') + ':' + String(w.acquiredAt || '');
  if (timeoutHandledKey === key) return;
  timeoutHandledKey = key;
  const msg = '超过 ' + numberTtlSeconds() + ' 秒未收到短信，号码已自动停用';
  const records = order.records || [];
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.status === 'waiting' && r.phone === w.phone) {
      r.status = 'expired';
      r.expiredAt = Date.now();
      r.errorMsg = r.errorMsg || msg;
      break;
    }
  }
  order.waiting = null;
  stopPolling();
  lastViewKey = '';
  render();
  loadOrder(false);
}

function render() {
  if (!order) return;
  renderHeader();
  const waiting = order.waiting;
  const records = order.records || [];
  const latest = records.length ? records[records.length - 1] : null;
  const stateKey = ':' + order.status + ':' + order.expired + ':' + order.remainingUses;
  let viewKey = 'acquire' + stateKey + ':' + (latest ? latest.status + ':' + (latest.errorMsg || '') : '');
  if (waiting) viewKey = 'waiting:' + waiting.phone;
  else if (latest && latest.status === 'received') viewKey = 'received:' + latest.phone + ':' + (latest.code || '') + ':' + (latest.content || '') + stateKey;
  if (viewKey !== lastViewKey) {
    lastViewKey = viewKey;
    if (waiting) renderWaiting(waiting);
    else if (latest && latest.status === 'received') renderReceived(latest);
    else renderAcquire(latest);
  }
  renderHistory();
  if (waiting) startPolling(); else stopPolling();
  if (!tickTimer) tickTimer = setInterval(updateWaitingTick, 1000);
}

/* ---------------- 数据与操作 ---------------- */

function applyOrder(o) {
  if (o && typeof o.serverNow === 'number') clockSkew = o.serverNow - Date.now();
  order = o;
  render();
}

function showError(title, msg) {
  $('loadingCard').style.display = 'none';
  $('mainView').style.display = 'none';
  $('errorCard').style.display = 'block';
  $('errorTitle').textContent = title;
  $('errorMsg').textContent = msg;
}

async function loadOrder(showLoading) {
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID));
    if (!data.ok) throw new Error(data.msg || '加载失败');
    $('loadingCard').style.display = 'none';
    $('errorCard').style.display = 'none';
    $('mainView').style.display = 'block';
    applyOrder(data.order);
  } catch (e) {
    if (showLoading !== false) showError('无法打开订单', e.message || '加载失败，请稍后重试');
  }
}

async function acquirePhone() {
  if (acquireLoading) return;
  acquireLoading = true;
  const btn = $('acquireBtn');
  if (btn) { btn.disabled = true; btn.textContent = '正在购买号码...'; }
  const again = $('againBtn');
  if (again) { again.disabled = true; again.textContent = '正在购买号码...'; }
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID) + '/phone', { method: 'POST', body: '{}' });
    if (data.order) {
      order = data.order;
      if (typeof data.order.serverNow === 'number') clockSkew = data.order.serverNow - Date.now();
    }
    if (!data.ok) {
      if (data.order) { lastViewKey = ''; render(); }
      throw new Error(data.msg || '获取号码失败');
    }
    lastViewKey = '';
    render();
    toast('号码已获取，正在等待短信', 'success');
  } catch (e) {
    if (e.notFound) return showError('订单不存在', e.message);
    toast(e.message || '获取号码失败', 'error');
    if (order) { lastViewKey = ''; render(); }
  } finally {
    acquireLoading = false;
  }
}

/* ---------------- 轮询验证码（每 5 秒） ---------------- */

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(pollCode, 5000);
  setTimeout(pollCode, 1500);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

async function pollCode() {
  if (pollBusy || !order || !order.waiting) return;
  pollBusy = true;
  const phone = order.waiting.phone;
  try {
    const data = await api('/api/order/' + encodeURIComponent(ORDER_ID) + '/code?phone=' + encodeURIComponent(phone));
    if (!data.ok) return;
    if (data.order) {
      order = data.order;
      if (typeof data.order.serverNow === 'number') clockSkew = data.order.serverNow - Date.now();
    }
    if (data.found && data.record && data.record.status === 'received') {
      lastViewKey = '';
      toast(data.record.code ? ('验证码已收到：' + data.record.code) : '短信已收到', 'success');
      render();
      return;
    }
    if (order && !order.waiting) { lastViewKey = ''; render(); }
  } catch (e) {
    // 网络波动忽略，下个周期重试
  } finally {
    pollBusy = false;
  }
}

/* ---------------- 初始化 ---------------- */

async function init() {
  if (!ORDER_ID) {
    showError('链接无效', '订单链接不正确，请联系卖家重新获取。');
    return;
  }
  await loadOrder(true);

  syncTimer = setInterval(() => {
    if (document.hidden) return;
    if (order && order.waiting) return;
    loadOrder(false);
  }, 20000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && order) {
      if (order.waiting) { updateWaitingTick(); pollCode(); } else loadOrder(false);
    }
  });
}

init();
