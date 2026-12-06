package com.yiyan.memorydb.widget

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * niko 挂件 · 按钮动作（v2.13.3）
 *
 * - ACTION_SWITCH_STATE：循环切换状态（摆动 → 静看 → 吸左 → 吸右）
 * - ACTION_POKE：静看时的互动（静看 → 暴击 → 眩晕 → 静看…）
 *
 * 全部为 App 进程内本地操作（改 SharedPreferences 后重绘 RemoteViews），
 * 不依赖 MainActivity 存活。
 */
class NikoActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val widgetId = intent.getIntExtra(EXTRA_WIDGET_ID, -1)
        if (widgetId < 0) return
        when (intent.action) {
            ACTION_SWITCH_STATE -> NikoWidget.switchState(context, widgetId)
            ACTION_POKE -> NikoWidget.poke(context, widgetId)
        }
    }

    companion object {
        const val ACTION_SWITCH_STATE = "com.yiyan.memorydb.widget.NIKO_SWITCH"
        const val ACTION_POKE = "com.yiyan.memorydb.widget.NIKO_POKE"
        const val EXTRA_WIDGET_ID = "widget_id"
    }
}
