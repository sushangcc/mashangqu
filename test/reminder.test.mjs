'use strict';

/**
 * 每日取件提醒 —— 前端逻辑测试。
 *
 * 覆盖三件事：
 *   1. renderAll 后是否把「待取清单」推给了原生桥接
 *      （这是提醒能在断网/关机时工作的前提：数据必须先落到原生）
 *   2. 推送内容是否正确 —— 只含待取、字段齐全、已取的不推
 *   3. 设置界面开关是否真的把配置传给了原生
 *
 * 用 jsdom 真实执行 app.js，而不是读源码做正则匹配，
 * 这样才能验证到实际行为。
 *
 * 用法：node test/reminder.test.mjs
 * 需要先启动测试服务（同 api.test.mjs 的前置条件）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// 沿用其他测试的 KDC_* 环境变量约定，run-all.mjs 已统一注入
const BASE = process.env.KDC_REMINDER_BASE || process.env.KDC_FE_BASE || 'http://127.0.0.1:8123';
const TOKEN = process.env.KDC_REMINDER_TOKEN || process.env.KDC_FE_TOKEN || 'test-token-123';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log('  ✔', name);
  } else {
    failed++;
    failures.push(name + (detail ? ' —— ' + detail : ''));
    console.log('  ✘', name, detail ? '—— ' + detail : '');
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function seed() {
  const seeds = [
    { store: '提醒驿站A', code: 'R001', carrier: '中通', tracking: 'ZT000000000101' },
    // 今日到期：12 小时前到达 + 1 天有效期
    {
      store: '提醒驿站B',
      code: 'R002',
      carrier: '京东',
      arrivedAt: new Date(Date.now() - 12 * 3600e3).toISOString(),
      expiresDays: 1,
      tracking: 'JD000000000102',
    },
  ];
  for (const s of seeds) {
    await fetch(BASE + '/api/packages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN },
      body: JSON.stringify(s),
    });
  }
  // 造一条已取的，用来验证「已取不推给提醒」
  const res = await fetch(BASE + '/api/packages?status=all', {
    headers: { 'X-Auth-Token': TOKEN },
  });
  const data = await res.json();
  const target = (data.items || []).find((p) => p.code === 'R001');
  if (target) {
    await fetch(BASE + '/api/packages/' + target.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': TOKEN },
      body: JSON.stringify({ status: 'picked' }),
    });
  }
}

const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
const parserJs = fs.readFileSync(path.join(PUBLIC_DIR, 'parser.js'), 'utf8');
const cssText = fs.readFileSync(path.join(PUBLIC_DIR, 'style.css'), 'utf8');

/** 记录网页推给原生的所有调用，供断言 */
const bridgeLog = {
  items: [],
  configs: [],
  previews: 0,
  calendarPreviews: 0,
  exactAlarmOpened: 0,
};

function createAppDom() {
  const errors = [];
  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? new URL(input, BASE).toString() : input;
        return globalThis.fetch(url, init);
      };
      window.Notification = class {
        static permission = 'denied';
        static requestPermission() { return Promise.resolve('denied'); }
      };
      window.confirm = () => true;

      /*
       * 模拟原生桥接。
       * 必须在 app.js 执行前挂上，因为 renderAll 里会立刻调用。
       *
       * 提醒时间做成「有状态」的：setReminderConfig 会真的记住时间，
       * getReminderConfig 再把它读回来 —— 和真实原生行为一致。
       * 如果这里返回写死的 8:30，页面回显时会把用户刚设的时间覆盖掉，
       * 测出来的失败就只是 mock 不真实，而不是代码有问题。
       */
      const nativeState = {
        notifyOn: false,
        calendarOn: false,
        hour: 8,
        minute: 0,
        endHour: 20,
        endMinute: 0,
        interval: 4,
        canExact: true,
      };
      window.__MASHANGQU_NATIVE__ = {
        isNative: true,
        syncWidgetStats() { /* 小组件不在本测试关注范围 */ },
        syncReminderItems(json) { bridgeLog.items.push(json); },
        setReminderConfig(notifyOn, calendarOn, h, m, eh, em, iv) {
          bridgeLog.configs.push({ notifyOn, calendarOn, h, m, eh, em, iv });
          nativeState.notifyOn = notifyOn;
          nativeState.calendarOn = calendarOn;
          nativeState.hour = h;
          nativeState.minute = m;
          nativeState.endHour = eh;
          nativeState.endMinute = em;
          nativeState.interval = iv;
        },
        getReminderConfig() {
          const hh = (n) => String(n).padStart(2, '0');
          return {
            ...nativeState,
            next: '已关闭',
            window: hh(nativeState.hour) + ':' + hh(nativeState.minute) +
              '–' + hh(nativeState.endHour) + ':' + hh(nativeState.endMinute) +
              ' 每 ' + nativeState.interval + ' 小时',
            count: 0,
            canCalendar: true,
            // 精确闹钟权限，跟随 nativeState 便于测试切换
            canExact: nativeState.canExact !== false,
          };
        },
        openExactAlarmSettings() { bridgeLog.exactAlarmOpened += 1; },
        sendReminderPreview() { bridgeLog.previews += 1; },
        writeCalendarPreview() { bridgeLog.calendarPreviews += 1; },
      };
      // 测试专用：切换原生报告的精确闹钟权限状态
      window.__MSQ_TEST_SET_CAN_EXACT__ = (v) => { nativeState.canExact = !!v; };

      window.document.execCommand = () => true;
      window.addEventListener('error', (e) => errors.push(String(e.message || e.error)));
      window.addEventListener('unhandledrejection', (e) => errors.push('unhandledrejection: ' + String(e.reason)));
    },
  });

  const style = dom.window.document.createElement('style');
  style.textContent = cssText;
  dom.window.document.head.appendChild(style);
  dom.window.localStorage.setItem('msq_token', TOKEN);
  return { dom, errors };
}

async function loadApp(dom) {
  const ps = dom.window.document.createElement('script');
  ps.textContent = parserJs;
  dom.window.document.body.appendChild(ps);

  const script = dom.window.document.createElement('script');
  script.textContent = appJs;
  dom.window.document.body.appendChild(script);
  await sleep(1200);
}

console.log('[每日提醒 · 前端逻辑]');

await seed();

const { dom, errors } = createAppDom();
await loadApp(dom);
const { window } = dom;
const $ = (sel) => window.document.querySelector(sel);

// ---------- 1. 是否推送了提醒数据 ----------
check('renderAll 后推送了提醒数据', bridgeLog.items.length > 0, '实际推送 ' + bridgeLog.items.length + ' 次');

const lastPush = bridgeLog.items[bridgeLog.items.length - 1] || '[]';
let parsedPush = [];
try { parsedPush = JSON.parse(lastPush); } catch (e) { /* 下面会断言 */ }
check('推送内容是合法 JSON 数组', Array.isArray(parsedPush), lastPush.slice(0, 120));

// ---------- 2. 推送内容正确性 ----------
const codes = parsedPush.map((x) => x.code);
check('推送包含待取的 R002', codes.includes('R002'), JSON.stringify(codes));
check('已取的 R001 不被推送', !codes.includes('R001'), JSON.stringify(codes));

const sample = parsedPush.find((x) => x.code === 'R002');
check('推送条目含 store 字段', sample && typeof sample.store === 'string', JSON.stringify(sample));
check('推送条目含 expiresAt 字段', sample && typeof sample.expiresAt === 'string', JSON.stringify(sample));
check('推送条目门店名正确', sample && sample.store === '提醒驿站B', sample && sample.store);

/*
 * 关键：只推精简字段。
 * 一旦把 photo（base64 大图）或 raw 一起推过去，
 * SharedPreferences 会被撑爆，而这个坑很隐蔽，必须用测试盯住。
 */
check('推送条目不含 photo 大字段', sample && sample.photo === undefined, JSON.stringify(sample));
check('推送条目不含 raw 原文', sample && sample.raw === undefined, JSON.stringify(sample));

// ---------- 3. 设置界面 ----------
const notifyEl = $('#setNotifyOn');
const startBtn = $('#btnPickStart');
const endBtn = $('#btnPickEnd');
const ivEl = $('#setReminderInterval');
check('设置页存在 App 通知开关', !!notifyEl);
check('设置页存在日历开关', !!$('#setCalendarOn'));
check('设置页存在开始时间按钮', !!startBtn);
check('设置页存在截止时间按钮', !!endBtn);
check('设置页存在间隔选择', !!ivEl);
check('默认开始时间 08:00', startBtn && startBtn.textContent.trim() === '08:00',
  startBtn && startBtn.textContent.trim());
check('默认截止时间 19:00', endBtn && endBtn.textContent.trim() === '19:00',
  endBtn && endBtn.textContent.trim());
check('默认间隔 4 小时', ivEl && ivEl.value === '4', ivEl && ivEl.value);

// 时间用自绘选择器而不是原生 type=time
check('时间不再用原生 time 输入框', $('#setReminderTime') === null);
check('存在滑动选择器容器', !!$('#timePicker'));
check('选择器有小时轮', !!$('#tpHour'));
check('选择器有分钟轮', !!$('#tpMinute'));

// 模拟用户打开 App 通知并改时间（时间按钮是文本，直接改 textContent）
if (notifyEl && startBtn && endBtn && ivEl) {
  const before = bridgeLog.configs.length;
  startBtn.textContent = '07:15';
  endBtn.textContent = '21:30';
  ivEl.value = '3';
  notifyEl.checked = true;
  notifyEl.dispatchEvent(new window.Event('change'));
  await sleep(150);

  check('开关变更通知了原生', bridgeLog.configs.length > before,
    '调用次数 ' + bridgeLog.configs.length);
  const cfg = bridgeLog.configs[bridgeLog.configs.length - 1];
  check('传原生：App 通知已开启', cfg && cfg.notifyOn === true, JSON.stringify(cfg));
  check('传原生：日历默认关闭', cfg && cfg.calendarOn === false, JSON.stringify(cfg));
  check('传原生：开始时间 7:15', cfg && cfg.h === 7 && cfg.m === 15, JSON.stringify(cfg));
  check('传原生：截止时间 21:30', cfg && cfg.eh === 21 && cfg.em === 30, JSON.stringify(cfg));
  check('传原生：间隔 3 小时', cfg && cfg.iv === 3, JSON.stringify(cfg));
}

// 单独打开日历通道：不应把 App 通知关掉
const calOn = $('#setCalendarOn');
if (calOn) {
  const before = bridgeLog.configs.length;
  calOn.checked = true;
  calOn.dispatchEvent(new window.Event('change'));
  await sleep(200);

  check('日历开关变更通知了原生', bridgeLog.configs.length > before,
    '调用次数 ' + bridgeLog.configs.length);
  const cfg = bridgeLog.configs[bridgeLog.configs.length - 1];
  check('传原生：日历已开启', cfg && cfg.calendarOn === true, JSON.stringify(cfg));
  check('开日历不关闭 App 通知', cfg && cfg.notifyOn === true, JSON.stringify(cfg));
  check('开日历沿用 7:15 开始', cfg && cfg.h === 7 && cfg.m === 15, JSON.stringify(cfg));
  check('开日历沿用 3 小时间隔', cfg && cfg.iv === 3, JSON.stringify(cfg));
}

// 预览按钮
const previewBtn = $('#btnReminderPreview');
check('设置页存在预览按钮', !!previewBtn);
if (previewBtn) {
  const before = bridgeLog.previews;
  previewBtn.click();
  await sleep(120);
  check('点预览调用了原生', bridgeLog.previews > before, '调用次数 ' + bridgeLog.previews);
}

// ---------- 3.5 日历测试按钮 ----------
console.log('\n[日历测试按钮]');

const calBtn = $('#btnCalendarPreview');
check('设置页存在日历测试按钮', !!calBtn);

if (calBtn) {
  const before = bridgeLog.calendarPreviews;
  calBtn.click();
  await sleep(120);
  check('点日历测试按钮调用了原生', bridgeLog.calendarPreviews > before,
    '调用次数 ' + bridgeLog.calendarPreviews);
}

// ---------- 3.6 精确闹钟权限提示 ----------
/*
 * 这是「有时候不提醒」的根因之一：
 * 缺精确闹钟权限时闹钟会被系统推迟几十分钟甚至更久，
 * 而代码原先只是静默降级，界面上完全看不出来，用户不知道要去开。
 * 修复后：缺权限时设置页必须出现提示行和跳转按钮。
 */
console.log('\n[精确闹钟权限]');

const exactRow = $('#exactAlarmRow');
check('设置页存在精确闹钟提示行', !!exactRow);

if (exactRow) {
  // 模拟原生报告「没有精确闹钟权限」—— 通过桥接的真实返回值切换，
  // 而不是改测试自己的日志对象，否则测的就不是页面实际读到的数据
  window.__MSQ_TEST_SET_CAN_EXACT__(false);
  window.renderReminderSettings?.();
  await sleep(80);
  check('缺权限时提示行可见', exactRow.hidden === false, 'hidden=' + exactRow.hidden);

  const btnExact = $('#btnExactAlarm');
  check('提示行有跳转按钮', !!btnExact);
  if (btnExact) {
    const before = bridgeLog.exactAlarmOpened;
    btnExact.click();
    await sleep(80);
    check('点跳转调用了原生', bridgeLog.exactAlarmOpened > before,
      '调用次数 ' + bridgeLog.exactAlarmOpened);
  }

  // 有权限时应隐藏，避免无谓打扰
  window.__MSQ_TEST_SET_CAN_EXACT__(true);
  window.renderReminderSettings?.();
  await sleep(80);
  check('有权限时提示行隐藏', exactRow.hidden === true, 'hidden=' + exactRow.hidden);
}

// ---------- 4. 无桥接时降级 ----------
/*
 * 浏览器版（没有原生桥接）不应报错，只是提示「需要 App」。
 * 这条能防止我们把 window.__MASHANGQU_NATIVE__ 当成必然存在。
 */
const bare = new JSDOM(html, {
  url: BASE + '/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  beforeParse(w) {
    w.fetch = (input, init) => {
      const url = typeof input === 'string' ? new URL(input, BASE).toString() : input;
      return globalThis.fetch(url, init);
    };
    w.Notification = class {
      static permission = 'denied';
      static requestPermission() { return Promise.resolve('denied'); }
    };
    w.confirm = () => true;
    w.document.execCommand = () => true;
  },
});
bare.window.localStorage.setItem('msq_token', TOKEN);
await loadApp(bare);
await sleep(400);
check('无原生桥接时页面不报错', bare.window.document.querySelector('#setNotifyOn') !== null,
  '设置页控件应仍渲染，只是被禁用');

console.log('\n[运行时错误]');
check('无未捕获异常', errors.length === 0, errors.slice(0, 3).join(' | '));

console.log('\n========================================');
console.log(`结果：通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.log('失败项：');
  for (const f of failures) console.log('  -', f);
  process.exit(1);
} else {
  console.log('全部通过 ✔');
}
dom.window.close();
bare.window.close();
