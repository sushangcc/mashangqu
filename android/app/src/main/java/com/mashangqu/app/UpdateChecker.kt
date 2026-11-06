package com.mashangqu.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** 「检查更新」拿到的新版本信息 */
data class AppUpdate(
    val versionCode: Int,
    val versionName: String,
    val url: String,
    val file: String,
    val size: Long,
    val sha256: String,
    val note: String
) {
    fun toJson(): JSONObject = JSONObject()
        .put("versionCode", versionCode)
        .put("versionName", versionName)
        .put("url", url)
        .put("file", file)
        .put("size", size)
        .put("sha256", sha256)
        .put("note", note)

    companion object {
        fun fromJson(json: JSONObject): AppUpdate = AppUpdate(
            versionCode = json.optInt("versionCode"),
            versionName = json.optString("versionName"),
            url = json.optString("url"),
            file = json.optString("file"),
            size = json.optLong("size"),
            sha256 = json.optString("sha256"),
            note = json.optString("note")
        )
    }
}

/**
 * App 内更新：查版本 → 下载 → 校验 → 调起系统安装。
 *
 * 只用 HttpURLConnection 与系统自带 org.json，和 ApiClient 保持一致，不引第三方库。
 * 安装包公开下载、不需要口令，所以这里不带 X-Auth-Token。
 */
object UpdateChecker {

    private const val TIMEOUT = 15000
    private const val MANIFEST_PATH = "/api/app/latest"

    /** 当前安装包的版本号（Gradle 用 MMDDHHmm 生成，直接比大小即可） */
    fun currentVersionCode(context: Context): Int {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        return if (Build.VERSION.SDK_INT >= 28) {
            info.longVersionCode.toInt()
        } else {
            @Suppress("DEPRECATION")
            info.versionCode
        }
    }

    fun currentVersionName(context: Context): String =
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "?"

    /**
     * 查询最新版本；没有新版返回 null。
     * 服务端未发布过安装包时也返回 null（当作"已是最新"）。
     */
    fun check(context: Context, baseUrl: String): AppUpdate? {
        val json = getJson(baseUrl.trimEnd('/') + MANIFEST_PATH)
        if (!json.optBoolean("ok")) return null

        val remote = AppUpdate.fromJson(json)
        if (remote.versionCode <= currentVersionCode(context)) return null
        if (remote.file.isBlank()) return null
        if (!remote.url.startsWith("http")) {
            // 服务端给的是相对地址，按当前使用的服务器地址拼完整
            return remote.copy(url = baseUrl.trimEnd('/') + remote.url)
        }
        return remote
    }

    /**
     * 下载并校验。失败直接抛异常，由调用方提示，不留下半截文件。
     * onProgress 回调 0..100，在后台线程触发。
     */
    fun download(
        context: Context,
        update: AppUpdate,
        onProgress: (Int) -> Unit
    ): File {
        val dir = File(context.cacheDir, "update")
        if (!dir.exists() && !dir.mkdirs()) throw IllegalStateException("无法创建下载目录")
        val outFile = File(dir, "mashangqu.apk")

        val conn = URL(update.url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = TIMEOUT
            conn.readTimeout = TIMEOUT
            val code = conn.responseCode
            if (code !in 200..299) throw IllegalStateException("下载失败，服务返回 $code")

            val total = if (conn.contentLengthLong > 0) conn.contentLengthLong else update.size
            var read = 0L
            var lastPercent = -1
            conn.inputStream.use { input ->
                FileOutputStream(outFile).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        read += n
                        if (total > 0) {
                            val percent = (read * 100 / total).toInt().coerceIn(0, 100)
                            if (percent != lastPercent) {
                                lastPercent = percent
                                onProgress(percent)
                            }
                        }
                    }
                }
            }
        } finally {
            conn.disconnect()
        }

        if (!verify(outFile, update.sha256)) {
            outFile.delete()
            throw IllegalStateException("安装包校验失败，请重试")
        }
        return outFile
    }

    /** 有没有「安装未知应用」的权限（Android 8+ 需要用户手动开一次） */
    fun canInstall(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            context.packageManager.canRequestPackageInstalls()

    fun openInstallPermission(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val pkgUri = Uri.parse("package:" + context.packageName)
        try {
            context.startActivity(
                Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, pkgUri)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        } catch (e: Exception) {
            // 部分 ROM 没有这个页面，退回到应用详情页
            context.startActivity(
                Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
    }

    /** 调起系统安装界面（用户仍需手动点一次「安装」，这是系统硬性要求） */
    fun install(context: Context, apk: File) {
        val uri = FileProvider.getUriForFile(
            context,
            context.packageName + ".fileprovider",
            apk
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    private fun getJson(url: String): JSONObject {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = TIMEOUT
            conn.readTimeout = TIMEOUT
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.readText() ?: ""
            if (code !in 200..299) throw IllegalStateException("检查更新失败，服务返回 $code")
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    private fun verify(file: File, expected: String): Boolean {
        if (!file.exists() || expected.isBlank()) return false
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        return actual.equals(expected, ignoreCase = true)
    }
}
