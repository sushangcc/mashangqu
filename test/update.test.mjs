'use strict';

/**
 * App 自更新测试。
 *
 * 两部分：
 *   1. lib/update.js 的纯逻辑（清单校验、版本比较）
 *   2. 真起一个服务，验证「不带口令也能查到版本、下到安装包」
 *
 * 用法：node test/update.test.mjs
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidApkName, isNewerVersion, normalizeManifest } from '../lib/update.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = 8125;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-update-'));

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

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(BASE + '/api/health');
      if (res.ok) return true;
    } catch (e) { /* not ready */ }
    await sleep(100);
  }
  return false;
}

// ---------- 纯逻辑 ----------
console.log('\n[清单与版本号]');
check('接受正常安装包名', isValidApkName('mashangqu-11061423.apk'));
check('拒绝路径穿越', !isValidApkName('../db.json'));
check('拒绝非 apk', !isValidApkName('app-debug.txt'));
check('新版本号更大', isNewerVersion(11061423, 11060000));
check('同版本不算新', !isNewerVersion(11061423, 11061423));
check('非法版本号不算新', !isNewerVersion('abc', 11061423));

const goodManifest = {
  versionCode: 11061423,
  versionName: '0.1.11061423',
  file: 'mashangqu-11061423.apk',
  size: 1234,
  sha256: 'a'.repeat(64),
  note: '修复提醒',
};
check('正常清单通过', !!normalizeManifest(goodManifest));
check('缺 sha256 被拒绝', normalizeManifest({ ...goodManifest, sha256: '' }) === null);
check('sha256 长度不对被拒绝', normalizeManifest({ ...goodManifest, sha256: 'abc' }) === null);
check('文件名非法被拒绝', normalizeManifest({ ...goodManifest, file: '../x.apk' }) === null);
check('版本号非法被拒绝', normalizeManifest({ ...goodManifest, versionCode: 'x' }) === null);

// ---------- 接口 ----------
const apkBytes = crypto.randomBytes(4096);
const apkName = 'mashangqu-11061423.apk';
const apkDir = path.join(DATA_DIR, 'apk');
fs.mkdirSync(apkDir, { recursive: true });
fs.writeFileSync(path.join(apkDir, apkName), apkBytes);
fs.writeFileSync(path.join(apkDir, 'latest.json'), JSON.stringify({
  versionCode: 11061423,
  versionName: '0.1.11061423',
  file: apkName,
  size: apkBytes.length,
  sha256: crypto.createHash('sha256').update(apkBytes).digest('hex'),
  note: '测试版本',
}), 'utf8');

const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
  env: { ...process.env, PORT: String(PORT), TOKEN: 'test-token-123', DATA_DIR, HOST: '127.0.0.1' },
  stdio: 'ignore',
});

try {
  if (!await waitReady()) {
    console.error('✘ 测试服务启动失败');
    process.exit(1);
  }

  console.log('\n[公开接口：无需口令]');
  const latestRes = await fetch(BASE + '/api/app/latest');
  const latest = await latestRes.json();
  check('查询版本不需要口令', latestRes.status === 200 && latest.ok === true);
  check('返回版本号', latest.versionCode === 11061423);
  check('返回相对下载地址', latest.url === '/api/app/apk/' + apkName, latest.url);

  const apkRes = await fetch(BASE + latest.url);
  const got = Buffer.from(await apkRes.arrayBuffer());
  check('下载安装包不需要口令', apkRes.status === 200);
  check('下载内容与源文件一致', got.equals(apkBytes));
  check('Content-Type 正确',
    apkRes.headers.get('content-type') === 'application/vnd.android.package-archive');

  console.log('\n[非法请求]');
  const badName = await fetch(BASE + '/api/app/apk/app-debug.txt');
  check('非 apk 文件名返回 400', badName.status === 400, String(badName.status));

  const traversal = await fetch(BASE + '/api/app/apk/..%2F..%2Fdb.json');
  check('路径穿越被拒绝', traversal.status === 404 || traversal.status === 400,
    String(traversal.status));

  const missing = await fetch(BASE + '/api/app/apk/mashangqu-99999999.apk');
  check('不存在的包返回 404', missing.status === 404, String(missing.status));

  console.log('\n[未发布]');
  fs.unlinkSync(path.join(apkDir, 'latest.json'));
  const noRelease = await fetch(BASE + '/api/app/latest').then((r) => r.json());
  check('没有发布时 ok=false', noRelease.ok === false, JSON.stringify(noRelease));
} finally {
  server.kill();
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log('\n========================================');
console.log(`结果：通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.log('失败项：');
  for (const f of failures) console.log('  -', f);
  process.exit(1);
} else {
  console.log('全部通过 ✔');
}
