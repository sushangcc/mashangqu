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

        if (changed) editor.apply()
    }
}
