package com.yiyan.memorydb.status

import android.app.AppOpsManager
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import com.yiyan.memorydb.MainActivity
import com.yiyan.memorydb.R
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 在线状态 · 前台服务（v6.1.0）
 *
 * 只在「启用 + 勾了监听所有其他应用 + 填了密钥」时启动（判断在 JS 侧做完，
 * 插件 StatusReporterPlugin.configure 负责启停）。职责：
 *
 *  每 15 秒 tick 一次 →
 *    锁屏 / 息屏            → 上报「未在使用」(using=false)
 *    前台是别的应用         → 上报「微信」(using=true)，只到应用名
 *    前台是本应用 / 不监听  → 上报「记忆库 · 聊天」(using=true)，页面由前端 push 进来
 *
 * 上报策略：
 *  - 状态变了立刻发；
 *  - 状态没变则以 60 秒为心跳重发一次（保证状态页的「最后更新」不显得死了）；
 *  - 失败不重试队列，下一 tick 自然重来。
 *
 * 为什么必须有前台服务：Android 会把后台进程冻结/回收，
 * 没有常驻通知就做不到「我在用微信时状态页显示微信」（这正是主人要的那档）。
 *
 * ⚠️ Android 14：manifest 必须声明 foregroundServiceType="dataSync"，
 *    startForeground 必须带 FOREGROUND_SERVICE_TYPE_DATA_SYNC，否则直接抛异常。
 */
class StatusReportService : Service() {

    companion object {
        private const val TAG = "YiyanPresence"
        private const val CHANNEL_ID = "yiyan_presence_sync"
        private const val NOTIF_ID = 0x5965
        private const val TICK_MS = 15_000L
        private const val HEARTBEAT_MS = 60_000L

        /** 进程内运行标记（插件 getRuntime 用；服务被系统重启会重新置 true） */
        @Volatile
        var running: Boolean = false
            private set

        /**
         * 是否已授予「使用情况访问」权限。
         *
         * 放 companion 是为了让插件（StatusReporterPlugin.hasUsageAccess）复用同一份判断，
         * 避免两处写法漂移 —— 这个权限出错的表现是「勾了监听但状态永远是记忆库」，很难排查。
         */
        fun hasUsageAccess(context: Context): Boolean {
            return try {
                val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return true
                val uid = Process.myUid()
                val pkg = context.packageName
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, uid, pkg)
                } else {
                    @Suppress("DEPRECATION")
                    appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, uid, pkg)
                }
                mode == AppOpsManager.MODE_ALLOWED
            } catch (e: Exception) {
                false
            }
        }
    }

    private var handlerThread: HandlerThread? = null
    private var handler: Handler? = null
    private var lastStatus: String = ""
    private var lastUsing: Boolean = true
    private var lastSentElapsed: Long = 0L

    private val tickRunnable = object : Runnable {
        override fun run() {
            try {
                tick()
            } catch (e: Exception) {
                Log.w(TAG, "tick failed", e)
            }
            handler?.postDelayed(this, TICK_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        val thread = HandlerThread("yiyan-presence").also { it.start() }
        handlerThread = thread
        handler = Handler(thread.looper)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!startForegroundSafely()) {
            // 通知起不来（权限被系统禁掉等）：宁可停掉，也不做没有存在感的后台轮询
            stopSelf()
            return START_NOT_STICKY
        }
        handler?.removeCallbacks(tickRunnable)
        handler?.post(tickRunnable)
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        handler?.removeCallbacksAndMessages(null)
        handlerThread?.quitSafely()
        handlerThread = null
        handler = null
        super.onDestroy()
    }

    /* ═══════════════ 主循环 ═══════════════ */

    private fun tick() {
        val prefs = getSharedPreferences(StatusPrefs.PREFS_NAME, Context.MODE_PRIVATE)
        if (!prefs.getBoolean(StatusPrefs.KEY_ENABLED, false)) {
            stopSelf()
            return
        }
        if ((prefs.getString(StatusPrefs.KEY_SECRET, "") ?: "").isBlank()) {
            // 没密钥发不出去，别白挂通知
            stopSelf()
            return
        }

        val snap = composeStatus(prefs)
        val elapsed = SystemClock.elapsedRealtime()
        val changed = snap.status != lastStatus || snap.using != lastUsing
        if (!changed && elapsed - lastSentElapsed < HEARTBEAT_MS) return

        val ok = post(prefs, snap)
        val editor = prefs.edit().putString(StatusPrefs.KEY_LAST_STATUS, snap.status)
        if (ok) {
            lastStatus = snap.status
            lastUsing = snap.using
            lastSentElapsed = elapsed
            editor.putLong(StatusPrefs.KEY_LAST_SENT_AT, System.currentTimeMillis())
                .remove(StatusPrefs.KEY_LAST_ERROR)
        } else {
            editor.putString(StatusPrefs.KEY_LAST_ERROR, failureReason)
        }
        editor.apply()

        updateNotification(snap.status)
    }

    /** 一次上报要用的四件信息（status 是拼好给人看的，app/page 给服务端排两行） */
    private data class Snapshot(
        val status: String,
        val using: Boolean,
        val app: String,
        val page: String,
    )

    /**
     * 组状态：锁屏 → 未在使用；其他应用 → 应用名；本应用 → 记忆库 · 页面。
     *
     * 清空页面时必须显式给空串：服务端 deepMerge 不传就删不掉旧值。
     */
    private fun composeStatus(prefs: SharedPreferences): Snapshot {
        if (!isInteractive() || isKeyguardLocked()) return Snapshot("未在使用", false, "", "")

        val page = prefs.getString(StatusPrefs.KEY_PAGE, null)?.takeIf { it.isNotBlank() } ?: "首页"
        val selfStatus = "${StatusPrefs.APP_LABEL} · $page"
        val watchOthers = prefs.getBoolean(StatusPrefs.KEY_WATCH_OTHERS, false)

        if (!watchOthers) {
            return Snapshot(selfStatus, true, StatusPrefs.APP_LABEL, page)
        }

        val foreground = foregroundPackage()
        if (foreground == null || foreground == packageName) {
            return Snapshot(selfStatus, true, StatusPrefs.APP_LABEL, page)
        }
        val label = appLabel(foreground)
        return Snapshot(label, true, label, "")
    }

    /* ═══════════════ 系统状态 ═══════════════ */

    private fun isInteractive(): Boolean {
        return try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isInteractive ?: true
        } catch (e: Exception) {
            true
        }
    }

    private fun isKeyguardLocked(): Boolean {
        return try {
            val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            km?.isKeyguardLocked ?: false
        } catch (e: Exception) {
            false
        }
    }

    /**
     * 当前前台包名。
     *
     * 先用 queryEvents 找最后一条 MOVE_TO_FOREGROUND（最准：能反映刚切过去的应用）；
     * 拿不到再退到 queryUsageStats 里 lastTimeUsed 最大的那个。
     * 两条路都要求「使用情况访问」权限，没授权就返回本应用（等于不监听）。
     */
    private fun foregroundPackage(): String? {
        val usm = getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return null
        if (!hasUsageAccess()) return null

        val now = System.currentTimeMillis()
        @Suppress("DEPRECATION")
        val resumedType = UsageEvents.Event.MOVE_TO_FOREGROUND
        try {
            val events = usm.queryEvents(now - 10 * 60_000L, now)
            val event = UsageEvents.Event()
            var last: String? = null
            while (events.hasNextEvent()) {
                events.getNextEvent(event)
                if (event.eventType == resumedType) {
                    last = event.packageName
                }
            }
            if (!last.isNullOrBlank()) return last
        } catch (e: Exception) {
            Log.w(TAG, "queryEvents failed", e)
        }

        try {
            val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, now - 6 * 60 * 60_000L, now)
            val latest = stats?.maxByOrNull { it.lastTimeUsed }
            return latest?.packageName
        } catch (e: Exception) {
            Log.w(TAG, "queryUsageStats failed", e)
            return null
        }
    }

    private fun hasUsageAccess(): Boolean = StatusReportService.hasUsageAccess(this)

    /** 包名 → 桌面显示的应用名（拿不到就退回包名，绝不显示 null） */
    private fun appLabel(pkg: String): String {
        return try {
            val pm = packageManager
            val info: ApplicationInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getApplicationInfo(pkg, PackageManager.ApplicationInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(pkg, 0)
            }
            pm.getApplicationLabel(info).toString().take(24)
        } catch (e: Exception) {
            pkg.take(24)
        }
    }

    /* ═══════════════ HTTP ═══════════════ */

    private var failureReason: String = ""

    private fun post(prefs: SharedPreferences, snap: Snapshot): Boolean {
        failureReason = ""
        val secret = (prefs.getString(StatusPrefs.KEY_SECRET, "") ?: "").trim()
        if (secret.isEmpty()) {
            failureReason = "未填密钥"
            return false
        }
        val server = (prefs.getString(StatusPrefs.KEY_SERVER, "") ?: "")
            .ifBlank { StatusPrefs.DEFAULT_SERVER }
            .trimEnd('/')
        val deviceName = (prefs.getString(StatusPrefs.KEY_DEVICE_NAME, "") ?: "")
            .ifBlank { StatusPrefs.APP_LABEL }

        val payload = JSONObject().apply {
            put("secret", secret)
            put("id", StatusPrefs.DEVICE_ID)
            put("show_name", deviceName)
            put("using", snap.using)
            put("status", snap.status)
            // 服务端若支持两行排版就用这两个；只读 status 也不受影响
            put("fields", JSONObject().apply {
                put("app", snap.app)
                put("page", snap.page)
            })
        }.toString()

        var conn: HttpURLConnection? = null
        return try {
            val url = URL("$server/api/device/set")
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 6_000
                readTimeout = 8_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Accept", "application/json")
            }
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            if (code in 200..299) {
                true
            } else {
                failureReason = "HTTP $code"
                // 读掉错误流，避免连接泄漏
                runCatching { conn.errorStream?.close() }
                false
            }
        } catch (e: Exception) {
            failureReason = e.message?.take(80) ?: "网络不可达"
            Log.w(TAG, "post failed: $failureReason")
            false
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /* ═══════════════ 前台通知 ═══════════════ */

    private fun startForegroundSafely(): Boolean {
        return try {
            ensureChannel()
            val notification = buildNotification(lastStatus.ifBlank { StatusPrefs.APP_LABEL })
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIF_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                )
            } else {
                startForeground(NOTIF_ID, notification)
            }
            true
        } catch (e: Exception) {
            // Android 12+ 后台启动限制 / 通知被禁用时可能抛异常
            Log.w(TAG, "startForeground failed", e)
            false
        }
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "在线状态", NotificationManager.IMPORTANCE_MIN).apply {
            description = "把「正在干什么」同步到自建状态页；只报模块名，不报内容"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
            enableLights(false)
        }
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(statusText: String): Notification {
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pending = PendingIntent.getActivity(this, 1, launchIntent, pendingFlags)

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("在线状态同步中")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(pending)
            .build()
    }

    private fun updateNotification(statusText: String) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            nm.notify(NOTIF_ID, buildNotification(statusText))
        } catch (e: Exception) {
            // 通知权限被收回时忽略
        }
    }
}
