package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.util.TypedValue
import android.widget.RemoteViews
import com.yiyan.memorydb.R

/**
 * 时钟小组件（v2.16.0）· 第 6 个桌面橱窗形态
 *
 * - 仅显示时间 HH : mm : ss（强制 24 小时制，不指定字体）
 * - 时间由 TextClock 随系统每秒自更新 —— 无需 App 常驻，也不做周期刷新
 * - 字号按组件实际宽度离屏测量后显式设置（不依赖 launcher autoSize，杜绝 "xx:…" 截断）
 * - 三层背景按样式切换（样式键 "clock"，见 WidgetShared.applyWidgetBackground）
 */
object ClockWidget {
    /** 重绘全部时钟实例 */
    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, ClockWidgetProvider::class.java))
        if (ids.isEmpty()) return
        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_clock)
            WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_CLOCK)
            // v5.3.0：时间用主色 —— 时钟是唯一"纯强调件"的组件
            views.setTextColor(R.id.clock_time, WidgetShared.readTheme(context).accent)
            // 按实际宽度算最大容纳字号，显式下发（替代 layout autoSize）
            val textSize = WidgetShared.fitClockTextSize(context, mgr, id)
            views.setTextViewTextSize(R.id.clock_time, TypedValue.COMPLEX_UNIT_SP, textSize)
            mgr.updateAppWidget(id, views)
        }
    }
}
