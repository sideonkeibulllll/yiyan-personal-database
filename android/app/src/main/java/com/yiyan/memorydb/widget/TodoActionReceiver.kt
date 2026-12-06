package com.yiyan.memorydb.widget

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * 待办橱窗 · 按钮动作（v2.13.2）
 *
 * - ACTION_SWITCH_VIEW：循环切换视图（今天 → 有期 → 无期）
 * - ACTION_CYCLE_FOCUS：聚焦轮换（下一条成为放大的 hero）
 *
 * 全部为 App 进程内的本地操作（改 SharedPreferences 后重绘 RemoteViews），
 * 不依赖 MainActivity 存活；widgetId 通过 extra 传递（PendingIntent requestCode 按实例唯一化）。
 */
class TodoActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val widgetId = intent.getIntExtra(EXTRA_WIDGET_ID, -1)
        if (widgetId < 0) return
        when (intent.action) {
            ACTION_SWITCH_VIEW -> WidgetShared.switchTodoView(context, widgetId)
            ACTION_CYCLE_FOCUS -> WidgetShared.cycleTodoFocus(context, widgetId)
        }
    }

    companion object {
        const val ACTION_SWITCH_VIEW = "com.yiyan.memorydb.widget.SWITCH_VIEW"
        const val ACTION_CYCLE_FOCUS = "com.yiyan.memorydb.widget.CYCLE_FOCUS"
        const val EXTRA_WIDGET_ID = "widget_id"
    }
}
