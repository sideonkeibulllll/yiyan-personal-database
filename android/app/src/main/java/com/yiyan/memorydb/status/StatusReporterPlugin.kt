package com.yiyan.memorydb.status

import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * 在线状态 · JS 桥（v6.1.0）
 *
 * 与 JS 侧 src/services/statusReporter.ts 的 YiyanPresencePlugin 接口对齐：
 *   configure(enabled, watchOthers, deviceName, secret, server)  下发布置 + 启停前台服务
 *   setPage(page)                                                前端路由变化时同步页面名
 *   hasUsageAccess()                                             「使用情况访问」是否已授权
 *   openUsageAccess()                                            跳系统授权页
 *   getRuntime()                                                 服务运行状态 + 最近结果
 *
 * 注册方式：MainActivity.onCreate 中 registerPlugin(StatusReporterPlugin::class.java)
 *
 * 分工：插件只做「配置 + 启停 + 查询」，真正每 15 秒看一眼前台应用的是
 * StatusReportService；这样 app 切走后状态仍能更新（插件只在 WebView 活着时可调用）。
 */
@CapacitorPlugin(name = "YiyanPresence")
class StatusReporterPlugin : Plugin() {

    private companion object {
        const val TAG = "YiyanPresence"
    }

    @PluginMethod
    fun configure(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) ?: false
        val watchOthers = call.getBoolean("watchOthers", false) ?: false
        val deviceName = (call.getString("deviceName") ?: "").trim()
            .ifBlank { StatusPrefs.APP_LABEL }
            .take(24)
        val secret = (call.getString("secret") ?: "").trim()
        val server = (call.getString("server") ?: "").trim()
            .ifBlank { StatusPrefs.DEFAULT_SERVER }
            .trimEnd('/')

        // 存原始值：watchOthers 是「要不要真正监听别人」，不是「服务要不要常驻」
        context.getSharedPreferences(StatusPrefs.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(StatusPrefs.KEY_ENABLED, enabled)
            .putBoolean(StatusPrefs.KEY_WATCH_OTHERS, watchOthers)
            .putString(StatusPrefs.KEY_DEVICE_NAME, deviceName)
            .putString(StatusPrefs.KEY_SECRET, secret)
            .putString(StatusPrefs.KEY_SERVER, server)
            .apply()

        // 三个条件齐了才需要常驻：总开关 + 监听别人 + 有密钥
        val shouldRun = enabled && watchOthers && secret.isNotEmpty()
        val intent = Intent(context, StatusReportService::class.java)
        try {
            if (shouldRun) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } else {
                context.stopService(intent)
            }
        } catch (e: Exception) {
            // Android 12+ 后台启动前台服务受限时可能抛异常：
            // 这种情况不影响「只上报本应用页面」（前端自己做），只是别人的应用报不了
            Log.w(TAG, "toggle service failed", e)
        }
        call.resolve()
    }

    @PluginMethod
    fun setPage(call: PluginCall) {
        val page = (call.getString("page") ?: "").trim().take(24)
        if (page.isEmpty()) {
            call.resolve()
            return
        }
        context.getSharedPreferences(StatusPrefs.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(StatusPrefs.KEY_PAGE, page)
            .apply()
        call.resolve()
    }

    @PluginMethod
    fun hasUsageAccess(call: PluginCall) {
        call.resolve(JSObject().put("granted", StatusReportService.hasUsageAccess(context)))
    }

    @PluginMethod
    fun openUsageAccess(call: PluginCall) {
        val opened = try {
            val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            true
        } catch (e: Exception) {
            Log.w(TAG, "open usage access settings failed", e)
            false
        }

        if (!opened) {
            try {
                context.startActivity(
                    Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            } catch (e: Exception) {
                Log.w(TAG, "open system settings failed", e)
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun getRuntime(call: PluginCall) {
        val prefs = context.getSharedPreferences(StatusPrefs.PREFS_NAME, Context.MODE_PRIVATE)
        call.resolve(
            JSObject()
                .put("running", StatusReportService.running)
                .put("watchOthers", prefs.getBoolean(StatusPrefs.KEY_WATCH_OTHERS, false))
                .put("lastStatus", prefs.getString(StatusPrefs.KEY_LAST_STATUS, "") ?: "")
                .put("lastError", prefs.getString(StatusPrefs.KEY_LAST_ERROR, "") ?: "")
        )
    }
}
