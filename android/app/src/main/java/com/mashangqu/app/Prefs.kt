package com.mashangqu.app

import android.content.Context
import android.content.SharedPreferences

/** 配置存取（服务地址 / 口令 / 开关） */
object Prefs {
    private const val NAME = "mashangqu"

    fun get(context: Context): SharedPreferences =
        context.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    /**
     * 首次启动时写入默认配置。
     *
     * 默认值放在 DefaultConfig.kt：那里含 Tailscale 地址与口令，
     * 已在 .gitignore 中排除，不进仓库。
     * 模板见 DefaultConfig.kt.example。
     *
     * 用 contains() 判断而不是判断是否为空字符串：
     * 用户可能故意清空地址改用同源（浏览器场景），
     * 这种情况要尊重用户的清空操作，不能每次启动又填回去。
     */
    fun ensureDefaults(context: Context) {
        val p = get(context)
        val editor = p.edit()
        var changed = false

        if (!p.contains("base_url") && DefaultConfig.BASE_URL.isNotBlank()) {
            editor.putString("base_url", DefaultConfig.BASE_URL)
            changed = true
        }
        if (!p.contains("token") && DefaultConfig.TOKEN.isNotBlank()) {
            editor.putString("token", DefaultConfig.TOKEN)
            changed = true
        }
        /*
         * 局域网地址：家里和电脑同一个 WiFi 时优先用它。
         *
         * 注意这里用的是 isBlank() 而不是 contains()：
         *   老用户升级上来时 base_url 已存在，但 lan_url 是新键，
         *   用 contains 判断会让老用户永远拿不到这个功能。
         *   而清空 lan_url 是「不用内网」的合法选择，
         *   所以判断"是否为空值"而不是"键是否存在"更合适。
         */
        val lanCurrent = p.getString("lan_url", "") ?: ""
        if (lanCurrent.isBlank() && DefaultConfig.LAN_URL.isNotBlank()) {
            editor.putString("lan_url", DefaultConfig.LAN_URL)
            changed = true
        }

        if (changed) editor.apply()
    }

    /** 外网（Tailscale）地址 */
    fun baseUrl(context: Context): String =
        get(context).getString("base_url", "") ?: ""

    /** 局域网地址，可能为空 */
    fun lanUrl(context: Context): String =
        get(context).getString("lan_url", "") ?: ""

    /**
     * 当前环境下该用哪个地址。
     *
     * 判断依据不是「能不能连上」，而是「当前 WiFi 的网段对不对」——
     * 后者是本地判断，毫秒级，不用等网络超时。
     *
     * 规则：
     *   当前 WiFi 的 IP 与局域网地址同网段 → 用局域网地址
     *   否则（移动数据 / 别人家 WiFi / 离开）→ 用外网地址
     *
     * 这样在家一秒切到内网（快、省流量、不依赖 Tailscale），
     * 出门自动走 Tailscale，用户不用手动改配置。
     */
    fun activeUrl(context: Context): String {
        val lan = lanUrl(context)
        val wan = baseUrl(context)
        if (lan.isBlank()) return wan
        if (wan.isBlank()) return lan

        val onSameLan = isOnSameLan(context, lan)
        return if (onSameLan) lan else wan
    }

    /**
     * 判断当前是否处于局域网地址所在的网段。
     *
     * 只比对前三段（192.168.1.x），因为家里的设备一定在同 /24 网段，
     * 而不同 WiFi、移动数据都不会命中这个前缀。
     */
    private fun isOnSameLan(context: Context, lanUrl: String): Boolean {
        val targetPrefix = extractPrefix(lanUrl) ?: return false
        val localIps = localIpv4Addresses()
        return localIps.any { it.startsWith(targetPrefix) }
    }

    /** 从 URL 取 "a.b.c" 形式的三段前缀 */
    private fun extractPrefix(url: String): String? {
        val host = try {
            java.net.URI(url).host ?: return null
        } catch (e: Exception) { return null }
        val parts = host.split(".")
        if (parts.size != 4) return null
        /* 只处理私有网段，公网 IP 不做这种判断 */
        val isPrivate = parts[0] == "192" && parts[1] == "168" ||
                        parts[0] == "10" ||
                        (parts[0] == "172" && (parts[1].toIntOrNull() ?: 0) in 16..31)
        if (!isPrivate) return null
        return parts[0] + "." + parts[1] + "." + parts[2]
    }

    /**
     * 取本机所有 IPv4 地址。
     *
     * 用 NetworkInterface 而不是 WiFiManager：
     *   后者要 ACCESS_FINE_LOCATION 权限，且在新版 Android 上
     *   拿到的 SSID 常常是占位符，不可靠。
     *   NetworkInterface 只要网络接口存在就能读到地址，不需要额外权限。
     */
    private fun localIpv4Addresses(): List<String> {
        val out = mutableListOf<String>()
        try {
            for (nif in java.util.Collections.list(java.net.NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp || nif.isLoopback) continue
                for (addr in java.util.Collections.list(nif.inetAddresses)) {
                    if (addr is java.net.Inet4Address && !addr.isLoopbackAddress) {
                        addr.hostAddress?.let { out.add(it) }
                    }
                }
            }
        } catch (e: Exception) {
            android.util.Log.w("MSQ_NET", "读取本机地址失败: ${e.message}")
        }
        return out
    }
}
