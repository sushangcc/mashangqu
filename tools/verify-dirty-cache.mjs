import fs from 'node:fs';
import { JSDOM } from 'jsdom';

/*
 * 复现「待取列表里混入已取卡片」的脏数据场景。
 *
 * 模拟旧版本遗留的污染缓存：cache.items 里混着 picked 记录，
 * 同时用户停在 pending 筛选。新代码必须正确过滤掉。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'public');
const html = fs.readFileSync(DIR + '/index.html', 'utf8');
const appJs = fs.readFileSync(DIR + '/app.js', 'utf8');
const parserJs = fs.readFileSync(DIR + '/parser.js', 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dom = new JSDOM(html, {
  url: 'http://127.0.0.1:8000/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  beforeParse(w) {
    w.fetch = () => Promise.reject(new TypeError('offline'));
    w.Notification = class { static permission = 'denied'; static requestPermission() { return Promise.resolve('denied'); } };
    w.confirm = () => true;
    w.document.execCommand = () => true;
    w.addEventListener('error', (e) => console.log('  [ERR]', e.message));
  },
});

const { window } = dom;
window.localStorage.setItem('msq_token', 't');
window.localStorage.setItem('msq_server', 'http://127.0.0.1:8000');
// 污染缓存：pending 与 picked 混在一起
window.localStorage.setItem('msq_cache_v1', JSON.stringify({
  items: [
    { id: 'a', store: '菜鸟驿站', code: 'PID-1', carrier: '韵达', status: 'pending', arrivedAt: new Date().toISOString(), createdAt: new Date().toISOString() },
    { id: 'b', store: '菜鸟驿站', code: 'PICKED-1', carrier: '韵达', status: 'picked', arrivedAt: new Date().toISOString(), createdAt: new Date().toISOString() },
    { id: 'c', store: '第二驿站', code: 'PID-2', carrier: '圆通', status: 'pending', arrivedAt: new Date().toISOString(), createdAt: new Date().toISOString() },
  ],
  stores: [{ store: '菜鸟驿站', total: 2, pending: 1 }, { store: '第二驿站', total: 1, pending: 1 }],
  stats: { pending: 2, picked: 1, expiring: 0, expired: 0 },
  savedAt: Date.now(),
}));

const s1 = window.document.createElement('script');
s1.textContent = parserJs;
window.document.body.appendChild(s1);
const s2 = window.document.createElement('script');
s2.textContent = appJs;
window.document.body.appendChild(s2);
await sleep(1200);

const $ = (s) => window.document.querySelector(s);
const cards = () => [...window.document.querySelectorAll('.card')];
const codes = () => cards().map((c) => c.querySelector('.code')?.textContent || '');

console.log('=== 脏缓存过滤验证 ===');
console.log('  待取页卡片: ' + codes().join(', '));
const hasPicked = codes().includes('PICKED-1');
console.log('  ' + (hasPicked ? 'FAIL' : 'PASS') + '  待取页不含已取记录');

$('#statusTabs').querySelector('[data-status="picked"]').click();
await sleep(400);
console.log('  已取页卡片: ' + codes().join(', '));
console.log('  ' + (codes().length === 1 && codes()[0] === 'PICKED-1' ? 'PASS' : 'FAIL') + '  已取页只有已取记录');

process.exit(hasPicked ? 1 : 0);
