package com.mashangqu.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import java.util.Calendar

/**
 * 取件提醒的闹钟调度（支持「起始时间 + 截止时间 + 间隔」的窗口模式）。
 *
 * 为什么用 AlarmManager 而不是 WorkManager：
 *   本工程坚持「零第三方依赖」，WorkManager 会引入新的依赖树；
 *   而且它的最小周期是 15 分钟、实际执行由系统批量调度，
 *   不适合「每天 8 点起每 4 小时一次」这种明确的时间点需求。
 *
 * 为什么每次只排「下一次」而不是 setRepeating：
 *   setRepeating 在 API 19+ 一律不精确（系统会打散），
 *   且无法表达「到截止时间就停」。改成「每次响了再算下一次」后，
 *   逻辑简单、可随时改配置，也不会在截止时间后继续响。
 */
object ReminderScheduler {

    const val ACTION_ALARM = "com.mashangqu.app.REMINDER_ALARM"

    /** 闹钟用的固定 requestCode，保证重排时覆盖旧的而不是堆叠 */
    private const val REQUEST_CODE = 4101

    private fun alarmIntent(context: Context): PendingIntent {
        val i = Intent(context, ReminderReceiver::class.java).apply {
            action = ACTION_ALARM
        }
        /*
         * FLAG_UPDATE_CURRENT：改时间后旧 PendingIntent 被替换，
         * 不会出现「设了 9 点，8 点的旧闹钟还在」的双重提醒。
         * FLAG_IMMUTABLE：Android 12+ 强制要求声明可变性。
         */
        return PendingIntent.getBroadcast(
            context,
            REQUEST_CODE,
            i,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /**
     * 计算今天在窗口内的所有触发时刻（毫秒戳），升序。
     *
     * 纯计算，与系统状态无关，便于推理和验证。
     * 窗口：[start, end]，步长 interval 小时。
     *
     * 关键规则：最后一段不足一个间隔时，仍要在截止时刻补一次提醒。
     *   例：08:00 开始、每 4 小时、19:00 截止
     *        → 08:00, 12:00, 16:00, 19:00
     *   16:00 之后只剩 3 小时达不到 4 小时的步长，
     *   但用户设了 19:00 截止，就说明 19:00 是期望的最后一个提醒点。
     *   不补的话，最后这一段等于被悄悄吞掉了。
     */
    fun triggerTimesToday(
        now: Long,
        startHour: Int,
        startMinute: Int,
        endHour: Int,
        endMinute: Int,
        intervalHours: Int
    ): List<Long> {
        val interval = intervalHours.coerceIn(
            ReminderCache.MIN_INTERVAL_HOURS,
            ReminderCache.MAX_INTERVAL_HOURS
        )
        val base = Calendar.getInstance().apply {
            timeInMillis = now
            set(Calendar.HOUR_OF_DAY, startHour.coerceIn(0, 23))
            set(Calendar.MINUTE, startMinute.coerceIn(0, 59))
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val start = base.timeInMillis

        val endCal = Calendar.getInstance().apply {
            timeInMillis = now
            set(Calendar.HOUR_OF_DAY, endHour.coerceIn(0, 23))
            set(Calendar.MINUTE, endMinute.coerceIn(0, 59))
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }
        var end = endCal.timeInMillis
        // 截止时间早于开始时间视为跨夜到次日（如 22:00–06:00）
        if (end < start) end += 24 * 60 * 60 * 1000L

        val out = mutableListOf<Long>()
        var t = start
        // 上限保护：若配置异常导致窗口极长，也不至于算出上万条
        var guard = 0
        while (t <= end && guard < 100) {
            out.add(t)
            t += interval * 60 * 60 * 1000L
            guard++
        }

        /*
         * 补上截止时刻。
         *
         * out 一定至少有一个元素（start 本身），所以 last() 是安全的。
         * 用严格大于判断：截止时刻若正好落在步长上（如 8-12-16-20），
         * 它已经在 out 里，不能重复添加。
         */
        val last = out.lastOrNull()
        if (last != null && end > last) {
            out.add(end)
        }
        return out
    }

    /**
     * 下一次触发时刻。
     *
     * 先看今天窗口内还有没有未来的时刻；没有就顺延到明天的窗口起点。
     * 这样「今天最后一次已过」时会正确等到明天，而不是立刻再响。
     */
    fun nextTriggerAt(context: Context, now: Long = System.currentTimeMillis()): Long {
        val times = triggerTimesToday(
            now,
            ReminderCache.hour(context),
            ReminderCache.minute(context),
            ReminderCache.endHour(context),
            ReminderCache.endMinute(context),
            ReminderCache.intervalHours(context)
        )
        times.firstOrNull { it > now }?.let { return it }

        // 今天的都过了：明天的第一个时刻
        val tomorrow = now + 24 * 60 * 60 * 1000L
        val nextDay = triggerTimesToday(
            tomorrow,
            ReminderCache.hour(context),
            ReminderCache.minute(context),
            ReminderCache.endHour(context),
            ReminderCache.endMinute(context),
            ReminderCache.intervalHours(context)
        )
        return nextDay.firstOrNull() ?: (now + 24 * 60 * 60 * 1000L)
    }

    /**
     * 排下一次提醒。未启用时直接取消。
     *
     * 精确闹钟说明：
     *   Android 12（API 31）起，setExact* 需要 SCHEDULE_EXACT_ALARM 权限，
     *   targetSdk 34 下该权限默认不授予、要用户去系统设置里手动开。
     *   为不让用户为此多走一步，这里做降级：
     *     能精确 → setExactAndAllowWhileIdle（准点）
     *     不能   → setAndAllowWhileIdle（系统可能延迟几分钟）
     *   取件提醒对「准点」要求不高，延迟几分钟可接受，
     *   但绝不能因为缺权限就完全不提醒。
     */
    fun scheduleNext(context: Context) {
        /*
         * 只要任意一个通道开着就要排闹钟。
         * 不能只看 App 通知开关：只开日历、关掉通知时，
         * 闹钟不排就不会触发，日历也就不会响。
         */
        if (!ReminderCache.hasAnyChannel(context)) {
            cancel(context)
            return
        }
        val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val at = nextTriggerAt(context)
        val pi = alarmIntent(context)

        try {
            if (canScheduleExact(am)) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            }
        } catch (e: SecurityException) {
            // 极少数机型在权限被撤销的瞬间抛异常，降级再试一次
            try {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
            } catch (e2: Exception) {
                android.util.Log.w("MSQ_REMINDER", "排闹钟失败: ${e2.message}")
            }
        } catch (e: Exception) {
            android.util.Log.w("MSQ_REMINDER", "排闹钟失败: ${e.message}")
        }
    }

    /** API 31 以下始终可精确；31+ 要看用户是否授予了精确闹钟权限 */
    private fun canScheduleExact(am: AlarmManager): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            am.canScheduleExactAlarms()
        } else {
            true
        }
    }

    fun cancel(context: Context) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        try {
            am.cancel(alarmIntent(context))
        } catch (e: Exception) {
            android.util.Log.w("MSQ_REMINDER", "取消闹钟失败: ${e.message}")
        }
    }

    /**
     * 是否拥有精确闹钟权限（Android 12+ 需要用户在系统设置里手动开启）。
     *
     * 为什么要有这个判断并暴露给界面：
     *   没有精确权限时闹钟会退化成「不精确」，系统可能把提醒推迟几十分钟，
     *   甚至因为省电策略而大幅延后 —— 用户看到的就是「有时候不提醒」。
     *   之前这里只在内部静默降级，界面上完全看不出问题，
     *   用户根本不知道去开这个开关。必须显式暴露并给出跳转入口。
     */
    fun hasExactPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
        return am.canScheduleExactAlarms()
    }

    /**
     * 跳转到系统的「闹钟和提醒」授权页。
     *
     * 这个权限不能用 requestPermissions 申请（它不是普通运行时权限），
     * 只能引导用户去系统设置里手动打开。
     */
    fun openExactAlarmSettings(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        try {
            val i = Intent(android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM).apply {
                data = android.net.Uri.parse("package:" + context.packageName)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK
            }
            context.startActivity(i)
        } catch (e: Exception) {
            // 部分 ROM 没有这个页面，退回到应用详情页
            try {
                val i = Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = android.net.Uri.parse("package:" + context.packageName)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                context.startActivity(i)
            } catch (e2: Exception) {
                android.util.Log.w("MSQ_REMINDER", "无法打开精确闹钟设置: ${e2.message}")
            }
        }
    }

    /** 供设置界面显示用：「今天 12:00」「明天 08:00」 */
    fun describeNext(context: Context): String {
        if (!ReminderCache.hasAnyChannel(context)) return "已关闭"
        val cal = Calendar.getInstance().apply { timeInMillis = nextTriggerAt(context) }
        val now = Calendar.getInstance()
        val isToday = cal.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR) &&
            cal.get(Calendar.YEAR) == now.get(Calendar.YEAR)
        val hh = cal.get(Calendar.HOUR_OF_DAY).toString().padStart(2, '0')
        val mm = cal.get(Calendar.MINUTE).toString().padStart(2, '0')
        return (if (isToday) "今天 " else "明天 ") + "$hh:$mm"
    }

    /** 窗口配置的展示文案：「08:00–20:00 每 4 小时」 */
    fun describeWindow(context: Context): String {
        fun hhmm(h: Int, m: Int) =
            h.toString().padStart(2, '0') + ":" + m.toString().padStart(2, '0')
        return hhmm(ReminderCache.hour(context), ReminderCache.minute(context)) +
            "–" +
            hhmm(ReminderCache.endHour(context), ReminderCache.endMinute(context)) +
            " 每 " + ReminderCache.intervalHours(context) + " 小时"
    }
}
