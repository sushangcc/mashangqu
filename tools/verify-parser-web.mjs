import fs from 'node:fs';
import { JSDOM } from 'jsdom';

/*
 * 验证浏览器版解析器能独立工作：
 * 在 jsdom 里以普通 <script> 方式加载 public/parser.js，
 * 然后跑几条真实短信，看解析结果是否正确。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parserCode = fs.readFileSync(path.join(ROOT, 'public/parser.js'), 'utf8');

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://example.com/',
  runScripts: 'dangerously',
  beforeParse(w) {
    w.addEventListener('error', (e) => console.log('  [ERR]', e.message));
  },
});

const s = dom.window.document.createElement('script');
s.textContent = parserCode;
dom.window.document.body.appendChild(s);

const P = dom.window.MSQParser;
console.log('=== 解析器加载 ===');
console.log('  MSQParser: ' + (P ? 'OK' : 'FAIL'));
if (!P) process.exit(1);
console.log('  导出函数: ' + Object.keys(P).join(', '));

const samples = [
  '【菜鸟驿站】您的取件码是 3-2-1911，请到阳光花园5栋菜鸟驿站取件',
  '【丰巢】您的快递已到，取件码 8842，请到丰巢快递柜取件',
  '【多多买菜】您好，您的商品已到多多驿站，取件码 6-7-2233',
  '【京东】您有快递在商务京东驿站，取件码 3355',
];

console.log('\n=== 解析测试 ===');
let pass = 0;
for (const text of samples) {
  const r = P.parseTextLines(text);
  const first = r[0];
  const ok = first && first.ok && first.code;
  if (ok) pass++;
  console.log('  ' + (ok ? 'OK  ' : 'FAIL') + ' 码=' + (first?.code || '—') +
              '  门店=' + (first?.store || '—') +
              '  快递=' + (first?.carrier || '—'));
}
console.log('\n  通过 ' + pass + '/' + samples.length);
if (pass < samples.length) process.exit(1);