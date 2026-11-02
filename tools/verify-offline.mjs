import fs from 'node:fs';
import { JSDOM } from 'jsdom';

/*
 * 离线能力验收：完全不连服务端，模拟 App 以 file:// 加载的场景，
 * 逐项验证「除同步取件码外，其他功能都可用」。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'public');
const html = fs.readFileSync(DIR + '/index.html', 'utf8');
const appJs = fs.readFileSync(DIR + '/app.js', 'utf8');
const parserJs = fs.readFileSync(DIR + '/parser.js', 'utf8');
const cssText = fs.readFileSync(DIR + '/style.css', 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dom = new JSDOM(html, {
  url: 'http://127.0.0.1:8000/',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  beforeParse(w) {
    // 所有网络请求一律失败，模拟彻底离线
    w.fetch = () => Promise.reject(new TypeError('offline'));
    w.Notification = class {
      static permission = 'denied';
      static requestPermission() { return Promise.resolve('denied'); }
    };
    w.confirm = () => true;
    w.prompt = () => '新门店名';
    w.document.execCommand = () => true;
    w.addEventListener('error', (e) => console.log('  [JS ERR]', e.message));
    w.addEventListener('unhandledrejection', (e) => console.log('  [REJECT]', String(e.reason)));
  },
});

// 注入样式
const style = dom.window.document.createElement('style');
style.textContent = cssText;
dom.window.document.head.appendChild(style);

const { window } = dom;
const $ = (s) => window.document.querySelector(s);

// 预置缓存：模拟「之前联网同步过」
window.localStorage.setItem('msq_token', 'test-token');
window.localStorage.setItem('msq_server', 'http://127.0.0.1:8000');
window.localStorage.setItem('msq_cache_v1', JSON.stringify({
  items: [
    { id: 'p1', store: '阳光小区', code: '1-2-3', carrier: '中通', status: 'pending', arrivedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), createdAt: new Date().toISOString(), tracking: '', platform: '', note: '', photo: '', raw: '' },
    { id: 'p2', store: '阳光小区', code: '4-5-6', carrier: '韵达', status: 'picked', arrivedAt: new Date().toISOString(), expiresAt: new Date().toISOString(), createdAt: new Date().toISOString(), tracking: '', platform: '', note: '', photo: '', raw: '' },
    { id: 'p3', store: '菜鸟驿站', code: '7-8-9', carrier: '申通', status: 'pending', arrivedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(), createdAt: new Date().toISOString(), tracking: '', platform: '', note: '', photo: '', raw: '' },
  ],
  stores: [
    { store: '阳光小区', total: 2, pending: 1 },
    { store: '菜鸟驿站', total: 1, pending: 1 },
  ],
  stats: { pending: 2, picked: 1, expiring: 0, expired: 0 },
  savedAt: Date.now(),
}));

// 按 index.html 顺序加载
const s1 = window.document.createElement('script');
s1.textContent = parserJs;
window.document.body.appendChild(s1);
const s2 = window.document.createElement('script');
s2.textContent = appJs;
window.document.body.appendChild(s2);

await sleep(1500);

const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  ' + extra : ''));
};

console.log('=== 离线能力验收（无网络） ===\n');

// 1. 数据加载
const cards = () => [...window.document.querySelectorAll('.card')];
// 预置 3 条中有 1 条 picked，默认筛选 pending，所以应显示 2 张
check('显示缓存数据（待取 2 张）', cards().length === 2, '卡片=' + cards().length);

// 2. 状态切换
$('#statusTabs').querySelector('[data-status="picked"]').click();
await sleep(400);
check('切到「已取」', cards().length === 1, '卡片=' + cards().length);
$('#statusTabs').querySelector('[data-status="pending"]').click();
await sleep(400);
check('切回「待取」', cards().length === 2, '卡片=' + cards().length);

// 3. 门店筛选
const chips = [...$('#storeChips').querySelectorAll('.chip')];
const cainiao = chips.find((c) => c.textContent.includes('菜鸟驿站'));
if (cainiao) {
  cainiao.click();
  await sleep(400);
  check('门店筛选', cards().length === 1, '卡片=' + cards().length);
  chips[0].click();
  await sleep(400);
}

// 4. 批量解析（离线核心功能）
$('#fab').click();
await sleep(200);
$('#addTabs').querySelector('[data-atab="batch"]').click();
await sleep(100);
$('#batchText').value = '【菜鸟驿站】您的取件码是 3-2-1911，请到阳光花园5栋菜鸟驿站取件';
$('#btnBatchParse').click();
await sleep(600);
const preview = $('#batchPreview').textContent || '';
check('离线解析短信', preview.includes('3-2-1911') || preview.includes('1911'), preview.slice(0, 40).replace(/\s+/g, ' '));

// 5. 手动添加（离线）
//    先清掉上一步留下的门店筛选，否则看不到新加的记录
const allChip = [...$('#storeChips').querySelectorAll('.chip')].find((x) => x.textContent.includes('全部门店'));
if (allChip) { allChip.click(); await sleep(400); }
$('#addTabs').querySelector('[data-atab="manual"]').click();
await sleep(100);
$('#fStore').value = '测试门店';
$('#fCode').value = '9-9-9';
$('#btnAddSave').click();
await sleep(500);
const hasNew = cards().some((c) => c.textContent.includes('9-9-9'));
check('离线手动添加', hasNew);

// 6. 门店快捷选择是否渲染
$('#fab').click();
await sleep(300);
const quick = $('#storeQuickPick');
check('门店快捷选择', quick && !quick.hidden && quick.children.length > 0, '按钮=' + (quick?.children.length || 0));
window.document.querySelectorAll('.sheet-close').forEach((b) => b.click());
await sleep(200);

// 7. 左滑取件：卡片必须真正移除，下面卡上移
const beforeCount = cards().length;
const firstCard = cards()[0];
const firstCode = firstCard.querySelector('.code')?.textContent;
// 模拟左滑：Pointer 事件 + 位移超阈值
const r = firstCard.getBoundingClientRect();
const pd = new window.PointerEvent('pointerdown', { bubbles: true, clientX: r.right - 20, clientY: r.top + 20, pointerId: 1 });
firstCard.dispatchEvent(pd);
const pm = new window.PointerEvent('pointermove', { bubbles: true, clientX: r.right - 200, clientY: r.top + 20, pointerId: 1 });
firstCard.dispatchEvent(pm);
const pu = new window.PointerEvent('pointerup', { bubbles: true, clientX: r.right - 200, clientY: r.top + 20, pointerId: 1 });
firstCard.dispatchEvent(pu);
await sleep(600);

check('左滑取件后卡片移除', cards().length === beforeCount - 1, beforeCount + ' -> ' + cards().length);
check('被取走的码不在待取列表', !cards().some((x) => x.querySelector('.code')?.textContent === firstCode), '码=' + firstCode);

// 切到已取再切回，数据必须一致（不能又跑回待取）
$('#statusTabs').querySelector('[data-status="picked"]').click();
await sleep(400);
const pickedHasIt = cards().some((x) => x.querySelector('.code')?.textContent === firstCode);
check('已取页面能看到它', pickedHasIt);

$('#statusTabs').querySelector('[data-status="pending"]').click();
await sleep(400);
const backInPending = cards().some((x) => x.querySelector('.code')?.textContent === firstCode);
check('切回待取不再出现', !backInPending, '码=' + firstCode);

// 8. 恢复待取：点详情里的切换按钮
const cardToRestore = cards()[0];
const restoreCode = cardToRestore.querySelector('.code')?.textContent;
cardToRestore.click();
await sleep(400);
const toggle = $('#dToggle');
if (toggle) {
  toggle.click();
  await sleep(600);
  const stillPending = cards().some((x) => x.querySelector('.code')?.textContent === restoreCode);
  check('恢复待取立即生效', !stillPending, '码=' + restoreCode);
} else {
  check('恢复待取立即生效', false, '未找到切换按钮');
}

console.log('\n=== 汇总 ===');
const pass = results.filter((r) => r.ok).length;
console.log('  通过 ' + pass + '/' + results.length);
if (pass < results.length) {
  console.log('  失败项:');
  results.filter((r) => !r.ok).forEach((r) => console.log('    - ' + r.name));
}

// 页面里的轮询定时器会阻止 Node 退出，这里显式结束进程
process.exit(pass === results.length ? 0 : 1);