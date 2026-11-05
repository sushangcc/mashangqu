package com.mashangqu.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews

/**
 * 2×2 桌面小组件 · 液态玻璃版（LG）。
 *
 * 定位：
 *   与 MashangquWidget 并列的第二个小组件，尺寸、位置、交互完全一致，
 *   只把视觉材质换成网页端那套液态玻璃。旧版保持不动，两者可同时加桌面。
 *
 * 代码与旧版的关系：
 *   数据来源（[WidgetCache]）、跳转逻辑（菜鸟/拼多多深链）、刷新节流策略
 *   全部复用旧版的同一套实现，**不复制粘贴逻辑**，只改 RemoteViews 用的布局
 *   与控件 id。这样以后改数据层只改一处。
 *
 * 为什么不合并成一个类加个参数：
 *   AppWidgetProvider 由系统按 <receiver> 声明实例化，
 *   两个小组件必须是两个独立的 receiver 与类，无法共用同一个 provider。
 *
 * 关于「模糊」——见 widget_bg_glass_lg.xml 顶部注释：
 *   RemoteViews 拿不到壁纸像素，backdrop-filter 这类能力在桌面小部件上不存在。
 *   本类不尝试任何取巧手段（例如截屏后模糊），那会带来权限与性能问题。
 */
class MashangquWidgetLg : AppWidgetProvider() {

    override fun onUpdate(context: Context, mgr: AppWidgetManager, ids: IntArray) {
        for (id in ids) {
            mgr.updateAppWidget(id, buildViews(context))
        }
        // 顺带刷新一次数据（与旧版一致：走缓存/网络拉取的节流逻辑）
        MashangquWidget.refreshAsync(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH) MashangquWidget.refreshAsync(context)
    }

    companion object {
        /**
         * 刷新广播 action。
         *
         * 刻意与旧版 [MashangquWidget.ACTION_REFRESH] 区分开：
         * 两个 receiver 若共用同一 action，点击任一刷新按钮会同时刷新两个小组件。
         * 虽然结果一样（数据相同），但会产生多余的 RemoteViews 重建。
         */
        const val ACTION_REFRESH = "com.mashangqu.app.WIDGET_LG_REFRESH"

        /** 供 MainActivity 在数据变化后主动刷新本小组件的所有实例 */
        fun updateAll(context: Context) {
            val mgr = AppWidgetManager.getInstance(context)
            val ids = mgr.getAppWidgetIds(ComponentName(context, MashangquWidgetLg::class.java))
            for (id in ids) mgr.updateAppWidget(id, buildViews(context))
        }

        /** 组装小组件界面（LC 版布局 + 同一份缓存数据） */
        private fun buildViews(context: Context): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_mashangqu_lg)

            val pending = WidgetCache.pending(context)
            val err = WidgetCache.lastError(context)

            // 主数字（文案与旧版保持一致，避免同一份数据在桌面上有两种说法）
            views.setTextViewText(
                R.id.lgWidgetCount,
                when {
                    pending < 0 -> "—"
                    else -> pending.toString()
                }
            )
            views.setTextViewText(
                R.id.lgWidgetHint,
                when {
                    pending < 0 -> "点此设置服务"
                    err.isNotBlank() -> "离线 · 点击重试"
                    pending == 0 -> "暂无待取"
                    else -> "个待取快递"
                }
            )

            views.setTextViewText(R.id.lgWidgetCainiao, "菜鸟")
            views.setTextViewText(R.id.lgWidgetDuoduo, "多多")

            // 点击主区域 → 打开 App
            val openApp = PendingIntent.getActivity(
                context, 201,
                Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.lgWidgetRoot, openApp)
            views.setOnClickPendingIntent(R.id.lgWidgetCount, openApp)

            views.setOnClickPendingIntent(R.id.lgWidgetCainiao, cainiaoIntent(context, 301))
            views.setOnClickPendingIntent(R.id.lgWidgetDuoduo, pddPackageIntent(context, 302))

            views.setOnClickPendingIntent(
                R.id.lgWidgetRefresh,
                PendingIntent.getBroadcast(
                    context, 303,
                    Intent(context, MashangquWidgetLg::class.java).setAction(ACTION_REFRESH),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            )

            return views
        }

        /**
         * 拼多多：打开「取快递」页。
         *
         * 逻辑与 [MashangquWidget] 中的同名方法一致（data + component 缺一不可），
         * 这里重新实现而非调用旧类，是因为旧方法为 private。
         * 常量的唯一来源仍是 [MashangquWidget] 的 companion，避免两处写死不同 URL。
         */
        private fun pddPackageIntent(context: Context, requestCode: Int): PendingIntent {
            val component = ComponentName(MashangquWidget.PKG_PINDUODUO, MashangquWidget.CLS_PDD_MAIN)

            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(MashangquWidget.URL_PDD_PACKAGE))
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

        /** 菜鸟：打开 App 首页（取件页未导出，首页已显示取件码） */
        private fun cainiaoIntent(context: Context, requestCode: Int): PendingIntent {
            val intent = context.packageManager.getLaunchIntentForPackage(MashangquWidget.PKG_CAINIAO)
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
