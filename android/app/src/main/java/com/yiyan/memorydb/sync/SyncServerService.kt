package com.yiyan.memorydb.sync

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
 * 设备互通服务端 · 前台保活（v7.7.0）
 *
 * 对方设备发来同步请求时，本 App 很可能在后台。Android 会冻结 cached process，
 * 手机锁屏后 WiFi 芯片也可能休眠 —— 挂一个 `dataSync` 前台服务告诉系统
 * 「这个进程在给别的设备传数据，别冻它」。
 *
 * 与 LocalApiService 一样：**只负责保活，不持有 ServerSocket**
 * （socket 在 SyncHttpServerCore 这个 object 上，与进程同寿命）。
 */
class SyncServerService : Service() {

    companion object {
        private const val TAG = "YiyanSync"
        private const val CHANNEL_ID = "yiyan_sync_server"
        private const val NOTIFICATION_ID = 4128

        fun start(context: Context) {
            val intent = Intent(context, SyncServerService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (e: Exception) {
                // Android 12+ 从后台拉前台服务会被拦；服务起不来但不该炸 App
                Log.w(TAG, "前台服务启动失败: ${e.message}")
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, SyncServerService::class.java))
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
        // 被系统回收后自动重建；socket 若还活着就继续用，否则由 JS 侧（设置页开关）重新 start
        return START_STICKY
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "设备互通",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "让同一局域网内的其他设备与本机同步记忆库数据"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("设备互通服务运行中")
            .setContentText("其他设备可通过局域网连接本机同步数据")
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setSilent(true)
            .build()
    }
}
