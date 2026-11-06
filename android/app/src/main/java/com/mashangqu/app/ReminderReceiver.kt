package com.mashangqu.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.ChronoUnit

/**
 * 每日取件提醒。
 *
 * 触发来源有三：
 *   1. ReminderScheduler 排的每日闹钟（ACTION_ALARM）
 *   2. 手机重启（闹钟在重启后全部丢失，必须重排）
 *   3. 系统时间/时区被手动修改（否则会在错误的时刻触发）
 *
 * 数据来源完全本地：读 ReminderCache（网页推过来的待取清单），
 * 因此电脑关机、断网、App 没打开都能正常提醒。
 */
class ReminderReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return

        when (action) {
            ReminderScheduler.ACTION_ALARM -> {
                // 先重排下一次，再发通知。
                // 顺序很重要：万一发通知抛异常，明天的提醒也不会丢。
                ReminderScheduler.scheduleNext(context)
                if (!ReminderCache.hasAnyChannel(context)) return

                val items = ReminderCache.items(context)

                /*
                 * 闹钟触发的这一刻，**不要**重建日历事件。
                 *
                 * syncAll 的策略是「先删今天及以后的全部事件，再整批重建」，
                 * 而重建时只写「还没到的时刻」（collectTimes 里的 it > now）。
                 * 于是刚触发的那条事件被删掉后不会再建回来 ——
                 * 表现就是「日历里原本有个待提醒，到点后消失了」。
                 *
                 * 日历提醒本来就该由系统日历 App 负责：
                 *   事件早在 syncCalendarNow（设置变更时）就写好了，
                 *   到点由日历 App 自己弹提醒，与本 Receiver 无关。
                 * 所以这里只发本地通知，不碰日历。
                 */
                if (items.isEmpty()) {
                    /*
                     * 全部取完了：日历里残留的事件要清掉，
                     * 否则会继续提醒「去取快递」而其实没得取了。
                     * 这个删除是必要的，且此时没有"刚触发的事件"要保护。
                     */
                    if (ReminderCache.isCalendarEnabled(context)) {
                        CalendarReminder.syncAll(context, emptyList())
                    }
                    return
                }

                if (ReminderCache.isNotifyEnabled(context)) {
                    push(context, buildSummary(items, System.currentTimeMillis()))
                }
                /*
                 * 注意：这里不调用 CalendarReminder.syncAll。
                 * items 非空时日历事件已经存在（设置时写入），
                 * 重建只会破坏正在触发的提醒。
                 */
            }
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_TIME_CHANGED,
            Intent.ACTION_TIMEZONE_CHANGED -> {
                // 重启或改时间后旧闹钟要么没了、要么时刻不对，统一重排
                ReminderScheduler.scheduleNext(context)
                // 日历事件也要跟着新时间重写，否则仍会在旧时刻提醒
                if (ReminderCache.isCalendarEnabled(context)) {
                    CalendarReminder.syncAll(context, ReminderCache.items(context))
                }
            }
        }
    }

    /** 通知文案：标题 + 一行摘要 + 展开后的完整清单 */
    data class Summary(val title: String, val body: String, val expanded: String)

    companion object {
        private const val CHANNEL_ID = "mashangqu_daily_reminder"
        private const val NOTIFICATION_ID = 2003

        /** 通知里最多列几条取件码，太多反而看不清 */
        private const val MAX_LISTED = 5

        /**
         * 发一条通知。
         *
         * 由闹钟（每日汇总）和设置页的「发送预览」共用，
         * 因此做成静态方法，不需要持有 Receiver 实例。
         */
        fun push(context: Context, summary: Summary) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                /*
                 * IMPORTANCE_HIGH 才能弹「横幅/悬浮」通知（heads-up），
                 * 默认优先级会安静地躺在通知栏里，起不到提醒作用。
                 * 渠道一旦创建，重要性就由用户接管，改代码不影响已安装用户，
                 * 所以用独立的渠道 id，避免与短信入库的低优先级渠道混在一起。
                 */
                nm.createNotificationChannel(
                    NotificationChannel(
                        CHANNEL_ID,
                        "取件提醒",
                        NotificationManager.IMPORTANCE_HIGH
                    ).apply {
                        description = "每天定时提醒还有哪些快递没取"
                        enableVibration(true)
                    }
                )
            }

            // 点击通知 → 打开 App
            val open = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pi = PendingIntent.getActivity(
                context,
                0,
                open,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(context).setPriority(Notification.PRIORITY_HIGH)
            }

            val notification = builder
                .setSmallIcon(R.drawable.ic_stat_code)
                .setContentTitle(summary.title)
                .setContentText(summary.body)
                /*
                 * BigTextStyle：通知栏展开后能看全所有取件码。
                 * 不设的话长文本会被截成一行省略号，用户还得点进 App 才知道取件码。
                 */
                .setStyle(Notification.BigTextStyle().bigText(summary.expanded))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .build()

            try {
                /*
                 * 先撤掉旧通知，再发新的。
                 *
                 * 为什么必须这样：
                 *   同一个 ID 调 notify() 时，若旧通知还在通知栏里，
                 *   系统只会「静默更新」它，不会再弹一次横幅。
                 *   用户没点掉上一条提醒，下一次就表现为「没提醒」——
                 *   这正是「有时候不提醒」的直接原因。
                 *   先 cancel 再 notify，等于每次都当作新通知，必然重新弹出。
                 *   用固定 ID 而不是递增 ID，是为了不在通知栏堆一长串。
                 */
                nm.cancel(NOTIFICATION_ID)
                nm.notify(NOTIFICATION_ID, notification)
            } catch (e: Exception) {
                // 通知权限被用户关闭时静默，不能因此崩溃
                android.util.Log.w("MSQ_REMINDER", "发通知失败: ${e.message}")
            }
        }

        /**
         * 组装每日汇总文案（纯函数，便于推理与验证）。
         *
         * @param items 待取清单
         * @param now   当前时间毫秒戳
         */
        fun buildSummary(items: List<ReminderItem>, now: Long): Summary {
            if (items.isEmpty()) {
                return Summary("📦 码上取", "暂无待取快递", "暂无待取快递")
            }

            val today = Instant.ofEpochMilli(now).atZone(ZoneId.systemDefault()).toLocalDate()
            val sorted = items.sortedBy { it.expiresAt }
            val expiringToday = sorted.count { daysLeft(it.expiresAt, today) == 0L }
            val expired = sorted.count { daysLeft(it.expiresAt, today) < 0L }

            val title = "📦 还有 ${items.size} 个快递待取"

            // 摘要行优先说最要紧的事：过期 > 今日到期 > 普通
            val body = when {
                expired > 0 && expiringToday > 0 ->
                    "$expired 个已过期，$expiringToday 个今天到期"
                expired > 0 -> "$expired 个取件码已过期，尽快处理"
                expiringToday > 0 -> "$expiringToday 个今天到期，别忘了取"
                else -> sorted.take(2).joinToString("，") { label(it, today) }
            }

            val lines = sorted.take(MAX_LISTED).map { "· " + label(it, today) }
            val more = if (items.size > MAX_LISTED) "\n…另有 ${items.size - MAX_LISTED} 个" else ""

            return Summary(title, body, lines.joinToString("\n") + more)
        }

        /** 单个条目的展示文本：门店 + 取件码 + 到期提示 */
        private fun label(item: ReminderItem, today: LocalDate): String {
            val store = item.store.ifBlank { "未指定门店" }
            val d = daysLeft(item.expiresAt, today)
            val tail = when {
                d < 0 -> "（已过期）"
                d == 0L -> "（今天到期）"
                d == 1L -> "（明天到期）"
                else -> ""
            }
            return "$store ${item.code}$tail"
        }

        /**
         * 距到期还有几天。无法解析时返回 Long.MAX_VALUE，
         * 这样脏数据会被排到最后，也不会被误判成「已过期」。
         */
        private fun daysLeft(expiresAt: String, today: LocalDate): Long {
            if (expiresAt.isBlank()) return Long.MAX_VALUE
            return try {
                val d = Instant.parse(expiresAt).atZone(ZoneId.systemDefault()).toLocalDate()
                ChronoUnit.DAYS.between(today, d)
            } catch (e: Exception) {
                Long.MAX_VALUE
            }
        }
    }
}
