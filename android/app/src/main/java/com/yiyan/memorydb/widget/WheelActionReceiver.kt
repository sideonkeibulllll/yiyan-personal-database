package com.yiyan.memorydb.widget

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * 转盘小组件 · 按钮与跳字动作（v2.14.0）
 *
 * - ACTION_SWAP：切换下一个盘（盘序环形推进）
 * - ACTION_SPIN：启动跳字老虎机
 * - ACTION_HOP ：跳字中间态推进（由 AlarmManager 自唤醒，非用户点击）
 *
 * 全部为 App 进程内的本地操作（改 SharedPreferences 后重绘 RemoteViews），
 * 不依赖 MainActivity 存活；widgetId 通过 extra 传递。
 */
class WheelActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val widgetId = intent.getIntExtra(EXTRA_WIDGET_ID, -1)
        if (widgetId < 0) return
        when (intent.action) {
            ACTION_SWAP -> WheelWidget.swapNext(context, widgetId)
            ACTION_SPIN -> WheelWidget.startSpin(context, widgetId)
            ACTION_HOP -> WheelWidget.advanceHop(context, widgetId)
        }
    }

    companion object {
        const val ACTION_SWAP = "com.yiyan.memorydb.widget.WHEEL_SWAP"
        const val ACTION_SPIN = "com.yiyan.memorydb.widget.WHEEL_SPIN"
        const val ACTION_HOP = "com.yiyan.memorydb.widget.WHEEL_HOP"
        const val EXTRA_WIDGET_ID = "widget_id"
    }
}
