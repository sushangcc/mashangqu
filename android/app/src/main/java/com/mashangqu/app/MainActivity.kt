package com.mashangqu.app

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

/**
 * 码上取 · WebView 外壳
 *
 * 设计思路：
 *   界面完全复用网页版（public/ 打包进 assets/www），因此外观与浏览器中
 *   完全一致（液态玻璃、底栏三页、深色主题、水滴动效全部保留），
 *   无需再用手写 View 绘制一套简陋界面。
 *
 *   原生能力仍由本工程提供，与 WebView 界面互不影响：
 *     - SmsReceiver     短信到达自动入库（需要短信权限）
 *     - MashangquWidget  2×2 桌面小组件
 *
 * 数据来源两种：
 *   1. 未配置服务地址时 → 加载本地 assets/www（可离线浏览，数据为本地缓存）
 *   2. 已配置服务地址时 → 加载 http://<地址>:8000（联网同步真实数据）
 *
 * 本地页面通过 window.__MASHANGQU_NATIVE__ 暴露原生设置入口，
 * 网页中「我的 → 设置」可回调打开原生配置对话框。
 */
class MainActivity : AppCompatActivity() {

    private lateinit var prefs: SharedPreferences
    private lateinit var webView: WebView
    private var downloading = false
    private var pendingInstallAfterPermission = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 首次启动写入默认的服务地址与口令，之后用户可在设置里改
        Prefs.ensureDefaults(this)
        prefs = Prefs.get(this)
        setupSystemBars()
        buildUi()
        handleWidgetIntent(intent)
        requestPermissions()
        // 启动时自检一次并写日志，便于用 adb logcat 确认深链是否可用
        runDeepLinkDiagnostics()
        // 监听网络变化，地址该切换时立刻换
        watchNetworkChange()
        // 启动时静默看一眼有没有新版本：只在设置里标记，不弹窗打扰
        checkForUpdate(manual = false)
    }

    /**
     * 监听网络变化，网络条件变了就重新注入地址。
     *
     * 为什么必须监听：
     *   注入地址原来只在 onPageFinished 时做一次。
     *   但「该用哪个地址」依赖当前网络：
     *     在家 WiFi   → 局域网地址
     *     开了 VPN    → Tailscale 地址可用
     *     移动数据    → 只能走 Tailscale
     *   这三种情况随时会切，不重新注入的话，
     *   页面会一直用启动那一刻的旧地址 ——
     *   表现就是「VPN 明明连上了，App 半天不恢复在线」。
     */
    private fun watchNetworkChange() {
        try {
            val cm = getSystemService(android.content.Context.CONNECTIVITY_SERVICE)
                as android.net.ConnectivityManager

            cm.registerDefaultNetworkCallback(object : android.net.ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: android.net.Network) {
                    android.util.Log.i("MSQ_NET", "网络可用，重新注入地址")
                    /* 稍等一下：VPN 刚建立时接口地址可能还没就绪 */
                    window.decorView.postDelayed({ reinjectAddress() }, 800)
                }

                override fun onLost(network: android.net.Network) {
                    android.util.Log.i("MSQ_NET", "网络断开")
                }

                override fun onCapabilitiesChanged(
                    network: android.net.Network,
                    caps: android.net.NetworkCapabilities
                ) {
                    /* VPN 状态变化也走这里 */
                    val hasVpn = caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN)
                    android.util.Log.i("MSQ_NET", "网络能力变化 VPN=$hasVpn")
                }
            })
        } catch (e: Exception) {
            android.util.Log.w("MSQ_NET", "注册网络监听失败: ${e.message}")
        }
    }

    /**
     * 重新计算并注入服务地址。
     *
     * 只更新 localStorage 里的地址，然后让页面重新探测连接。
     * 不重新加载页面 —— 那样会丢掉当前滚动位置和正在编辑的表单。
     */
    private fun reinjectAddress() {
        val newBase = Prefs.activeUrl(this)
        val oldBase = prefs.getString("last_injected_base", "") ?: ""

        /* 地址没变就不折腾，避免无谓的重连 */
        if (newBase == oldBase) {
            /* 但可能只是 VPN 刚连上、同一地址现在通了，让页面重试一次 */
            webView.evaluateJavascript(
                "try{ if (typeof syncNow==='function') syncNow({quiet:true}); }catch(e){}",
                null
            )
            return
        }

        android.util.Log.i("MSQ_NET", "地址切换: $oldBase -> $newBase")

        val baseJs = org.json.JSONObject.quote(newBase)
        webView.evaluateJavascript(
            "(function(){ try { localStorage.setItem('msq_server', $baseJs);" +
            " if (typeof syncNow==='function') syncNow({quiet:true}); } catch(e){} })();",
            null
        )
        prefs.edit().putString("last_injected_base", newBase).apply()
    }

    /**
     * 深链能力自检，结果打到 logcat（tag: MSQ_DEEPLINK）。
     *
     * 目的：确认 Android 11+ 的包可见性是否已放开、深链能否被本应用解析。
     * adb shell 调用受 uid 限制，只有应用自身调用才反映真实能力。
     */
    private fun runDeepLinkDiagnostics() {
        val tag = "MSQ_DEEPLINK"
        fun probe(label: String, uri: String) {
            val intent = Intent(Intent.ACTION_VIEW, android.net.Uri.parse(uri))
                .addCategory(Intent.CATEGORY_BROWSABLE)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val r = packageManager.resolveActivity(intent, 0)
            val target = r?.activityInfo?.let { it.packageName + "/" + it.name } ?: "null"
            android.util.Log.i(tag, "$label  uri=$uri  resolved=$target")
        }

        probe("cainiao_pickup", MashangquWidget.URI_CAINIAO_PICKUP)
        probe("pdd_open", MashangquWidget.URI_PDD_OPEN)

        // 菜鸟的外部路由 Activity，尝试几种常见参数形式
        probe("cainiao_startapp_bare", "cainiao://startapp")
        probe("cainiao_startapp_go", "cainiao://startapp?url=guoguo%3A%2F%2Fgo%2Fpickup_page_native")
        probe("cainiao_startapp_page", "cainiao://startapp?page=pickup")
        probe("guoguo_http", "guoguo://go/pickup_page")
        probe("guoguo_pickup_simple", "guoguo://pickup")
        probe("guoguo_home", "guoguo://go/homepage")
        probe("cainiao_scheme", "cainiao://go/pickup_page_native")

        for (pkg in listOf(MashangquWidget.PKG_CAINIAO, MashangquWidget.PKG_PINDUODUO)) {
            val li = packageManager.getLaunchIntentForPackage(pkg)
            android.util.Log.i(tag, "launchIntent  pkg=$pkg  ${li?.component ?: "null"}")
        }
        android.util.Log.i(tag, "diagnostics done")
    }

    /**
     * 实测菜鸟取件页深链能否被本应用启动。
     * 启动时不自动调用（会打断用户），只在设置里点按钮触发。
     */
    private fun tryOpenCainiaoPickup() {
        val tag = "MSQ_DEEPLINK"
        val uri = MashangquWidget.URI_CAINIAO_PICKUP
        try {
            startActivity(
                Intent(Intent.ACTION_VIEW, android.net.Uri.parse(uri))
                    .addCategory(Intent.CATEGORY_BROWSABLE)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            android.util.Log.i(tag, "START_CAINIAO_PICKUP  no-exception")
            toast("已尝试跳转，看是否进入菜鸟取件页")
        } catch (e: Exception) {
            android.util.Log.i(tag, "START_CAINIAO_PICKUP  ${e.javaClass.simpleName}: ${e.message}")
            toast("跳转失败：" + (e.message ?: e.javaClass.simpleName))
        }
    }

    /**
     * 系统栏配色跟随页面主题。
     *
     * 关键：不能只看系统深浅。
     * App 内可以单独选「跟随系统 / 浅色 / 深色」，
     * 若用户把 App 设成深色而系统是浅色，只看系统判断就会出现
     * 顶部白条配深色页面（或反之）的割裂感。
     *
     * 因此：网页渲染完成后会通过 MashangquNative.setDarkMode()
     * 把真实主题告诉原生层，这里先给一个按系统的初始值，
     * 网页加载后再校正。
     */
    private fun setupSystemBars() {
        applySystemBars(isSystemDark())
    }

    /** 供网页调用的原生方法 */
    inner class NativeBridge {
        @android.webkit.JavascriptInterface
        fun openSettings() {
            runOnUiThread { showSettingsDialog() }
        }

        /** 网页「设置 → 检查更新」 */
        @android.webkit.JavascriptInterface
        fun checkUpdate() {
            runOnUiThread { checkForUpdate(manual = true) }
        }

        /** 后台检查到的新版本（JSON 字符串；没有则为空串） */
        @android.webkit.JavascriptInterface
        fun getUpdateInfo(): String = prefs.getString("pending_update", "") ?: ""

        /**
         * 网页告知当前实际主题（深色 true / 浅色 false），
         * 原生据此调整状态栏与导航栏，避免出现白条。
         */
        @android.webkit.JavascriptInterface
        fun setDarkMode(dark: Boolean) {
            runOnUiThread { applySystemBars(dark) }
        }

        /**
         * 静默连接 Tailscale（无需用户操作）。
         *
         * 关键发现：Tailscale 注册了一个 IPNReceiver，监听这些广播：
         *   com.tailscale.ipn.CONNECT_VPN      建立 VPN
         *   com.tailscale.ipn.DISCONNECT_VPN   断开 VPN
         *   com.tailscale.ipn.USE_EXIT_NODE    切换出口节点
         *
         * 实测有效：发 CONNECT_VPN 之后 Tailscale 的 StartVPNWorker 被唤醒，
         * tun0 接口建立，系统识别到 VPN CONNECTED。
         *
         * 这比打开 App 界面好得多：不用用户点，也不占前台。
         * 控制栏那个磁贴走的也是同一套逻辑（QuickToggleService），
         * 只是它绑在 SystemUI 上，第三方 App 绑不了。
         *
         * @return true 表示已发出连接请求（不代表连接成功，需稍后查状态）
         */
        @android.webkit.JavascriptInterface
        fun connectTailscale(): Boolean {
            return sendTailscaleBroadcast("com.tailscale.ipn.CONNECT_VPN")
        }

        /**
         * 发 Tailscale 内部广播。
         *
         * 必须显式指定组件，不能只 setPackage。
         * 实测对比：
         *   setPackage(com.tailscale.ipn)    → result=0 但无任何反应
         *   setClassName(.../IPNReceiver)    → VPN 成功建立
         * 原因是 Android 8+ 限制隐式广播，而它的 receiver
         * 未声明 exported，只有指定具体组件才送达。
         */
        private fun sendTailscaleBroadcast(action: String): Boolean {
            val known = listOf(
                "com.tailscale.ipn" to "com.tailscale.ipn.IPNReceiver",
                "com.tailscale.ipn.mdm" to "com.tailscale.ipn.IPNReceiver",
                "com.tailscale.ipn.play" to "com.tailscale.ipn.IPNReceiver",
            )
            for ((pkg, recv) in known) {
                val installed = try {
                    packageManager.getPackageInfo(pkg, 0)
                    true
                } catch (e: Exception) { false }
                if (!installed) continue

                return try {
                    val intent = Intent(action).setClassName(pkg, recv)
                    sendBroadcast(intent)
                    android.util.Log.i("MSQ_TAILSCALE", "已发送 $action 到 $pkg/$recv")
                    true
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_TAILSCALE", "发送 $pkg 失败: ${e.message}")
                    false
                }
            }
            android.util.Log.w("MSQ_TAILSCALE", "未找到 Tailscale，无法发送 CONNECT_VPN")
            return false
        }

        /** 断开 Tailscale（与 connect 成对，便于排查） */
        @android.webkit.JavascriptInterface
        fun disconnectTailscale(): Boolean {
            return sendTailscaleBroadcast("com.tailscale.ipn.DISCONNECT_VPN")
        }

        /**
         * 强制拉起 Tailscale 进程。
         *
         * 场景：用户把 Tailscale 从最近任务里划掉、或系统清理了它的后台，
         * 此时它的 IPNReceiver 不再注册 —— CONNECT_VPN 广播发出去没人收，
         * 表现就是「点了没用」。
         *
         * 这种情况只能启动它的 Activity 把进程拉回来：
         * 进程起来后 VpnService 才有机会重建，之后广播才重新有效。
         *
         * 副作用：会短暂把 Tailscale 界面切到前台。
         * 所以只在「广播已发但 VPN 仍未起来」时才调用，不默认执行。
         */
        @android.webkit.JavascriptInterface
        fun launchTailscale(): Boolean {
            val candidates = listOf(
                "com.tailscale.ipn",
                "com.tailscale.ipn.mdm",
                "com.tailscale.ipn.play",
            )
            for (pkg in candidates) {
                if (launchPackage(pkg)) return true
            }
            /* 已知包名都不行，扫一遍所有应用找 tailscale */
            try {
                val all = packageManager.getInstalledApplications(0)
                for (app in all) {
                    val pkg = app.packageName ?: continue
                    if (!pkg.contains("tailscale", ignoreCase = true)) continue
                    if (launchPackage(pkg)) return true
                }
            } catch (e: Exception) {
                android.util.Log.w("MSQ_TAILSCALE", "枚举应用失败: ${e.message}")
            }
            return false
        }

        /**
         * 唤起 Tailscale。
         *
         * 做不到真正在后台建立 VPN 连接：
         * Android 的 VpnService 由系统把守，第三方 App 无法替别的 App 启动，
         * 这是安全设计，不是权限不够。
         * 所以只能打开它的界面，由用户点一下「连接」。
         *
         * 依次尝试几个已知的包名，覆盖不同分发渠道：
         *   com.tailscale.ipn         Play 商店版
         *   com.tailscale.ipn.mdm     企业版
         */
        /**
         * 唤起 Tailscale 界面（打开 App）。
         *
         * 优先用 connectTailscale() 静默连接；
         * 这个函数是兜底：静默连接失败、或用户需要手动登录/授权时用。
         *
         * 包名不能只靠写死：Tailscale 有多个分发渠道，
         * 侧载、F-Droid、Play 商店、企业版的包名都不一样。
         * 先按已知包名试，再扫一遍所有已安装应用找名字里含 tailscale 的。
         */
        @android.webkit.JavascriptInterface
        fun openTailscale() {
            runOnUiThread {
                val tried = mutableListOf<String>()

                /* 1. 已知包名 */
                val known = listOf(
                    "com.tailscale.ipn",
                    "com.tailscale.ipn.mdm",
                    "com.tailscale.ipn.play",
                )
                for (pkg in known) {
                    tried.add(pkg)
                    if (launchPackage(pkg)) return@runOnUiThread
                }

                /* 2. 扫一遍所有已安装应用，找包名或名称含 tailscale 的 */
                try {
                    val all = packageManager.getInstalledApplications(
                        android.content.pm.PackageManager.GET_META_DATA
                    )
                    for (app in all) {
                        val pkg = app.packageName ?: continue
                        val label = try {
                            packageManager.getApplicationLabel(app).toString()
                        } catch (e: Exception) { "" }

                        val looksLikeTailscale =
                            pkg.contains("tailscale", ignoreCase = true) ||
                            label.contains("tailscale", ignoreCase = true)

                        if (!looksLikeTailscale) continue
                        if (tried.contains(pkg)) continue

                        tried.add(pkg)
                        android.util.Log.i("MSQ_TAILSCALE", "发现候选: $pkg ($label)")
                        if (launchPackage(pkg)) return@runOnUiThread
                    }
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_TAILSCALE", "枚举应用失败: ${e.message}")
                }

                /* 3. 都没找到：给出明确提示，并告知试过哪些包名 */
                android.util.Log.w("MSQ_TAILSCALE", "未找到 Tailscale，已尝试: ${tried.joinToString()}")
                android.widget.Toast.makeText(
                    this@MainActivity,
                    "未检测到 Tailscale。若已安装，可能是包可见性限制，请先手动打开 Tailscale 再回来点此按钮。",
                    android.widget.Toast.LENGTH_LONG
                ).show()
            }
        }

        /**
         * 当前是否有 VPN 在运行。
         *
         * 用户点了「连接服务器」但连不上时，用它区分两种失败原因：
         *   VPN 已连接  → 是服务端或地址的问题，提示去检查地址
         *   VPN 未连接  → 提示去连 Tailscale
         */
        @android.webkit.JavascriptInterface
        fun hasVpn(): Boolean {
            return try {
                val cm = getSystemService(android.content.Context.CONNECTIVITY_SERVICE)
                    as android.net.ConnectivityManager
                val nets = cm.allNetworks
                for (n in nets) {
                    val caps = cm.getNetworkCapabilities(n) ?: continue
                    if (caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_VPN)) return true
                }
                false
            } catch (e: Exception) {
                android.util.Log.w("MSQ_TAILSCALE", "查 VPN 状态失败: ${e.message}")
                false
            }
        }

        /**
         * 读取剪贴板文本。
         *
         * 为什么走原生而不是 navigator.clipboard：
         *   WebView 里 readText() 需要用户手势，而「回到 App 自动检测」
         *   没有手势，会被直接拒绝。原生 ClipData 没有这个限制。
         *
         * 隐私：只在用户开启「自动识别剪贴板」后才会被调用，
         * 内容仅用于本地解析，不发往任何服务器。
         *
         * @return 剪贴板文本；没有内容、读不到或内容过长时返回空字符串
         */
        @android.webkit.JavascriptInterface
        fun readClipboard(): String {
            return try {
                val cm = getSystemService(android.content.Context.CLIPBOARD_SERVICE)
                    as android.content.ClipboardManager
                val clip = cm.primaryClip ?: return ""
                if (clip.itemCount == 0) return ""

                val sb = StringBuilder()
                for (i in 0 until clip.itemCount) {
                    val item = clip.getItemAt(i)
                    /*
                     * 用 this@MainActivity 而不是 this：
                     * 这里是 inner class，直接写 this 指向 NativeBridge 自身，
                     * 而 coerceToText 要的是 Context。
                     */
                    val text = item?.coerceToText(this@MainActivity)?.toString() ?: ""
                    if (text.isNotBlank()) {
                        if (sb.isNotEmpty()) sb.append('\n')
                        sb.append(text)
                    }
                }
                /*
                 * 太长的内容直接放弃：正常短信几百字，
                 * 超过 4000 字多半是复制了文档，解析没有意义。
                 */
                if (sb.length > 4000) "" else sb.toString()
            } catch (e: Exception) {
                android.util.Log.w("MSQ_CLIP", "读剪贴板失败: ${e.message}")
                ""
            }
        }

        /** 尝试启动某个包，成功返回 true */
        private fun launchPackage(pkg: String): Boolean {
            return try {
                var launch = packageManager.getLaunchIntentForPackage(pkg)

                /*
                 * 部分 App 没声明 LAUNCHER 分类，getLaunchIntentForPackage 返回 null。
                 * 兜底：手动拼一个包含该包的 MAIN + LAUNCHER 查询。
                 */
                if (launch == null) {
                    val intent = Intent(Intent.ACTION_MAIN)
                        .addCategory(Intent.CATEGORY_LAUNCHER)
                        .setPackage(pkg)
                    val resolved = packageManager.queryIntentActivities(
                        intent, android.content.pm.PackageManager.MATCH_ALL
                    )
                    if (resolved.isNotEmpty()) {
                        launch = Intent(intent).setClassName(pkg, resolved[0].activityInfo.name)
                    }
                }

                if (launch == null) {
                    android.util.Log.d("MSQ_TAILSCALE", "$pkg 无启动入口")
                    return false
                }
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(launch)
                android.util.Log.i("MSQ_TAILSCALE", "已启动 $pkg")
                true
            } catch (e: Exception) {
                android.util.Log.w("MSQ_TAILSCALE", "启动 $pkg 失败: ${e.message}")
                false
            }
        }

        /**
         * 网页把本地统计推送给桌面小部件。
         *
         * 为什么需要这条通道：
         *   小部件原先只从服务端拉数据。离线时用户新加的取件码
         *   存在 WebView 的 localStorage 里，原生读不到，
         *   于是小部件数字和 App 内对不上。
         *   现在网页每次数据变化都主动推一份过来，
         *   小部件显示的数字始终与 App 内一致。
         *
         * @param pending  待取总数
         * @param cainiao  菜鸟驿站待取数
         * @param duoduo   多多驿站待取数
         * @param offline  当前是否离线
         */
        @android.webkit.JavascriptInterface
        fun syncWidgetStats(pending: Int, cainiao: Int, duoduo: Int, offline: Boolean) {
            runOnUiThread {
                try {
                    MashangquWidget.pushStats(this@MainActivity, pending, cainiao, duoduo, offline)
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_WIDGET", "pushStats failed: ${e.message}")
                }
            }
        }

        /**
         * 网页推送待取清单，供每日提醒使用。
         *
         * 为什么要推：提醒要在断网、App 没打开、电脑关机时也能弹，
         * 但包裹数据在 WebView 的 localStorage 里，原生读不到。
         * 网页每次数据变化推一份过来，原生落地后就能纯本地出通知。
         *
         * @param json [{"store":"","code":"","expiresAt":""}, ...]
         */
        @android.webkit.JavascriptInterface
        fun syncReminderItems(json: String?) {
            if (json.isNullOrBlank()) return
            val ctx = this@MainActivity
            ReminderCache.saveItems(ctx, json)

            // 数据变了就重排一次：万一之前没排成功（比如刚开机），这里能补上
            if (ReminderCache.hasAnyChannel(ctx)) {
                ReminderScheduler.scheduleNext(ctx)
            }

            /*
             * 需求：列表一更新就无感写入日历，覆盖旧日程。
             *
             * 但不能每次都写 —— 网页每 30 秒轮询一次都会推数据，
             * 无脑重写等于每天白写上千次：耗电、还可能让通知闪。
             * 这里用「数量 + 时间窗口配置」算一个签名，只有签名变了才真写。
             * 时间配置变化同样会改变签名，所以改设置也会触发重写。
             */
            if (!ReminderCache.isCalendarEnabled(ctx)) return
            val items = ReminderCache.items(ctx)
            val sig = buildCalSignature(ctx, items.size)
            if (sig == ReminderCache.calSignature(ctx)) return

            runOnUiThread {
                val ok = try {
                    CalendarReminder.syncAll(ctx, items)
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_CALENDAR", "自动同步日历失败: ${e.message}")
                    false
                }
                // 只有真正写成功才记录签名，否则下次数据变化时还能重试
                if (ok) ReminderCache.setCalSignature(ctx, sig)
            }
        }

        /** 日历内容签名：数量或时间窗口一变就该重写 */
        private fun buildCalSignature(ctx: android.content.Context, count: Int): String =
            count.toString() + "|" + ReminderCache.hour(ctx) + ":" + ReminderCache.minute(ctx) +
                "|" + ReminderCache.endHour(ctx) + ":" + ReminderCache.endMinute(ctx) +
                "|" + ReminderCache.intervalHours(ctx)

        /**
         * 设置提醒配置：两个通道开关 + 起始时间 + 截止时间 + 间隔。
         *
         * @param notifyOn      是否开启 App 本地通知
         * @param calendarOn    是否写入系统日历
         * @param startHour    起始 0-23
         * @param startMinute  起始 0-59
         * @param endHour      截止 0-23
         * @param endMinute    截止 0-59
         * @param intervalHours 间隔小时数（1-12）
         */
        @android.webkit.JavascriptInterface
        fun setReminderConfig(
            notifyOn: Boolean,
            calendarOn: Boolean,
            startHour: Int,
            startMinute: Int,
            endHour: Int,
            endMinute: Int,
            intervalHours: Int
        ) {
            val ctx = this@MainActivity
            ReminderCache.setNotifyEnabled(ctx, notifyOn)
            ReminderCache.setCalendarEnabled(ctx, calendarOn)
            ReminderCache.setSchedule(ctx, startHour, startMinute, endHour, endMinute, intervalHours)

            // 任意一个通道开着就要排闹钟（只开日历时也必须排）
            if (ReminderCache.hasAnyChannel(ctx)) {
                ReminderScheduler.scheduleNext(ctx)
            } else {
                ReminderScheduler.cancel(ctx)
            }

            // 时间窗口一变，已有的日历日程时刻全错了，必须重写
            if (calendarOn) {
                syncCalendarNow(ctx)
            } else {
                // 关掉日历时清空本 App 的日程，避免留下不再维护的垃圾事件
                runOnUiThread {
                    try {
                        CalendarReminder.syncAll(ctx, emptyList())
                    } catch (e: Exception) {
                        android.util.Log.w("MSQ_CALENDAR", "清除日历事件失败: ${e.message}")
                    }
                }
                ReminderCache.setCalSignature(ctx, "")
            }

            // App 通知开启时校验通知权限：没有权限通知弹不出来，当场提示比事后发现好
            if (notifyOn && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(
                    ctx,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    101
                )
            }

            // 日历开启时校验日历权限
            if (calendarOn &&
                (!CalendarReminder.hasWritePermission(ctx) || !CalendarReminder.hasReadPermission(ctx))
            ) {
                ActivityCompat.requestPermissions(
                    ctx,
                    arrayOf(
                        Manifest.permission.READ_CALENDAR,
                        Manifest.permission.WRITE_CALENDAR
                    ),
                    102
                )
            }
        }

        /** 按当前配置重写日历日程（内部用，写完记签名） */
        private fun syncCalendarNow(ctx: android.content.Context) {
            if (!ReminderCache.isCalendarEnabled(ctx)) return
            val items = ReminderCache.items(ctx)
            val sig = buildCalSignature(ctx, items.size)
            runOnUiThread {
                val ok = try {
                    CalendarReminder.syncAll(ctx, items)
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_CALENDAR", "同步日历失败: ${e.message}")
                    false
                }
                if (ok) ReminderCache.setCalSignature(ctx, sig)
            }
        }

        /** 读取当前提醒配置，供设置界面回显 */
        @android.webkit.JavascriptInterface
        fun getReminderConfig(): String {
            val ctx = this@MainActivity
            return org.json.JSONObject()
                .put("notifyOn", ReminderCache.isNotifyEnabled(ctx))
                .put("calendarOn", ReminderCache.isCalendarEnabled(ctx))
                .put("hour", ReminderCache.hour(ctx))
                .put("minute", ReminderCache.minute(ctx))
                .put("endHour", ReminderCache.endHour(ctx))
                .put("endMinute", ReminderCache.endMinute(ctx))
                .put("interval", ReminderCache.intervalHours(ctx))
                .put("window", ReminderScheduler.describeWindow(ctx))
                .put("next", ReminderScheduler.describeNext(ctx))
                .put("count", ReminderCache.items(ctx).size)
                .put("canCalendar", CalendarReminder.hasWritePermission(ctx) &&
                    CalendarReminder.hasReadPermission(ctx))
                .put("canExact", ReminderScheduler.hasExactPermission(ctx))
                .toString()
        }

        /**
         * 跳到系统的「闹钟和提醒」授权页。
         *
         * 精确闹钟不是普通运行时权限，没法用 requestPermissions 申请，
         * 只能引导用户去系统设置里手动开。没有它闹钟会被系统推迟几十分钟
         * 甚至更久，表现就是「有时候不提醒」—— 用户完全看不出原因。
         */
        @android.webkit.JavascriptInterface
        fun openExactAlarmSettings() {
            val ctx = this@MainActivity
            runOnUiThread {
                try {
                    ReminderScheduler.openExactAlarmSettings(ctx)
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_REMINDER", "打开设置失败: ${e.message}")
                }
            }
        }

        /** 立即发一条预览通知，让用户当场确认「提醒长这样、能弹出来」 */
        @android.webkit.JavascriptInterface
        fun sendReminderPreview() {
            val ctx = this@MainActivity
            runOnUiThread {
                try {
                    val items = ReminderCache.items(ctx)
                    val summary = ReminderReceiver.buildSummary(items, System.currentTimeMillis())
                    ReminderReceiver.push(ctx, summary)
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_REMINDER", "预览失败: ${e.message}")
                }
            }
        }

        /**
         * 写入一条「2 分钟后」的测试日程。
         *
         * 正式提醒要等窗口内的时刻才触发，用户没法当场判断功能是否生效，
         * 所以单独提供一个即时可验的入口。
         */
        @android.webkit.JavascriptInterface
        fun writeCalendarPreview() {
            val ctx = this@MainActivity
            if (!CalendarReminder.hasWritePermission(ctx) || !CalendarReminder.hasReadPermission(ctx)) {
                ActivityCompat.requestPermissions(
                    ctx,
                    arrayOf(
                        Manifest.permission.READ_CALENDAR,
                        Manifest.permission.WRITE_CALENDAR
                    ),
                    102
                )
                return
            }
            runOnUiThread {
                val ok = try {
                    CalendarReminder.writePreviewEvent(ctx)
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_CALENDAR", "写测试日程失败: ${e.message}")
                    false
                }
                toast(if (ok) "已写入 2 分钟后的测试日程，请留意通知" else "写入失败：没有可用的日历账户")
            }
        }
    }

    /**
     * 应用系统栏配色：透明，直接显示页面内容。
     *
     * 之前用不透明色（深色 #12161C / 浅色 #EEF1F5）填充，
     * 屏幕上出现上下两条实心色带，与页面的玻璃效果脱节。
     *
     * 改法分三步：
     *   1. 栏本身设为全透明（TRANSPARENT），不再画底色
     *   2. 让内容延伸到系统栏区域（edge-to-edge）
     *   3. 图标颜色跟随主题，保证在任意背景上都看得清
     *
     * 注意第 2 步需要同时处理 Android 15（API 35）的新行为：
     * 从 Android 15 起 edge-to-edge 是默认值，强制设置会失效，
     * 只能用 WindowCompat 逐版本适配。
     *
     * @param dark 页面是否为深色主题
     */
    private fun applySystemBars(dark: Boolean) {
        // 1. 系统栏透明
        @Suppress("DEPRECATION")
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = android.graphics.Color.TRANSPARENT

        // 2. 内容延伸到系统栏后面
        androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false)

        /*
         * 3. 图标颜色。
         *    LIGHT_STATUS_BAR 表示「浅色背景 + 深色图标」，
         *    深色主题下要关掉它，否则深色图标压在深色内容上看不见。
         */
        androidx.core.view.WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }

        /*
         * 导航栏在部分 MIUI 版本上仍会画一层半透明底，
         * 用 CONTRAST_ENFORCEMENT 关掉系统强制加的对比度遮罩。
         * 该 API 从 Android 10 才有，低版本忽略即可。
         */
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            @Suppress("DEPRECATION")
            window.isNavigationBarContrastEnforced = false
        }
    }

    private fun isSystemDark(): Boolean {
        val mode = resources.configuration.uiMode and
            android.content.res.Configuration.UI_MODE_NIGHT_MASK
        return mode == android.content.res.Configuration.UI_MODE_NIGHT_YES
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) {
            setIntent(intent)
            handleWidgetIntent(intent)
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        // 从「允许安装未知应用」页面回来时，自动接着下载
        if (pendingInstallAfterPermission && UpdateChecker.canInstall(this)) {
            pendingInstallAfterPermission = false
            val raw = prefs.getString("pending_update", "") ?: ""
            if (raw.isNotBlank()) {
                try {
                    startUpdateDownload(AppUpdate.fromJson(org.json.JSONObject(raw)))
                } catch (e: Exception) {
                    android.util.Log.w("MSQ_UPDATE", "待更新清单损坏: ${e.message}")
                }
            }
        }
        /*
         * 通知网页「回到前台了」。
         *
         * 网页那边的 visibilitychange 在 WebView 里并不可靠：
         * 从微信复制短信再切回来，页面可能从未被真正判定为 hidden，
         * 事件不触发，剪贴板检查也就不执行。
         * 这里给一个明确的信号，两条路都覆盖。
         */
        webView.postDelayed({
            webView.evaluateJavascript(
                "try{ if (typeof window.__MSQ_ON_RESUME__==='function') window.__MSQ_ON_RESUME__(); }catch(e){}",
                null
            )
        }, 300)
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    /** 桌面小组件带来的门店筛选意图：转成网页可识别的查询参数 */
    private fun handleWidgetIntent(intent: Intent?) {
        val kw = intent?.getStringExtra("filter_store_keyword")?.trim().orEmpty()
        if (kw.isBlank()) {
            loadApp()
            return
        }
        intent?.removeExtra("filter_store_keyword")
        loadApp(storeKeyword = kw)
    }

    // ================= UI =================

    private fun buildUi() {
        /*
         * 界面完全由 WebView 内的网页提供，不再叠加原生提示条。
         * 「配置服务地址」入口已做进网页顶栏（连接状态左侧），
         * 与整体视觉一致，且填错地址时也能随时再次进入修改。
         */
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0xFFEEF1F5.toInt())
        }

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
            )
            setBackgroundColor(0xFFEEF1F5.toInt())
        }
        configureWebView()
        root.addView(webView)

        setContentView(root)
    }

    private fun configureWebView() {
        /*
         * 版本变化时清掉 WebView 的 HTTP 与资源缓存。
         *
         * 为什么需要：
         *   页面用 file:// 加载本地资源，WebView 会缓存 style.css / app.js。
         *   装了新 APK 但版本号没变时，它继续用旧缓存，
         *   表现为「改了代码、装了新包，界面还是老样子」。
         *   这里记录上次运行的版本号，变了就清一次缓存。
         *
         * 只清缓存，不动 localStorage：
         *   用户的取件码、离线队列、识别规则都在 localStorage 里，不能丢。
         */
        try {
            val pkgInfo = packageManager.getPackageInfo(packageName, 0)
            val currentVersion = if (android.os.Build.VERSION.SDK_INT >= 28) {
                pkgInfo.longVersionCode.toString()
            } else {
                @Suppress("DEPRECATION")
                pkgInfo.versionCode.toString()
            }
            val prefsApp = Prefs.get(this)
            val lastVersion = prefsApp.getString("last_app_version", "") ?: ""
            if (lastVersion != currentVersion) {
                webView.clearCache(true)
                android.util.Log.i("MSQ_CACHE", "版本从 $lastVersion 变为 $currentVersion，已清 WebView 缓存")
                prefsApp.edit().putString("last_app_version", currentVersion).apply()
            }
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CACHE", "版本检查失败: ${e.message}")
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true            // 网页用 localStorage 存缓存与离线队列
            allowFileAccess = true
            allowContentAccess = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            // 让页面按手机宽度缩放，与浏览器表现一致
            useWideViewPort = true
            loadWithOverviewMode = true
            // 页面以 file:// 加载，需允许其请求 http:// 服务端（混合内容）
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = true   // file:// 页面可发跨域请求
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = true
            // 本地字体、图片直接引用
            blockNetworkImage = false
        }

        /*
         * 关掉 WebView 的过度滚动光晕/回弹。
         * 默认行为是滚到顶或底时整块内容被拉动并显示灰色光晕，
         * 与页面本身的玻璃质感不协调，直接禁用。
         */
        webView.overScrollMode = View.OVER_SCROLL_NEVER

        /*
         * 必须设置 WebChromeClient，否则网页里的 confirm() / alert() / prompt()
         * 不会弹出任何对话框，而是静默返回 false 或空值。
         *
         * 这直接导致「删除」按钮失效：网页问「确定删除？」，WebView 直接
         * 回答「取消」，代码就跳过了删除逻辑，表现为点了没反应。
         *
         * 用默认实现即可，它会把 confirm 转成系统原生对话框。
         */
        webView.webChromeClient = android.webkit.WebChromeClient()

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                // 只允许 file:// 与配置的服务器地址，其余交给系统浏览器
                val url = request?.url?.toString() ?: return false
                if (url.startsWith("file://")) return false
                val server = serverUrl()
                if (server.isNotEmpty() && url.startsWith(server)) return false
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                android.util.Log.i("MSQ_BRIDGE", "onPageFinished: $url")
                try {
                    injectNativeBridge()
                } catch (e: Exception) {
                    android.util.Log.e("MSQ_BRIDGE", "injectNativeBridge 异常: ${e.message}", e)
                }
                syncThemeFromPage()
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                android.util.Log.i("MSQ_BRIDGE", "onPageStarted: $url")
            }
        }

        webView.addJavascriptInterface(NativeBridge(), "MashangquNative")
    }

    /**
     * 向网页注入原生桥接：
     *   1. 把服务地址与口令写入 localStorage，网页据此拼出 API 完整 URL
     *   2. 暴露 openSettings() 与 setDarkMode()，供网页回调原生能力
     */
    private fun injectNativeBridge() {
        /*
         * 用 activeUrl 而不是直接读 base_url：
         * 它会判断当前 WiFi 是否与局域网地址同网段，
         * 在家自动用内网（快），出门自动用 Tailscale。
         */
        val base = Prefs.activeUrl(this)
        val token = prefs.getString("token", "") ?: ""
        /* 记下这次注入的地址，网络变化时用它判断是否需要重新注入 */
        prefs.edit().putString("last_injected_base", base).apply()
        // 用 JSON 序列化避免引号/反斜杠破坏脚本
        val baseJs = org.json.JSONObject.quote(base)
        val tokenJs = org.json.JSONObject.quote(token)

        val js = """
            (function(){
              try {
                localStorage.setItem('msq_server', $baseJs);
                localStorage.setItem('msq_token', $tokenJs);
              } catch (e) {}
              window.__MASHANGQU_NATIVE__ = {
                openSettings: function(){ MashangquNative.openSettings(); },
                setDarkMode: function(d){ MashangquNative.setDarkMode(!!d); },
                openTailscale: function(){ MashangquNative.openTailscale(); },
                hasVpn: function(){ return MashangquNative.hasVpn(); },
                connectTailscale: function(){ return MashangquNative.connectTailscale(); },
                launchTailscale: function(){ return MashangquNative.launchTailscale(); },
                syncWidgetStats: function(p, c, d, off){
                  MashangquNative.syncWidgetStats(p|0, c|0, d|0, !!off);
                },
                syncReminderItems: function(json){
                  MashangquNative.syncReminderItems(json);
                },
                setReminderConfig: function(notifyOn, calOn, sh, sm, eh, em, iv){
                  MashangquNative.setReminderConfig(!!notifyOn, !!calOn, sh|0, sm|0, eh|0, em|0, iv|0);
                },
                getReminderConfig: function(){
                  try { return JSON.parse(MashangquNative.getReminderConfig()); }
                  catch (e) { return null; }
                },
                openExactAlarmSettings: function(){
                  MashangquNative.openExactAlarmSettings();
                },
                checkUpdate: function(){ MashangquNative.checkUpdate(); },
                getUpdateInfo: function(){ return MashangquNative.getUpdateInfo(); },
                sendReminderPreview: function(){
                  MashangquNative.sendReminderPreview();
                },
                writeCalendarPreview: function(){
                  MashangquNative.writeCalendarPreview();
                },
                /*
                 * 读取剪贴板。前端据此判断「剪贴板识别」是否可用：
                 * 拿不到这个方法就把设置项隐藏起来。
                 * 漏了这一行会导致整个功能在界面里消失。
                 */
                readClipboard: function(){
                  try { return MashangquNative.readClipboard(); }
                  catch (e) { return ''; }
                },
                isNative: true
              };
              window.__MSQ_HAS_TAILSCALE_BRIDGE__ = true;
              try {
                if (typeof renderAll === 'function') renderAll();
              } catch (e) {}
            })();
        """.trimIndent()
        android.util.Log.i("MSQ_BRIDGE", "injectNativeBridge, len=" + js.length)
        webView.evaluateJavascript(js) { result ->
            android.util.Log.i("MSQ_BRIDGE", "inject result=$result")
        }

        // 注入安全区数值（系统栏高度）
        injectSafeArea()
    }

    /**
     * 把系统栏的实际高度写进页面的 CSS 变量。
     *
     * 为什么需要：
     *   页面里用的是 env(safe-area-inset-top/bottom)，这是 iOS Safari
     *   的特性，Android WebView 不支持，取到的值永远是 0。
     *   系统栏改成透明、内容延伸到栏后面之后，页面必须知道要空出多少，
     *   否则顶栏会被状态栏盖住、底栏会被导航条盖住。
     *
     * 做法：读系统栏的 insets，转成 CSS 变量 --safe-top / --safe-bottom，
     * 页面的 calc() 里优先用这两个变量。
     */
    private fun injectSafeArea() {
        val rootInsets = androidx.core.view.ViewCompat.getRootWindowInsets(window.decorView)
        if (rootInsets == null) {
            // 窗口还没attach，稍后再试一次
            window.decorView.post { injectSafeArea() }
            return
        }

        val bars = rootInsets.getInsets(
            androidx.core.view.WindowInsetsCompat.Type.systemBars()
        )
        val density = resources.displayMetrics.density
        val topDp = (bars.top / density)
        val bottomDp = (bars.bottom / density)

        val js = """
            (function(){
              try {
                document.documentElement.style.setProperty('--inset-top', '${topDp}px');
                document.documentElement.style.setProperty('--inset-bottom', '${bottomDp}px');
              } catch (e) {}
            })();
        """.trimIndent()
        webView.evaluateJavascript(js, null)
    }

    /**
     * 读取网页当前实际主题，同步给系统栏。
     *
     * 为什么需要这一步：
     *   injectNativeBridge 在 onPageFinished 时才执行，
     *   而网页的 applyTheme 在脚本加载时（更早）就已经跑完，
     *   那次调用因为没有桥接而丢失。所以在注入之后主动补读一次。
     *
     * 判断方式与网页一致：读 --bg 计算值的相对亮度。
     */
    private fun syncThemeFromPage() {
        // 不用字符串模板里的美元符号做正则锚点，避免 Kotlin 与 JS 的 $ 转义冲突。
        // 这里用 substr 截取前 7 个字符（形如 #12161c），再去掉 # 解析。
        val js = """
            (function(){
              try {
                var bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
                if (!bg) return 'unknown';
                var hex = bg.replace('#', '').slice(0, 6);
                if (hex.length !== 6) return 'unknown';
                var n = parseInt(hex, 16);
                if (isNaN(n)) return 'unknown';
                var r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
                var lum = (r * 299 + g * 587 + b * 114) / 1000;
                return lum < 128 ? 'dark' : 'light';
              } catch (e) { return 'unknown'; }
            })();
        """.trimIndent()

        webView.evaluateJavascript(js) { result ->
            val v = result?.trim('"')
            when (v) {
                "dark" -> applySystemBars(true)
                "light" -> applySystemBars(false)
                else -> Unit   // 读不到就保持现状
            }
        }
    }

    /** 服务端根地址；未配置时返回空串 */
    private fun serverUrl(): String {
        val base = prefs.getString("base_url", "") ?: ""
        return if (base.isBlank()) "" else base.trimEnd('/')
    }

    /**
     * 加载界面。
     *
     * 始终从 APK 内置的 assets/www 加载页面 —— 这是离线可用的前提：
     * 无论服务器是否可达、是否断网，界面都能立刻打开。
     * 数据层由网页通过 localStorage.msq_server 拼出 API 地址去请求服务端，
     * 拿不到数据时走它自己的离线缓存与待同步队列。
     */
    private fun loadApp(storeKeyword: String? = null) {
        var target = "file:///android_asset/www/index.html"
        if (storeKeyword != null) {
            // file:// 下用 hash 传参，避免被当作文件名
            target += "#store=" + android.net.Uri.encode(storeKeyword)
        }
        webView.loadUrl(target)
    }

    // ================= 设置对话框 =================

    private fun showSettingsDialog() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), 0)
        }

        root.addView(TextView(this).apply {
            text = "服务地址（家里电脑或服务器的地址）"
            textSize = 13f
            setTextColor(0xFF6B7887.toInt())
        })
        val urlE = EditText(this).apply {
            hint = "http://192.168.1.100:8000"
            setText(prefs.getString("base_url", ""))
            setPadding(0, dp(8), 0, dp(4))
        }
        root.addView(urlE)

        root.addView(TextView(this).apply {
            text = "访问口令"
            textSize = 13f
            setTextColor(0xFF6B7887.toInt())
            setPadding(0, dp(10), 0, 0)
        })
        val tokenE = EditText(this).apply {
            hint = "如 1234"
            setText(prefs.getString("token", ""))
            setPadding(0, dp(8), 0, dp(4))
        }
        root.addView(tokenE)

        val testBtn = Button(this).apply {
            text = "测试连接"
            setOnClickListener {
                val base = urlE.text.toString().trim().trimEnd('/')
                val token = tokenE.text.toString().trim()
                if (base.isBlank() || token.isBlank()) {
                    toast("请先填写地址和口令")
                    return@setOnClickListener
                }
                toast("连接中…")
                Thread {
                    try {
                        val s = ApiClient.testConnection(base, token)
                        runOnUiThread { toast("连接成功，待取 ${s.pending} 个") }
                    } catch (e: Exception) {
                        runOnUiThread { toast("连接失败：${e.message}") }
                    }
                }.start()
            }
        }
        root.addView(testBtn)

        /*
         * 深链实测按钮：直接尝试打开菜鸟取件页，结果写入 logcat。
         */
        val deepTestBtn = Button(this).apply {
            text = "测试：直接打开菜鸟取件页"
            setOnClickListener { tryOpenCainiaoPickup() }
        }
        root.addView(deepTestBtn)

        /*
         * 检查更新：启动时会静默查一次，发现新版就把版本号写在这行文字上，
         * 用户点进来就知道该更新了。
         */
        var dialogRef: AlertDialog? = null
        val updateBtn = Button(this).apply {
            text = updateButtonText()
            setOnClickListener {
                dialogRef?.dismiss()
                checkForUpdate(manual = true)
            }
        }
        root.addView(updateBtn)

        val dialog = AlertDialog.Builder(this)
            .setTitle("设置")
            .setView(root)
            .setPositiveButton("保存", null)
            .setNeutralButton("短信权限") { _, _ -> requestPermissions() }
            .setNegativeButton("取消", null)
            .create()
        dialogRef = dialog

        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val base = urlE.text.toString().trim().trimEnd('/')
                val token = tokenE.text.toString().trim()
                if (base.isBlank() || token.isBlank()) {
                    toast("请填写服务地址和口令")
                    return@setOnClickListener
                }
                prefs.edit().putString("base_url", base).putString("token", token).apply()
                dialog.dismiss()
                toast("设置已保存")
                loadApp()
            }
        }
        dialog.show()
    }

    // ================= App 内更新 =================

    /** 设置按钮上的文字：发现新版时带出版本号 */
    private fun updateButtonText(): String {
        val raw = prefs.getString("pending_update", "") ?: ""
        if (raw.isBlank()) return "检查更新"
        return try {
            "检查更新（新版本 " + AppUpdate.fromJson(org.json.JSONObject(raw)).versionName + "）"
        } catch (e: Exception) {
            "检查更新"
        }
    }

    /**
     * 查最新版本。
     *
     * manual=false 是启动时的静默检查：只把结果存起来给设置页显示，
     * 不弹任何窗，避免每次打开 App 都被打断。
     */
    private fun checkForUpdate(manual: Boolean) {
        val base = Prefs.activeUrl(this)
        if (base.isBlank()) {
            if (manual) toast("请先配置服务地址")
            return
        }
        if (manual) toast("正在检查更新…")

        Thread {
            try {
                val update = UpdateChecker.check(this, base)
                runOnUiThread {
                    if (update == null) {
                        prefs.edit().remove("pending_update").apply()
                        if (manual) {
                            AlertDialog.Builder(this)
                                .setTitle("检查更新")
                                .setMessage("已是最新版本 " + UpdateChecker.currentVersionName(this))
                                .setPositiveButton("知道了", null)
                                .show()
                        }
                    } else {
                        prefs.edit().putString("pending_update", update.toJson().toString()).apply()
                        if (manual) showUpdateDialog(update)
                    }
                }
            } catch (e: Exception) {
                android.util.Log.w("MSQ_UPDATE", "检查更新失败: ${e.message}")
                if (manual) runOnUiThread { toast("检查失败：${e.message}") }
            }
        }.start()
    }

    private fun showUpdateDialog(update: AppUpdate) {
        val msg = buildString {
            append("当前版本 ").append(UpdateChecker.currentVersionName(this@MainActivity)).append("\n")
            append("最新版本 ").append(update.versionName)
            if (update.size > 0) append("（").append(formatSize(update.size)).append("）")
            if (update.note.isNotBlank()) append("\n\n").append(update.note)
            append("\n\n安装会覆盖当前版本；数据存在服务器上，不会丢失。")
        }
        AlertDialog.Builder(this)
            .setTitle("发现新版本")
            .setMessage(msg)
            .setPositiveButton("立即更新") { _, _ -> startUpdateDownload(update) }
            .setNegativeButton("以后再说", null)
            .show()
    }

    private fun startUpdateDownload(update: AppUpdate) {
        /*
         * Android 8+ 首次安装前必须由用户允许「安装未知应用」。
         * 这里先引导去开，返回时（onResume）再自动继续，不用用户重新点一遍。
         */
        if (!UpdateChecker.canInstall(this)) {
            pendingInstallAfterPermission = true
            AlertDialog.Builder(this)
                .setTitle("需要允许安装应用")
                .setMessage("安卓要求手动允许一次：在接下来打开的页面里开启「允许安装未知应用」，返回后会继续下载。")
                .setPositiveButton("去开启") { _, _ -> UpdateChecker.openInstallPermission(this) }
                .setNegativeButton("取消") { _, _ -> pendingInstallAfterPermission = false }
                .show()
            return
        }
        if (downloading) return
        downloading = true

        val progress = AlertDialog.Builder(this)
            .setTitle("正在下载更新")
            .setMessage("0%")
            .setCancelable(false)
            .create()
        progress.show()

        Thread {
            try {
                val apk = UpdateChecker.download(this, update) { percent ->
                    runOnUiThread { progress.setMessage("$percent%") }
                }
                runOnUiThread {
                    downloading = false
                    progress.dismiss()
                    prefs.edit().remove("pending_update").apply()
                    UpdateChecker.install(this, apk)
                }
            } catch (e: Exception) {
                android.util.Log.w("MSQ_UPDATE", "下载更新失败: ${e.message}")
                runOnUiThread {
                    downloading = false
                    progress.dismiss()
                    toast("更新失败：${e.message}")
                }
            }
        }.start()
    }

    private fun formatSize(bytes: Long): String =
        if (bytes >= 1024 * 1024) {
            String.format(java.util.Locale.US, "%.1f MB", bytes / 1024.0 / 1024.0)
        } else {
            String.format(java.util.Locale.US, "%.0f KB", bytes / 1024.0)
        }

    // ================= 权限 =================

    private fun requestPermissions() {
        val need = mutableListOf<String>()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) need.add(Manifest.permission.POST_NOTIFICATIONS)
        }

        if (prefs.getBoolean("sms_auto", true)) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECEIVE_SMS)
                != PackageManager.PERMISSION_GRANTED
            ) need.add(Manifest.permission.RECEIVE_SMS)
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_SMS)
                != PackageManager.PERMISSION_GRANTED
            ) need.add(Manifest.permission.READ_SMS)
        }

        if (need.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, need.toTypedArray(), 100)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 100) {
            val smsGranted = permissions.indices.any { i ->
                permissions[i] == Manifest.permission.RECEIVE_SMS &&
                    grantResults.getOrNull(i) == PackageManager.PERMISSION_GRANTED
            }
            prefs.edit().putBoolean("sms_auto", smsGranted).apply()
            if (smsGranted) toast("短信自动入库已开启")
        }
    }

    // ================= 工具 =================

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    /**
     * 返回键处理。
     *
     * 页面是单页应用（SPA），没有 URL 历史，webView.canGoBack() 永远 false，
     * 所以原先直接走 super.onBackPressed() → 退出到系统桌面。
     *
     * 现在的行为：
     *   有弹窗打开 → 逐层关闭弹窗（支持多级）
     *   没有弹窗   → 退出到桌面
     *
     * 底栏三个页面（取件 / 全部 / 我的）是同级关系，
     * 返回键不再把它们互相跳转 —— 那不符合用户对同级的预期。
     */
    override fun onBackPressed() {
        webView.evaluateJavascript(
            """
            (function(){
              try {
                /*
                 * 收集所有可见的弹窗，按 DOM 顺序倒序关闭最上面那层。
                 * 这样嵌套弹窗（如设置里再开确认框）能一层层退回。
                 */
                var sheets = document.querySelectorAll('.sheet-panel:not([hidden])');
                if (sheets.length) {
                  var top = sheets[sheets.length - 1];
                  top.hidden = true;
                  // 所有弹窗都关了才隐藏遮罩
                  var remain = document.querySelectorAll('.sheet-panel:not([hidden])');
                  if (remain.length === 0) {
                    var bd = document.getElementById('backdrop');
                    if (bd) bd.hidden = true;
                  }
                  return 'sheet';
                }
                return 'exit';
              } catch (e) { return 'exit'; }
            })();
            """.trimIndent()
        ) { result ->
            val r = result?.trim('"') ?: "exit"
            if (r == "exit") {
                finish()
            }
        }
    }
}
