package com.mashangqu.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import kotlin.concurrent.thread

/**
 * 2×2 桌面小组件：显示待取快递数 + 菜鸟/拼多多快捷入口。
 *
 * 设计说明：
 * - 玻璃拟态用 XML 里的半透明白色圆角背景实现（RemoteViews 不支持实时模糊，
 *   这是 Android 桌面小组件的硬限制，只能用「半透明 + 描边 + 阴影」模拟）；
 * - 主区域 / 数字点击 → 打开本 App；
 * - 底部「菜鸟」「多多」两个按钮 → 直接启动对应第三方 App 的启动入口
 *   （不是跳到本 App 的筛选页——用户要的是取件时直接进驿站 App）。
 *   未安装对应 App 时回退为打开本 App，避免点击无响应。
 */
class MashangquWidget : AppWidgetProvider() {

    override fun onUpdate(context: Context, mgr: AppWidgetManager, ids: IntArray) {
        for (id in ids) {
            // 打印系统实际分配给的尺寸，用于确定正方形边长该写多少 dp
            val opt = mgr.getAppWidgetOptions(id)
            val minW = opt.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
            val minH = opt.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)
            val maxW = opt.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH)
            val maxH = opt.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT)
            val density = context.resources.displayMetrics.density
            android.util.Log.i(
                "MSQ_WIDGET",
                "id=$id  min=${minW}x${minH}dp  max=${maxW}x${maxH}dp  density=$density  " +
                    "px=${(minW * density).toInt()}x${(minH * density).toInt()}"
            )
            mgr.updateAppWidget(id, buildViews(context))
        }
        // 顺带刷新一次数据
        refreshAsync(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH) refreshAsync(context)
    }

    companion object {
        const val ACTION_REFRESH = "com.mashangqu.app.WIDGET_REFRESH"

        const val PKG_CAINIAO = "com.cainiao.wireless"
        const val PKG_PINDUODUO = "com.xunmeng.pinduoduo"

        /*
         * 跳转策略（均经 adb 实机验证）。
         *
         * 拼多多取快递页：
         *   URL   https://m.pinduoduo.net/mdkd/package
         *   Component  com.xunmeng.pinduoduo/.ui.activity.MainFrameActivity
         *
         *   关键：必须同时指定 data 与 component。
         *   - 只给 data（裸 URL）→ 被浏览器抢走
         *   - 只给 setPackage → unable to resolve（App 未注册该 https 链接）
         *   - data + component → 成功进入「取快递」页，直接显示取件码
         *
         * 菜鸟：取件页 PickUpActivity 未导出，外部无法启动（已双重验证）。
         *   打开 App 首页即可，首页直接显示取件码。
         */
        const val URL_PDD_PACKAGE = "https://m.pinduoduo.net/mdkd/package"
        const val CLS_PDD_MAIN = "com.xunmeng.pinduoduo.ui.activity.MainFrameActivity"
        const val URI_CAINIAO_PICKUP = "guoguo://go/pickup_page_native"
        const val URI_PDD_OPEN = "pddopen://"

        /**
         * 供 MainActivity 在数据变化后主动刷新所有小组件实例。
         *
         * 必须同时刷新液态玻璃版（[MashangquWidgetLg]）：
         * 两个小部件共用同一份 [WidgetCache]，用户可能只放了 LG 版在桌面。
         * 只刷旧版会导致 LG 版数字滞后。
         *
         * 这里是所有刷新路径的汇合点（pushStats / refreshAsync / onUpdate 最终都走到这），
         * 因此只需在此处补一行，不必在每条路径上分别加。
         *
         * 不会造成递归：LG 版的 updateAll 只做 updateAppWidget，不回调 refreshAsync。
         */
        fun updateAll(context: Context) {
            val mgr = AppWidgetManager.getInstance(context)
            val ids = mgr.getAppWidgetIds(ComponentName(context, MashangquWidget::class.java))
            for (id in ids) mgr.updateAppWidget(id, buildViews(context))

            MashangquWidgetLg.updateAll(context)
        }

        /**
         * 由网页推送的本地统计，直接写入缓存并刷新界面。
         *
         * 与 refreshAsync 的区别：
         *   refreshAsync  从服务端拉数据，离线时拿不到用户新加的内容
         *   pushStats     由网页传入 App 内的真实数字，离线也能对齐
         *
         * 两者并存：网页在前台时以 pushStats 为准，
         * 小部件自己定时刷新时走 refreshAsync。
         */
        fun pushStats(
            context: Context,
            pending: Int,
            cainiao: Int,
            duoduo: Int,
            offline: Boolean
        ) {
            WidgetCache.savePushed(context, pending, cainiao, duoduo, offline)
            updateAll(context)
        }

        /**
         * 在后台线程拉取数据 → 写缓存 → 回到主线程刷新界面。
         * 小组件刷新有系统时间限制（约 30 分钟一次），不能频繁请求。
         *
         * 与 pushStats 的关系：
         *   App 在前台时网页会持续推送真实统计，那是最准的。
         *   这里只在「推送数据已过期」时才去服务端拉，
         *   避免用服务端的旧数据覆盖掉用户刚在离线状态下加的内容。
         */
        fun refreshAsync(context: Context) {
            val app = context.applicationContext

            // 刚推送过的数据直接用，不去覆盖
            val age = System.currentTimeMillis() - WidgetCache.updatedAt(app)
            if (WidgetCache.pending(app) >= 0 && age < 60_000) {
                updateAll(app)
                return
            }

            val prefs = Prefs.get(app)
            val base = prefs.getString("base_url", "") ?: ""
            val token = prefs.getString("token", "") ?: ""
            if (base.isBlank() || token.isBlank()) {
                updateAll(app)
                return
            }
            thread {
                try {
                    val r = ApiClient.fetchList(base, token, "pending")
                    // 拉取期间如果网页又推了新数据，就别覆盖
                    val ageNow = System.currentTimeMillis() - WidgetCache.updatedAt(app)
                    if (ageNow >= 60_000) {
                        WidgetCache.save(app, r.stats, r.stores)
                    }
                } catch (e: Exception) {
                    WidgetCache.saveError(app, e.message ?: "网络错误")
                }
                updateAll(app)
            }
        }

        /** 组装小组件界面 */
        private fun buildViews(context: Context): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_mashangqu)

            val pending = WidgetCache.pending(context)
            val err = WidgetCache.lastError(context)

            // 主数字
            views.setTextViewText(
                R.id.widgetCount,
                when {
                    pending < 0 -> "—"
                    else -> pending.toString()
                }
            )
            views.setTextViewText(
                R.id.widgetHint,
                when {
                    pending < 0 -> "点此设置服务"
                    err.isNotBlank() -> "离线 · 点击重试"
                    pending == 0 -> "暂无待取"
                    else -> "个待取快递"
                }
            )

            /*
             * 两个驿站按钮只作跳转入口，不再显示各自的待取数。
             * 总数已经在上方的大数字里，下面再报两个分会造成信息重复。
             */
            views.setTextViewText(R.id.widgetCainiao, "菜鸟")
            views.setTextViewText(R.id.widgetDuoduo, "多多")

            // 点击主区域 → 打开 App
            val openApp = PendingIntent.getActivity(
                context, 0,
                Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widgetRoot, openApp)
            views.setOnClickPendingIntent(R.id.widgetCount, openApp)

            views.setOnClickPendingIntent(R.id.widgetCainiao, cainiaoIntent(context, 101))
            views.setOnClickPendingIntent(R.id.widgetDuoduo, pddPackageIntent(context, 102))

            // 长按/右上角刷新（部分启动器支持，作为补充）
            views.setOnClickPendingIntent(
                R.id.widgetRefresh,
                PendingIntent.getBroadcast(
                    context, 103,
                    Intent(context, MashangquWidget::class.java).setAction(ACTION_REFRESH),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            )

            return views
        }

        /**
         * 拼多多：打开「取快递」页（显示取件码）。
         *
         * 必须显式指定 component，只给 URL 或只给 package 都不行：
         *   - 裸 URL           → 被浏览器（夸克）抢走
         *   - setPackage       → unable to resolve，App 未注册该 https 链接
         *   - data + component → 成功，实测直接落在取快递页
         *
         * 用 ComponentName 构造而非 Class.forName，避免目标 App 未安装时崩溃。
         */
        private fun pddPackageIntent(context: Context, requestCode: Int): PendingIntent {
            val component = ComponentName(PKG_PINDUODUO, CLS_PDD_MAIN)

            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(URL_PDD_PACKAGE))
                .setComponent(component)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)

            // 目标 App 未安装时组件不存在，回退到本 App，避免点击无响应
            if (context.packageManager.resolveActivity(intent, 0) == null) {
                return PendingIntent.getActivity(
                    context, requestCode,
                    Intent(context, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            }

            return PendingIntent.getActivity(
                context, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        /**
         * 菜鸟：打开 App 首页。
         *
         * 取件页 PickUpActivity 未导出，外部应用无法启动
         * （adb uid 2000 与 run-as 均被 SecurityException 拒绝）。
         * 实测菜鸟首页会直接显示取件码，因此打开首页即可满足取件需求。
         */
        private fun cainiaoIntent(context: Context, requestCode: Int): PendingIntent {
            val intent = context.packageManager.getLaunchIntentForPackage(PKG_CAINIAO)
                ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                ?: Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)

            return PendingIntent.getActivity(
                context, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
    }
}
