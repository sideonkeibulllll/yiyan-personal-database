package com.yiyan.memorydb.widget

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** 「换一张」按钮的广播接收器：展示游标 +1 并重绘全部橱窗 */
class WidgetRefreshReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_REFRESH = "com.yiyan.memorydb.widget.REFRESH"
    }

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != ACTION_REFRESH) return
        val plan = WidgetShared.readPlan(context) ?: return
        WidgetShared.advanceDisplayIndex(context, plan)
        WidgetShared.renderAll(context)
    }
}
