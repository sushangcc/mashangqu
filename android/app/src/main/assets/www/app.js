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

  /*
   * 必须给请求设超时。
   *
   * 之前完全没有超时：fetch 会一直挂着，直到 TCP 层自己放弃。
   * 走 Tailscale 时链路 RTT 高、偶尔丢包，一个卡住的请求能拖 70 秒以上，
   * 期间所有依赖它的操作（切标签、取件、删除、下拉刷新）全都在等 ——
   * 这就是「VPN 下各种操作延迟很大」的直接原因。
   *
   * 超时值按用途分两档：
   *   GET    4.5 秒（本地读，正常几十毫秒）
   *   写操作 10 秒（服务端要落盘，给宽一点）
   *
   * 实现上用 Promise.race 而不是 AbortController：
   *   AbortSignal 在跨执行环境（jsdom 测试、部分 WebView）会因
   *   realm 不匹配抛出 "Expected signal to be an instance of AbortSignal"。
   *   Promise.race 只做超时判定，不取消底层请求，
   *   对"别让界面卡住"这个目的完全够用，且到处都能跑。
   */
  const method = (opts.method || 'GET').toUpperCase();
  const timeoutMs = opts.timeoutMs || (method === 'GET' ? 4500 : 10000);

  const doFetch = fetch(base + '/api' + path, { ...opts, headers, body });

  let res;
  try {
    res = await Promise.race([
      doFetch,
      new Promise((_, reject) => {
        setTimeout(() => {
          const err = new Error('请求超时');
          err.timeout = true;
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } catch (e) {
    if (e && e.timeout) throw e;
    throw e;
  }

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

const DEFAULT_SETTINGS = {
  defaultExpiryDays: 3,
  reminderOn: false,
  reminderTime: '08:30',
  /* 回到 App 时自动识别剪贴板里的取件码。默认开，可关 */
  clipboardOn: true,
};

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

/* ---------- 剪贴板自动识别 ---------- */

/*
 * 记住上次提示过的剪贴板内容。
 *
 * 同一段文本只提示一次 —— 用户从快递短信复制过来、
 * 加完关掉 App、再打开时不会又弹一次。
 * 换了一段新内容才算新的候选。
 */
const CLIP_SEEN_KEY = 'msq_clip_seen';

/*
 * 「已提示过」的判定基准必须和写入时完全一致。
 *
 * 之前写入时截断到 200 字，比较时却拿完整文本去比 ——
 * 长短信永远不相等（每次都重复弹窗），
 * 短短信相等（永久不再提示，用户以为功能坏了）。
 * 现在两边都走同一个归一化函数。
 */
function clipSeenKey(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function readClipSeen() {
  try { return localStorage.getItem(CLIP_SEEN_KEY) || ''; } catch (e) { return ''; }
}

function writeClipSeen(text) {
  try { localStorage.setItem(CLIP_SEEN_KEY, clipSeenKey(text)); } catch (e) { /* 忽略 */ }
}

/**
 * 检查剪贴板，有可识别的新取件码就弹提示。
 *
 * 触发时机：App 回到前台（见 bindClipboardWatch）。
 * 不轮询、不后台监听 —— Android 10+ 限制后台读剪贴板，硬做也不可靠。
 *
 * @param {boolean} manual 用户主动点击时为 true：忽略「已提示过」的记录
 */
function checkClipboard({ manual = false } = {}) {
  const bridge = window.__MASHANGQU_NATIVE__;
  /* 只有 App 外壳能读；浏览器里没有这个桥接，直接跳过 */
  if (!bridge || typeof bridge.readClipboard !== 'function') return;

  if (!manual && !state.settings.clipboardOn) return;

  let text = '';
  try { text = bridge.readClipboard() || ''; } catch (e) { return; }
  if (!text.trim()) {
    if (manual) toast('剪贴板是空的');
    return;
  }

  /* 同一段内容不重复提示（基准与写入时一致） */
  if (!manual && clipSeenKey(text) === readClipSeen()) return;

  /*
   * 先用解析器判断这段文本里有没有取件码。
   *
   * 两种情况要区分：
   *   完整短信  → 解析器能提取门店/单号/快递公司
   *   只有码    → 解析器认不出（缺上下文），但用户确实复制了取件码
   *
   * 后者不能直接放弃：从 App 里点「复制」拿到的就是纯取件码，
   * 再回到 App 时应该能识别出来。用一个宽松的兜底正则匹配
   * 「数字+连字符」形式的码（如 1-3-9984、4-2-2237）。
   */
  let results = [];
  try { results = parseLocally(text) || []; } catch (e) { results = []; }
  let found = results.filter((r) => r && r.ok && r.code);

  if (!found.length) {
    /* 兜底：整段文本就是一个取件码 */
    const trimmed = text.trim();
    if (/^[\d\-\s]{3,20}$/.test(trimmed)) {
      found = [{
        ok: true,
        code: trimmed.replace(/\s+/g, ''),
        store: '',
        tracking: '',
        carrier: '',
        platform: '',
        arrivedAt: '',
        line: trimmed,
      }];
    }
  }

  if (!found.length) {
    if (manual) toast('剪贴板里没识别到取件码');
    return;
  }

  /*
   * 去掉已经加过的（同取件码 + 同门店 + 同单号才算重复）。
   * 全都加过就不用提示了。
   */
  const fresh = found.filter((r) => {
    const dupe = findLocalDuplicate({ code: r.code, store: r.store, tracking: r.tracking });
    return !dupe;
  });

  if (!fresh.length) {
    if (manual) toast('识别到的取件码都已添加过');
    return;
  }

  /*
   * 只有真正要弹窗时才记「已提示」。
   * 放在前面会导致：解析失败或全部重复时也记下来，
   * 之后同一段内容就再也不会提示 —— 看起来就是功能失效。
   */
  writeClipSeen(text);

  /* 让用户确认后再入库，不自动添加 */
  showClipboardConfirm(fresh);
}

/**
 * 弹「发现取件码」确认框。
 *
 * 不做自动添加：剪贴板里可能是很久以前复制的内容，
 * 静默入库会让人莫名其妙多出记录。
 */
function showClipboardConfirm(items) {
  const first = items[0];
  const detail = items.length > 1
    ? items.map((r) => r.code + (r.store ? ' ' + r.store : '')).join('\n')
    : (first.store ? first.store + ' ' : '') + first.code;

  uiConfirm(
    '剪贴板里有 ' + items.length + ' 个取件码\n' + detail,
    '发现取件码'
  ).then((ok) => {
    if (!ok) return;
    addClipboardItems(items).catch((e) => toast('添加失败：' + e.message));
  });
}

/** 把剪贴板识别结果批量入库 */
async function addClipboardItems(items) {
  const now = new Date().toISOString();
  const DAY = 86400000;
  const days = state.settings.defaultExpiryDays || 3;

  /*
   * 预生成临时 id 并写进提交体。
   * 离线时它是本地记录的 id；联网后服务端返回真实 id，
   * flushQueue 用 __localId 建立映射，保证后续改/删不会打到假 id。
   */
  const now0 = Date.now();
  const prepared = items.map((r, i) => ({
    store: r.store || '',
    code: r.code,
    carrier: r.carrier || '',
    tracking: r.tracking || '',
    platform: r.platform || '剪贴板',
    arrivedAt: r.arrivedAt || now,
    source: 'clipboard',
    /* parseLocally 返回的原始行叫 line，不是 raw */
    raw: r.line || r.raw || '',
    __localId: 'clip_' + now0.toString(36) + i.toString(36) + Math.random().toString(36).slice(2, 5),
  }));

  /* 本地先插入：界面立刻出现，不等网络 */
  for (const it of prepared) {
    addItemLocally({
      id: it.__localId,
      store: it.store,
      code: it.code,
      carrier: it.carrier,
      tracking: it.tracking,
      platform: it.platform,
      note: '',
      photo: '',
      status: 'pending',
      createdAt: now,
      arrivedAt: it.arrivedAt,
      expiresAt: new Date(Date.now() + days * DAY).toISOString(),
      source: 'clipboard',
      raw: it.raw,
      pendingId: true,
    });
  }

  const r = await mutate('/packages/batch', 'POST', { items: prepared }, 'batch');

  toast(prepared.length > 1
    ? '已添加 ' + prepared.length + ' 个取件码' + (r.queued ? '（离线，联网后同步）' : '')
    : '已添加 ' + prepared[0].code + (r.queued ? '（离线，联网后同步）' : ''));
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
/**
 * 写操作统一入口。
 *
 * 核心原则（本地优先）：
 *   界面永远不等待网络。
 *   写操作立刻返回，请求丢到后台队列慢慢发；
 *   发失败就留在队列里，下次联网自动重发。
 *
 * 为什么这样改：
 *   原来在线时 await api(...)，走 Tailscale 单程 1-2 秒，
 *   用户每次取件/删除都要盯着界面等 1-2 秒。
 *   但界面其实不需要等 —— 本地缓存已经改了，
 *   服务端晚几秒收到完全没影响。
 *
 * 现在：
 *   调用方立刻拿到 { ok:true }，马上重绘
 *   请求在后台跑，成功与否都不影响当前操作
 *   只有「明确的服务端拒绝」（如 401 口令错）才需要用户知道
 */
async function mutate(path, method, body, op, localId) {
  /*
   * 所有写操作一律先入队，然后立刻返回。
   * 队列由 flushQueue 在后台消费。
   *
   * 这样在线离线走同一条路径，行为一致，
   * 不会出现「在线快、离线慢」或者反过来。
   */
  enqueue({ op: op || method.toLowerCase(), path, method, body, localId });

  /*
   * 后台立刻尝试发一次（不 await）。
   * 发成功队列自然清空；发失败就留着等下次。
   * 加个 catch 是为了避免未处理的 Promise 拒绝。
   */
  flushQueueInBackground();

  return { ok: true, queued: true };
}

/**
 * 后台消费队列。
 *
 * 同一时刻只跑一个 —— 否则连点几次会并发发出多个相同请求，
 * 服务端可能重复写入。
 */
let flushing = false;

function flushQueueInBackground() {
  if (flushing) return;
  flushing = true;
  flushQueue()
    .catch(() => { /* 失败留在队列，下次再试 */ })
    .finally(() => { flushing = false; });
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
  /*
   * 超时值必须和 api() 对齐，否则会出现
   * 「探测说离线、实际能连」的矛盾状态：
   *   之前这里 1.2 秒，而走 Tailscale 单次往返要 0.8~2 秒，
   *   探测几乎必然超时 → App 一直显示离线 →
   *   所有写操作都先等一次失败 → 用户感觉处处卡顿。
   *
   * 现在用 5 秒：局域网几十毫秒够快，
   * Tailscale 慢到 2 秒也能通过，不会误判。
   *
   * 改用 Promise.race 而不是 AbortController：
   *   后者只拒绝 Promise、底层请求仍在跑，移动网络下会堆积连接。
   */
  try {
    const res = await Promise.race([
      fetch(base + '/api/health?_=' + Date.now(), { cache: 'no-store' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('probe timeout')), 5000)),
    ]);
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
   * 本地优先：有缓存就立刻渲染，网络请求丢到后台。
   *
   * 这是「列表永远从本地出、只有新数据才回写」的落地点。
   * 原来在线时要 await 一次网络请求才渲染，
   * 走 Tailscale 单程 1-2 秒，每次切页面、每次刷新都要等。
   * 但缓存本来就在本地，界面完全不需要等。
   *
   * 现在：
   *   有缓存 → 立刻 filterLocally + renderAll（毫秒级），
   *            然后后台 refreshFromServer() 静默更新
   *   无缓存 → 才必须等网络（首次安装的场景）
   */
  const cached = readCache();

  if (cached && Array.isArray(cached.items) && cached.items.length) {
    state.items = filterLocally(cached.items);
    state.stores = cached.stores || [];
    state.stats = cached.stats || state.stats;
    recalcStats();
    renderAll();

    /* 后台静默拉取最新，不阻塞任何交互 */
    refreshFromServer({ silent: true }).catch(() => { /* 后台失败无所谓 */ });
    return;
  }

  /* 无缓存：只能等网络，界面本来就是空的 */
  let data;
  try {
    data = await api('/packages?status=all');
    setOffline(false);
  } catch (err) {
    if (err.unauthorized) throw err;  // 口令问题交给上层处理
    setOffline(true);
    renderAll();
    if (!silent) toast('📴 无网络且无本地数据');
    return;
  }

  /*
   * 服务端数据要叠加队列里未提交的改动，
   * 否则用户刚做的操作会被服务端的旧状态覆盖。
   * 第二个参数传本地缓存：新增记录还没提交成功时，
   * 只在本地存在，要从中捞出来补回列表。
   */
  const prevCache = readCache();
  const allItems = applyPendingQueue(
    data.items || [],
    prevCache ? prevCache.items : []
  );
  let pending = 0, picked = 0;
  for (const it of allItems) {
    if (it.status === 'picked') picked += 1; else pending += 1;
  }
  const stats = { ...(data.stats || {}), pending, picked };

  saveCache(allItems, data.stores || [], stats);
  state.items = filterLocally(allItems);
  state.stores = data.stores || [];
  state.stats = stats;
  renderAll();
}

/**
 * 从服务端拉最新数据写回缓存，然后重绘。
 *
 * 只在后台调用，不阻塞界面。
 * 和 loadAll 的区别：loadAll 会先渲染缓存再调它，
 * 它自己只负责「把最新的拿回来」。
 */
async function refreshFromServer({ silent = true } = {}) {
  try {
    const data = await api('/packages?status=all');
    setOffline(false);

    /*
     * 关键：服务端数据不能直接覆盖本地缓存。
     *
     * 本地优先改造后，写操作是先改本地、再把请求丢进队列。
     * 如果这时候拉到服务端的旧数据并整体覆盖，
     * 用户刚才的操作就被冲掉了 ——
     * 表现就是「右滑已取后卡片消失，刷新页面又回来」。
     *
     * 所以：
     *   拉回来的服务端数据 + 队列里还没提交的改动 = 真实状态
     */
    const prevCache = readCache();
    const allItems = applyPendingQueue(
      data.items || [],
      prevCache ? prevCache.items : []
    );

    let stats = data.stats || {};
    /* 统计也要按叠加后的数据重算，否则数字对不上 */
    let pending = 0, picked = 0;
    for (const it of allItems) {
      if (it.status === 'picked') picked += 1; else pending += 1;
    }
    stats = { ...stats, pending, picked };

    saveCache(allItems, data.stores || [], stats);
    state.items = filterLocally(allItems);
    state.stores = data.stores || [];
    state.stats = stats;
    recalcStats();
    renderAll();
    return true;
  } catch (err) {
    if (err.unauthorized) {
      if (!silent) showLogin('口令已失效，请重新输入');
      return false;
    }
    setOffline(true);
    return false;
  }
}

/**
 * 把队列里还没提交成功的写操作叠加到服务端数据上。
 *
 * 为什么需要：
 *   本地已经改了、但请求还没到服务端时，
 *   服务端返回的是旧状态。直接用它覆盖会把用户操作抹掉。
 *   表现就是「右滑已取后卡片消失，刷新页面又回来」。
 *
 * 处理三类操作：
 *   patch  → 改对应记录的状态等字段
 *   delete → 从列表移除
 *   add    → 把本地那条临时记录补回列表
 *
 * @param {Array} items            服务端返回的全量
 * @param {Array} localItems       本地缓存的全量（含尚未提交成功的新增记录）
 */
function applyPendingQueue(items, localItems) {
  const q = readQueue();
  if (!q.length) return items;

  const list = items.map((it) => ({ ...it }));
  const local = Array.isArray(localItems) ? localItems : [];

  for (const e of q) {
    const path = String(e.path || '');
    const body = e.body || {};

    /* /packages/<id> 形式，取出 id */
    const m = path.match(/^\/packages\/([^/?]+)/);
    const id = m ? m[1] : null;

    if (e.op === 'patch' && id) {
      const target = list.find((x) => x.id === id);
      if (target) Object.assign(target, body);
    } else if (e.op === 'delete' && id) {
      const i = list.findIndex((x) => x.id === id);
      if (i >= 0) list.splice(i, 1);
    } else if (e.op === 'add' && e.localId) {
      /*
       * 新增记录：服务端还没有它，要从本地缓存里捞出来补上，
       * 否则后台刷新一次，用户刚添加的记录就没了。
       */
      if (list.some((x) => x.id === e.localId)) continue;
      const localItem = local.find((x) => x.id === e.localId);
      if (localItem) list.push({ ...localItem });
    }
  }

  return list;
}

function notifySystem(items) {
  try {
    if ('Notification' in window && Notification.permission === 'granted' && window.isSecureContext) {
      const names = items.slice(0, 2).map((i) => (i.store || '驿站') + ' ' + i.code).join('，');
      new Notification('码上取：新到取件码', { body: names, icon: './icons/icon-192.png' });
    }
  } catch (e) { /* ignore */ }
}

/**
 * 把待取清单推给原生，供每日提醒使用。
 *
 * 为什么必须推：提醒要在断网、App 没打开、电脑关机时也能弹，
 * 但包裹数据存在本页的 localStorage 里，原生 Kotlin 读不到
 * （WidgetCache 里已踩过同一个坑）。推一份精简数据过去落地，
 * 闹钟响时原生就能纯本地出通知。
 *
 * 只推待取的，已取的不需要提醒。
 */
function pushReminderItems() {
  const bridge = window.__MASHANGQU_NATIVE__;
  if (!bridge || typeof bridge.syncReminderItems !== 'function') return;

  try {
    const all = allCachedItems();
    const pending = all
      .filter((it) => it.status !== 'picked')
      .map((it) => ({
        store: it.store || '',
        code: it.code || '',
        expiresAt: it.expiresAt || '',
      }))
      .filter((it) => it.code);
    bridge.syncReminderItems(JSON.stringify(pending));
  } catch (e) {
    /* 推送失败不影响界面 */
  }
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
  pushReminderItems();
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
    /*
     * 两层结构：
     *   .card-wrap  定宽容器，overflow:hidden 裁掉滑出部分，并承载提示条
     *     .swipe-hint     左滑时从右侧露出（绿色，已取）
     *     .swipe-hint-del 右滑时从左侧露出（红色，删除）
     *     .card           真正滑动的卡片
     *
     * 提示条必须在 .card 外面：
     *   放在里面会被 .card 的 overflow:hidden 连同卡片一起移走，
     *   永远露不出来 —— 这就是之前「已取没有提示」的原因。
     */
    const wrap = document.createElement('div');
    wrap.className = 'card-wrap';

    const hintPick = document.createElement('div');
    hintPick.className = 'swipe-hint';
    hintPick.textContent = '已取 ✓';

    const hintDel = document.createElement('div');
    hintDel.className = 'swipe-hint-del';
    hintDel.textContent = '删除 🗑';

    const el = document.createElement('div');
    // 品牌色 class 跟随快递公司，控制卡片磨砂玻璃后的色晕
    el.className = 'card ' + (p.status === 'picked' ? 'picked' : 'pending') + ' ' + carrierClass(p.carrier);
    el.dataset.id = p.id;
    el.innerHTML = cardInnerHTML(p);

    wrap.appendChild(hintPick);
    wrap.appendChild(hintDel);
    wrap.appendChild(el);

    /*
     * 已取的卡片不该再有「右滑已取」：
     *   它已经是已取状态，再滑一次没有意义，
     *   而且滑走后又会被筛选逻辑拉回来，看起来像 bug。
     * 所以已取卡片只保留左滑删除。
     */
    const canPick = p.status === 'pending';

    enableSwipe(
      wrap,
      el,
      canPick ? () => pickPackage(p) : null,   // 已取卡片没有右滑动作
      () => openDetail(p.id),
      () => deletePackage(p)
    );
    list.appendChild(wrap);
  }
}

/*
 * 快递公司 → 卡片主题色 class。
 * 这里只负责把中文名映射到对应的 class 名，颜色在 style.css 里定义。
 * 认不出的一律走 b-default（无任何主题色）。
 *
 * 注意「邮政」与「EMS」是同快递的不同写法：
 *   解析器现在统一输出「邮政EMS」，但旧数据里可能存的是「邮政」或「EMS」，
 *   三种写法都要映射到同一个 b-ems。
 */
const CARRIER_CLASS = {
  '中通': 'b-zt',
  '圆通': 'b-yto',
  '申通': 'b-sto',
  '韵达': 'b-yd',
  '顺丰': 'b-sf',
  '京东': 'b-jd',
  '邮政EMS': 'b-ems',
  '邮政': 'b-ems',
  'EMS': 'b-ems',
  'ems': 'b-ems',
  '极兔': 'b-jt',
  '德邦': 'b-db',
  '菜鸟': 'b-cn',
  '丰巢': 'b-fc',
  '多多买菜': 'b-dd',
  '美团优选': 'b-mt',
};

function carrierClass(carrier) {
  return CARRIER_CLASS[String(carrier || '').trim()] || 'b-default';
}

function cardInnerHTML(p) {
  const exp = expiryInfo(p);
  return `<div class="card-top">
      <span class="store">${esc(p.store || '未指定门店')}</span>
      <span class="expiry ${exp.cls}">${exp.text}</span>
    </div>
    <div class="card-code-row">
      <span class="code">${esc(p.code)}</span>
      <button class="btn-copy" data-copy="code" data-id="${esc(p.id)}" data-label="取件码">复制</button>
    </div>
    <div class="card-meta">
      ${p.carrier ? `<span class="carrier-badge">${esc(p.carrier)}</span>` : ''}
      ${p.tracking ? `<span class="tracking" data-copy="tracking" data-id="${esc(p.id)}" data-label="单号">${esc(p.tracking)}</span>` : ''}
      <span class="time">${fmtTime(p.arrivedAt)} 到</span>
    </div>
    ${p.note ? `<div class="card-note">📝 ${esc(p.note)}</div>` : ''}`;
}

/* 左滑标记已取（触屏 + 鼠标统一用 Pointer Events） */
/**
 * 双向滑动。
 *
 * @param {HTMLElement} wrap  外层容器（定宽，overflow:hidden，含提示条）
 * @param {HTMLElement} el    真正滑动的卡片
 * @param {Function|null} onPick   右滑到底 → 标记已取（传 null 表示该卡片不支持此操作）
 * @param {Function} onClick  轻点 → 打开详情
 * @param {Function} onDelete 左滑到底 → 删除
 */
function enableSwipe(wrap, el, onPick, onClick, onDelete) {
  let startX = null;
  let startY = null;
  let dx = 0;
  let moved = false;
  /* 提示条在 wrap 上，不在 card 里 */
  const hint = wrap.querySelector('.swipe-hint');
  const hintDel = wrap.querySelector('.swipe-hint-del');

  /*
   * 已取卡片没有 onPick：把「已取」提示条整个隐藏，
   * 免得用户右滑后看到一个永远不会生效的绿条。
   */
  if (!onPick && hint) hint.style.display = 'none';

  /*
   * 按方向显示对应提示，另一侧归零。
   * 提示条的定位由 CSS 决定：
   *   右滑 → 卡片右移，左侧露出 .swipe-hint（绿，已取）
   *   左滑 → 卡片左移，右侧露出 .swipe-hint-del（红，删除）
   */
  const setHint = (v, dir) => {
    if (hint && onPick) hint.style.opacity = dir === 'right' ? String(v) : '0';
    if (hintDel) hintDel.style.opacity = dir === 'left' ? String(v) : '0';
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

    /*
     * 右滑到 +220（已取），左滑到 -220（删除）。
     * 已取卡片（onPick 为 null）不允许右滑，位移直接归零，
     * 这样手势看起来就是「拉不动」，而不是滑走又弹回来。
     */
    if (mx > 0 && !onPick) {
      dx = 0;
      el.style.transform = '';
      setHint(0, '');
      return;
    }

    dx = Math.max(-220, Math.min(220, mx));
    if (Math.abs(dx) > 8) moved = true;
    el.style.transform = 'translateX(' + dx + 'px)';

    if (dx > 0) setHint(Math.min(1, dx / 120), 'right');
    else setHint(Math.min(1, -dx / 120), 'left');
  });

  const end = () => {
    if (startX === null) return;
    startX = null;

    if (dx > 80 && onPick) {
      /* 右滑够远 → 已取 */
      el.style.transition = 'transform .25s ease';
      el.style.transform = 'translateX(120%)';
      setHint(0, '');
      onPick();
    } else if (dx < -80 && onDelete) {
      /* 左滑够远 → 删除 */
      el.style.transition = 'transform .25s ease';
      el.style.transform = 'translateX(-120%)';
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
    /*
     * 乐观更新：先本地改，界面立刻响应，不等服务端。
     *
     * 原先在线时走 loadAll() 重新拉全量 —— 一次取件要两个往返
     * （写一次 + 拉一次），走 Tailscale 时单程就有 1 秒，
     * 用户左滑后要等 2 秒卡片才动，体验很差。
     *
     * 现在：
     *   本地立刻改缓存并重绘（毫秒级）
     *   网络请求在后台完成，失败才回滚
     */
    const optimistic = { status: 'picked', pickedAt: new Date().toISOString() };
    patchItemLocally(p.id, optimistic);

    const r = await mutate('/packages/' + p.id, 'PATCH', { status: 'picked' }, 'patch');
    toast(r.queued ? '已取走 🎉（离线，联网后同步）' : '已取走 🎉');
  } catch (e) {
    toast('操作失败：' + e.message);
    /*
     * 失败回滚：改回待取，并把滑走的卡片放回原位。
     */
    patchItemLocally(p.id, { status: 'pending', pickedAt: null });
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
    /*
     * 乐观更新：先本地删掉，界面立刻响应。
     *
     * 原先在线时走 loadAll() 重拉全量 —— 删一条要两个往返，
     * Tailscale 下单程 1 秒左右，用户点完要等 2 秒卡片才消失。
     */
    removeItemLocally(p.id);

    const r = await mutate('/packages/' + p.id, 'DELETE', undefined, 'delete');

    if (fromDetail) closeSheets();
    toast('已删除' + (r.queued ? '（离线，联网后同步）' : ''));
  } catch (e) {
    toast('删除失败：' + e.message);
    /*
     * 失败：重新拉一次把记录找回来。
     * 失败是少数情况，这里的一致性比速度重要。
     */
    loadAll().catch(() => {});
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

/* ---------- 滑动时间选择器 ---------- */

/** 一格的高度，必须与 CSS 里 .time-wheel-item 的 height 一致 */
const TP_ITEM_H = 40;

let tpState = { hour: 8, minute: 0, resolve: null, target: 'start' };

/**
 * 打开时间选择器。
 *
 * 为什么不用 <input type="time">：
 *   Android WebView 会弹原生「钟表式」表盘，拖指针选时间很别扭，
 *   而且那个弹窗是系统的，跟液态玻璃风格完全不搭。
 *   这里自绘两个滚轮，滑动吸附选中，手感接近 iOS 的时间选择。
 *
 * @param {string} title    标题（选择开始时间 / 结束时间）
 * @param {string} current  当前值 HH:MM
 * @param {string} target   'start' | 'end'，用于完成后分派
 * @returns {Promise<string>} 选择结果 HH:MM
 */
function openTimePicker(title, current, target = 'start') {
  return new Promise((resolve) => {
    const overlay = $('#timePicker');
    if (!overlay) { resolve(current || '08:00'); return; }

    const [h, m] = String(current || '08:00').split(':').map((x) => Number(x));
    tpState = {
      hour: Number.isFinite(h) ? h : 8,
      minute: Number.isFinite(m) ? m : 0,
      resolve,
      target,
    };

    $('#tpTitle').textContent = title || '选择时间';
    fillWheel($('#tpHour'), 24, tpState.hour, (v) => { tpState.hour = v; });
    fillWheel($('#tpMinute'), 60, tpState.minute, (v) => { tpState.minute = v; });

    overlay.hidden = false;

    // 等布局完成后再滚到目标位置，否则 scrollTop 会被还没算好的高度吃掉
    requestAnimationFrame(() => {
      scrollToValue($('#tpHour'), tpState.hour);
      scrollToValue($('#tpMinute'), tpState.minute);
    });
  });
}

/** 生成滚轮内容：上下各留白，让第一格和最后一格能停在正中 */
function fillWheel(el, count, selected, onChange) {
  if (!el) return;
  const items = [];
  for (let i = 0; i < count; i++) {
    items.push(
      '<div class="time-wheel-item' + (i === selected ? ' active' : '') +
      '" data-value="' + i + '">' + String(i).padStart(2, '0') + '</div>'
    );
  }
  el.innerHTML = '<div class="time-wheel-pad"></div>' + items.join('') + '<div class="time-wheel-pad"></div>';

  /*
   * 用滚动位置反推选中项，而不是监听点击。
   * 手指滑动才是主交互，"滚到哪算哪"更符合滚轮的直觉。
   */
  let timer = null;
  const handler = () => {
    if (el.__ignoreScroll) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const idx = Math.round(el.scrollTop / TP_ITEM_H);
      const clamped = Math.max(0, Math.min(count - 1, idx));
      onChange(clamped);
      markActive(el, clamped);
    }, 90);
  };
  el.addEventListener('scroll', handler, { passive: true });
}

function markActive(el, selected) {
  el.querySelectorAll('.time-wheel-item').forEach((item) => {
    item.classList.toggle('active', Number(item.dataset.value) === selected);
  });
}

function scrollToValue(el, value) {
  if (!el) return;
  // 标记忽略这次滚动，避免程序性滚动又被 scroll 监听当成用户操作
  el.__ignoreScroll = true;
  el.scrollTop = value * TP_ITEM_H;
  markActive(el, value);
  setTimeout(() => { el.__ignoreScroll = false; }, 120);
}

function closeTimePicker(confirmed) {
  const overlay = $('#timePicker');
  if (overlay) overlay.hidden = true;
  const value = String(tpState.hour).padStart(2, '0') + ':' +
    String(tpState.minute).padStart(2, '0');
  const resolve = tpState.resolve;
  tpState.resolve = null;
  if (resolve) resolve(confirmed ? value : null);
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

  renderAll();
  renderStoresManage();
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

  renderAll();
  renderStoresManage();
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
  renderReminderSettings();
  renderUpdateSettings();

  /*
   * 剪贴板识别：只在 App 外壳里可用。
   * 浏览器没有 readClipboard 桥接，把那一段藏起来而不是留个点了没反应的开关。
   */
  const clipRow = $('#clipboardRow');
  const clipActions = $('#btnClipboardCheck');
  const clipBridge = window.__MASHANGQU_NATIVE__;
  const clipSupported = !!(clipBridge && typeof clipBridge.readClipboard === 'function');

  if (clipRow) clipRow.hidden = !clipSupported;
  if (clipActions) clipActions.hidden = !clipSupported;
  if ($('#setClipboardOn')) $('#setClipboardOn').checked = state.settings.clipboardOn !== false;

  // 「修改地址」只在 App 外壳内出现
  const editBtn = $('#btnEditServer');
  if (editBtn) editBtn.hidden = !isNativeShell();
}

/**
 * 回显每日提醒设置。
 *
 * 优先级：原生真实状态 > 本地设置。
 * 因为原生才是真正决定「会不会响」的一方，本地设置只是它的镜像；
 * 两者不一致时（比如用户去系统设置里清了数据）以原生为准。
 */
function renderReminderSettings() {
  const notifyEl = $('#setNotifyOn');
  const calEl = $('#setCalendarOn');
  const startBtn = $('#btnPickStart');
  const endBtn = $('#btnPickEnd');
  const ivEl = $('#setReminderInterval');
  const hint = $('#setReminderHint');
  const chHint = $('#setChannelHint');
  const previewBtn = $('#btnReminderPreview');
  const calPreviewBtn = $('#btnCalendarPreview');
  if (!notifyEl || !startBtn) return;

  const bridge = window.__MASHANGQU_NATIVE__;
  const native = (bridge && typeof bridge.getReminderConfig === 'function')
    ? (() => { try { return bridge.getReminderConfig(); } catch (e) { return null; } })()
    : null;

  const toHHMM = (h, m) => String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');

  const notifyOn = native ? !!native.notifyOn : !!state.settings.reminderNotify;
  const calOn = native ? !!native.calendarOn : !!state.settings.reminderCalendar;

  const startVal = native
    ? toHHMM(native.hour, native.minute)
    : (state.settings.reminderTime || '08:00');
  const endVal = native
    ? toHHMM(native.endHour ?? 19, native.endMinute ?? 0)
    : (state.settings.reminderEnd || '19:00');

  notifyEl.checked = notifyOn;
  if (calEl) calEl.checked = calOn;
  startBtn.textContent = startVal;
  if (endBtn) endBtn.textContent = endVal;
  if (ivEl) {
    const iv = native ? (native.interval || 4) : (state.settings.reminderInterval || 4);
    ivEl.value = String(iv);
    if (ivEl.value !== String(iv)) ivEl.value = '4';
  }

  if (!bridge) {
    if (hint) hint.textContent = '定时提醒需要安装 Android App（浏览器无法后台定时）。';
    notifyEl.disabled = true;
    if (calEl) calEl.disabled = true;
    startBtn.disabled = true;
    if (endBtn) endBtn.disabled = true;
    if (ivEl) ivEl.disabled = true;
    if (previewBtn) previewBtn.hidden = true;
    if (calPreviewBtn) calPreviewBtn.hidden = true;
    if (chHint) chHint.textContent = '需要安装 Android App。';
    return;
  }

  const anyOn = notifyOn || calOn;
  if (hint) {
    hint.textContent = anyOn
      ? '下次提醒：' + (native && native.next ? native.next : startVal) +
        '（' + (native && native.window ? native.window : startVal + '–' + endVal) + '）' +
        (native && typeof native.count === 'number' ? '，当前待取 ' + native.count + ' 个' : '')
      : '默认 08:00 到 19:00 每 4 小时一次（8/12/16/19，末段不足 4 小时也会补一次）。全部取完则当天不打扰。';
  }

  if (chHint) {
    if (!notifyOn && !calOn) {
      chHint.textContent = '两个通道都未开启，不会提醒。至少开一个。';
    } else if (calOn && native && native.canCalendar === false) {
      chHint.textContent = '日历通道未获得授权，开启后会自动请求权限。';
    } else if (notifyOn && calOn) {
      chHint.textContent = '已开启两个通道：日历负责上岛，App 通知作兜底。';
    } else if (calOn) {
      chHint.textContent = '仅开启日历通道：提醒会出现在日历/超级岛，不会有通知栏消息。';
    } else {
      chHint.textContent = '仅开启 App 通知：提醒只出现在通知栏，不会写入日历。';
    }
  }

  // 日历测试按钮只在日历通道开启时有意义
  if (calPreviewBtn) calPreviewBtn.hidden = !calOn;

  /*
   * 精确闹钟权限提示。
   *
   * 没有这个权限时 setExactAndAllowWhileIdle 会降级成
   * setAndAllowWhileIdle，系统可以把提醒推迟几十分钟甚至更久，
   * 用户看到的就是「有时候不提醒」。之前这个降级完全静默，
   * 界面上看不出来，用户根本不知道要去开 —— 必须显式提示。
   */
  const exactRow = $('#exactAlarmRow');
  if (exactRow) {
    // 只在至少开了一个通道、且确实缺权限时提示，避免无谓打扰
    const needExact = (notifyOn || calOn) && native && native.canExact === false;
    exactRow.hidden = !needExact;
  }
}

/**
 * 回显「检查更新」入口。
 *
 * 只在 App 外壳里显示：浏览器版没有安装包可装。
 * 原生侧启动时会静默查一次，结果存在原生里；这里只负责显示，
 * 不重复发请求。
 */
function renderUpdateSettings() {
  const row = $('#updateRow');
  if (!row) return;

  const bridge = window.__MASHANGQU_NATIVE__;
  const canCheck = !!(bridge && typeof bridge.checkUpdate === 'function');
  row.hidden = !canCheck;
  if (!canCheck) return;

  const hint = $('#updateHint');
  if (!hint) return;
  let info = null;
  try {
    info = bridge.getUpdateInfo ? JSON.parse(bridge.getUpdateInfo() || 'null') : null;
  } catch (e) {
    info = null;
  }
  hint.textContent = (info && info.versionName)
    ? '发现新版本 ' + info.versionName + '，点右侧检查并安装'
    : '从自己的服务器获取新版本安装包';
}

/**
 * 回显「写入手机日历」设置。
 *
 * 单独拆一个函数是因为它依赖另一组原生数据（日历权限、日历账户），
 * 和提醒开关不是同一回事：提醒开着但日历没授权是很常见的状态。
 */
function renderCalendarSettings() {
  const el = $('#setCalendarOn');
  const btn = $('#btnCalendarPreview');
  if (!el) return;

  const bridge = window.__MASHANGQU_NATIVE__;
  if (!bridge || typeof bridge.getReminderConfig !== 'function') {
    el.disabled = true;
    if (btn) btn.hidden = true;
    return;
  }

  let st = null;
  try { st = bridge.getReminderConfig(); } catch (e) { st = null; }
  el.checked = !!(st && st.calendarOn);
}

/** 保存「写入手机日历」开关 */
function saveCalendarSettings() {
  const el = $('#setCalendarOn');
  if (!el) return;

  /*
   * 时间取原生里已存的那份，而不是读输入框。
   *
   * 原因：日历和通知共用同一个时间窗口，用户改完时间后如果页面回显
   * 把他的输入覆盖了（比如原生返回的还是旧值），读 DOM 就会拿到旧时间，
   * 导致日历提醒和通知提醒不在同一时刻。以原生状态为准才不会错位。
   */
  let hour = 8;
  let minute = 0;
  let endHour = 20;
  let endMinute = 0;
  let interval = 4;
  let notifyOn = false;

  const bridge = window.__MASHANGQU_NATIVE__;
  if (bridge && typeof bridge.getReminderConfig === 'function') {
    try {
      const cfg = bridge.getReminderConfig();
      if (cfg) {
        hour = cfg.hour ?? 8;
        minute = cfg.minute ?? 0;
        endHour = cfg.endHour ?? 20;
        endMinute = cfg.endMinute ?? 0;
        interval = cfg.interval ?? 4;
        notifyOn = !!cfg.notifyOn;
      }
    } catch (e) { /* 取不到就用默认 */ }
  }

  if (bridge && typeof bridge.setReminderConfig === 'function') {
    try {
      bridge.setReminderConfig(notifyOn, el.checked, hour, minute, endHour, endMinute, interval);
    } catch (e) {
      toast('日历设置失败：' + e.message);
      return;
    }
  }
  writeSettings({ ...readSettings(), reminderCalendar: el.checked });
  toast(el.checked ? '已开启日历提醒（按当前时间窗口写入日程）' : '已关闭日历提醒');
  // 授权是异步的，稍后再回显一次才能反映最新权限状态
  setTimeout(renderReminderSettings, 600);
}

/**
 * 把提醒设置写回原生（并镜像到本地设置，供无桥接时回显）。
 *
 * 两个通道开关 + 时间窗口作为一个整体提交：
 * 它们共用同一份时间配置，分开提交会出现
 * 「时钟已改、日历还是旧时刻」的不一致状态。
 */
function saveReminderSettings() {
  const notifyEl = $('#setNotifyOn');
  const calEl = $('#setCalendarOn');
  const startBtn = $('#btnPickStart');
  const endBtn = $('#btnPickEnd');
  const ivEl = $('#setReminderInterval');
  if (!notifyEl || !startBtn) return;

  const parse = (v, dh, dm) => {
    const parts = String(v || '').split(':').map((x) => Number(x));
    return [
      Number.isFinite(parts[0]) ? parts[0] : dh,
      Number.isFinite(parts[1]) ? parts[1] : dm,
    ];
  };
  // 时间值从按钮文本读，不再从 input.value
  const startVal = startBtn.textContent.trim();
  const endVal = endBtn ? endBtn.textContent.trim() : '19:00';
  const [sh, sm] = parse(startVal, 8, 0);
  const [eh, em] = parse(endVal, 19, 0);
  const iv = ivEl ? Number(ivEl.value) || 4 : 4;
  const notifyOn = !!notifyEl.checked;
  const calOn = !!(calEl && calEl.checked);

  // 截止早于开始时给出提示：跨夜窗口虽然支持，但多半是误操作
  if (eh * 60 + em < sh * 60 + sm) {
    toast('截止时间早于开始时间，将按跨夜处理');
  }

  writeSettings({
    ...readSettings(),
    reminderNotify: notifyOn,
    reminderCalendar: calOn,
    reminderTime: startVal,
    reminderEnd: endVal,
    reminderInterval: iv,
  });

  const bridge = window.__MASHANGQU_NATIVE__;
  if (bridge && typeof bridge.setReminderConfig === 'function') {
    try {
      bridge.setReminderConfig(notifyOn, calOn, sh, sm, eh, em, iv);
    } catch (e) {
      toast('提醒设置失败：' + e.message);
      return;
    }
  }
  // 配置变了立刻推一次数据，避免「刚开的提醒还没数据可提醒」
  pushReminderItems();

  const parts = [];
  if (notifyOn) parts.push('App 通知');
  if (calOn) parts.push('日历');
  toast(parts.length
    ? '已开启 ' + parts.join(' + ') + '：' + startVal + '–' + endVal + ' 每 ' + iv + ' 小时'
    : '已全部关闭提醒');

  renderReminderSettings();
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
  /*
   * 「离线 ｜打开VPN」整块是一个按钮：点哪都触发连接 Tailscale。
   *
   * 为什么不再用 syncNow 判断是否连上：
   *   syncNow 内部会调 setOffline()，轮询期间状态反复横跳，
   *   表现就是「有时一点就好，有时半天没反应」。
   *   现在改成：发广播后只查「VPN 有没有起来」（本地判断，毫秒级），
   *   起来了就立刻恢复在线状态，剩下的同步交给后台自动做。
   */
  $('#connState').addEventListener('click', async () => {
    if (!isOffline()) return;                 // 在线时点击无动作
    const wrap = $('#connState');
    if (wrap.dataset.busy === '1') return;    // 连接中不重复点
    wrap.dataset.busy = '1';

    const native = window.__MASHANGQU_NATIVE__;
    const bridge = (native && typeof native.connectTailscale === 'function')
      ? native
      : (typeof window.MashangquNative !== 'undefined' ? window.MashangquNative : null);

    if (!bridge || typeof bridge.connectTailscale !== 'function') {
      if (bridge && typeof bridge.openTailscale === 'function') {
        bridge.openTailscale();
      } else {
        toast('请先在系统中打开 Tailscale 并连接');
      }
      wrap.dataset.busy = '0';
      return;
    }

    const txt = $('#connText');
    const old = txt ? txt.textContent : '';
    if (txt) txt.textContent = '连接中…';

    /* 已经在连了就别重复发广播，否则会打断 Tailscale 的启动流程 */
    let vpnAlready = false;
    try {
      if (typeof bridge.hasVpn === 'function') vpnAlready = !!bridge.hasVpn();
    } catch (e) { /* ignore */ }

    if (!vpnAlready) {
      let sent = false;
      try { sent = !!bridge.connectTailscale(); } catch (e) { sent = false; }
      if (!sent) {
        if (txt) txt.textContent = old;
        wrap.dataset.busy = '0';
        toast('未检测到 Tailscale，请先安装');
        return;
      }
    }

    /*
     * 只等 VPN 隧道起来，不等服务端。
     * 每 400ms 查一次，最多 4 秒 —— 实测正常情况 1 秒内起来。
     */
    let vpnUp = vpnAlready;
    for (let i = 0; i < 10 && !vpnUp; i++) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        if (typeof bridge.hasVpn === 'function') vpnUp = !!bridge.hasVpn();
      } catch (e) { /* ignore */ }
    }

    /*
     * 广播发出去 4 秒还没起来 —— 多半是 Tailscale 进程被系统清理了
     * 或用户把它从最近任务划掉了。这时 Receiver 不再注册，
     * 广播发出去没人收，只能启动它的界面把进程拉回来。
     */
    if (!vpnUp && typeof bridge.launchTailscale === 'function') {
      let launched = false;
      try { launched = !!bridge.launchTailscale(); } catch (e) { launched = false; }
      if (launched) {
        if (txt) txt.textContent = '等待 VPN…';
        toast('Tailscale 已被系统清理，已帮你打开，请点一下连接');

        /* 再等一会儿，用户可能已经在 Tailscale 里点了连接 */
        for (let i = 0; i < 12 && !vpnUp; i++) {
          await new Promise((r) => setTimeout(r, 500));
          try {
            if (typeof bridge.hasVpn === 'function') vpnUp = !!bridge.hasVpn();
          } catch (e) { /* ignore */ }
        }
      }
    }

    wrap.dataset.busy = '0';

    if (!vpnUp) {
      if (txt) txt.textContent = old;
      toast('VPN 未连接成功，请打开 Tailscale 检查');
      return;
    }

    /*
     * 隧道起来了：立刻按在线处理并后台同步。
     * 不等同步结果，避免服务端慢时界面卡在「连接中…」。
     */
    setOffline(false);
    renderAll();
    toast('VPN 已连接，正在同步…');
    syncNow({ quiet: true }).catch(() => { /* 失败时下面会再纠正 */ });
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
  // 提醒设置：改动即生效，不需要再点保存（开关类交互的惯例）
  /*
   * 提醒设置：任一控件改动都整体提交一次。
   *
   * 为什么不做「没开启就只存本地」的分支：两个通道可以只开日历不通知，
   * 用 App 通知开关来判断是否需要下发会漏掉「只开日历」的情况。
   * 统一提交更简单也不会错。
   */
  $('#setNotifyOn').addEventListener('change', () => saveReminderSettings());
  $('#setReminderInterval').addEventListener('change', () => saveReminderSettings());

  // 剪贴板自动识别：开关即存即生效；「从剪贴板读取」是手动触发，忽略已提示记录
  $('#setClipboardOn').addEventListener('change', () => {
    const s = { ...state.settings, clipboardOn: $('#setClipboardOn').checked };
    writeSettings(s);
    toast(s.clipboardOn ? '已开启剪贴板识别' : '已关闭剪贴板识别');
  });
  $('#btnClipboardCheck').addEventListener('click', () => {
    closeSheets();
    setTimeout(() => checkClipboard({ manual: true }), 300);
  });

  // 时间用自绘滑动选择器，选完立即生效
  $('#btnPickStart').addEventListener('click', async () => {
    const cur = $('#btnPickStart').textContent.trim();
    const v = await openTimePicker('开始时间', cur, 'start');
    if (!v) return;
    $('#btnPickStart').textContent = v;
    saveReminderSettings();
  });
  $('#btnPickEnd').addEventListener('click', async () => {
    const cur = $('#btnPickEnd').textContent.trim();
    const v = await openTimePicker('结束时间', cur, 'end');
    if (!v) return;
    $('#btnPickEnd').textContent = v;
    saveReminderSettings();
  });

  // 精确闹钟授权：跳到系统设置
  $('#btnExactAlarm').addEventListener('click', () => {
    const bridge = window.__MASHANGQU_NATIVE__;
    if (!bridge || typeof bridge.openExactAlarmSettings !== 'function') {
      toast('需要 Android App');
      return;
    }
    try {
      bridge.openExactAlarmSettings();
      toast('请在系统设置里允许「闹钟和提醒」');
    } catch (e) {
      toast('打开设置失败：' + e.message);
    }
  });

  // 检查更新（仅 App 外壳）：交给原生查版本、下载、调起安装
  const btnCheckUpdate = $('#btnCheckUpdate');
  if (btnCheckUpdate) {
    btnCheckUpdate.addEventListener('click', () => {
      const bridge = window.__MASHANGQU_NATIVE__;
      if (!bridge || typeof bridge.checkUpdate !== 'function') {
        toast('需要 Android App');
        return;
      }
      try {
        bridge.checkUpdate();
      } catch (e) {
        toast('检查更新失败：' + e.message);
      }
    });
  }

  // 选择器：点「完成」确认，点遮罩取消
  $('#tpDone').addEventListener('click', () => closeTimePicker(true));
  $('#timePicker').addEventListener('click', (e) => {
    // 只有点到遮罩本身才关闭，点卡片内部不关
    if (e.target.id === 'timePicker') closeTimePicker(false);
  });
  // 点滚轮里的某一格，直接滚到那一格
  $('#timePicker').addEventListener('click', (e) => {
    const item = e.target.closest('.time-wheel-item');
    if (!item) return;
    const wheel = item.parentElement;
    const v = Number(item.dataset.value);
    scrollToValue(wheel, v);
    if (wheel.id === 'tpHour') tpState.hour = v;
    else tpState.minute = v;
  });
  $('#btnReminderPreview').addEventListener('click', () => {
    const bridge = window.__MASHANGQU_NATIVE__;
    if (!bridge || typeof bridge.sendReminderPreview !== 'function') {
      toast('预览需要 Android App');
      return;
    }
    // 先推最新数据，否则预览的是上次的旧清单
    pushReminderItems();
    try {
      bridge.sendReminderPreview();
      toast('已发送预览通知');
    } catch (e) {
      toast('发送失败：' + e.message);
    }
  });

  // 日历提醒
  $('#setCalendarOn').addEventListener('change', () => saveCalendarSettings());
  $('#btnCalendarPreview').addEventListener('click', () => {
    const bridge = window.__MASHANGQU_NATIVE__;
    if (!bridge || typeof bridge.writeCalendarPreview !== 'function') {
      toast('写入日程需要 Android App');
      return;
    }
    try {
      bridge.writeCalendarPreview();
    } catch (e) {
      toast('写入失败：' + e.message);
    }
    setTimeout(renderReminderSettings, 600);
  });
  // App 通知开关
  $('#setNotifyOn').addEventListener('change', () => saveReminderSettings());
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
  /*
   * 离线时用更短的间隔探测，恢复更快。
   *
   * 之前统一 30 秒：离线后即使 VPN 立刻连上，
   * 用户也要等最多 30 秒才看到「在线」——
   * 这就是「开了 VPN 半天恢复不了」的直接原因。
   *
   * 现在：
   *   离线 → 每 3 秒轻量探测一次（只发 health 请求，很便宜）
   *   在线 → 30 秒同步一次（拉业务数据）
   *
   * 离线态探测故意做得很轻：一个 GET /api/health，1.2 秒超时，
   * 失败什么都不做，不会产生任何界面变化或日志噪音。
   */
  const OFFLINE_INTERVAL = 3000;
  const ONLINE_INTERVAL = 30000;

  let timer = null;
  let currentInterval = 0;

  const schedule = () => {
    const want = isOffline() ? OFFLINE_INTERVAL : ONLINE_INTERVAL;
    if (timer && want === currentInterval) return;   // 间隔没变，不必重建
    if (timer) clearInterval(timer);
    currentInterval = want;
    timer = setInterval(tick, want);
  };

  const tick = async () => {
    if (document.hidden) return;

    if (isOffline()) {
      const alive = await probeServer();
      if (alive) {
        await syncNow({ quiet: true });
      }
      schedule();   // 状态可能变了，按新状态重排间隔
      return;
    }

    await syncNow({ quiet: true });
    schedule();
  };

  timer = setInterval(tick, OFFLINE_INTERVAL);
  currentInterval = OFFLINE_INTERVAL;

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
  bindClipboardWatch();
})();

/**
 * 回到前台时检查一次剪贴板。
 *
 * 只在「App 从后台切回前台」这一刻检查，不做后台轮询：
 *   Android 10+ 限制后台读剪贴板，硬轮询既不可靠也耗电。
 *   用户复制取件码后打开 App，这正是需要的时机。
 *
 * 首次启动也查一次，覆盖「复制完直接打开 App」的情况。
 */
function bindClipboardWatch() {
  /* 冷启动：等界面铺好再查，避免和首屏渲染抢时间 */
  setTimeout(() => checkClipboard(), 1200);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    /* 从后台回来时，给系统一点时间把剪贴板刷新到最新 */
    setTimeout(() => checkClipboard(), 400);
  });

  /*
   * 兜底：上面的 visibilitychange 在 WebView 里并不总是触发
   * （页面从未真正"隐藏"过、或 Activity 只是 onPause/onResume）。
   * 用户从微信复制短信再切回来，很可能走不到那个事件。
   *
   * 原生层在 onResume 时会调 window.__MSQ_ON_RESUME__，
   * 这里注册一个回调，两条路都覆盖。
   */
  window.__MSQ_ON_RESUME__ = () => {
    setTimeout(() => checkClipboard(), 400);
  };
}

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
  /*
   * 优化启动速度：把「探测」和「队列非空才重放」合并处理。
   *
   * 原来三步严格串行：
   *   探测（最多 1.2 秒）→ 重放队列（队列空也走一遍）→ 拉数据
   * 走 Tailscale 时链路慢，光第 1 步就可能吃掉 1.2 秒。
   *
   * 现在：
   *   队列为空（绝大多数情况）→ 跳过探测，直接拉数据
   *   拉取失败 → 才回头执行探测，判断是"真离线"还是"服务端出错"
   *   队列非空 → 仍先重放（必须保证本地改动先上传，否则会被覆盖）
   *
   * 这样正常路径只有一个请求，启动快一倍以上。
   */
  const queueEmpty = queueLength() === 0;

  if (!queueEmpty) {
    // 有积压：必须先上传，避免被服务端的旧数据覆盖
    try {
      const r = await flushQueue();
      if (r.ok > 0 && !quiet) toast('🔄 已同步 ' + r.ok + ' 项离线操作');
      if (r.failed > 0) {
        setOffline(true);
        if (!quiet) toast('⚠️ ' + r.failed + ' 项待重试');
        return false;
      }
    } catch (e) {
      setOffline(true);
      return false;
    }
  } else if (!skipProbe) {
    /*
     * 队列为空时可以省掉探测这一步 ——
     * 真正的判断交给下面拉取的结果：
     *   拉成功 = 在线，拉失败 = 离线。
     * 少一次往返，启动就快一截。
     */
  }

  // 拉取最新数据写回缓存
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
    if (!quiet && !readCache()) toast('📴 无法连接服务器');
    return false;
  }
}
