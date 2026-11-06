'use strict';

/**
 * 发布 Android 安装包，供 App「检查更新」下载。
 *
 * 做的事：
 *   1. 从构建产物旁边的 output-metadata.json 读版本号（Gradle 自动生成）
 *   2. 复制到 data/apk/，算大小与 SHA-256
 *   3. 写 latest.json —— 手机端只认这个清单
 *   4. 只保留最近 3 个安装包，避免占空间
 *
 * 用法：
 *   node tools/publish-apk.mjs
 *   node tools/publish-apk.mjs --note "修复提醒不响的问题"
 *   node tools/publish-apk.mjs --apk <path> --data <dir>
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || fallback) : fallback;
}

function fail(msg) {
  console.error('✘ ' + msg);
  process.exit(1);
}

const apkPath = path.resolve(arg(
  '--apk',
  path.join(ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
));
const dataDir = path.resolve(arg('--data', path.join(ROOT, 'data')));
const note = arg('--note', '');

if (!fs.existsSync(apkPath)) {
  fail('找不到安装包：' + apkPath + '\n  请先构建（android 目录下 gradle assembleDebug）');
}

// output-metadata.json 由 Gradle 写在安装包同一目录，版本号以它为准
const metaPath = path.join(path.dirname(apkPath), 'output-metadata.json');
if (!fs.existsSync(metaPath)) {
  fail('找不到 ' + metaPath + '\n  需要完整构建产物才能读出 versionCode');
}

let element;
try {
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  element = (meta.elements || [])[0];
} catch (e) {
  fail('output-metadata.json 解析失败：' + e.message);
}
if (!element || !element.versionCode) fail('output-metadata.json 里没有版本号');

const versionCode = Number(element.versionCode);
const versionName = String(element.versionName || '0.1.' + versionCode);
const apkDir = path.join(dataDir, 'apk');
const fileName = 'mashangqu-' + versionCode + '.apk';
const dest = path.join(apkDir, fileName);

fs.mkdirSync(apkDir, { recursive: true });
fs.copyFileSync(apkPath, dest);

const buffer = fs.readFileSync(dest);
const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
const size = buffer.length;

const latest = {
  versionCode,
  versionName,
  file: fileName,
  size,
  sha256,
  note,
  publishedAt: new Date().toISOString(),
};
fs.writeFileSync(path.join(apkDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n', 'utf8');

// 只留最近 3 个包（按修改时间，最新的一定保留）
const apks = fs.readdirSync(apkDir)
  .filter((f) => f.endsWith('.apk'))
  .map((f) => ({ f, t: fs.statSync(path.join(apkDir, f)).mtimeMs }))
  .sort((a, b) => b.t - a.t);
for (const old of apks.slice(3)) {
  fs.unlinkSync(path.join(apkDir, old.f));
}

const mb = (size / 1024 / 1024).toFixed(2);
console.log('✔ 已发布 ' + versionName + '（' + mb + ' MB）');
console.log('  安装包: ' + dest);
console.log('  SHA256: ' + sha256);
if (note) console.log('  更新说明: ' + note);
console.log('  手机端: 我的 → 设置 → 检查更新');
