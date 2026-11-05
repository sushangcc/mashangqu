package com.mashangqu.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/**
 * 取件提醒数据缓存。
 *
 * 为什么需要这个类：
 *   提醒要在「手机没打开 App、电脑关机、完全断网」的情况下也能弹出来，
 *   所以闹钟响起时不能去请求服务端，也不能依赖 WebView。
 *   但包裹数据存在 WebView 的 localStorage 里，原生根本读不到
 *   （WidgetCache 的注释里已经踩过这个坑）。
 *
 * 做法：网页每次数据变化，把「提醒需要的最小字段」推给原生存进
 *   SharedPreferences，闹钟触发时直接读这里，纯本地出通知。
 *   存的只有取件码/门店/到期时间，不含图片等大字段，体积可忽略。
 */
object ReminderCache {
    private const val NAME = "mashangqu_reminder"

    private const val KEY_ENABLED = "enabled"
    private const val KEY_CALENDAR_ENABLED = "calendar_enabled"
    private const val KEY_HOUR = "hour"
    private const val KEY_MINUTE = "minute"
    private const val KEY_ITEMS = "items"
    private const val KEY_UPDATED = "updated_at"

    /* 提醒窗口：从几点开始、几点结束、每隔几小时一次 */
    private const val KEY_END_HOUR = "end_hour"
    private const val KEY_END_MINUTE = "end_minute"
    private const val KEY_INTERVAL = "interval_hours"

    /* 上次写入日历的签名，用于「数据没变就不重写」的判断 */
    private const val KEY_CAL_SIGNATURE = "cal_signature"

    /** 默认早上 8:00 开始 —— 起床后、出门前，正好提醒当天该取什么 */
    const val DEFAULT_HOUR = 8
    const val DEFAULT_MINUTE = 0

    /** 默认晚上 19:00 截止 —— 下班到家前最后一次提醒，再晚就不打扰了 */
    const val DEFAULT_END_HOUR = 19
    const val DEFAULT_END_MINUTE = 0

    /** 默认每 4 小时一次 → 8:00 / 12:00 / 16:00 / 19:00（末段不足 4 小时也补一次） */
    const val DEFAULT_INTERVAL_HOURS = 4

    /** 间隔下限，防止用户设成 0 导致死循环 */
    const val MIN_INTERVAL_HOURS = 1
    const val MAX_INTERVAL_HOURS = 12

    fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    /**
     * 两个提醒通道各自独立开关：
     *   KEY_ENABLED          —— App 本地通知（沿用旧键名，老用户设置不丢）
     *   KEY_CALENDAR_ENABLED —— 写入系统日历（可上超级岛）
     *
     * 为什么必须分开：有人只想要超级岛、不要通知栏那条；
     * 也有人日历没有可用账户、只想用 App 通知。
     * 用一个总开关会逼用户二选一。
     */
    fun isNotifyEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)

    fun setNotifyEnabled(context: Context, on: Boolean) {
        prefs(context).edit().putBoolean(KEY_ENABLED, on).apply()
    }

    /** 是否同时写入系统日历（日历路径可上超级岛，跨机型通用） */
    fun isCalendarEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_CALENDAR_ENABLED, false)

    fun setCalendarEnabled(context: Context, on: Boolean) {
        prefs(context).edit().putBoolean(KEY_CALENDAR_ENABLED, on).apply()
    }

    /**
     * 是否至少开启了一个通道。
     *
     * 闹钟调度只看这个，不看单个开关 ——
     * 否则「只开日历、关掉 App 通知」时闹钟根本不会排，
     * 日历也就永远不会响（这是拆开关时最容易踩的坑）。
     */
    fun hasAnyChannel(context: Context): Boolean =
        isNotifyEnabled(context) || isCalendarEnabled(context)

    fun hour(context: Context): Int = prefs(context).getInt(KEY_HOUR, DEFAULT_HOUR)

    fun minute(context: Context): Int = prefs(context).getInt(KEY_MINUTE, DEFAULT_MINUTE)

    fun setTime(context: Context, hour: Int, minute: Int) {
        prefs(context).edit()
            .putInt(KEY_HOUR, hour.coerceIn(0, 23))
            .putInt(KEY_MINUTE, minute.coerceIn(0, 59))
            .apply()
    }

    /** 提醒窗口的结束时间 */
    fun endHour(context: Context): Int = prefs(context).getInt(KEY_END_HOUR, DEFAULT_END_HOUR)

    fun endMinute(context: Context): Int = prefs(context).getInt(KEY_END_MINUTE, DEFAULT_END_MINUTE)

    /**
     * 提醒间隔（小时）。
     *
     * 做上下限夹紧：0 会导致「同一天无限次触发」的死循环，
     * 过大则等同于关闭提醒，都不是用户想要的。
     */
    fun intervalHours(context: Context): Int =
        prefs(context).getInt(KEY_INTERVAL, DEFAULT_INTERVAL_HOURS)
            .coerceIn(MIN_INTERVAL_HOURS, MAX_INTERVAL_HOURS)

    /** 一次性写入完整的提醒窗口配置 */
    fun setSchedule(
        context: Context,
        startHour: Int,
        startMinute: Int,
        endHour: Int,
        endMinute: Int,
        intervalHours: Int
    ) {
        prefs(context).edit()
            .putInt(KEY_HOUR, startHour.coerceIn(0, 23))
            .putInt(KEY_MINUTE, startMinute.coerceIn(0, 59))
            .putInt(KEY_END_HOUR, endHour.coerceIn(0, 23))
            .putInt(KEY_END_MINUTE, endMinute.coerceIn(0, 59))
            .putInt(KEY_INTERVAL, intervalHours.coerceIn(MIN_INTERVAL_HOURS, MAX_INTERVAL_HOURS))
            .apply()
    }

    /**
     * 上次写日历时的内容签名。
     *
     * 用途：网页每 30 秒轮询一次都会推数据，若每次都重写日历，
     * 等于每天白写上千次、耗电还污染日历表。
     * 存下「数量 + 时间配置」的签名，值没变就直接跳过。
     */
    fun calSignature(context: Context): String =
        prefs(context).getString(KEY_CAL_SIGNATURE, "") ?: ""

    fun setCalSignature(context: Context, sig: String) {
        prefs(context).edit().putString(KEY_CAL_SIGNATURE, sig).apply()
    }

    fun updatedAt(context: Context): Long = prefs(context).getLong(KEY_UPDATED, 0L)

    /**
     * 网页推送过来的待取清单。
     *
     * 只存待取（status=pending）的条目：已取的不需要提醒，
     * 提前过滤掉可以让闹钟触发时的处理尽量简单。
     *
     * @param json 形如 [{"store":"交易城快递","code":"4-2-2237","expiresAt":"2026-11-07T15:09:00.000Z"}]
     */
    fun saveItems(context: Context, json: String) {
        val list = try {
            JSONArray(json)
        } catch (e: Exception) {
            android.util.Log.w("MSQ_REMINDER", "提醒数据不是合法 JSON: ${e.message}")
            return
        }
        // 逐条校验，坏数据跳过，不让一条脏数据毁掉整个提醒
        val clean = JSONArray()
        for (i in 0 until list.length()) {
            val o = list.optJSONObject(i) ?: continue
            val code = o.optString("code", "").trim()
            if (code.isBlank()) continue
            clean.put(
                JSONObject()
                    .put("store", o.optString("store", "").trim())
                    .put("code", code)
                    .put("expiresAt", o.optString("expiresAt", ""))
            )
        }
        prefs(context).edit()
            .putString(KEY_ITEMS, clean.toString())
            .putLong(KEY_UPDATED, System.currentTimeMillis())
            .apply()
    }

    /** 读取待取清单；闹钟触发与「立即预览」都用它 */
    fun items(context: Context): List<ReminderItem> {
        val raw = prefs(context).getString(KEY_ITEMS, "") ?: ""
        if (raw.isBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val code = o.optString("code", "").trim()
                if (code.isBlank()) return@mapNotNull null
                ReminderItem(
                    store = o.optString("store", "").trim(),
                    code = code,
                    expiresAt = o.optString("expiresAt", "")
                )
            }
        } catch (e: Exception) {
            emptyList()
        }
    }
}

/** 一条待取记录（提醒所需的最小字段） */
data class ReminderItem(
    val store: String,
    val code: String,
    val expiresAt: String
)
