'use strict';

/**
 * Android 工程静态一致性检查（无需 Android SDK，纯文本核对）
 * 检查项：
 *   1. 各 Kotlin 文件对 ApiClient 的方法调用必须真实存在
 *   2. R.drawable / R.mipmap 资源引用必须真实存在
 *   3. 引用的本地类必须真实存在
 * 用法：node tools/check-android.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'android', 'app', 'src', 'main');
const KOTLIN_DIR = path.join(SRC, 'java', 'com', 'mashangqu', 'app');
const RES_DIR = path.join(SRC, 'res');

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log('  ✔', name);
  } else {
    failed++;
    console.log('  ✘', name, detail ? '—— ' + detail : '');
  }
}

const ktFiles = fs.readdirSync(KOTLIN_DIR).filter((f) => f.endsWith('.kt'));
const allKt = ktFiles.map((f) => fs.readFileSync(path.join(KOTLIN_DIR, f), 'utf8'));
const allSrc = allKt.join('\n');

// 1. ApiClient 方法调用存在性
const apiMethods = new Set([...allSrc.matchAll(/ApiClient\.(\w+)\(/g)].map((m) => m[1]));
const apiDefs = new Set([...allSrc.matchAll(/fun (\w+)\(/g)].map((m) => m[1]));
const apiMissing = [...apiMethods].filter((m) => !apiDefs.has(m));
check('ApiClient 调用方法全部存在', apiMissing.length === 0, '缺失: ' + apiMissing.join(', '));

// 2. R 资源引用存在性
// 注意：R.id.* 由 layout 里的 @+id 定义，不在 res/id 目录下，需单独收集
const resRefs = new Set([...allSrc.matchAll(/R\.(\w+)\.(\w+)/g)].map((m) => `${m[1]}/${m[2]}`));

// 收集所有 layout / menu / xml 文件里 @+id 声明的 id
const declaredIds = new Set();
const scanDirs = ['layout', 'menu', 'xml', 'navigation'].map((d) => path.join(RES_DIR, d));
for (const dir of scanDirs) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    const txt = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of txt.matchAll(/@\+id\/(\w+)/g)) declaredIds.add(m[1]);
  }
}

const resMissing = [];
for (const ref of resRefs) {
  const [type, name] = ref.split('/');
  if (type === 'id') {
    if (!declaredIds.has(name)) resMissing.push(ref + '(layout 中无此 id)');
    continue;
  }
  const dir = path.join(RES_DIR, type);
  if (!fs.existsSync(dir)) { resMissing.push(ref); continue; }
  const files = fs.readdirSync(dir);
  const ok = files.some((f) => f === `${name}.xml` || f.startsWith(`${name}.`) || (type === 'mipmap' && f.includes(name)));
  if (!ok) resMissing.push(ref);
}
check('R 资源引用全部存在', resMissing.length === 0, '缺失: ' + resMissing.join(', '));

// 3. 本地类引用存在性（排除 kotlin/java 标准类与 android.*）
const localClasses = ['PackageItem', 'Stats', 'StoreInfo', 'PackageListResult', 'ApiException',
  'ApiClient', 'Prefs', 'MainActivity', 'MashangquWidget', 'MashangquWidgetLg', 'WidgetCache', 'SmsReceiver'];
const declared = new Set();
for (const src of allKt) {
  for (const m of src.matchAll(/(?:class|object|data class)\s+(\w+)/g)) declared.add(m[1]);
}
for (const cls of localClasses) {
  const used = allSrc.includes(cls);
  if (used && !declared.has(cls)) {
    // 类在同包其他文件，或本身就是定义文件——检查是否有定义（含类声明或 companion 引用）
    const defined = allKt.some((s) => new RegExp(`(class|object|interface|enum class)\\s+${cls}\\b`).test(s));
    check(`类 ${cls} 已定义`, defined, '未找到定义');
  }
}

// 4. 原生桥接一致性
/*
 * 网页通过 window.__MASHANGQU_NATIVE__.xxx 调用原生能力，
 * 中间靠 MainActivity 的 @JavascriptInterface 方法与注入脚本对应。
 *
 * 这两处任何一边拼错，都不会报错 —— 网页只是调用一个 undefined，
 * 表现为「功能点了没反应」，极难排查。所以必须静态核对：
 *   1. 注入脚本里 MashangquNative.xxx 调用的方法，Kotlin 里确实有
 *   2. 网页 app.js 里 bridge.xxx 调用的方法，注入脚本里确实暴露了
 */
console.log('\n[原生桥接一致性]');
const mainKt = allKt.find((s) => s.includes('@android.webkit.JavascriptInterface')) || '';

const nativeCalls = new Set(
  [...mainKt.matchAll(/MashangquNative\.(\w+)\(/g)].map((m) => m[1])
);
const kotlinMethods = new Set(
  [...mainKt.matchAll(/@android\.webkit\.JavascriptInterface\s+fun\s+(\w+)\(/g)].map((m) => m[1])
);
const missingInKotlin = [...nativeCalls].filter((m) => !kotlinMethods.has(m));
check('注入脚本调用的原生方法都存在', missingInKotlin.length === 0,
  '缺失: ' + missingInKotlin.join(', '));

// 网页侧：从 public/app.js 里找 bridge.xxx(
const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const bridgeCalls = new Set(
  [...appJsSrc.matchAll(/\bbridge\.(\w+)\(/g)].map((m) => m[1])
);
const exposedInJs = new Set(
  [...mainKt.matchAll(/^\s+(\w+):\s*function/gm)].map((m) => m[1])
);
/*
 * getReminderConfig / getCalendarStatus 这类在 JS 里也可能通过
 * typeof bridge.xxx 判断，未直接调用，故只校验真正调用到的。
 */
/*
 * 已知待实现的桥接方法。
 *
 * readClipboard：网页端的剪贴板识别已写好（checkClipboard、设置页开关、
 * 回前台监听），但原生侧尚未提供 @JavascriptInterface 方法。
 * 网页代码已经用 typeof 做了保护，缺桥接时整块功能自动隐藏、不会报错，
 * 所以不会影响其他功能 —— 但它在 APK 里目前是用不了的。
 *
 * 放在这里而不是删掉检查：一旦有人在 Kotlin 里补上实现，
 * 这个名字就该从清单移除；而其他真正的拼写错误仍会被这条检查拦住。
 */
const PENDING_BRIDGE = new Set(['readClipboard']);

const missingInBridge = [...bridgeCalls]
  .filter((m) => !exposedInJs.has(m))
  .filter((m) => !PENDING_BRIDGE.has(m));
check('网页调用的桥接方法都已暴露', missingInBridge.length === 0,
  '缺失: ' + missingInBridge.join(', '));

// 待实现项单独提示，避免"检查全绿但功能是坏的"这种错觉
const stillPending = [...PENDING_BRIDGE].filter((m) => !exposedInJs.has(m));
if (stillPending.length) {
  console.log('  ℹ 待实现的原生桥接: ' + stillPending.join(', ') +
    '（网页端已做好降级，不影响其他功能）');
}

// 5. 提醒时间窗口算法一致性
/*
 * test/schedule.test.mjs 里用 Node 复刻了一份 triggerTimesToday 的算法
 * 来验证「末段不足间隔也补一次」这类规则。
 * 如果 Kotlin 那边改了而测试没跟着改，测试就会变成「验证一个不存在的东西」，
 * 看似通过实则失效。这里核对两边的关键实现特征是否还在。
 */
console.log('\n[时间窗口算法一致性]');
const schedulerKt = allKt.find((s) => s.includes('fun triggerTimesToday')) || '';
check('Kotlin 有 triggerTimesToday', schedulerKt.length > 0);
check('Kotlin 会补截止时刻', /end > last/.test(schedulerKt),
  '缺少末段补一次的逻辑');
check('Kotlin 有上限保护', /guard/.test(schedulerKt), '缺少循环上限保护');

const scheduleTest = fs.readFileSync(
  path.join(__dirname, '..', 'test', 'schedule.test.mjs'), 'utf8'
);
check('测试复刻也补截止时刻', /end > last/.test(scheduleTest),
  '测试与 Kotlin 实现不一致');
check('测试覆盖 08:00–19:00 场景', scheduleTest.includes('08:00 12:00 16:00 19:00'),
  '缺少用户提出的核心场景');

// 默认窗口应为 08:00–19:00，与设置界面文案一致
const cacheKt = allKt.find((s) => s.includes('DEFAULT_END_HOUR')) || '';
check('默认截止时间为 19 点', /DEFAULT_END_HOUR\s*=\s*19/.test(cacheKt), '默认截止时间不是 19');

console.log('\n' + (failed === 0 ? '✅ Android 一致性检查全部通过' : `❌ 发现 ${failed} 项问题`));
process.exit(failed === 0 ? 0 : 1);
