'use strict';

/**
 * App 自更新相关的纯逻辑：安装包名校验、版本比较、清单归一化。
 *
 * 单独放一个文件是为了让服务端与测试共用同一份规则 ——
 * 版本号怎么比、哪些文件名允许出现，只有一处定义。
 */

/** 只允许字母数字开头、由字母数字与 . _ - 组成、以 .apk 结尾 */
const APK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/;

export function isValidApkName(name) {
  return APK_NAME_RE.test(String(name || ''));
}

/** 远端版本号是否比本地新（版本号是整数时间戳，直接比大小） */
export function isNewerVersion(remote, local) {
  const a = Number(remote);
  const b = Number(local);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return a > b;
}

/**
 * 校验并归一化 latest.json。
 *
 * 任何一个字段不可信就整体丢弃：宁可告诉手机「没有可用的更新」，
 * 也不要把可能被替换的安装包推给用户。
 */
export function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const versionCode = Number(raw.versionCode);
  const file = String(raw.file || '');
  const sha256 = String(raw.sha256 || '').toLowerCase();
  const size = Number(raw.size);

  if (!Number.isInteger(versionCode) || versionCode <= 0) return null;
  if (!isValidApkName(file)) return null;
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
  if (!Number.isFinite(size) || size <= 0) return null;

  return {
    versionCode,
    versionName: String(raw.versionName || versionCode),
    file,
    size,
    sha256,
    note: String(raw.note || ''),
    publishedAt: String(raw.publishedAt || ''),
  };
}
