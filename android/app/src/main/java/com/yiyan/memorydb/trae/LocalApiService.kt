package com.yiyan.memorydb.trae

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat

/**
 * 本地 API 服务的前台保活（v7.0.3）
 *
 * ## 为什么非要一个前台服务
 *
 * DSH Go / ChatBox 发请求时，我们大概率在后台。Android 会把 cached process
 * 冻结（Doze / App Standby），socket 还在监听却没人处理 accept → 对面就是超时。
 * 挂一个 `dataSync` 前台服务，等于告诉系统「这个进程在给别的应用干活，别冻它」。
 *
 * ⚠️ 这里只负责保活，**不持有 ServerSocket** —— socket 在
 * {@link LocalHttpServerCore} 这个 object 上，与进程同寿命。Activity 重建时
 * 前台服务不会被重建，Socket 也就不该跟着掉。
 *
 * 通知栏是 Android 8+ 的硬要求（不透明的前台服务会被直接杀掉），
 * 所以这里必须有一条常驻通知，等级压到 LOW，不响不震。
 */
class LocalApiService : Service() {

    companion object {
        private const val TAG = "YiyanLocalApi"
        private const val CHANNEL_ID = "yiyan_local_api"
        private const val NOTIFICATION_ID = 4127

        /** 起服务（幂等：重复调用只是再通知一次 startForeground） */
        fun start(context: Context) {
            val intent = Intent(context, LocalApiService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (e: Exception) {
                // Android 12+ 从后台拉前台服务会被拦；此时服务起不来但不该炸 App
                Log.w(TAG, "前台服务启动失败: ${e.message}")
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, LocalApiService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "前台服务停止失败: ${e.message}")
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        startForeground(NOTIFICATION_ID, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 被系统回收后自动重建；重建时 LocalHttpServerCore 若还活着就继续用，
        // 若已死则由 JS 侧（设置页开关）重新 start
        return START_STICKY
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "本地 AI 端点",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "让其他应用（如 DSH Go）通过本机端口使用记忆库的 AI 能力"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("本地 AI 端点运行中")
            .setContentText("其他应用可通过 127.0.0.1 使用记忆库的模型")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setSilent(true)
            .build()
    }
}
