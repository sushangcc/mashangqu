'use strict';

/**
 * 提醒时间窗口算法测试。
 *
 * 覆盖 triggerTimesToday 的核心规则，特别是「末段不足一个间隔也要补一次」——
 * 这条是用户明确要求的：08:00 开始、每 4 小时、19:00 截止，
 * 必须出现 19:00 这一次，而不是只到 16:00 就没了。
 *
 * 为什么用 Node 复刻而不是跑 Kotlin 单测：
 *   本工程坚持零依赖，离线环境里没有 JUnit 可用。
 *   复刻一份等价实现来验证算法，配合 Android 侧的真机验证，
 *   比引入一整套测试框架更符合项目定位。
 *   两边算错的情况由 check-android.mjs 的源码一致性检查兜底。
 *
 * 用法：node test/schedule.test.mjs
 */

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

const HOUR = 60 * 60 * 1000;

/**
 * 与 ReminderScheduler.triggerTimesToday 等价的实现。
 * 任何改动都必须同步到 Kotlin 那边，否则测试就失去意义。
 */
function triggerTimes(now, startH, startM, endH, endM, interval) {
  const base = new Date(now);
  base.setHours(startH, startM, 0, 0);
  const start = base.getTime();

  const endBase = new Date(now);
  endBase.setHours(endH, endM, 0, 0);
  let end = endBase.getTime();
  if (end < start) end += 24 * HOUR;

  const out = [];
  let t = start;
  let guard = 0;
  while (t <= end && guard < 100) {
    out.push(t);
    t += interval * HOUR;
    guard++;
  }

  // 末段不足一个间隔时，补上截止时刻
  const last = out[out.length - 1];
  if (last !== undefined && end > last) out.push(end);
  return out;
}

/** 把时间戳数组转成 "HH:MM" 便于阅读断言 */
function hhmm(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' +
    String(d.getMinutes()).padStart(2, '0');
}

const fmt = (arr) => arr.map(hhmm).join(' ');

console.log('[提醒时间窗口]');

// 基准时间：2026-11-05 07:00（窗口开始前）
const morning = new Date(2026, 10, 5, 7, 0, 0, 0).getTime();

// ---------- 核心场景：用户明确的需求 ----------
const t1 = triggerTimes(morning, 8, 0, 19, 0, 4);
check('08:00–19:00 每 4 小时 = 08/12/16/19', fmt(t1) === '08:00 12:00 16:00 19:00', fmt(t1));
check('末段 16→19 只有 3 小时也补了一次', hhmm(t1[t1.length - 1]) === '19:00', fmt(t1));

// ---------- 恰好整除：不应重复补 ----------
const t2 = triggerTimes(morning, 8, 0, 20, 0, 4);
check('08:00–20:00 每 4 小时 = 08/12/16/20', fmt(t2) === '08:00 12:00 16:00 20:00', fmt(t2));
check('整点时截止时刻不重复添加', t2.length === 4, '实际 ' + t2.length + ' 条：' + fmt(t2));

// ---------- 每 1 小时 ----------
const t3 = triggerTimes(morning, 8, 0, 12, 0, 1);
check('08:00–12:00 每小时 = 5 个点', t3.length === 5, '实际 ' + t3.length);

// ---------- 每 12 小时：只有一个起点 + 截止 ----------
const t4 = triggerTimes(morning, 8, 0, 19, 0, 12);
check('08:00–19:00 每 12 小时 = 08/19', fmt(t4) === '08:00 19:00', fmt(t4));

// ---------- 跨夜窗口 ----------
const night = new Date(2026, 10, 5, 20, 0, 0, 0).getTime();
const t5 = triggerTimes(night, 22, 0, 6, 0, 4);
check('22:00–次日 06:00 每 4 小时 = 22/02/06', fmt(t5) === '22:00 02:00 06:00', fmt(t5));

// ---------- 带分钟的开始/截止 ----------
const t6 = triggerTimes(morning, 8, 30, 19, 15, 4);
check('08:30–19:15 每 4 小时 = 08:30/12:30/16:30/19:15',
  fmt(t6) === '08:30 12:30 16:30 19:15', fmt(t6));

// ---------- 窗口极短：只有起点与截止两点 ----------
const t7 = triggerTimes(morning, 8, 0, 9, 0, 4);
check('08:00–09:00 每 4 小时 = 08/09（补截止）', fmt(t7) === '08:00 09:00', fmt(t7));

// ---------- 起点等于截止：只有一次 ----------
const t8 = triggerTimes(morning, 8, 0, 8, 0, 4);
check('起点=截止时只有 1 个点', t8.length === 1, '实际 ' + t8.length);

// ---------- 时刻单调递增 ----------
let monotonic = true;
for (let i = 1; i < t1.length; i++) {
  if (t1[i] <= t1[i - 1]) monotonic = false;
}
check('所有时刻严格递增', monotonic, fmt(t1));

console.log('\n[下一次触发时刻]');

/**
 * 与 ReminderScheduler.nextTriggerAt 等价：
 * 今天是窗口内还有未来时刻就取最近的，否则顺延到明天第一个。
 */
function nextTriggerAt(now, startH, startM, endH, endM, interval) {
  const todays = triggerTimes(now, startH, startM, endH, endM, interval);
  const future = todays.find((t) => t > now);
  if (future !== undefined) return future;
  const tomorrow = triggerTimes(now + 24 * HOUR, startH, startM, endH, endM, interval);
  return tomorrow[0];
}

// 07:00 时，下一次应是 08:00
const n1 = nextTriggerAt(morning, 8, 0, 19, 0, 4);
check('07:00 → 下次 08:00', hhmm(n1) === '08:00', hhmm(n1));

// 10:00 时，下一次应是 12:00
const ten = new Date(2026, 10, 5, 10, 0, 0, 0).getTime();
const n2 = nextTriggerAt(ten, 8, 0, 19, 0, 4);
check('10:00 → 下次 12:00', hhmm(n2) === '12:00', hhmm(n2));

// 18:00 时，下一次应是 19:00（末段补的那一次）
const six = new Date(2026, 10, 5, 18, 0, 0, 0).getTime();
const n3 = nextTriggerAt(six, 8, 0, 19, 0, 4);
check('18:00 → 下次 19:00', hhmm(n3) === '19:00', hhmm(n3));

// 21:00（窗口已过），应顺延到明天 08:00
const late = new Date(2026, 10, 5, 21, 0, 0, 0).getTime();
const n4 = nextTriggerAt(late, 8, 0, 19, 0, 4);
check('21:00 窗口已过 → 明天 08:00', hhmm(n4) === '08:00', hhmm(n4));

console.log('\n========================================');
console.log(`结果：通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.log('失败项：');
  for (const f of failures) console.log('  -', f);
  process.exit(1);
} else {
  console.log('全部通过 ✔');
}
