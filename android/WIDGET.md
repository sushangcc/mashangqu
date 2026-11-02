# 码上取 · 桌面小组件与快捷方式

显示待取快递数，底部两个按钮直达菜鸟驿站与拼多多。玻璃拟态外观。

---

## 构建状态

本工程已在 Windows 上真实编译并通过真机验证：

| 要求 | 实际 |
|---|---|
| Gradle | 8.9（`E:\AndroidStudio\gradle-8.9`） |
| JDK | 17（`E:\AndroidStudio\jdk17\jdk-17.0.20+8`） |
| Android SDK | 34（`E:\AndroidStudio\Android\Sdk`） |
| 编译结果 | `app-debug.apk` 5.4 MB，已安装到小米 25053RT47C |
| 测试设备 | 小米 25053RT47C / Android 16 (API 36) |

> 项目路径含中文，需在 `gradle.properties` 中保留 `android.overridePathCheck=true`。

编译命令：

```powershell
$env:JAVA_HOME = 'E:\AndroidStudio\jdk17\jdk-17.0.20+8'
cd android
E:\AndroidStudio\gradle-8.9\bin\gradle.bat assembleDebug
```

---

## 小组件说明

### 外观

```
┌─────────────────────────┐
│                    ⟳    │
│                         │
│           4             │  ← 待取总数（大字）
│       个待取快递         │
│                         │
│  [ 菜鸟 3 ] [ 多多 1 ]  │  ← 两个驿站入口
└─────────────────────────┘
```

---

## 长按图标的快捷方式

长按「码上取」图标会显示两个快捷项，行为与小组件按钮一致：

| 快捷项 | 跳转到 |
|---|---|
| 菜鸟取件 | 菜鸟 App 首页（首页直接显示取件码） |
| 多多取件 | 拼多多 App |

定义见 `res/xml/shortcuts.xml`，在 `AndroidManifest.xml` 的 MainActivity 内通过
`<meta-data android:name="android.app.shortcuts">` 注册。

---

## 跳转能力实测记录

以下结论全部通过 adb 在真机上验证，不是推测。

### 菜鸟（`com.cainiao.wireless`）

| 尝试 | 结果 |
|---|---|
| `guoguo://go/pickup_page_native` 深链 | ❌ `resolveActivity` 返回 null |
| 直接启动 `.pickup.view.activity.PickUpActivity` | ❌ `SecurityException: not exported from uid` |
| `run-as` 借本 App 身份启动 | ❌ 仍被拒绝 |
| `cainiao://startapp` 路由 | ⚠️ 能启动 `OpenGuoGuoUrlActivity`，但不跳转，参数规则未公开 |
| `getLaunchIntentForPackage` | ✅ 打开 `HomePageActivity` |
| **App 首页** | ✅ **首页直接显示取件码**，实测可见 |

**结论**：菜鸟取件页对外不可达，但首页已经满足取件需求。

### 拼多多（`com.xunmeng.pinduoduo`）

| 尝试 | 结果 |
|---|---|
| `https://m.pinduoduo.net/mdkd/package` + `setPackage` | ❌ App 未注册该链接，`unable to resolve Intent` |
| 裸 URL 不加包名 | ❌ 被夸克浏览器接管 |
| `AppLinkActivity` + `--es url` | ⚠️ 落到 `HomeActivity` 后退出 |
| `ExternalJumpActivity` | ❌ 跳到夸克浏览器 |
| `pddopen://` | ✅ 打开 `MainFrameActivity` / `HomeActivity` |
| 自带快递小组件 `ExpressNewsWidgetProvider` | 仅响应 `APPWIDGET_UPDATE`，不接受外部跳转 |

**结论**：多多买菜是 App 内二级页面，没有对外深链。`https://m.pinduoduo.net/mdkd/package`
是 H5 网页地址，只在浏览器里有效。

### 包可见性

Android 11（API 30）起，未在 `AndroidManifest.xml` 声明 `<queries>` 时
`getLaunchIntentForPackage()` 与 `resolveActivity()` 一律返回 null。
已在 Manifest 中声明菜鸟、拼多多的包名与相关 scheme。

---

## 小米手机额外设置

1. **通知权限**：设置 → 通知 → 码上取 → 打开
2. **省电策略**：设置 → 应用 → 码上取 → 省电策略 → **无限制**
3. **自启动**：小米安全中心 → 应用管理 → 码上取 → 允许自启动

---

## 排查

**小组件不更新？** 系统限制刷新频率约 30 分钟一次（`updatePeriodMillis=1800000`）。
删除后重新添加可强制刷新。

**点按钮没反应？** 检查对应 App 是否安装；未安装时按钮会回退为打开码上取。

**看跳转日志：**

```powershell
adb logcat -s MSQ_DEEPLINK
```
