package com.mashangqu.app

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Reminders
import androidx.core.content.ContextCompat
import java.util.Calendar
import java.util.TimeZone

/**
 * 把「取件提醒」写进系统日历。
 *
 * 为什么走日历而不是自己发通知：
 *   小米的超级岛（焦点通知）没有对第三方 App 正式开放，
 *   `miui.focus.*` 属于非公开接口，随时可能失效。
 *   而日历日程由系统日历 App 负责提醒，实测可以上超级岛，
 *   而且跨机型通用 —— 换了手机一样能收到。
 *
 * 隐私边界（重要）：
 *   事件标题只写数量（如「2 个快递待取」），**绝不写取件码或门店名**。
 *   写进系统默认日历后事件会跟随日历账号云同步，
 *   取件码一旦进云就不再是「只存在自己机器上」了。
 *
 * 窗口模式：
 *   按「起始时间 / 截止时间 / 间隔」算出当天所有提醒时刻，
 *   每个时刻写一条日程。数据或配置一变，整批覆盖重写（先删后建），
 *   保证日历里永远只有一份最新的、不残留旧时间点。
 */
object CalendarReminder {

    /** 事件标题前缀，用于识别「哪些事件是本 App 写的」，去重与清理都靠它 */
    const val TITLE_PREFIX = "[码上取]"

    /** 只保留今天与明天的自动事件：更早的直接清掉，避免日历被历史塞满 */
    private const val KEEP_DAYS_BACK = 1

    /** 事件时长：日历事件必须有起止时间，15 分钟足够显示且不占满日程表 */
    private const val EVENT_DURATION_MS = 15 * 60 * 1000L

    /**
     * 日历写权限等级：500 = 贡献者（可增删自己创建的事件）。
     * 对应 CalendarContract.CalendarColumns.CAL_ACCESS_CONTRIBUTOR，
     * 但那个接口是 protected，Kotlin 引用不到，故以常量形式在此声明。
     */
    private const val CAL_ACCESS_CONTRIBUTOR = 500

    fun hasWritePermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_CALENDAR) ==
            PackageManager.PERMISSION_GRANTED

    fun hasReadPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CALENDAR) ==
            PackageManager.PERMISSION_GRANTED

    /** 事件标题（纯函数，便于测试）：数量为 0 时返回 null，表示不该写事件 */
    fun buildEventTitle(count: Int): String? {
        if (count <= 0) return null
        return "$TITLE_PREFIX $count 个快递待取"
    }

    /**
     * 选一个可写的日历。
     *
     * 优先「主日历 + 有贡献者以上权限」，因为那是用户日常真正在看的；
     * 退而求其次选任意可写日历；都没有则返回 null（应提示用户添加账户，
     * 而不是静默失败让用户以为功能坏了）。
     */
    private fun pickWritableCalendar(context: Context): Long? {
        if (!hasReadPermission(context)) return null

        val projection = arrayOf(
            Calendars._ID,
            Calendars.CALENDAR_ACCESS_LEVEL,
            Calendars.IS_PRIMARY
        )
        var best: Long? = null
        try {
            context.contentResolver.query(
                Calendars.CONTENT_URI,
                projection,
                "${Calendars.VISIBLE} = 1",
                null,
                null
            )?.use { c ->
                val idIdx = c.getColumnIndex(Calendars._ID)
                val accessIdx = c.getColumnIndex(Calendars.CALENDAR_ACCESS_LEVEL)
                val primaryIdx = c.getColumnIndex(Calendars.IS_PRIMARY)
                while (c.moveToNext()) {
                    val id = c.getLong(idIdx)
                    val access = if (accessIdx >= 0) c.getInt(accessIdx) else 0
                    val primary = if (primaryIdx >= 0) c.getInt(primaryIdx) else 0
                    // 低于「贡献者」等级（只读/免费忙闲）不允许插事件
                    if (access < CAL_ACCESS_CONTRIBUTOR) continue
                    if (primary == 1) return id      // 主日历直接命中
                    if (best == null) best = id
                }
            }
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "查询日历失败: ${e.message}")
            return null
        }
        return best
    }

    /**
     * 按当前配置重写今天与明天的提醒日程。
     *
     * 策略：先删除本 App 今天及以后的全部事件，再按新数据整批重建。
     * 为什么不做「逐条更新」：时间窗口/间隔一变，事件数量就变了，
     * 逐条比对要处理增删改三种情况，容易残留旧时间点；
     * 整批替换逻辑简单且绝不会留下脏数据。
     *
     * @param count 待取件数；<= 0 时只删除不创建（都取完了就别再提醒）
     */
    fun syncAll(context: Context, count: Int): Boolean {
        if (!hasWritePermission(context) || !hasReadPermission(context)) return false

        val calId = pickWritableCalendar(context)
        if (calId == null) {
            android.util.Log.w("MSQ_CALENDAR", "没有可写日历，跳过写入")
            return false
        }

        return try {
            // 先清空今天及以后的本 App 事件，避免配置变更后残留旧时间点
            deleteFrom(context, todayStart())

            val title = buildEventTitle(count)
            if (title != null) {
                val times = collectTimes(context)
                for (t in times) {
                    insertEvent(context, calId, title, t)
                }
            }
            pruneOld(context)
            true
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "写入日历失败: ${e.message}")
            false
        }
    }

    /**
     * 收集要写入的时刻：今天窗口内剩余的时刻 + 明天完整窗口。
     *
     * 为什么连明天一起写：手机夜里可能关机或没网，
     * 只写今天的话第二天就完全没有提醒了。
     */
    private fun collectTimes(context: Context): List<Long> {
        val now = System.currentTimeMillis()
        val startH = ReminderCache.hour(context)
        val startM = ReminderCache.minute(context)
        val endH = ReminderCache.endHour(context)
        val endM = ReminderCache.endMinute(context)
        val interval = ReminderCache.intervalHours(context)

        val today = ReminderScheduler.triggerTimesToday(now, startH, startM, endH, endM, interval)
            .filter { it > now }                     // 已经过去的不再补写
        val tomorrow = ReminderScheduler.triggerTimesToday(
            now + 24 * 60 * 60 * 1000L, startH, startM, endH, endM, interval
        )
        return today + tomorrow
    }

    private fun insertEvent(context: Context, calId: Long, title: String, start: Long) {
        try {
            val values = ContentValues().apply {
                put(Events.CALENDAR_ID, calId)
                put(Events.TITLE, title)
                put(Events.DESCRIPTION, "打开「码上取」查看取件码")
                put(Events.DTSTART, start)
                put(Events.DTEND, start + EVENT_DURATION_MS)
                put(Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
                put(Events.HAS_ALARM, 1)
            }
            val uri = context.contentResolver.insert(Events.CONTENT_URI, values) ?: return
            addReminder(context, ContentUris.parseId(uri))
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "插入事件失败: ${e.message}")
        }
    }

    /**
     * 加一条准点提醒。
     *
     * 仅设 HAS_ALARM=1 只是标记「有提醒」，系统不一定响；
     * 必须在 Reminders 表真正插一条记录（0 分钟 = 事件开始时提醒）。
     */
    private fun addReminder(context: Context, eventId: Long) {
        try {
            context.contentResolver.insert(
                Reminders.CONTENT_URI,
                ContentValues().apply {
                    put(Reminders.EVENT_ID, eventId)
                    put(Reminders.MINUTES, 0)
                    put(Reminders.METHOD, Reminders.METHOD_ALERT)
                }
            )
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "加提醒失败: ${e.message}")
        }
    }

    /** 删除本 App 从 from 时刻起的所有事件 */
    private fun deleteFrom(context: Context, from: Long) {
        try {
            context.contentResolver.delete(
                Events.CONTENT_URI,
                "${Events.DTSTART} >= ? AND ${Events.TITLE} LIKE ?",
                arrayOf(from.toString(), "$TITLE_PREFIX%")
            )
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "删除事件失败: ${e.message}")
        }
    }

    /** 清掉窗口之外的历史事件，防止日历越堆越乱 */
    private fun pruneOld(context: Context) {
        val cutoff = todayStart() - KEEP_DAYS_BACK * 24 * 60 * 60 * 1000L
        try {
            context.contentResolver.delete(
                Events.CONTENT_URI,
                "${Events.DTSTART} < ? AND ${Events.TITLE} LIKE ?",
                arrayOf(cutoff.toString(), "$TITLE_PREFIX%")
            )
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "清理旧事件失败: ${e.message}")
        }
    }

    /** 今天 00:00 的时间戳 */
    private fun todayStart(): Long = Calendar.getInstance().apply {
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }.timeInMillis

    /**
     * 写一条「2 分钟后」的测试日程，供用户当场验证是否会上超级岛。
     *
     * 正式提醒要等到窗口内的时刻才触发，用户没法立刻判断功能是否生效，
     * 会以为"坏了"，所以单独提供一个即时可验的入口。
     */
    fun writePreviewEvent(context: Context): Boolean {
        if (!hasWritePermission(context) || !hasReadPermission(context)) return false
        val calId = pickWritableCalendar(context) ?: return false

        val start = System.currentTimeMillis() + 2 * 60 * 1000L
        return try {
            val values = ContentValues().apply {
                put(Events.CALENDAR_ID, calId)
                put(Events.TITLE, "$TITLE_PREFIX 测试提醒")
                put(Events.DESCRIPTION, "这是一条测试日程，用于确认能否在超级岛上显示")
                put(Events.DTSTART, start)
                put(Events.DTEND, start + EVENT_DURATION_MS)
                put(Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
                put(Events.HAS_ALARM, 1)
            }
            val uri = context.contentResolver.insert(Events.CONTENT_URI, values)
            if (uri != null) addReminder(context, ContentUris.parseId(uri))
            uri != null
        } catch (e: Exception) {
            android.util.Log.w("MSQ_CALENDAR", "写测试事件失败: ${e.message}")
            false
        }
    }
}
