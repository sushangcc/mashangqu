import fs from 'node:fs';

import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 用脚本自身位置定位项目根目录，避免写死绝对路径
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(ROOT, 'lib/parser.js');
const dst = path.join(ROOT, 'public/parser.js');

let code = fs.readFileSync(src, 'utf8');

/*
 * 把 Node/ESM 版解析器转成浏览器可直接 <script> 加载的版本。
 *
 * 为什么要转：
 *   App 用 file:// 加载页面，普通 script 里动态 import() 会被
 *   CORS 拦截，离线解析就失效了。改成挂 window 的普通脚本最稳。
 *
 * 做法：
 *   1. 去掉 export 关键字（保留函数声明）
 *   2. 结尾挂到 window.MSQParser
 *   3. 外面套 IIFE，避免污染全局
 */

// 去掉 export 前缀
code = code.replace(/^export function /gm, 'function ');

// 去掉可能存在的 'use strict'（IIFE 内自带）
code = code.replace(/^'use strict';\s*\n/, '');

const wrapped = `/*
 * 码上取 —— 短信解析器（浏览器版）
 *
 * 由 lib/parser.js 自动生成，请勿直接编辑。
 * 转换脚本：tools/build-parser-web.mjs
 *
 * 与原版的唯一差别：
 *   去掉了 export，改为挂载到 window.MSQParser。
 *   原因：App 走 file:// 加载，普通 script 里的 import() 会被 CORS 拦。
 */
(function () {
'use strict';

${code}

// 暴露给 app.js 使用
window.MSQParser = {
  buildCustomRule,
  applyCustomRules,
  parseSms,
  splitBlocks,
  parseTextLines,
};
})();
`;

fs.writeFileSync(dst, wrapped, 'utf8');

console.log('已生成浏览器版 parser.js');
for (const [n, ok] of [
  ['无 export 残留', !/^export /m.test(wrapped)],
  ['挂载 MSQParser', wrapped.includes('window.MSQParser')],
  ['IIFE 包裹', wrapped.startsWith('/*') && wrapped.includes('(function () {')],
  ['包含 parseTextLines', wrapped.includes('function parseTextLines')],
]) console.log('  ' + (ok ? 'OK  ' : 'FAIL') + ' ' + n);

const size = (fs.statSync(dst).size / 1024).toFixed(1);
console.log('  大小: ' + size + ' KB');