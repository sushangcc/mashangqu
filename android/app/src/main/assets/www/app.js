'use strict';

/* 码上取 —— 前端逻辑（零依赖） */

const $ = (sel) => document.querySelector(sel);

const state = {
  token: localStorage.getItem('msq_token') || '',
  items: [],
  stores: [],
  stats: { pending: 0, picked: 0, expiring: 0, expired: 0 },
  filter: { status: 'pending', store: '', q: '', sort: 'arrivedAt' },
  page: 'pickup',
  selected: null,
  batchResults: [],
  seenIds: new Set(),
  settings: { defaultExpiryDays: 3 },
};

const DAY = 24 * 60 * 60 * 1000;

/* ---------- 工具 ---------- */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, ms = 2600) {
  const wrap = $('#toastWrap');
  // 相同内容的提示先移除，避免连续操作时堆叠
  [...wrap.children].forEach((el) => { if (el.textContent === msg) el.remove(); });
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, ms);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* fall through */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ }
  ta.remove();
  return ok;
}

async function copyWithToast(text, label) {
  const ok = await copyText(text);
  toast(ok ? (label + '已复制') : '复制失败，请长按手动复制');
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function expiryInfo(p) {
  if (p.status === 'picked') return { text: '已取', cls: 'ok' };
  const t = new Date(p.expiresAt).getTime() - Date.now();
  if (isNaN(t)) return { text: '', cls: '' };
  if (t < 0) return { text: '已过期', cls: 'danger' };
  const days = Math.ceil(t / DAY);
  if (days <= 1) return { text: '今日到期', cls: 'warn' };
  if (days <= 3) return { text: '剩' + days + '天', cls: 'warn' };
  return { text: '剩' + days + '天', cls: '' };
}

/* ---------- API ---------- */
/**
 * API 基地址。
 * 浏览器访问时页面与 API 同源，返回空串（相对路径即可）。
 * WebView 以 file:///android_asset/www/ 加载页面时，页面自身没有源，
 * 必须用配置的服务地址拼出完整 URL，否则 /api 会解析到文件系统根而失败。
 */
function apiBase() {
  if (location.protocol !== 'file:') return '';
  const base = localStorage.getItem('msq_server') || '';
  return base ? base.replace(/\/+$/, '') : '';
}

/** 当前是否运行在 App 的 WebView 里（file:// 协议） */
function isNativeShell() {
  return location.protocol === 'file:';
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (body && typeof body === 'object' && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  headers['X-Auth-Token'] = state.token;

  // file:// 下没有服务端地址就直接抛错，交给离线逻辑处理，不必发无谓请求
  const base = apiBase();
  if (isNativeShell() && !base) {
    const err = new Error('尚未配置服务地址');
    err.noServer = true;
    throw err;
  }

  const res = await fetch(base + '/api' + path, { ...opts, headers, body });
  let data = {};
  try { data = await res.json(); } catch (e) { /* ignore */ }
  if (res.status === 401) {
    const err = new Error(data.message || 'unauthorized');
    err.unauthorized = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data.message || data.error || '请求失败');
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- 主题（自动 / 浅色 / 深色） ---------- */
const THEME_KEY = 'msq_theme';
const THEMES = ['auto', 'light', 'dark'];

function currentTheme() {
  const t = localStorage.getItem(THEME_KEY);
  return THEMES.includes(t) ? t : 'auto';
}

function applyTheme(t) {
  const theme = THEMES.includes(t) ? t : 'auto';
  if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  document.querySelectorAll('#themeTabsProfile .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.themeOpt === theme);
  });
  // 地址栏配色取实际计算值，避免在 JS 里硬编码色号
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (bg) meta.setAttribute('content', bg);
  }

  /*
   * 把实际主题告诉原生层，让系统状态栏与导航栏用同色。
   *
   * 不通知的话，App 内选「深色」而系统是浅色时，
   * 顶部会出现一条白色系统栏，与深色页面割裂。
   * 浏览器里没有这个桥接，直接跳过。
   */
  const bridge = window.__MASHANGQU_NATIVE__;
  if (bridge && typeof bridge.setDarkMode === 'function') {
    try {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
      // 简易亮度判断：--bg 形如十六进制色值
      const dark = isDarkColor(bg);
      bridge.setDarkMode(dark);
    } catch (e) { /* 忽略 */ }
  }
}

/** 判断十六进制颜色是否偏暗（用于同步系统栏配色） */
function isDarkColor(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  // 相对亮度，阈值 128（0.5 的近似）
  return (r * 299 + g * 587 + b * 114) / 1000 < 128;
}

function setTheme(t) {
  localStorage.setItem(THEME_KEY, t);
  applyTheme(t);
}

/* ---------- 离线缓存与待同步队列 ---------- */
const OFFLINE_KEY = 'msq_cache_v1';
const QUEUE_KEY = 'msq_queue_v1';
let offlineMode = false;

function isOffline() { return offlineMode; }

function setOffline(v) {
  if (offlineMode === v) return;
  offlineMode = v;
  renderOfflineBar();
}

function readQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

function writeQueue(arr) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(arr)); } catch (e) { /* ignore */ }
}

function queueLength() { return readQueue().length; }

/* ---------- 本地状态层（离线优先） ---------- */

/*
 * 设置与识别规则单独持久化。
 * 这样即使包裹缓存被同步覆盖，设置和规则也不会丢。
 */
const SETTINGS_KEY = 'msq_settings_v1';
const RULES_KEY = 'msq_rules_v1';

const DEFAULT_SETTINGS = { defaultExpiryDays: 3 };

function readSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const d = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...(d && typeof d === 'object' ? d : {}) };
  } catch (e) { return { ...DEFAULT_SETTINGS }; }
}

function writeSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (e) { /* 忽略 */ }
  state.settings = { ...DEFAULT_SETTINGS, ...s };
}

function readRules() {
  try {
    const raw = localStorage.getItem(RULES_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

function writeRules(arr) {
  try { localStorage.setItem(RULES_KEY, JSON.stringify(arr)); } catch (e) { /* 忽略 */ }
}

/** 本地追加一条识别规则，返回新规则对象 */
function addRuleLocally(rule) {
  const list = readRules();
  const item = {
    ...rule,
    id: 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    createdAt: new Date().toISOString(),
    matched: 0,
  };
  list.unshift(item);
  writeRules(list);
  return item;
}

function removeRuleLocally(id) {
  const list = readRules().filter((r) => r.id !== id);
  writeRules(list);
  return list;
}



/**
 * 入队一个待同步操作（同一条记录的状态改动只保留最后一次）。
 *
 * entry.localId：离线新建时本地生成的临时 id。
 * 重放成功后服务端会返回真实 id，flushQueue 用它建立
 * 临时 id → 真实 id 的映射，避免后续 patch/delete 打在假 id 上。
 */
function enqueue(entry) {
  const q = readQueue();

  /*
   * 同一条记录连续改动只保留最后一次，避免队列膨胀。
   * 注意不能跨记录合并：用 path 判断即可，因为 path 里含记录 id。
   * 但新增类操作（add / batch）必须全部保留，否则会漏数据。
   */
  const isMergeable = entry.op === 'patch' || entry.op === 'delete';
  const idx = isMergeable
    ? q.findIndex((e) => e.path === entry.path && (e.op === 'patch' || e.op === 'delete'))
    : -1;

  if (entry.op === 'patch' && idx >= 0) {
    // 保留首次入队的 localId 信息
    q[idx] = { ...entry, localId: q[idx].localId || entry.localId, at: Date.now() };
  } else {
    q.push({ ...entry, at: Date.now() });
  }
  writeQueue(q);
  renderOfflineBar();
}

/**
 * 重放离线队列：串行执行，失败则保留该条及之后的，等下次联网重试。
 *
 * 关键难点是「本地临时 ID」：
 *   离线新建的记录用 local_xxx 作为 id，服务端并不知道它。
 *   之后若用户对这条记录标记已取或删除，队列里存的是
 *   /packages/local_xxx，直接重放必然 404，改动就丢了。
 *
 * 因此重放 batch 新增后，要把返回的真实 id 与本地的临时 id 建立映射，
 * 替换掉后续队列里引用的路径，并同步更新内存与缓存里的记录 id。
 */
async function flushQueue() {
  const q = readQueue();
  if (q.length === 0) { setOffline(false); return { ok: 0, failed: 0 }; }

  // 本地临时 id → 服务端真实 id
  const idMap = {};
  let ok = 0;
  const remain = [];

  for (let i = 0; i < q.length; i++) {
    const e = q[i];
    // 用映射表修正路径中的临时 id（新增之后再改状态会遇到）
    let path = e.path;
    for (const [tmp, real] of Object.entries(idMap)) {
      if (path.includes(tmp)) path = path.split(tmp).join(real);
    }
    const body = e.body;

    try {
      const data = await api(path, { method: e.method, body });

      /*
       * 新增类操作成功后，把服务端分配的真实 id 与本地临时 id 对上。
       * 单条 add 与批量 batch 返回结构不同，分别处理。
       */
      if (e.op === 'add' && e.localId && data && data.item && data.item.id) {
        idMap[e.localId] = data.item.id;
        remapLocalIds(idMap);
      }

      if (e.op === 'batch' && data && Array.isArray(data.added)) {
        const locals = (body && body.items) || [];
        // 服务端按提交顺序返回 added，与提交列表一一对应（已存在会被 skipped 排除）
        const pendingLocals = locals.filter((it) => it.__localId);
        data.added.forEach((serverItem, idx) => {
          const local = pendingLocals[idx];
          if (local && local.__localId && serverItem && serverItem.id) {
            idMap[local.__localId] = serverItem.id;
          }
        });
        remapLocalIds(idMap);
      }
      ok += 1;
    } catch (err) {
      if (err.unauthorized) { remain.push(...q.slice(i)); break; }
      // 记录已在服务端消失：丢弃该操作，避免卡死队列
      if (err.status === 404) { ok += 1; continue; }
      remain.push(...q.slice(i));
      break;
    }
  }

  writeQueue(remain);
  renderOfflineBar();
  return { ok, failed: remain.length };
}

/**
 * 把内存与缓存里的本地临时 id 换成服务端真实 id。
 *
 * 不同步的话，界面上的记录仍是 local_xxx，
 * 下次对它的任何操作都会打到不存在的路径。
 */
function remapLocalIds(idMap) {
  const keys = Object.keys(idMap);
  if (keys.length === 0) return;
  let changed = false;
  for (const it of state.items) {
    if (it.id && idMap[it.id]) {
      it.id = idMap[it.id];
      delete it.pendingId;
      changed = true;
    }
  }
  if (changed) {
    saveCache(state.items, state.stores, state.stats);
  }
}

function saveCache(items, stores, stats) {
  try {
    localStorage.setItem(OFFLINE_KEY, JSON.stringify({
      items, stores, stats,
      savedAt: Date.now(),
      // 记录是否有未同步改动，重启后可据此提示用户
      dirty: queueLength() > 0,
    }));
  } catch (e) { /* 配额满忽略 */ }
}

/** 取全量包裹（不受当前筛选影响），供导出与统计使用 */
function allCachedItems() {
  const cached = readCache();
  return (cached && cached.items) || state.items;
}

/**
 * 把当前内存状态写回缓存。
 *
 * 离线场景下这是核心：新建、标记已取、删除都只改内存，
 * 如果不立刻落盘，重启 App 后改动就丢了，用户会看到「明明加过却没了」。
 * 因此所有乐观更新后都要调用它。
 */
function persistState() {
  saveCache(state.items, state.stores, state.stats);
}

function readCache() {
  try {
    const raw = localStorage.getItem(OFFLINE_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    return d && Array.isArray(d.items) ? d : null;
  } catch (e) { return null; }
}

/**
 * 用缓存填充内存状态，供离线启动立刻渲染。
 * 返回是否真的有缓存，调用方据此决定提示文案。
 */
function applyCacheToState() {
  const cached = readCache();
  if (!cached) return false;

  /*
   * 必须走 filterLocally，不能直接铺全量。
   * 否则启动时待取页会混入已取记录、门店筛选也会失效。
   * 缓存里存的是全量，显示用的永远是筛选后的子集。
   */
  state.items = filterLocally(cached.items || []);
  state.stores = cached.stores || [];
  state.stats = cached.stats || state.stats;
  return true;
}

/** 顶栏连接状态指示器 */
function renderConnState() {
  const wrap = $('#connState');
  const txt = $('#connText');
  const link = $('#connLink');
  if (!wrap || !txt) return;
  const pending = queueLength();
  wrap.classList.remove('online', 'offline', 'pending');
  if (offlineMode) {
    wrap.classList.add('offline');
    txt.textContent = pending > 0 ? '离线 · ' + pending : '离线';
    wrap.title = '未连接服务器' + (pending > 0 ? '，' + pending + ' 项待同步' : '');
  } else if (pending > 0) {
    wrap.classList.add('pending');
    txt.textContent = '同步中 · ' + pending;
    wrap.title = pending + ' 项待上传';
  } else {
    wrap.classList.add('online');
    txt.textContent = '在线';
    wrap.title = '已连接服务器';
  }

  /*
   * 「连接服务器」只在离线时追加在状态文字右侧。
   * 在线时不显示，也不占位。
   *
   * 点击唤起 Tailscale 建立 VPN，连上后回来点同步即可。
   */
  if (link) {
    link.hidden = !(offlineMode && isNativeShell());
  }
}

/** 离线提示条 */
function renderOfflineBar() {
  renderConnState();
  const el = $('#offlineBar');
  if (!el) return;
  const pending = queueLength();

  /*
   * 只保留两件必须告知的事：
   *   1. 有待同步项（离线期间改过数据）
   *   2. 联网且正在上传
   *
   * 纯「离线模式 · 正在显示本地缓存」不再显示：
   * 离线是常态用法，每次打开都顶一条黄色横幅很吵，
   * 顶栏的连接状态圆点已经表达了这个信息。
   */
  if (pending === 0) { el.hidden = true; return; }

  el.hidden = false;
  if (offlineMode) {
    el.textContent = '📴 ' + pending + ' 项改动待同步，联网后自动上传';
    el.className = 'offline-bar warn';
  } else {
    el.textContent = '🔄 正在同步 ' + pending + ' 项…';
    el.className = 'offline-bar sync';
  }
}

/**
 * 写操作统一入口：联网时直接发；断网时入队并返回 { queued: true }。
 *
 * 离线分支里必须做两件事，缺一不可：
 *   1. 入队，等待联网后重放
 *   2. 调用方负责把内存状态落盘（persistState）
 * 只入队不落盘的话，重启 App 后内存被清空，
 * 用户会看到「刚加的东西不见了」，实际队列里有、界面却读不到。
 *
 * @param {string} [op]       操作类型，用于队列合并策略
 * @param {string} [localId]  离线新建时本地生成的临时 id：
 *                            重放成功后用它建立「临时 id → 服务端 id」映射，
 *                            否则后续对该记录的改/删会打在假 id 上而 404
 */
async function mutate(path, method, body, op, localId) {
  /*
   * 已确认离线：直接入队，不发任何请求。
   *
   * 这是四个离线 bug 的共同根因：
   * 原先不管在不在线都先发 api()，离线时要等 fetch 失败
   * （局域网不通通常几秒，超时可达 30 秒）才入队返回。
   * 于是所有写操作都「延迟好久才生效」，期间界面还是旧状态，
   * 表现为：左滑取件卡片留空、恢复待取无反应、添加不成功。
   */
  if (isOffline()) {
    enqueue({ op: op || method.toLowerCase(), path, method, body, localId });
    return { ok: true, queued: true };
  }

  try {
    const data = await api(path, { method, body });
    return { ok: true, data };
  } catch (err) {
    if (err.unauthorized) throw err;
    // 网络层失败（无 status 说明没到服务端）→ 入队并切离线
    if (!err.status) {
      enqueue({ op: op || method.toLowerCase(), path, method, body, localId });
      setOffline(true);
      return { ok: true, queued: true };
    }
    throw err;
  }
}

/**
 * 本地重算统计（离线乐观更新后调用，避免数字不准）。
 *
 * 必须基于缓存全量而不是 state.items：
 *   state.items 是当前筛选（待取/已取/门店/搜索）后的子集。
 *   之前用它重算，导致停在「已取」页时 pending 被算成 0，
 *   「我的」页三个统计卡跟着错。
 */
function recalcStats() {
  const cached = readCache();
  const all = (cached && Array.isArray(cached.items)) ? cached.items : state.items;
  let pending = 0, picked = 0;
  for (const p of all) {
    if (p.status === 'picked') { picked += 1; continue; }
    pending += 1;
  }
  state.stats.pending = pending;
  state.stats.picked = picked;
}

/**
 * 更新一条记录的状态（离线用）。
 *
 * 必须同时改两处：
 *   1. 缓存里的全量列表（否则切页面后数据错乱）
 *   2. 当前显示的子集 state.items
 *
 * 然后按筛选条件重算 state.items 并重绘，
 * 这样卡片会真正从列表里移除、下面的卡片上移。
 */
function patchItemLocally(id, patch) {
  // 1. 改缓存全量
  const cached = readCache();
  if (cached && Array.isArray(cached.items)) {
    const target = cached.items.find((x) => x.id === id);
    if (target) Object.assign(target, patch);
    // 用全量重算统计，避免子集算错
    let pending = 0, picked = 0;
    for (const it of cached.items) {
      if (it.status === 'picked') picked += 1; else pending += 1;
    }
    cached.stats = { ...(cached.stats || {}), pending, picked };
    saveCache(cached.items, cached.stores, cached.stats);
    state.stats = cached.stats;
  }

  // 2. 同步当前子集
  const it = state.items.find((x) => x.id === id);
  if (it) Object.assign(it, patch);

  // 3. 按当前筛选重算显示列表：卡片会真正移出视口
  const latest = readCache();
  state.items = latest ? filterLocally(latest.items || []) : state.items;
  recalcStats();
  renderAll();
}

/**
 * 从本地移除一条记录（离线删除用）。逻辑同上，但改的是删除。
 */
function removeItemLocally(id) {
  const cached = readCache();
  if (cached && Array.isArray(cached.items)) {
    cached.items = cached.items.filter((x) => x.id !== id);
    let pending = 0, picked = 0;
    for (const it of cached.items) {
      if (it.status === 'picked') picked += 1; else pending += 1;
    }
    cached.stats = { ...(cached.stats || {}), pending, picked };
    saveCache(cached.items, cached.stores, cached.stats);
    state.stats = cached.stats;
  }
  state.items = state.items.filter((x) => x.id !== id);
  recalcStats();
  renderAll();
}

/**
 * 向本地新增记录（离线新增用），id 用调用方给的临时 id。
 */
function addItemLocally(item) {
  const cached = readCache();
  const items = (cached && cached.items) ? [...cached.items] : [...state.items];
  items.unshift(item);

  let pending = 0, picked = 0;
  for (const it of items) {
    if (it.status === 'picked') picked += 1; else pending += 1;
  }
  const stats = { ...((cached && cached.stats) || state.stats), pending, picked };
  const stores = rebuildStores(items);

  saveCache(items, stores, stats);
  state.stores = stores;
  state.stats = stats;
  state.items = filterLocally(items);
  renderAll();
}

/** 按包裹列表重建门店分类 */
function rebuildStores(items) {
  const map = new Map();
  for (const it of items) {
    const name = it.store || '未指定门店';
    const e = map.get(name) || { store: name, total: 0, pending: 0 };
    e.total += 1;
    if (it.status !== 'picked') e.pending += 1;
    map.set(name, e);
  }
  return [...map.values()];
}



/**
 * 服务器连通性探测。
 * 用 /api/health（无需口令、服务端不缓存）判断，比「请求没抛错」可靠：
 * 断网时 fetch 会抛 TypeError；服务端挂了也会抛。只有真正拿到响应才算在线。
 */
async function probeServer() {
  const base = apiBase();
  if (isNativeShell() && !base) return false;   // WebView 未配置地址时视为离线
  try {
    const ctrl = new AbortController();
    /*
     * 局域网延迟通常 5 到 50 毫秒，2.5 秒足够；
     * 但启动路径上不要等这么久：先用 1.2 秒快速判定，
     * 真连不上时后续轮询会再试，不会漏掉恢复。
     */
    const timer = setTimeout(() => ctrl.abort(), 1200);
    const res = await fetch(base + '/api/health?_=' + Date.now(), {
      signal: ctrl.signal,
      cache: 'no-store',
    });
    clearTimeout(timer);
    return res.ok;
  } catch (e) {
    return false;
  }
}

/* ---------- 数据加载 ---------- */
/**
 * 按当前筛选条件在本地过滤，供离线模式使用。
 *
 * 服务端 applyFilters 的等价实现，规则保持一致：
 *   status  status !== 'all' 时按状态过滤
 *   store   按门店名精确匹配
 *   q       在单号/取件码/门店/快递公司/平台/原文里模糊搜索
 *   sort    expiresAt 按到期时间升序，其余按到达时间倒序
 */
function filterLocally(items) {
  let list = [...items];
  const f = state.filter;

  if (f.status && f.status !== 'all') {
    list = list.filter((p) => p.status === f.status);
  }
  if (f.store) {
    list = list.filter((p) => (p.store || '未指定门店') === f.store);
  }
  const q = (f.q || '').trim().toLowerCase();
  if (q) {
    list = list.filter((p) =>
      [p.tracking, p.code, p.store, p.carrier, p.platform, p.raw]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
  }

  const sort = f.sort || 'arrivedAt';
  list.sort((a, b) => {
    if (sort === 'expiresAt') {
      return new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime();
    }
    return new Date(b.arrivedAt || b.createdAt).getTime() -
           new Date(a.arrivedAt || a.createdAt).getTime();
  });
  return list;
}

/**
 * 按当前筛选条件拉取数据。
 *
 * 注意：这里不再重放离线队列。重放统一由 syncNow() 负责，
 * 两处都做会导致重复上传、以及「拉取覆盖本地未上传改动」的问题。
 */
async function loadAll({ silent = false } = {}) {
  /*
   * 已确认离线：直接本地筛选，不发请求。
   * 否则每次切标签都要等一次超时才出结果。
   */
  if (isOffline()) {
    const cached = readCache();
    if (cached) {
      state.items = filterLocally(cached.items || []);
      state.stores = cached.stores || [];
      state.stats = cached.stats || state.stats;
      recalcStats();
      renderAll();
      return;
    }
    // 无缓存才继续走网络（首次使用连服务器的情况）
  }

  /*
   * 只向服务端要「全部」数据，筛选在本地做。
   *
   * 之前的做法是把当前筛选条件带给服务端，只拿回子集再存进缓存，
   * 结果缓存里只有当前页面的记录：
   *   在「待取」页同步 → 缓存里没有已取的，离线时翻不到
   *   在「已取」页同步 → 反之
   * 离线是主要用法，缓存必须始终是完整的。
   *
   * 代价是每次多传一点数据，目前几十条量级可以忽略。
   */
  let data;
  try {
    data = await api('/packages?status=all');
    setOffline(false);
    saveCache(data.items || [], data.stores || [], data.stats || {});
  } catch (err) {
    if (err.unauthorized) throw err;  // 口令问题交给上层处理
    // 网络不可用：先用缓存渲染
    setOffline(true);
    const cached = readCache();
    if (cached) {
      /*
       * 关键：必须按当前筛选条件本地过滤。
       * 直接把全部缓存铺进去的话，离线时点「待取 / 已取 / 门店」
       * 都看不到变化，像是标签失效了。
       * 门店与统计仍取缓存的全量，因为筛选栏要展示所有门店。
       */
      state.items = filterLocally(cached.items || []);
      state.stores = cached.stores || [];
      state.stats = cached.stats || state.stats;
      renderAll();
      /* 离线切换静默：顶栏圆点已表达状态 */
    } else {
      renderAll();
      if (!silent) toast('📴 无网络且无本地数据');
    }
    return;
  }

  const before = new Set(state.items.map((i) => i.id));
  /*
   * 缓存已在上面存过全量。这里只按当前筛选生成显示列表，
   * 直接赋 data.items 会把已取记录混进待取页。
   */
  saveCache(data.items || [], data.stores || [], data.stats || {});
  const allItems = data.items || [];
  state.items = filterLocally(allItems);
  state.stores = data.stores || [];
  state.stats = data.stats || state.stats;
  const fresh = allItems.filter((i) => !before.has(i.id) && i.status === 'pending');
  renderAll();
  // 「新到 N 个取件码」的屏幕提示会遮挡卡片，已按要求移除。
  // 系统通知（手机通知栏）不遮挡界面，保留。
  if (fresh.length && !silent) {
    notifySystem(fresh);
  }
}

function notifySystem(items) {
  try {
    if ('Notification' in window && Notification.permission === 'granted' && window.isSecureContext) {
      const names = items.slice(0, 2).map((i) => (i.store || '驿站') + ' ' + i.code).join('，');
      new Notification('码上取：新到取件码', { body: names, icon: './icons/icon-192.png' });
    }
  } catch (e) { /* ignore */ }
}

/* ---------- 渲染 ---------- */
function renderAll() {
  renderStats();
  renderTabs();
  renderSort();
  renderBanner();
  renderStores();
  renderList();
  renderPage();
  renderProfile();
  pushStatsToWidget();
}

/**
 * 把当前统计推送给桌面小部件。
 *
 * 为什么需要：
 *   小部件原先只从服务端拉数据。离线时用户新加的取件码存在
 *   localStorage 里，原生读不到，小部件数字就和 App 内对不上。
 *
 * 现在每次渲染完都推一份过去，小部件始终显示与 App 一致的数字，
 * 在线离线都一样。浏览器里没有这个桥接，调用会直接跳过。
 */
function pushStatsToWidget() {
  const bridge = window.__MASHANGQU_NATIVE__;
  if (!bridge || typeof bridge.syncWidgetStats !== 'function') return;

  try {
    /*
     * 统计按缓存里的全量算。
     * 不能用 state.items，它已经按当前筛选（待取/门店/搜索）过滤过，
     * 直接用它会让小部件的数字跟着筛选变。
     */
    const all = allCachedItems();
    let pending = 0, cainiao = 0, duoduo = 0;
    for (const it of all) {
      if (it.status === 'picked') continue;
      pending += 1;
      const name = it.store || '';
      if (name.includes('多多')) duoduo += 1;
      else if (name.includes('菜鸟') || name.includes('驿站')) cainiao += 1;
    }
    bridge.syncWidgetStats(pending, cainiao, duoduo, isOffline());
  } catch (e) {
    /* 推送失败不影响界面 */
  }
}

/* ---------- 页面路由（底栏：取件 / 全部 / 我的） ---------- */
const PAGES = ['pickup', 'all', 'mine'];

/*
 * 三个页面共用同一个 #list，任何时刻 DOM 里只有一份卡片。
 * 「取件」页用顶栏的 待取/已取 标签切换；「全部」页把 status 设为 all；
 * 「我的」页隐藏列表与顶栏，只显示个人页内容。
 */
function renderPage() {
  const page = PAGES.includes(state.page) ? state.page : 'pickup';
  state.page = page;
  const isMine = page === 'mine';
  $('#appHeader').hidden = isMine;
  $('#listWrap').hidden = isMine;
  $('#profilePage').hidden = !isMine;
  $('#fab').hidden = isMine;
  $('#statusTabs').hidden = page === 'all';
  /*
   * 三个页面标题统一带 📦 图标。
   * 之前只有取件页有图标，全部页写「全部包裹」、我的页写「我的」，
   * 切换时图标忽有忽无，看起来不连贯。
   */
  $('#pageTitle').textContent = isMine ? '📦 我的' : (page === 'all' ? '📦 全部包裹' : '📦 码上取');
  document.querySelectorAll('#bottomNav .nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.page === page);
  });
  const blob = $('#navBlob');
  if (blob) blob.style.setProperty('--blob-x', Math.max(0, PAGES.indexOf(page)) * 100 + '%');
}

function renderProfile() {
  const s = state.stats || {};
  $('#pfPending').textContent = s.pending || 0;
  $('#pfPicked').textContent = s.picked || 0;
  $('#pfTotal').textContent = (s.pending || 0) + (s.picked || 0);
  $('#pfUrl').textContent = state.lanUrl || location.origin;
  // 复用 applyTheme 同步选中态，避免两处逻辑不一致
  applyTheme(currentTheme());
  // 局域网地址按需拉取一次（手机要用它登录，localhost 对它无效）
  if (!state.lanUrl) {
    api('/config').then((cfg) => {
      state.lanUrl = pickLanUrl(cfg);
      const el = $('#pfUrl');
      if (el) el.textContent = state.lanUrl;
    }).catch(() => { /* 离线时保持 origin */ });
  }
}

/* 从「我的」页的统计卡跳转到对应列表 */
function jumpToStatus(status) {
  // 清掉可能残留的筛选，避免跳过去是空的
  state.filter.store = '';
  state.filter.q = '';
  const si = $('#searchInput');
  if (si) si.value = '';

  if (status === 'all') {
    state.page = 'all';
    state.filter.status = 'all';
  } else {
    state.page = 'pickup';
    state.filter.status = status === 'picked' ? 'picked' : 'pending';
  }
  renderPage();
  const blob = $('#navBlob');
  if (blob) {
    blob.classList.remove('squash');
    void blob.offsetWidth;
    blob.classList.add('squash');
  }
  loadAll().catch((err) => toast('加载失败：' + err.message));
}

/* 底栏切页：更新指示块（水滴动画由 .squash 触发）并按需加载数据 */
function navTo(page) {  if (!PAGES.includes(page) || page === state.page) return;
  state.page = page;
  if (page === 'all') state.filter.status = 'all';
  else if (page === 'pickup' && state.filter.status === 'all') state.filter.status = 'pending';
  renderPage();
  const blob = $('#navBlob');
  if (blob) {
    blob.classList.remove('squash');
    void blob.offsetWidth; // 强制重排，让动画可重复触发
    blob.classList.add('squash');
  }
  if (page === 'mine') { renderProfile(); return; }
  loadAll().catch((err) => toast('加载失败：' + err.message));
}

/**
 * 底栏水滴水滴拖动。
 *
 * 交互：
 *   按住底栏任意位置 → 水滴跟手指移动（松手前不切页）
 *   松手 → 吸附到最近的一个 tab 并切过去
 *   轻点 → 仍然是原来的直接点击切页
 *
 * 实现要点：
 *   - 用 Pointer Events 统一鼠标与触摸
 *   - 拖动时给水滴加 .dragging 类，禁用过渡动画，跟手才不粘滞
 *   - 位置用百分比：三个 tab 各占 1/3，公式为 x = (百分比 - 半格) 换算
 *   - 不改变原有 click 行为，点哪切哪依然有效
 */
function bindNavDrag() {
  const nav = $('#bottomNav');
  const blob = $('#navBlob');
  if (!nav || !blob) return;

  const items = [...nav.querySelectorAll('.nav-item')];
  if (items.length === 0) return;

  let dragging = false;
  let moved = false;
  let rect = null;
  let startX = 0;
  let suppressClickUntil = 0;

  /*
   * 触点 X 换算成水滴索引。
   * 要减 0.5：水滴按格子中心对齐，手指落第 n 格中心时
   * x/cell 等于 n+0.5，减去半格才是 n。
   */
  const posToIndex = (clientX) => {
    const inner = rect.width - 12;              // 左右各 6px padding
    const x = Math.min(Math.max(clientX - rect.left - 6, 0), inner);
    const cell = inner / items.length;
    const raw = x / cell - 0.5;
    return Math.min(Math.max(raw, 0), items.length - 1);
  };

  const setBlobIndex = (idx) => {
    blob.style.setProperty('--blob-x', idx * 100 + '%');
  };

  const onMove = (e) => {
    if (!dragging) return;

    /*
     * 关键：过了阈值才第一次跟手。
     * 之前 pointerdown 就把水滴挪到手指下，导致轻点时水滴
     * 先跳到手指位置再跳回原位，看起来像瞬移一闪。
     * 现在按下不动，确认是拖动后才接管。
     */
    if (!moved && Math.abs(e.clientX - startX) > 6) {
      moved = true;
      blob.classList.add('dragging');   // 确认拖动后才关过渡
    }
    if (!moved) return;

    setBlobIndex(posToIndex(e.clientX));
    e.preventDefault();
  };

  const onUp = (e) => {
    if (!dragging) return;
    dragging = false;
    blob.classList.remove('dragging');
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);

    if (moved) {
      const target = Math.round(posToIndex(e.clientX));
      setBlobIndex(target);
      const page = items[target]?.dataset.page;
      if (page) navTo(page);
      // 拖动后补发的 click 会再切一次页，用短窗口吞掉
      suppressClickUntil = Date.now() + 350;
    }
    /*
     * 没有拖动时什么都不做：
     * 交回 click 事件，由 navTo 用既有的弹簧过渡把水滴移过去。
     */
  };

  const onDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    rect = nav.getBoundingClientRect();
    dragging = true;
    moved = false;
    startX = e.clientX;
    // 注意：这里不动水滴、也不加 .dragging

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const onCaptureClick = (e) => {
    if (Date.now() < suppressClickUntil) {
      e.stopPropagation();
      e.preventDefault();
    }
  };

  nav.addEventListener('pointerdown', onDown);
  nav.addEventListener('click', onCaptureClick, true);
}

/* 到期提醒横幅：今日到期 / 已过期 的待取包裹 */
function renderBanner() {
  const el = $('#expiryBanner');
  const { expiring, expired } = state.stats;
  if (!expiring && !expired) {
    el.hidden = true;
    el.className = 'expiry-banner';
    return;
  }
  const parts = [];
  if (expired) parts.push('🔴 ' + expired + ' 个取件码已过期');
  if (expiring) parts.push('⏰ ' + expiring + ' 个今日到期');
  el.textContent = parts.join('，') + '（点击查看）';
  el.className = 'expiry-banner ' + (expired ? 'danger' : 'warn');
  el.hidden = false;
}

function renderSort() {
  document.querySelectorAll('#sortRow .sort-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.sort === state.filter.sort);
  });
}

function renderStats() {
  $('#statBadge').textContent = '待取 ' + state.stats.pending;
  document.title = (state.stats.pending ? '(' + state.stats.pending + ') ' : '') + '码上取';
  $('#tabPending').textContent = state.stats.pending ? ' ' + state.stats.pending : '';
}

function renderTabs() {
  document.querySelectorAll('#statusTabs .tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.status === state.filter.status);
  });
}

function renderStores() {
  const wrap = $('#storeChips');
  const chips = [];
  chips.push(`<button class="chip${state.filter.store ? '' : ' active'}" data-store="">全部门店</button>`);
  for (const s of state.stores) {
    const active = state.filter.store === s.store;
    chips.push(`<button class="chip${active ? ' active' : ''}" data-store="${esc(s.store)}">${esc(s.store)}${s.pending ? ' (' + s.pending + ')' : ''}</button>`);
  }
  wrap.innerHTML = chips.join('');
}

function renderList() {
  const list = $('#list');
  const empty = $('#emptyState');
  if (!state.items.length) {
    list.innerHTML = '';
    empty.hidden = false;
    const q = state.filter.q, st = state.filter.store;
    if (q) {
      empty.innerHTML = '<div class="big">🔍</div>没有找到匹配「' + esc(q) + '」的记录<br>试试快递单号、取件码或门店名称';
    } else if (st) {
      empty.innerHTML = '<div class="big">📭</div>「' + esc(st) + '」暂无记录';
    } else if (state.filter.status === 'pending') {
      empty.innerHTML = '<div class="big">🎉</div>没有待取的包裹<br>点击右下角 ＋ 添加，或开启短信自动提取';
    } else {
      empty.innerHTML = '<div class="big">📭</div>暂无记录';
    }
    return;
  }
  empty.hidden = true;
  list.innerHTML = '';
  for (const p of state.items) {
    const el = document.createElement('div');
    el.className = 'card ' + (p.status === 'picked' ? 'picked' : 'pending');
    el.dataset.id = p.id;
    el.innerHTML = cardInnerHTML(p);
    /*
     * 双向滑动：
     *   左滑 → 标记已取（待取卡片）
     *   右滑 → 删除（任何卡片）
     */
    enableSwipe(
      el,
      () => (p.status === 'pending' ? pickPackage(p) : null),
      () => openDetail(p.id),
      () => deletePackage(p)
    );
    list.appendChild(el);
  }
}

function cardInnerHTML(p) {
  const exp = expiryInfo(p);
  return `<div class="swipe-hint">已取 ✓</div>
    <div class="swipe-hint-del">删除 🗑</div>
    <div class="card-top">
      <span class="store">${esc(p.store || '未指定门店')}</span>
      <span class="expiry ${exp.cls}">${exp.text}</span>
    </div>
    <div class="card-code-row">
      <span class="code">${esc(p.code)}</span>
      <button class="btn-copy" data-copy="code" data-id="${esc(p.id)}" data-label="取件码">复制</button>
    </div>
    <div class="card-meta">
      ${p.carrier ? `<span class="chip-mini">${esc(p.carrier)}</span>` : ''}
      ${p.tracking ? `<span class="tracking" data-copy="tracking" data-id="${esc(p.id)}" data-label="单号">${esc(p.tracking)}</span>` : ''}
      <span class="time">${fmtTime(p.arrivedAt)} 到</span>
    </div>
    ${p.note ? `<div class="card-note">📝 ${esc(p.note)}</div>` : ''}`;
}

/* 左滑标记已取（触屏 + 鼠标统一用 Pointer Events） */
function enableSwipe(el, onPick, onClick, onDelete) {
  let startX = null;
  let startY = null;
  let dx = 0;
  let moved = false;
  const hint = el.querySelector('.swipe-hint');
  const hintDel = el.querySelector('.swipe-hint-del');

  /* 按方向显示对应提示，另一侧隐藏 */
  const setHint = (v, dir) => {
    if (hint) hint.style.opacity = dir === 'left' ? String(v) : '0';
    if (hintDel) hintDel.style.opacity = dir === 'right' ? String(v) : '0';
  };

  /*
   * 释放指针捕获。
   *
   * 不释放的话，卡片会一直占着这个 pointerId，
   * 之后弹出的确认框按钮收不到 click —— 表现为「按钮点了没反应」。
   */
  const releaseCapture = (e) => {
    if (el.releasePointerCapture && e && e.pointerId != null) {
      try { el.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
  };

  el.addEventListener('pointerdown', (e) => {
    startX = e.clientX;
    startY = e.clientY;
    dx = 0;
    moved = false;
    el.style.transition = 'none';
  });

  el.addEventListener('pointermove', (e) => {
    if (startX === null) return;
    const mx = e.clientX - startX;
    const my = e.clientY - startY;

    // 纵向滚动优先：手势以纵向为主则放弃，交给页面滚动
    if (Math.abs(my) > Math.abs(mx) && Math.abs(my) > 10) {
      startX = null;
      el.style.transform = '';
      setHint(0, '');
      return;
    }

    /* 左滑到 -220（取件），右滑到 +220（删除） */
    dx = Math.max(-220, Math.min(220, mx));
    if (Math.abs(dx) > 8) moved = true;
    el.style.transform = 'translateX(' + dx + 'px)';

    if (dx < 0) setHint(Math.min(1, -dx / 120), 'left');
    else setHint(Math.min(1, dx / 120), 'right');
  });

  const end = () => {
    if (startX === null) return;
    startX = null;

    if (dx < -80) {
      /* 左滑够远 → 取件 */
      el.style.transition = 'transform .25s ease';
      el.style.transform = 'translateX(-120%)';
      setHint(0, '');
      onPick();
    } else if (dx > 80 && onDelete) {
      /* 右滑够远 → 删除 */
      el.style.transition = 'transform .25s ease';
      el.style.transform = 'translateX(120%)';
      setHint(0, '');
      onDelete();
    } else {
      /* 不够远 → 弹回 */
      el.style.transition = 'transform .2s ease';
      el.style.transform = '';
      setHint(0, '');
      setTimeout(() => { el.style.transition = ''; }, 220);
    }
    dx = 0;
  };

  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', () => {
    startX = null;
    dx = 0;
    moved = false;
    el.style.transition = 'transform .2s ease';
    el.style.transform = '';
    setHint(0, '');
  });
  el.addEventListener('click', (e) => {
    if (moved) { moved = false; return; }
    if (e.target.closest('[data-copy]')) return; // 复制按钮交给委托处理
    onClick();
  });
}

async function pickPackage(p) {
  try {
    const r = await mutate('/packages/' + p.id, 'PATCH', { status: 'picked' }, 'patch');
    toast(r.queued ? '已取走 🎉（离线，联网后同步）' : '已取走 🎉');
    if (r.queued) {
      /*
       * 离线：改缓存全量 + 重算筛选后的列表。
       * 原先直接改 state.items 再 saveCache，会把「筛选后的子集」
       * 当成全量写回，导致切页面后数据错乱、卡片留空。
       */
      patchItemLocally(p.id, { status: 'picked', pickedAt: new Date().toISOString() });
      return;
    }
    await loadAll();
  } catch (e) {
    toast('操作失败：' + e.message);
    const el = document.querySelector('.card[data-id="' + p.id + '"]');
    if (el) {
      el.style.transition = 'transform .2s ease';
      el.style.transform = '';
      setTimeout(() => { el.style.transition = ''; }, 220);
    }
  }
}

/**
 * 下拉刷新。
 *
 * 取代顶栏的刷新按钮：手机上从顶部下拉是更自然的刷新手势。
 *
 * 用 touch 事件而不是 pointer：
 *   pointermove 在 passive 监听里无法 preventDefault，
 *   浏览器会把手势当成页面滚动，导致下拉手势根本收不到连续位移。
 *   touchmove 用 passive:false 才能拦住滚动、接管这个手势。
 *
 * 触发条件：
 *   页面滚动到最顶（scrollY <= 0）
 *   往下拉超过 70px 后松手
 */
function enablePullToRefresh() {
  const THRESHOLD = 70;   // 松手触发的距离
  const MAX_PULL = 110;   // 最多能拉多远

  let startY = null;
  let pulling = false;
  let dist = 0;
  let busy = false;

  const ind = document.createElement('div');
  ind.className = 'pull-indicator';
  ind.innerHTML = '<span class="pull-spin">⟳</span><span class="pull-text">下拉刷新</span>';
  document.body.appendChild(ind);
  const label = ind.querySelector('.pull-text');

  const setDist = (d) => {
    dist = d;
    ind.style.transform = 'translate(-50%, ' + (d - 40) + 'px)';
    ind.style.opacity = String(Math.min(1, d / THRESHOLD));
    ind.classList.toggle('ready', d >= THRESHOLD);
    label.textContent = d >= THRESHOLD ? '松手刷新' : '下拉刷新';
  };

  const reset = () => {
    startY = null;
    pulling = false;
    dist = 0;
    ind.classList.remove('ready', 'loading');
    ind.style.transform = 'translate(-50%, -40px)';
    ind.style.opacity = '0';
  };

  /*
   * 手势判定要非常保守，否则会把页面滚动和卡片滑动一起吞掉。
   *
   * 只有同时满足以下条件才接管：
   *   1. 单指
   *   2. 页面确实在最顶端（多个来源确认）
   *   3. 纵向位移明显大于横向（不是左右滑卡片）
   *   4. 往下拉超过 12px
   *
   * 任一不满足就立刻放弃，让浏览器正常滚动。
   */
  let startX2 = null;

  const atTop = () => {
    const de = document.documentElement;
    const b = document.body;
    return (window.scrollY || 0) <= 0
        && (de.scrollTop || 0) <= 0
        && (b.scrollTop || 0) <= 0
        && (window.pageYOffset || 0) <= 0;
  };

  const onStart = (e) => {
    if (busy) return;
    if (e.touches.length !== 1) return;
    if (!atTop()) return;
    /*
     * 只排除弹窗。卡片不排除 —— 在取件码区域下拉也要能刷新。
     * 卡片上的左右滑由 enableSwipe 处理，它靠「纵向位移更大就放弃」
     * 来让位给下拉刷新，两者不冲突。
     */
    if (e.target.closest && e.target.closest('.sheet-panel, .overlay, #backdrop')) return;

    startY = e.touches[0].clientY;
    startX2 = e.touches[0].clientX;
    pulling = false;
    dist = 0;
  };

  const onMove = (e) => {
    if (startY === null || busy) return;
    if (e.touches.length !== 1) return;

    const dy = e.touches[0].clientY - startY;
    const dx = Math.abs(e.touches[0].clientX - startX2);

    if (!pulling) {
      /*
       * 还没接管：只在「明显纵向 + 下拉超过 12px」时才决定接管。
       * 横向位移大于纵向时立刻放弃 —— 那是左右滑卡片。
       */
      if (dx > dy) { startY = null; return; }
      if (dy <= 12) return;
      if (!atTop()) { startY = null; return; }
      pulling = true;
    }

    if (dy > 0) {
      /* 已接管：这时才拦滚动，避免页面跟着一起动 */
      if (e.cancelable) e.preventDefault();
      const damped = Math.min(MAX_PULL, dy * 0.55);
      setDist(damped);
    } else {
      setDist(0);
    }
  };

  /* 松手：拉够了就同步，否则弹回 */
  const onEnd = async () => {
    if (startY === null) { reset(); return; }
    const shouldRefresh = pulling && dist >= THRESHOLD;
    startY = null;
    startX2 = null;
    pulling = false;

    if (!shouldRefresh) { reset(); return; }

    busy = true;
    ind.classList.add('loading');
    ind.style.transform = 'translate(-50%, 20px)';
    ind.style.opacity = '1';
    label.textContent = '同步中…';

    const pendingBefore = queueLength();
    try {
      const ok = await syncNow({ quiet: false });
      if (ok) {
        toast(pendingBefore > 0 ? '已同步最新数据' : '已是最新');
      } else if (pendingBefore > 0) {
        toast('📴 无法连接，' + pendingBefore + ' 项已保存在本地');
      } else {
        toast('📴 无法连接服务器，当前为离线数据');
      }
    } catch (e) {
      toast('同步失败：' + e.message);
    } finally {
      busy = false;
      reset();
    }
  };



  /*
   * 绑到 document 而不是 window：
   * WebView 里 window 的 touch 事件有时收不全，
   * document 上更稳。touchmove 必须 passive:false 才能 preventDefault。
   */
  document.addEventListener('touchstart', onStart, { passive: true });
  document.addEventListener('touchmove', onMove, { passive: false });
  document.addEventListener('touchend', onEnd, { passive: true });
  document.addEventListener('touchcancel', () => { if (!busy) reset(); }, { passive: true });
}

/**
 * 删除一条记录。
 *
 * 两处调用：
 *   卡片右滑到底（fromDetail 为 false，先确认再删）
 *   详情弹窗里的删除按钮（已经确认过，直接删）
 *
 * 离线优先：断网时只改本地缓存并入队，联网后自动重放。
 */
async function deletePackage(p, { fromDetail = false } = {}) {
  if (!p || !p.id) return;

  if (!fromDetail) {
    const ok = await uiConfirm(
      '删除取件码「' + p.code + '」这条记录？\n此操作不可恢复。',
      '删除记录'
    );
    if (!ok) {
      /* 用户取消：把卡片弹回原位 */
      const el = document.querySelector('.card[data-id="' + p.id + '"]');
      if (el) {
        el.style.transition = 'transform .2s ease';
        el.style.transform = '';
        setTimeout(() => { el.style.transition = ''; }, 220);
      }
      return;
    }
  }

  try {
    const r = await mutate('/packages/' + p.id, 'DELETE', undefined, 'delete');
    /*
     * 离线时服务端没删，本地要同步删掉，
     * 否则卡片滑走了记录还在，刷新又回来。
     */
    if (r.queued) removeItemLocally(p.id);

    if (fromDetail) closeSheets();
    toast('已删除' + (r.queued ? '（离线，联网后同步）' : ''));

    if (r.queued) {
      renderAll();
    } else {
      await loadAll();
    }
  } catch (e) {
    toast('删除失败：' + e.message);
    const el = document.querySelector('.card[data-id="' + p.id + '"]');
    if (el) {
      el.style.transition = 'transform .2s ease';
      el.style.transform = '';
      setTimeout(() => { el.style.transition = ''; }, 220);
    }
  }
}

function getItem(id) {
  return state.items.find((i) => i.id === id) || null;
}

/* ---------- 面板 ---------- */
function openSheet(id) {
  $('#backdrop').hidden = false;
  $('#' + id).hidden = false;
}
function closeSheets() {
  document.querySelectorAll('.sheet-panel').forEach((s) => (s.hidden = true));
  $('#backdrop').hidden = true;
}

/* ---------- 登录 ---------- */

/**
 * 页面内确认框，替代原生 confirm()。
 *
 * 为什么不用 confirm：
 * WebView 的原生对话框标题会显示「网址为 file:/// 的网页显示」，
 * 与液态玻璃 UI 完全不搭，用户也觉得突兀。
 * 这里用页面自己的玻璃弹窗，样式与登录框一致。
 *
 * @returns {Promise<boolean>} 用户是否确认
 */
function uiConfirm(message, title = '确认') {
  return new Promise((resolve) => {
    const overlay = $('#confirmOverlay');
    const okBtn = $('#confirmOk');
    const cancelBtn = $('#confirmCancel');
    if (!overlay || !okBtn || !cancelBtn) {
      // 兜底：结构缺失时退回原生
      resolve(window.confirm(message));
      return;
    }

    $('#confirmTitle').textContent = title;
    $('#confirmMsg').textContent = message;
    overlay.hidden = false;

    const cleanup = (result) => {
      overlay.hidden = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    // 点遮罩空白处视为取消
    const onBackdrop = (e) => { if (e.target === overlay) cleanup(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup(false);
      else if (e.key === 'Enter') cleanup(true);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);

    // 焦点给「确定」，方便键盘操作
    setTimeout(() => okBtn.focus(), 50);
  });
}

function showLogin(msg) {
  $('#loginOverlay').hidden = false;
  if (msg) { $('#loginError').textContent = msg; $('#loginError').hidden = false; }
  setTimeout(() => $('#loginToken').focus(), 60);
}
function hideLogin() {
  $('#loginOverlay').hidden = true;
  $('#loginError').hidden = true;
}

async function tryLogin(t) {
  state.token = t;
  try {
    const cfg = await api('/config');
    state.settings = cfg.settings || state.settings;
    localStorage.setItem('msq_token', t);
    hideLogin();
    await loadAll();
    toast('登录成功，数据已同步');
    return true;
  } catch (e) {
    state.token = '';
    showLogin(e.unauthorized ? '口令不正确，请重试' : '无法连接服务端：' + e.message);
    return false;
  }
}

/* ---------- 详情 ---------- */
function openDetail(id) {
  const p = getItem(id);
  if (!p) return;
  state.selected = p;
  $('#dCode').textContent = p.code;
  const rows = [
    ['门店', p.store || '未指定门店'],
    ['快递公司', p.carrier || '—'],
    ['快递单号', p.tracking || '—'],
    ['来源', p.platform || '—'],
    ['到达时间', fmtTime(p.arrivedAt) || '—'],
    ['到期时间', fmtTime(p.expiresAt) || '—'],
  ];
  $('#dGrid').innerHTML = rows.map(([k, v]) => `<div class="k">${k}</div><div class="v">${esc(v)}</div>`).join('');
  const note = $('#dNote');
  if (p.note) {
    note.hidden = false;
    note.textContent = '📝 ' + p.note;
  } else {
    note.hidden = true;
  }
  const raw = $('#dRaw');
  if (p.raw) {
    raw.hidden = false;
    raw.textContent = '原始短信：' + p.raw;
  } else {
    raw.hidden = true;
  }
  $('#dToggle').textContent = p.status === 'picked' ? '恢复待取' : '标记已取 ✓';
  openSheet('sheetDetail');
}

/* ---------- 编辑取件信息 ---------- */
/** ISO 字符串 → datetime-local 输入框所需格式（本地时区，YYYY-MM-DDTHH:mm） */
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function openEditInfo() {
  const p = state.selected;
  if (!p) return;
  $('#eiStore').value = p.store || '';
  $('#eiCode').value = p.code || '';
  $('#eiCarrier').value = p.carrier || '';
  $('#eiTracking').value = p.tracking || '';
  $('#eiPlatform').value = p.platform || '';
  $('#eiExpiresAt').value = toLocalInput(p.expiresAt);
  openSheet('sheetEditInfo');
}

async function saveEditInfo() {
  const p = state.selected;
  if (!p) return;
  const code = $('#eiCode').value.trim();
  if (!code) { toast('取件码不能为空'); return; }

  const patch = {
    store: $('#eiStore').value.trim(),
    code,
    carrier: $('#eiCarrier').value.trim(),
    tracking: $('#eiTracking').value.trim(),
    platform: $('#eiPlatform').value.trim(),
  };

  // 到期时间：仅在用户确实填写时提交（转回 ISO）
  const exp = $('#eiExpiresAt').value;
  if (exp) {
    const d = new Date(exp);
    if (isNaN(d.getTime())) { toast('到期时间格式不正确'); return; }
    patch.expiresAt = d.toISOString();
  }

  const r = await mutate('/packages/' + p.id, 'PATCH', patch, 'patch');
  if (r.queued) {
    patchItemLocally(p.id, patch);
    toast('已保存修改（离线，联网后同步）');
  } else {
    Object.assign(p, r.data.item);
    toast('已保存修改');
  }
  closeSheets();
  openDetail(p.id);
  if (!r.queued) await loadAll({ silent: true });
}

/* ---------- 备注编辑 ---------- */
function openEditNote() {
  const p = state.selected;
  if (!p) return;
  $('#editNote').value = p.note || '';
  openSheet('sheetEditNote');
}

async function saveEditNote() {
  const p = state.selected;
  if (!p) return;
  const note = $('#editNote').value.trim();
  try {
    const r = await mutate('/packages/' + p.id, 'PATCH', { note }, 'patch');
    if (r.queued) {
      patchItemLocally(p.id, { note });
      toast('备注已保存（离线，联网后同步）');
    } else {
      toast('备注已保存');
    }
    closeSheets();
    if (!r.queued) await loadAll();
  } catch (e) {
    toast('保存失败：' + e.message);
  }
}

/* ---------- 手动添加 ---------- */
function resetManualForm() {
  $('#fStore').value = '';
  $('#fCode').value = '';
  $('#fCarrier').value = '';
  $('#fTracking').value = '';
  $('#fPlatform').value = '';
  $('#fNote').value = '';
  $('#fExpiry').value = state.settings.defaultExpiryDays || 3;
  renderStoreQuickPick();
}

/**
 * 渲染「已有门店」快捷选择。
 *
 * 数据来源：当前内存里的包裹（离线时就是缓存），
 * 因此断网也能用，这一点对「平时离线用」的场景很重要。
 *
 * 规则：
 *   - 按出现次数从多到少，最多列 8 个，避免撑满面板
 *   - 同名门店去重；空门店不列
 *   - 没有任何历史门店时整块隐藏，不占位置
 */
function renderStoreQuickPick() {
  const wrap = $('#storeQuickPick');
  if (!wrap) return;

  const counts = new Map();
  for (const it of state.items) {
    const s = (it.store || '').trim();
    if (!s) continue;
    counts.set(s, (counts.get(s) || 0) + 1);
  }

  const list = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
    .slice(0, 8);

  if (list.length === 0) {
    wrap.hidden = true;
    wrap.innerHTML = '';
    return;
  }

  wrap.hidden = false;
  wrap.innerHTML = list
    .map(([name, n]) =>
      '<button type="button" data-store="' + esc(name) + '" title="' + esc(name) + '（' + n + ' 条）">' +
      esc(name.length > 10 ? name.slice(0, 10) + '…' : name) +
      '</button>')
    .join('');
}

async function saveManual() {
  const body = {
    store: $('#fStore').value.trim(),
    code: $('#fCode').value.trim(),
    carrier: $('#fCarrier').value.trim(),
    tracking: $('#fTracking').value.trim(),
    platform: $('#fPlatform').value.trim(),
    note: $('#fNote').value.trim(),
    expiresDays: Number($('#fExpiry').value) || undefined,
  };
  if (!body.code) { toast('请填写取件码'); return; }

  /* 本地查重：离线时服务端不可达，自己判断一次 */
  const dup = findLocalDuplicate(body);
  if (dup) {
    const go = await uiConfirm(
      '这条记录已存在：\n' + dup.code + (dup.store ? ' @ ' + dup.store : '') +
      '\n\n仍要再添加一条吗？',
      '可能重复'
    );
    if (!go) return;
  }

  try {
    // 先生成临时 id：联网成功时用不到，离线入队后靠它建立后续映射
    const localId = 'local_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const r = await mutate('/packages', 'POST', body, 'add', localId);
    if (r.queued) {
      // 离线：本地插入一条临时记录（pendingId 标记，联网重放后由服务端记录取代）
      const now = new Date().toISOString();
      const days = body.expiresDays || state.settings.defaultExpiryDays || 3;
      addItemLocally({
        id: localId,
        store: body.store, code: body.code, carrier: body.carrier,
        tracking: body.tracking, platform: body.platform, note: body.note,
        photo: '', status: 'pending', createdAt: now, arrivedAt: now,
        expiresAt: new Date(Date.now() + days * DAY).toISOString(),
        source: 'manual-offline', raw: '', pendingId: true,
      });
      toast('✅ 已添加（离线，联网后同步）：' + body.code);
    } else {
      toast('✅ 已添加：' + body.code);
    }
    closeSheets();
    resetManualForm();
    if (!r.queued) await loadAll();
  } catch (e) {
    toast(e.message === 'duplicate' ? '⚠️ ' + e.message.replace('duplicate', '该记录已存在') : '⚠️ ' + e.message);
  }
}

/**
 * 本地解析短信文本（离线用）。
 *
 * 与服务端 /api/parse 走同一个 parser.js，输出字段保持一致，
 * 差别只是自定义规则取本地缓存而非服务端规则库。
 */
function parseLocally(text) {
  /*
   * 用挂在 window 上的解析器，不用动态 import()：
   * App 以 file:// 加载页面，import() 会被 CORS 拦掉，
   * 而普通 script 早已把 MSQParser 载入全局。
   *
   * 自定义规则读本地存储：教学保存的规则离线也能立即生效。
   */
  const p = window.MSQParser;
  if (!p) throw new Error('解析器未加载');
  const rules = readRules();
  return p.parseTextLines(text, rules.length ? rules : null).map((r) => ({
    ok: r.ok,
    reason: r.reason,
    platform: r.platform,
    carrier: r.carrier,
    tracking: r.tracking,
    code: r.code,
    store: r.store,
    arrivedAt: r.arrivedAt,
    ruleId: r.ruleId,
    line: r.line,
  }));
}

/* ---------- 批量粘贴 ---------- */
async function parseBatch() {
  const text = $('#batchText').value;
  if (!text.trim()) { toast('请先粘贴短信内容'); return; }

  /*
   * 解析一律在本地做，不请求服务端。
   *
   * 这是 App 的核心能力，必须自己做主：
   *   1. 解析器（parser.js）本来就打包进了前端，纯正则、无网络依赖
   *   2. 服务端只负责同步数据，不该参与解析
   *   3. 走服务端会导致「装了新包却看不到新逻辑」——
   *      服务端进程没重启就还是旧代码，用户完全无法理解为什么没变化
   *   4. 走本地没有网络往返，粘贴完立刻出结果
   *
   * 自定义规则从本地 localStorage 读，离线在线都一样。
   */
  let results;
  try {
    results = parseLocally(text);
  } catch (err) {
    toast('解析失败：' + err.message);
    return;
  }

  state.batchResults = results;
  renderBatchPreview();
  const okCount = state.batchResults.filter((r) => r.ok).length;
  toast('解析完成：成功 ' + okCount + ' 条' + (state.batchResults.length - okCount ? '，失败 ' + (state.batchResults.length - okCount) + ' 条' : ''));
}

/**
 * 渲染短信解析预览。
 *
 * 抽成独立函数，因为教学/修正保存后要重新画一遍：
 * 用户改了门店，预览行必须立刻反映新值，
 * 否则点「确认添加」用的还是旧数据。
 */
function renderBatchPreview() {
  const wrap = $('#batchPreview');
  if (!wrap) return;

  wrap.innerHTML = state.batchResults.map((r, i) => {
    if (r.ok) {
      /*
       * 识别成功也带「修正」按钮。
       *
       * 原因：解析器能认出取件码，但门店常常认不出来，
       * 落库后要再去列表里改，很麻烦。
       * 这里允许在确认之前就把门店、取件码一并改掉。
       */
      const storeTxt = r.store || '未指定门店';
      return `<div class="preview-row"><span class="pc">${esc(r.code)}</span><span class="ps">${esc(storeTxt)}${r.carrier ? ' · ' + esc(r.carrier) : ''}${r.tracking ? ' · ' + esc(r.tracking) : ''}</span><button class="btn-copy" data-teach="${i}">修正</button><span style="color:var(--ok)">✓</span></div>`;
    }
    return `<div class="preview-row fail"><span class="pc">—</span><span class="ps">${esc(r.line || '')}</span><button class="btn-copy" data-teach="${i}">教学</button></div>`;
  }).join('');

  const okCount = state.batchResults.filter((r) => r.ok).length;
  const addBtn = $('#btnBatchAdd');
  if (addBtn) {
    addBtn.hidden = okCount === 0;
    addBtn.textContent = '确认添加 ' + okCount + ' 条';
  }
}

async function confirmBatch() {
  const items = state.batchResults
    .filter((r) => r.ok)
    .map((r) => ({
      store: r.store, code: r.code, carrier: r.carrier,
      tracking: r.tracking, platform: r.platform || '短信粘贴',
      arrivedAt: r.arrivedAt, source: 'sms-paste', raw: r.line,
    }));
  if (!items.length) return;

  /*
   * 给每条记录预生成临时 id 并写进提交体。
   * 离线时它是本地记录的 id；联网后服务端返回真实 id，
   * flushQueue 用 __localId 建立映射，保证后续改/删不会打到假 id。
   * 联网提交时服务端会忽略这个多余字段。
   */
  const now0 = Date.now();
  items.forEach((it, i) => {
    it.__localId = 'local_' + now0.toString(36) + i.toString(36) + Math.random().toString(36).slice(2, 5);
  });

  const r0 = await mutate('/packages/batch', 'POST', { items }, 'batch');
  closeSheets();
  $('#batchText').value = '';
  $('#batchPreview').innerHTML = '';
  $('#btnBatchAdd').hidden = true;
  if (r0.queued) {
    // 离线：本地先插入，联网后由服务端查重合并
    const now = new Date().toISOString();
    const days = state.settings.defaultExpiryDays || 3;
    for (const it of items) {
      addItemLocally({
        id: it.__localId,
        store: it.store || '', code: it.code, carrier: it.carrier || '',
        tracking: it.tracking || '', platform: it.platform || '', note: '',
        photo: '', status: 'pending', createdAt: now,
        arrivedAt: it.arrivedAt || now,
        expiresAt: new Date(Date.now() + days * DAY).toISOString(),
        source: it.source || 'sms-paste', raw: it.raw || '', pendingId: true,
      });
    }
    toast('✅ 已添加 ' + items.length + ' 条（离线，联网后同步）');
    return;
  }
  const data = r0.data;
  const skipCount = (data.skipped || []).length;
  toast('✅ 已添加 ' + data.added.length + ' 条' + (skipCount ? '，跳过重复 ' + skipCount + ' 条' : ''));
  await loadAll();
}

/* ---------- AI 教学（自定义识别规则） ---------- */

/**
 * 当前正在修正的那条识别结果。
 *
 * 弹窗里只能编辑取件码和门店，但单号、快递公司、到达时间
 * 也不能丢 —— 「记住并添加」要把它们一并存进列表，
 * 否则用户看到的记录没有单号。
 */
let teachPreset = null;

function openTeach(line, preset) {
  teachPreset = preset || null;
  $('#teachSample').value = line || '';
  $('#teachCode').value = (preset && preset.code) || '';
  $('#teachStore').value = (preset && preset.store) || '';
  $('#teachResult').textContent = '';
  openSheet('sheetTeach');
}

/**
 * 保存一条教学规则。
 *
 * @param {boolean} alsoAdd true 时同时把这条记录加进待取列表
 *
 * 完全本地：规则存在 localStorage，离线也能教、也能立即用于解析。
 * 联网时再顺带把规则推给服务端，让其他设备同步到。
 */
async function teachSave(alsoAdd) {
  const sample = $('#teachSample').value.trim();
  const code = $('#teachCode').value.trim();
  const store = $('#teachStore').value.trim();
  if (!sample || !code) { $('#teachResult').textContent = '请填写取件码'; return; }

  /* 调试日志 */
  try {
    console.log('[teach] sample=' + JSON.stringify(sample));
    console.log('[teach] code=' + JSON.stringify(code));
    console.log('[teach] store=' + JSON.stringify(store));
  } catch (e) {}

  const P = window.MSQParser;
  if (!P) { $('#teachResult').textContent = '❌ 解析器未加载'; return; }

  const rule = P.buildCustomRule(sample, code, store);
  if (!rule) {
    $('#teachResult').textContent = '❌ 取件码需出现在原文中';
    return;
  }
  try { console.log('[teach] rule=' + JSON.stringify(rule)); } catch (e) {}

  // 本地立即生效
  const saved = addRuleLocally(rule);
  try { console.log('[teach] saved rules=' + JSON.stringify(readRules().slice(0, 2))); } catch (e) {}
  $('#teachResult').textContent =
    '✅ 已记住：' + (saved.codeBefore || '开头') + '『取件码』' + (saved.codeAfter || '结尾');
  toast('已记住这类短信格式 🎓');
  renderRules();

  /*
   * 重新解析一遍预览。
   * 修正模式下用户可能改了门店，需要立刻反映到预览行，
   * 否则确认添加时用的还是旧门店。
   */
  const batchText = $('#batchText');
  if (batchText && batchText.value.trim()) {
    try {
      state.batchResults = parseLocally(batchText.value);
      renderBatchPreview();
      /*
       * 重解析后同步更新 teachPreset。
       * 刚学的规则可能补出了门店，用户点「记住并添加」时
       * 要存进去的是新值而不是弹窗打开时的旧值。
       */
      teachPreset = {
        ...(teachPreset || {}),
        code,
        store,
        line: sample,
      };
    } catch (e) { /* 重解析失败不影响规则保存 */ }
  }

  // 联网时同步规则给服务端（失败不影响本地）
  if (!isOffline()) {
    api('/rules', { method: 'POST', body: { sample, code, store } })
      .catch(() => { /* 服务端不可达则仅保留本地 */ });
  }

  /*
   * 「记住并添加」：把这条记录一并存进待取列表。
   *
   * 为什么需要这个按钮：
   *   原先只有「记住并验证」，用户填完点保存，
   *   规则记住了但记录没进列表，弹窗一关就回主页，等于白填。
   */
  if (alsoAdd) {
    await addFromTeach(code, store);
  }
}

/**
 * 本地查重：取件码、门店、单号三者全同才算重复。
 *
 * 与服务端 lib/store.js 的 findDuplicate 规则保持一致：
 *   任一字段为空视为无法比对，不算重复（空值相等没有信息量）
 *   只看待取状态的记录，7 天内的
 *
 * 离线时服务端不可达，只能靠这个函数提醒用户。
 */
function findLocalDuplicate(candidate) {
  const cached = readCache();
  const items = (cached && cached.items) ? cached.items : state.items;
  const DAY = 86400000;
  const now = Date.now();

  for (const p of (items || [])) {
    if (p.status !== 'pending') continue;

    const sameCode = candidate.code && p.code && p.code === candidate.code;
    const sameStore = candidate.store && p.store && p.store === candidate.store;
    const sameTracking = candidate.tracking && p.tracking && p.tracking === candidate.tracking;

    if (sameCode && sameStore && sameTracking) {
      const age = now - new Date(p.createdAt || p.arrivedAt || 0).getTime();
      if (age < 7 * DAY) return p;
    }
  }
  return null;
}

/**
 * 教学弹窗里「记住并添加」的实际动作。
 *
 * 复用 saveManual 的离线优先逻辑：
 *   在线 → 直接 POST，成功后重拉
 *   离线 → 入队 + 本地插入临时记录
 */
async function addFromTeach(code, store) {
  /*
   * 带上识别出的全部字段，不只是取件码和门店。
   * 单号、快递公司、到达时间都是识别结果的一部分，
   * 丢掉的话用户看到的记录会缺信息。
   */
  const p = teachPreset || {};
  const body = {
    store: String(store || '').trim(),
    code: String(code).trim(),
    carrier: String(p.carrier || '').trim(),
    tracking: String(p.tracking || '').trim(),
    platform: String(p.platform || '').trim(),
    arrivedAt: p.arrivedAt || undefined,
    raw: String(p.line || '').trim(),
  };
  if (!body.code) return;

  /*
   * 本地查重：离线时服务端不可达，只能自己判断。
   * 取件码、门店、单号三者全同才算重复（与 lib/store.js 的规则一致）。
   */
  const dup = findLocalDuplicate(body);
  if (dup) {
    const tip = await uiConfirm(
      '这条记录已存在：\n' + dup.code + (dup.store ? ' @ ' + dup.store : '') +
      '\n\n仍要再添加一条吗？',
      '可能重复'
    );
    if (!tip) return;
  }

  try {
    const localId = 'local_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const r = await mutate('/packages', 'POST', body, 'add', localId);

    if (r.queued) {
      const now = new Date().toISOString();
      const days = state.settings.defaultExpiryDays || 3;
      addItemLocally({
        id: localId,
        store: body.store, code: body.code,
        carrier: body.carrier, tracking: body.tracking,
        platform: body.platform, note: '',
        photo: '', status: 'pending', createdAt: now,
        arrivedAt: body.arrivedAt || now,
        expiresAt: new Date(Date.now() + days * 86400000).toISOString(),
        source: 'manual-offline', raw: body.raw || '', pendingId: true,
      });
      toast('✅ 已添加（离线）：' + body.code);
    } else {
      toast('✅ 已添加：' + body.code);
      await loadAll();
    }

    renderAll();
    closeSheets();

    /* 清空识别页，避免残留旧文本 */
    const batchText = $('#batchText');
    if (batchText) batchText.value = '';
    const preview = $('#batchPreview');
    if (preview) preview.innerHTML = '';
    state.batchResults = [];
  } catch (e) {
    toast(e.message === 'duplicate' ? '⚠️ 该记录已存在' : '⚠️ ' + e.message);
  }
}

/**
 * 渲染自定义规则列表。
 * 直接读本地，不再依赖服务端，离线也能看到已有规则。
 */
async function renderRules() {
  const wrap = $('#rulesList');
  const rules = readRules();
  if (!rules.length) {
    wrap.innerHTML = '<span class="muted">暂无自定义规则</span>';
    return;
  }
  wrap.innerHTML = rules.map((r) =>
    `<div class="rule-item">
       <span class="rule-pat">${esc(r.codeBefore || '')}<b>取件码</b>${esc(r.codeAfter || '')}</span>
       <span class="muted">命中 ${r.matched} 次</span>
       <button class="btn-outline small" data-delrule="${esc(r.id)}">删除</button>
     </div>`
  ).join('');
}

/* ---------- 驿站管理 ---------- */
async function openStoresManage() {
  renderStoresManage();
  openSheet('sheetStores');
}

function renderStoresManage() {
  const wrap = $('#storesManageList');
  const stores = state.stores || [];
  if (!stores.length) {
    wrap.innerHTML = '<p class="muted">暂无驿站分类。</p>';
    return;
  }
  wrap.innerHTML = stores.map((s) => `
    <div class="rule-item store-mgr" data-store="${esc(s.store)}">
      <span class="rule-pat">${esc(s.store)}</span>
      <span class="muted">${s.pending ? s.pending + ' 待取 / ' : ''}${s.total} 条</span>
      <button class="btn-outline small" data-act="rename">改名</button>
      <button class="btn-danger small" data-act="delete">删除</button>
    </div>`
  ).join('');
}

/**
 * 删除驿站（连同其下全部包裹）。
 *
 * 离线也能用：直接改本地数据并落盘，同时入队等联网重放。
 * 只有「同步取件码」需要网络，管理操作不该被拦。
 */
async function deleteStoreByName(name) {
  const n = (state.stores || []).find((s) => s.store === name);
  const count = n ? n.total : 0;
  if (!(await uiConfirm('删除驿站「' + name + '」及其全部 ' + count + ' 条包裹记录？\n此操作不可恢复。', '删除驿站'))) return;

  // 本地先行：移除该门店的全部包裹
  state.items = state.items.filter((p) => (p.store || '未指定门店') !== name);
  recalcStats();
  persistState();

  const r = await mutate('/stores', 'DELETE', { store: name }, 'store-delete');
  toast('已删除「' + name + '」' + count + ' 条包裹' + (r.queued ? '（离线，联网后同步）' : ''));

  if (!r.queued) await loadAll({ silent: true });
  else { renderAll(); renderStoresManage(); }
}

/**
 * 驿站改名（同名包裹自动合并）。
 * 同样本地优先，离线可用。
 */
async function renameStorePrompt(oldName) {
  const newName = prompt('把「' + oldName + '」改名为（同名包裹会合并）：', oldName);
  if (!newName || newName.trim() === '' || newName.trim() === oldName) return;
  const to = newName.trim();

  // 本地先行：把所有该门店的包裹改名并合并
  let changed = 0;
  for (const p of state.items) {
    if ((p.store || '未指定门店') === oldName) { p.store = to; changed += 1; }
  }
  persistState();

  const r = await mutate('/stores/rename', 'POST', { from: oldName, to }, 'store-rename');
  toast('已改名并合并 ' + changed + ' 条' + (r.queued ? '（离线，联网后同步）' : ''));

  if (!r.queued) await loadAll({ silent: true });
  else { renderAll(); renderStoresManage(); }
}

/* ---------- 设置 ---------- */
/** 选出最适合「其他设备访问」的地址：排除虚拟网卡，优先真实局域网 IPv4 */
function pickLanUrl(cfg) {
  const urls = (cfg && cfg.lanUrls) || [];
  // 虚拟网卡常见网段：VMware(192.168.62/117/137/138)、VirtualBox(192.168.56)
  const virtual = /^http:\/\/192\.168\.(56|62|117|137|138)\./;
  const real = urls.find((u) => !virtual.test(u));
  return real || urls[0] || location.origin;
}

async function openSettings() {
  // 先打开面板，再取数据：连不上服务器时也能进入设置改地址，
  // 而不是卡在请求上让按钮看起来「没反应」。
  openSheet('sheetSettings');

  /*
   * 设置读本地，不再依赖服务端：离线也能看到并修改有效天数。
   * 局域网地址只有在联网时才能拿到，失败就退回当前页面地址。
   */
  state.settings = readSettings();
  const cfg = isOffline() ? {} : await api('/config').catch(() => ({}));
  state.lanUrl = cfg.lanUrls ? pickLanUrl(cfg) : (cfg.lanUrl || location.origin);
  $('#setUrl').textContent = state.lanUrl || (isNativeShell() ? apiBase() || '未配置' : '');
  $('#setToken').textContent = state.token;
  $('#setExpiry').value = state.settings.defaultExpiryDays || 3;
  renderRules();

  // 「修改地址」只在 App 外壳内出现
  const editBtn = $('#btnEditServer');
  if (editBtn) editBtn.hidden = !isNativeShell();
}

/**
 * 保存设置。
 * 本地立即生效并持久化；联网时顺带同步给服务端。
 */
async function saveSettings() {
  const v = Number($('#setExpiry').value);
  if (!(v >= 1 && v <= 30)) { toast('有效天数需在 1~30 之间'); return; }

  writeSettings({ ...readSettings(), defaultExpiryDays: v });
  toast('设置已保存');

  if (!isOffline()) {
    api('/settings', { method: 'POST', body: { defaultExpiryDays: v } })
      .catch(() => { /* 服务端不可达则仅保留本地 */ });
  }
}

/**
 * 导出备份。
 *
 * 完全本地：直接用当前内存数据生成 JSON，不依赖服务端，
 * 离线也能备份。格式与服务端 /api/export 保持一致，
 * 因此导出的文件既能本地导入，也能上传到服务端恢复。
 */
function exportData() {
  try {
    const cached = readCache();
    // 导出全量：缓存里存的是完整列表，state.items 可能被筛选过
    const all = (cached && cached.items) || state.items;
    const data = {
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: readSettings(),
      rules: readRules(),
      packages: all,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'mashangqu-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast('备份已导出（' + all.length + ' 条）');
  } catch (e) {
    toast('导出失败：' + e.message);
  }
}

/**
 * 导入备份。
 *
 * 本地直接替换数据并落盘，离线可用。
 * 联网时再把整包推给服务端，让其他设备也能拿到。
 */
async function importData(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.packages)) throw new Error('格式不正确');
    if (!(await uiConfirm('导入将替换当前全部数据，确定继续？', '导入备份'))) return;

    // 本地替换：补齐服务端导入时会生成的字段
    const now = new Date().toISOString();
    const items = data.packages.map((p, i) => ({
      id: p.id || ('imp_' + Date.now().toString(36) + i),
      store: String(p.store || '').trim(),
      code: String(p.code || '').trim(),
      carrier: String(p.carrier || '').trim(),
      tracking: String(p.tracking || '').trim(),
      platform: String(p.platform || '导入').trim(),
      status: p.status === 'picked' ? 'picked' : 'pending',
      createdAt: p.createdAt || now,
      arrivedAt: p.arrivedAt || p.createdAt || now,
      expiresAt: p.expiresAt || now,
      pickedAt: p.pickedAt || null,
      source: p.source || 'import',
      raw: p.raw || '',
      note: p.note || '',
      photo: p.photo || '',
    }));

    state.items = items;
    // 门店列表按导入数据重建
    const names = [...new Set(items.map((i) => i.store || '未指定门店'))];
    state.stores = names.map((n) => ({
      store: n,
      total: items.filter((i) => (i.store || '未指定门店') === n).length,
      pending: items.filter((i) => (i.store || '未指定门店') === n && i.status === 'pending').length,
    }));
    recalcStats();
    persistState();

    if (data.settings) writeSettings(data.settings);
    if (Array.isArray(data.rules)) writeRules(data.rules);

    renderAll();
    renderRules();
    toast('✅ 已导入 ' + items.length + ' 条记录');

    // 联网时同步到服务端（失败不影响本地已导入的数据）
    if (!isOffline()) {
      api('/import', { method: 'POST', body: { data } })
        .catch(() => { /* 忽略：本地已生效 */ });
    }
  } catch (e) {
    toast('导入失败：' + e.message);
  }
}

/* ---------- 事件绑定 ---------- */
function bindEvents() {
  // 登录
  $('#btnLogin').addEventListener('click', () => tryLogin($('#loginToken').value.trim()));
  $('#loginToken').addEventListener('keydown', (e) => { if (e.key === 'Enter') tryLogin(e.target.value.trim()); });
  $('#btnTogglePwd').addEventListener('click', () => {
    const input = $('#loginToken');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('#btnTogglePwd').textContent = showing ? '显示' : '隐藏';
    input.focus();
  });

  // 顶栏
  /*
   * 「连接服务器」：离线时追加在状态文字右侧。
   * 点击唤起 Tailscale，用户点一下连接后回到 App 点同步即可。
   * 做不到真正后台建立 VPN（Android 的 VpnService 由系统把守）。
   */
  /*
   * 状态胶囊整块可点（离线时）：静默连接 Tailscale。
   *
   * 同步数据交给下拉刷新，这里只负责 VPN 一件事，
   * 所以「离线」和「打开VPN」不分成两个可点区域 —— 点哪都是打开 VPN。
   *
   * 优先静默连接（发广播给 Tailscale 的接收器，它会在后台建立 VPN），
   * 用户不用切出去、不用点任何东西。
   *
   * 静默连接发出后等待几秒，再探测一次服务端：
   *   连上了   → 提示已连接，界面自动变在线
   *   还没连上 → 提示可以手动打开 Tailscale 看看
   */
  $('#connState').addEventListener('click', async () => {
    if (!isOffline()) return;   // 在线时点击无动作
    const wrap = $('#connState');
    if (wrap.dataset.busy === '1') return;   // 连接中别重复点
    wrap.dataset.busy = '1';

    const native = window.__MASHANGQU_NATIVE__;
    const bridge = (native && typeof native.connectTailscale === 'function')
      ? native
      : (typeof window.MashangquNative !== 'undefined' ? window.MashangquNative : null);

    /* 没有静默连接能力（浏览器 / 旧版本）：退回打开 App */
    if (!bridge || typeof bridge.connectTailscale !== 'function') {
      if (bridge && typeof bridge.openTailscale === 'function') {
        bridge.openTailscale();
      } else {
        toast('请先在系统中打开 Tailscale 并连接');
      }
      wrap.dataset.busy = '0';
      return;
    }

    /*
     * 点击后左侧文字变「连接中…」，右侧「打开VPN」保留。
     * 整块仍是一个按钮，只是用文字反馈进度。
     */
    const txt = $('#connText');
    const old = txt ? txt.textContent : '';
    if (txt) txt.textContent = '连接中…';

    let sent = false;
    try { sent = !!bridge.connectTailscale(); } catch (e) { sent = false; }

    if (!sent) {
      if (txt) txt.textContent = old;
      wrap.dataset.busy = '0';
      toast('未检测到 Tailscale，请先安装');
      return;
    }

    /*
     * 广播只是"请求连接"，VPN 建立要几秒。
     * 轮询探测几次，连上就立刻提示，不必让用户干等。
     */
    let ok = false;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        ok = await syncNow({ quiet: true });
      } catch (e) { ok = false; }
      if (ok) break;
    }

    wrap.dataset.busy = '0';

    if (ok) {
      toast('已连接服务器');
      return;
    }

    if (txt) txt.textContent = old;
    toast('正在连接 Tailscale，稍等再试');
  });

  // 下拉刷新：从列表顶部往下拉触发同步（取代顶栏的刷新按钮）
  enablePullToRefresh();

  $('#btnSettings').addEventListener('click', () => openSettings().catch((e) => toast(e.message)));

  // 设置页内的「修改地址」，同样打开原生对话框
  $('#btnEditServer').addEventListener('click', () => {
    const bridge = window.__MASHANGQU_NATIVE__;
    if (bridge && typeof bridge.openSettings === 'function') {
      bridge.openSettings();
    } else {
      toast('此处仅在 App 内可用');
    }
  });
  $('#btnStoresManage').addEventListener('click', () => openStoresManage().catch((e) => toast(e.message)));
  $('#btnCopyUrlProfile').addEventListener('click', () => copyWithToast(state.lanUrl || location.origin, '服务地址'));

  // 「我的」页统计卡：点击跳转到对应列表
  $('#profilePage').addEventListener('click', (e) => {
    const b = e.target.closest('[data-goto]');
    if (b) jumpToStatus(b.dataset.goto);
  });

  // 驿站管理列表：改名 / 删除
  $('#storesManageList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const row = btn.closest('.store-mgr');
    if (!row) return;
    const name = row.dataset.store;
    if (btn.dataset.act === 'rename') renameStorePrompt(name).catch((e) => toast(e.message));
    else if (btn.dataset.act === 'delete') deleteStoreByName(name).catch((e) => toast(e.message));
  });

  // 底部导航：取件 / 全部 / 我的
  $('#bottomNav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item');
    if (b) navTo(b.dataset.page);
  });
  bindNavDrag();
  $('#btnSearch').addEventListener('click', doSearch);
  $('#searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

  // 主题切换（我的页）
  $('#themeTabsProfile').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (b && b.dataset.themeOpt) setTheme(b.dataset.themeOpt);
  });

  // 标签页 / 门店
  $('#statusTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.tab');
    if (!b) return;
    state.filter.status = b.dataset.status;
    state.page = b.dataset.status === 'all' ? 'all' : 'pickup';
    loadAll().catch((err) => toast(err.message));
  });
  // 门店 chips：单击筛选，长按弹删除确认（「全部门店」不可删）
  let chipPressTimer = null;
  let chipPressTarget = null;
  let chipLongPressed = false;
  $('#storeChips').addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.chip');
    if (!b || !b.dataset.store) return; // 空 data-store = 「全部门店」
    chipPressTarget = b;
    chipLongPressed = false;
    chipPressTimer = setTimeout(() => {
      chipPressTimer = null;
      chipLongPressed = true;
      const name = chipPressTarget.dataset.store;
      chipPressTarget = null;
      const entry = (state.stores || []).find((s) => s.store === name);
      const count = entry ? entry.total : 0;
      // setTimeout 回调不是 async，用 then 承接确认结果
      uiConfirm(
        '删除驿站「' + name + '」及其 ' + count + ' 条包裹记录？\n此操作不可恢复。',
        '删除驿站'
      ).then((ok) => {
        if (ok) deleteStoreByName(name).catch((err) => toast(err.message));
      });
    }, 550);
  });
  $('#storeChips').addEventListener('pointerup', () => { if (chipPressTimer) { clearTimeout(chipPressTimer); chipPressTimer = null; } chipPressTarget = null; });
  $('#storeChips').addEventListener('pointerleave', () => { if (chipPressTimer) { clearTimeout(chipPressTimer); chipPressTimer = null; } chipPressTarget = null; });
  $('#storeChips').addEventListener('click', (e) => {
    if (chipLongPressed) { chipLongPressed = false; return; } // 长按松手后不触发筛选
    const b = e.target.closest('.chip');
    if (!b) return;
    state.filter.store = b.dataset.store;
    loadAll().catch((err) => toast(err.message));
  });

  // 排序切换
  $('#sortRow').addEventListener('click', (e) => {
    const b = e.target.closest('.sort-btn');
    if (!b || b.dataset.sort === state.filter.sort) return;
    state.filter.sort = b.dataset.sort;
    loadAll().catch((err) => toast(err.message));
  });

  // 到期横幅：点击回到待取视图
  $('#expiryBanner').addEventListener('click', () => {
    state.filter.status = 'pending';
    state.page = 'pickup';
    state.filter.store = '';
    state.filter.q = '';
    $('#searchInput').value = '';
    loadAll().catch((err) => toast(err.message));
  });

  // 列表：复制按钮（卡片点击/滑动已由卡片自身绑定）
  $('#list').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy]');
    if (copyBtn) {
      const p = getItem(copyBtn.dataset.id);
      if (p) copyWithToast(p[copyBtn.dataset.copy], copyBtn.dataset.label || '');
      e.stopPropagation();
      return;
    }
  });

  // 详情操作
  $('#dCopyCode').addEventListener('click', () => state.selected && copyWithToast(state.selected.code, '取件码'));
  $('#dEdit').addEventListener('click', openEditNote);
  $('#btnEditNoteSave').addEventListener('click', () => saveEditNote().catch((e) => toast(e.message)));
  $('#dToggle').addEventListener('click', async () => {
    const p = state.selected;
    if (!p) return;
    const next = p.status === 'picked' ? 'pending' : 'picked';
    try {
      const r = await mutate('/packages/' + p.id, 'PATCH', { status: next }, 'patch');
      if (r.queued) {
        patchItemLocally(p.id, {
          status: next,
          pickedAt: next === 'picked' ? new Date().toISOString() : null,
        });
      }
      closeSheets();
      toast((next === 'picked' ? '已标记取走 🎉' : '已恢复待取') + (r.queued ? '（离线，联网后同步）' : ''));
      if (!r.queued) await loadAll();
    } catch (e) {
      toast('操作失败：' + e.message);
    }
  });
  $('#dEditInfo').addEventListener('click', () => openEditInfo());
  $('#btnEditInfoSave').addEventListener('click', () => saveEditInfo().catch((e) => toast('保存失败：' + e.message)));
  $('#dDelete').addEventListener('click', async () => {
    const p = state.selected;
    if (!p) return;
    if (!(await uiConfirm('删除取件码「' + p.code + '」这条记录？\n此操作不可恢复。', '删除记录'))) return;
    await deletePackage(p, { fromDetail: true });
  });

  // 面板关闭
  document.querySelectorAll('.sheet-close').forEach((b) =>
    b.addEventListener('click', () => closeSheets())
  );
  $('#backdrop').addEventListener('click', closeSheets);

  // FAB + 添加
  $('#fab').addEventListener('click', () => {
    resetManualForm();
    switchAddTab('manual');
    $('#batchText').value = '';
    $('#batchPreview').innerHTML = '';
    $('#btnBatchAdd').hidden = true;
    openSheet('sheetAdd');
  });
  $('#addTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-atab]');
    if (b) switchAddTab(b.dataset.atab);
  });
  // 门店快捷选择：点一下填入输入框并聚焦取件码，少点一次
  $('#storeQuickPick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-store]');
    if (!b) return;
    $('#fStore').value = b.dataset.store;
    $('#fCode').focus();
  });
  function switchAddTab(name) {
    $('#addManual').hidden = name !== 'manual';
    $('#addBatch').hidden = name !== 'batch';
    document.querySelectorAll('#addTabs .tab').forEach((t) =>
      t.classList.toggle('active', t.dataset.atab === name)
    );
  }
  $('#btnAddSave').addEventListener('click', saveManual);
  $('#btnBatchParse').addEventListener('click', () => parseBatch().catch((e) => toast('解析失败：' + e.message)));
  $('#btnBatchAdd').addEventListener('click', () => confirmBatch().catch((e) => toast('添加失败：' + e.message)));

  // 教学 / 修正
  $('#batchPreview').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-teach]');
    if (!btn) return;
    const i = Number(btn.dataset.teach);
    const r = state.batchResults[i];
    if (!r) return;
    /*
     * 成功行进入「修正」模式：预填整条识别结果。
     * 只预填取件码和门店的话，用户点「记住并添加」时
     * 单号和快递公司会丢 —— 那两个字段弹窗里没有输入框，
     * 只能靠这里带过去。
     */
    if (r.ok) {
      openTeach(r.line || '', {
        code: r.code,
        store: r.store,
        carrier: r.carrier,
        tracking: r.tracking,
        platform: r.platform,
        arrivedAt: r.arrivedAt,
        line: r.line,
      });
    } else {
      openTeach(r.line || '');
    }
  });
  $('#btnTeachSave').addEventListener('click', () => teachSave(false).catch((e) => toast('保存失败：' + e.message)));
  $('#btnTeachAdd').addEventListener('click', () => teachSave(true).catch((e) => toast('添加失败：' + e.message)));
  $('#rulesList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-delrule]');
    if (!btn) return;
    if (!(await uiConfirm('删除这条识别规则？', '删除规则'))) return;
    /*
     * 本地先在列表中移除；联网时再通知服务端删除。
     * 离线删除同样生效，符合「除同步外都本地」的定位。
     */
    removeRuleLocally(btn.dataset.delrule);
    toast('已删除规则');
    renderRules();
    if (!isOffline()) {
      api('/rules/' + btn.dataset.delrule, { method: 'DELETE' })
        .catch(() => { /* 服务端不可达则仅本地删除 */ });
    }
  });

  // 设置
  $('#btnCopyUrl').addEventListener('click', () => copyWithToast(state.lanUrl || location.origin, '服务地址'));
  $('#btnSaveSettings').addEventListener('click', () => saveSettings().catch((e) => toast(e.message)));
  $('#btnExport').addEventListener('click', exportData);
  $('#btnImport').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', (e) => {
    if (e.target.files[0]) importData(e.target.files[0]);
    e.target.value = '';
  });
}

function doSearch() {
  state.filter.q = $('#searchInput').value.trim();
  loadAll().catch((e) => toast(e.message));
}

/* ---------- 轮询（多手机同步 + 服务器恢复自动续传） ---------- */
/**
 * 后台轮询。
 *
 * 离线优先场景下轮询要克制：
 *   - 离线时不发业务请求，只做轻量探测（2.5 秒超时）
 *   - 服务器恢复后自动走一次 syncNow，把积压操作传上去
 *   - 页面切前台时立即补一次，避免后台挂起期间数据陈旧
 */
function startPolling() {
  const tick = async () => {
    if (document.hidden) return;
    if (isOffline()) {
      // 离线：仅探测是否恢复，不拉业务数据
      const alive = await probeServer();
      if (alive) await syncNow({ quiet: true });
      return;
    }
    await syncNow({ quiet: true });
  };

  setInterval(tick, 30000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick().catch(() => {});
  });
}

/* ---------- 启动 ---------- */
/*
 * Service Worker 只在「安全上下文」可用：https 协议，或 localhost / 127.0.0.1。
 * 局域网 http://192.168.x.x 属于不安全上下文，浏览器直接拒绝注册（W3C 规范，
 * 服务端无法绕过）。
 *
 * 影响：断网后若刷新或重开页面，浏览器拿不到 HTML/CSS/JS，页面打不开。
 * 已打开的页面不受影响（localStorage 数据缓存与离线队列仍然可用）。
 * 彻底解决需 App（资源打包进 APK）或为服务配置 HTTPS。
 */
function swAvailable() {
  return 'serviceWorker' in navigator && (
    location.protocol === 'https:' ||
    ['localhost', '127.0.0.1'].includes(location.hostname)
  );
}

function registerSW() {
  if (!swAvailable()) return;
  navigator.serviceWorker.register('/sw.js').catch(() => { /* 忽略 */ });
}

/**
 * 启动：离线优先。
 *
 * 设计前提（用户实际用法）：
 *   平时离线使用，偶尔连一次电脑同步。
 *   所以「打开就能看到数据」是第一要求，联网是锦上添花。
 *
 * 因此顺序是：
 *   1. 立刻用本地缓存渲染，不等待任何网络请求
 *   2. 后台静默探测服务端
 *       能连上   → 先上传积压操作，再拉取最新数据，覆盖缓存
 *       连不上   → 保持离线渲染，不打扰用户
 *   3. 只有在「既无缓存、又无口令」时才弹登录框
 *
 * 之前的实现是先请求服务端、失败才回退缓存，
 * 导致断网启动要等 4 秒超时，且口令失效时连缓存都看不到。
 */
(async function init() {
  applyTheme(currentTheme());
  // 设置与规则先取本地，保证离线时也按用户配置工作
  state.settings = readSettings();
  bindEvents();

  // 网络开关变化：恢复时后台补同步，断网时只更新界面状态
  window.addEventListener('online', () => { syncNow({ quiet: true }); });
  window.addEventListener('offline', () => setOffline(true));
  registerSW();

  // 无论何种模式，先把缓存铺上去，保证界面立刻有内容
  const hasCache = applyCacheToState();
  if (hasCache) {
    setOffline(true);        // 先按离线渲染，探测成功后再切回在线
    renderAll();
  } else {
    renderAll();
  }
  renderOfflineBar();

  const shell = isNativeShell();
  const server = shell ? (localStorage.getItem('msq_server') || '') : 'same-origin';
  const hasTarget = shell ? !!server : true;

  // App 外壳里没填服务地址：纯本地模式，加载完就结束
  if (!hasTarget) {
    if (hasCache) {
      /* 静默：首次无服务地址时也会显示界面 */
    } else {
      toast('未配置服务地址，点顶部按钮设置');
    }
    return;
  }

  // 没有口令但有缓存：也先把数据展示出来，口令问题在同步时才处理
  if (!state.token && hasCache) {
    /* 静默：无口令时也能正常浏览数据 */
    syncNow({ quiet: true });
    return;
  }

  if (!state.token && !hasCache) {
    showLogin();
    return;
  }

  /*
   * 有口令时同步。
   *
   * 分两种情况：
   *   有缓存 → 界面已有内容，同步放后台，不阻塞
   *   无缓存 → 界面是空的，必须等同步完成才有内容，因此 await
   *
   * 这样既保证离线启动瞬间可见，也让首次联网使用能直接出数据。
   */
  if (hasCache) {
    syncNow({ quiet: true }).catch(() => { /* 后台失败不影响界面 */ });
  } else {
    // 无缓存时界面是空的，跳过探测直接拉，尽快出数据
    await syncNow({ quiet: true, skipProbe: true });
  }

  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
  startPolling();
})();

/**
 * 一次完整的同步流程：探测 → 重放队列 → 拉取数据。
 *
 * 抽成单独函数的原因：启动、联网恢复、手动刷新、轮询都要用它，
 * 之前这些路径各自实现一遍，行为不一致（有的不重放队列、
 * 有的失败后不清状态）。
 *
 * @param {object} opts
 * @param {boolean} opts.quiet     静默模式：失败不弹 toast，用于后台轮询
 * @param {boolean} opts.skipProbe 跳过探测直接拉取，用于「无缓存时首屏要快」
 * @returns {Promise<boolean>}     是否同步成功
 */
async function syncNow({ quiet = false, skipProbe = false } = {}) {
  // 1. 探测服务端是否真的可达（只发一个轻量请求）
  if (!skipProbe) {
    const alive = await probeServer();
    if (!alive) {
      setOffline(true);
      if (!quiet && !readCache()) toast('📴 无法连接服务器');
      return false;
    }
  }

  // 2. 有积压的离线操作：先上传，避免被服务端的旧数据覆盖
  if (queueLength() > 0) {
    try {
      const r = await flushQueue();
      if (r.ok > 0 && !quiet) toast('🔄 已同步 ' + r.ok + ' 项离线操作');
      if (r.failed > 0) {
        // 队列没清空就别拉取，否则会把本地未上传的改动冲掉
        setOffline(true);
        if (!quiet) toast('⚠️ ' + r.failed + ' 项待重试');
        return false;
      }
    } catch (e) {
      setOffline(true);
      return false;
    }
  }

  // 3. 拉取最新数据写回缓存
  try {
    /*
     * 注意：不要传 status= 空参数。
     * 服务端 applyFilters 会把它当作有效筛选条件，
     * 结果把所有记录都过滤掉，同步后界面变成空白。
     * 只传 sort 即可拿到全部记录。
     */
    const data = await api('/packages?sort=arrivedAt');
    /*
     * 缓存存全量，显示用筛选后的子集。
     * 这里若直接赋全量，待取页会出现已取卡片。
     */
    const allItems = data.items || [];
    saveCache(allItems, data.stores || [], data.stats || {});
    state.items = filterLocally(allItems);
    state.stores = data.stores || [];
    state.stats = data.stats || state.stats;
    setOffline(false);
    renderAll();
    return true;
  } catch (e) {
    if (e.unauthorized) {
      // 口令错或换了口令：保留本地数据可看，只是不能同步
      setOffline(true);
      if (!quiet) showLogin('口令已失效，请重新输入');
      return false;
    }
    setOffline(true);
    return false;
  }
}
