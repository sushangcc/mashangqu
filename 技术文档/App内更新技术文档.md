# App 内更新技术文档

> 最后更新：2026-11-06
> 适用版本：`0.1.11061458` 起
> 目的：改完代码后，手机在 App 内就能发现、下载并安装新版本，不用再传 APK。

## 1. 能力边界

能做到：

- App 启动时静默检查新版本，不弹窗打扰；
- 「我的 → 设置 → 检查更新」手动检查，显示版本号与更新说明；
- App 内下载、SHA-256 校验、调起系统安装器；
- 安装包公开下载，不需要访问口令。

做不到：

- **静默安装**。Android 8+ 要求用户至少手动确认一次「安装」，任何 App 都无法绕过。
- 后台自动更新。下载与安装都发生在用户点击之后。
- 在旧版本 App 里使用该功能。首次必须手动装一次带此功能的 APK。

## 2. 端到端流程

| 步骤 | 谁来做 | 做什么 | 产物 |
| --- | --- | --- | --- |
| 构建 | 开发机 | 编译 Kotlin + 打包网页资源 | `android/app/build/outputs/apk/debug/app-debug.apk` |
| 发布 | 开发机 | 复制 APK、算哈希、写清单 | `data/apk/mashangqu-<versionCode>.apk` + `latest.json` |
| 检查 | 手机 | `GET /api/app/latest`，比较 versionCode | 有/无新版本 |
| 下载 | 手机 | `GET /api/app/apk/<file>` 写 `cacheDir/update/` | 临时 APK |
| 校验 | 手机 | 整包 SHA-256 与清单比对 | 通过才继续 |
| 安装 | 系统 | FileProvider → 系统安装器 → 用户点「安装」 | 覆盖升级 |

## 3. 文件地图

本次新增：

| 文件 | 作用 |
| --- | --- |
| `lib/update.js` | 清单校验、版本比较、APK 文件名白名单（服务端与测试共用） |
| `tools/publish-apk.mjs` | 发布安装包：读版本号、复制、算 SHA-256、写 `latest.json`、保留最近 3 个 |
| `android/.../UpdateChecker.kt` | 查版本、下载、校验、调起安装、权限引导 |
| `android/app/src/main/res/xml/file_paths.xml` | FileProvider 只暴露 `cache/update/` |
| `test/update.test.mjs` | 纯逻辑 + 真起服务的公开下载接口测试（21 项） |

本次修改：

| 文件 | 改动 |
| --- | --- |
| `server.js` | 引入 `lib/update.js`；新增 `APK_DIR`、`readLatestApk()`、两条 `/api/app/*` 路由（`server.js:503`、`:518`、`:530`） |
| `AndroidManifest.xml` | 加 `REQUEST_INSTALL_PACKAGES` 与 FileProvider |
| `MainActivity.kt` | 静默/手动检查、下载进度、权限返回续传、桥接方法、注入脚本 |
| `public/index.html` / `public/app.js` | 设置页「检查更新」入口与回显；需同步到 `assets/www` |
| `test/run-all.mjs` | 汇总里加入自更新测试 |
| `README.md` | 增加「App 内更新」使用说明 |

## 4. 服务端接口

### 4.1 `GET /api/app/latest`

- 不要口令（`/api/health` 与它同级，都不调 `checkAuth`）。
- 有发布：

```json
{
  "ok": true,
  "versionCode": 11061458,
  "versionName": "0.1.11061458",
  "file": "mashangqu-11061458.apk",
  "size": 6263653,
  "sha256": "7b2530d6...",
  "note": "更新说明",
  "publishedAt": "2026-11-06T06:58:56.900Z",
  "url": "/api/app/apk/mashangqu-11061458.apk"
}
```

- 没发布过或清单不可信：`{"ok": false, "reason": "no-release"}`，手机端当作「已是最新」。
- `url` 是相对地址，手机用当前配置的服务器地址拼接，局域网与 Tailscale 自动都正确。

### 4.2 `GET /api/app/apk/<文件名>`

- 文件名必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$`，再做一次 `path.relative` 校验，拒绝路径穿越。
- `Content-Type: application/vnd.android.package-archive`，流式返回，不把 6MB 读进内存。
- 只注册了 GET；用 HEAD 探测会 404，不要误判为故障。

### 4.3 存储与安全

- 安装包与清单放在 `data/apk/`，`data/` 已被 `.gitignore` 忽略。
- **不要**放进 `public/`：那里是免鉴权的静态目录。
- APK 里编译进了 `DefaultConfig.kt`（Tailscale 地址 + 口令）。只在局域网/Tailscale 内使用没问题；
  一旦公网暴露，任何能访问服务的人都能下载 APK 并反编译拿到口令，届时需要做不含默认配置的发布变体。

## 5. 发布安装包

```bash
# 1. 构建（版本号按构建时间 MMDDHHmm 自动生成）
cd android && gradle assembleDebug

# 2. 发布（可写更新说明，手机弹窗会显示）
cd .. && node tools/publish-apk.mjs --note "这次改了什么"
```

脚本行为：

1. 从 APK 同目录的 `output-metadata.json` 读 `versionCode` / `versionName`（不要手写版本号）；
2. 复制为 `data/apk/mashangqu-<versionCode>.apk`；
3. 计算 `size` 与 `sha256`，写 `latest.json`；
4. 只保留最近 3 个 APK，旧的自动删除。

参数：`--apk <路径>`、`--data <目录>`、`--note <说明>`。

## 6. Android 实现要点

- **版本比较**：`PackageManager` 的 `longVersionCode` 与清单 `versionCode` 直接比大小。
- **静默检查**：`onCreate` 末尾调用 `checkForUpdate(manual = false)`，失败只写日志，不打扰用户；
  结果存在 `SharedPreferences` 的 `pending_update`，设置入口据此显示版本号。
- **下载**：`cacheDir/update/mashangqu.apk`，64KB 缓冲，回调 0–100 的百分比。
- **校验**：下载结束对整包算 SHA-256；不匹配立即删除并报「安装包校验失败」。
- **权限**：`canRequestPackageInstalls()` 为 false 时弹窗引导到「安装未知应用」，
  用 `pendingInstallAfterPermission` 标记，`onResume` 里检测到已授权就自动继续下载。
- **安装**：`FileProvider.getUriForFile(ctx, "<applicationId>.fileprovider", apk)`，
  `ACTION_VIEW` + `application/vnd.android.package-archive` + 读权限。
- **签名**：仓库内 `.android-home/debug.keystore` 与本机 `~/.android/debug.keystore` 内容一致，
  所以沙箱内构建出的包也能覆盖安装；换机器或换 keystore 会导致「安装失败/签名不一致」。

## 7. 网页入口与桥接

- `public/index.html` 的「关于」分组里有 `#updateRow`，默认 `hidden`。
- `renderUpdateSettings()`（`public/app.js:3021`）只在 App 外壳里显示它，
  并通过 `getUpdateInfo()` 把原生缓存的版本号写进提示文案。
- 点击后调用 `bridge.checkUpdate()`，原生弹「发现新版本 / 已是最新」对话框。

新增桥接方法必须三处同时改，少一处 `tools/check-android.mjs` 会报错：

1. Kotlin：`@JavascriptInterface fun xxx()`（`MainActivity.kt` 的 `NativeBridge`）；
2. 注入脚本：`xxx: function(){ MashangquNative.xxx(); }`（同文件 `injectNativeBridge`）；
3. 网页：`bridge.xxx()`（`public/app.js`）。

## 8. 改完之后做什么

### A. 只改了网页（`public/`）

```bash
node tools/sync-www.mjs        # 必须，否则 APK 里还是旧界面
node test/run-all.mjs
cd android && gradle assembleDebug
cd .. && node tools/publish-apk.mjs --note "..."
```

服务端网页是即时生效的；手机 App 内置的那份必须重新构建。

### B. 只改了服务端（`server.js` / `lib/`）

```bash
node test/run-all.mjs
# 重启 node 进程，否则新路由不生效
```

**这一步最容易漏**：本次就出现过「检查更新返回 404」，原因是 8000 端口上还是改动前启动的旧进程。
定位与重启（PowerShell）：

```powershell
netstat -ano | findstr :8000
Stop-Process -Id <PID> -Force
Start-Process -FilePath 'node' -ArgumentList 'server.js' `
  -WorkingDirectory 'D:\AI_project\Harness_project\快递码集合' -WindowStyle Hidden
```

### C. 改了 Kotlin / Manifest / res

```bash
node tools/check-android.mjs
cd android && gradle assembleDebug
cd .. && node tools/publish-apk.mjs --note "..."
```

### D. 新增原生桥接方法

按第 7 节三处同步，然后跑 `node tools/check-android.mjs`。

### E. 新增 API

同步修改 `ApiClient.kt`、`test/api-contract.test.mjs`、`test/api.test.mjs`；
`check-android` 会校验 `ApiClient.xxx()` 有对应实现。

### F. 发布后自检

```powershell
Invoke-RestMethod http://localhost:8000/api/app/latest
Invoke-WebRequest http://localhost:8000/api/app/apk/<文件名> -UseBasicParsing
```

期望：`ok: true`，下载返回 200 且字节数与 `size` 一致。

## 9. 构建环境

- JDK 17：`E:\AndroidStudio\jdk17\jdk-17.0.20+8`（`JAVA_HOME` 已配置）
- Gradle 8.9：`E:\AndroidStudio\gradle-8.9\bin\gradle.bat`
- Android SDK：`E:\AndroidStudio\Android\Sdk`

沙箱内构建会失败（AAPT2 需要派生子进程、`~/.android` 不可写）。用下面的方式把可写目录指到仓库内，
并在沙箱外执行：

```powershell
cd android
$env:GRADLE_USER_HOME='D:\AI_project\Harness_project\快递码集合\.gradle-home'
$env:ANDROID_USER_HOME='D:\AI_project\Harness_project\快递码集合\.android-home'
& 'E:\AndroidStudio\gradle-8.9\bin\gradle.bat' assembleDebug --offline --no-daemon `
  --project-cache-dir build\gradle-check
```

注意：`android\.gradle` 可能被旧 daemon 锁住，`--project-cache-dir` 可以绕开。

## 10. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 检查更新返回 404 | 服务端还是旧进程 | 重启 `node server.js` |
| `AAPT2 Daemon startup failed` | 沙箱限制/缺运行库 | 沙箱外构建；确认 VC++ 运行库 |
| `debug.keystore.lock` 拒绝访问 | 无法写 `~/.android` | 设 `ANDROID_USER_HOME` 到 `.android-home` |
| HEAD 请求 404 | 下载接口只实现 GET | 用 GET 验证，不是故障 |
| 安装时报签名不一致 | 换了 keystore 或换了机器 | 用同一个 keystore 重新构建，或先卸载再装 |
| 1 月检查不到更新 | `versionCode = MMDDHHmm` 跨年变小 | 改成 Unix 分钟等单调递增方案 |
| 手机提示已是最新但电脑刚构建 | 只构建没发布 | 跑 `tools/publish-apk.mjs` |

## 11. 测试

```bash
node test/update.test.mjs   # 自更新：纯逻辑 + 公开下载接口，21 项
node test/run-all.mjs       # 全量七套
node tools/check-android.mjs
```

自更新测试会自己起一个 8125 端口的服务、写入假安装包，覆盖：
免口令查询、内容一致、Content-Type、非法文件名 400、路径穿越拒绝、不存在 404、未发布降级。

## 12. 后续可做

- 做不含 `DefaultConfig` 的 release 变体 + 固定 release keystore，再考虑公网分发。
- 支持 HEAD / Range，便于断点续传和第三方下载器。
- 需要频繁改 UI 时再上「网页资源热更新」（方案 B），当前未实现。
- `versionCode` 换成单调递增方案，消除跨年问题。
