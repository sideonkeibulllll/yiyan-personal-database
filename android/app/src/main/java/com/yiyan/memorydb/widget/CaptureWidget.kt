package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.widget.RemoteViews
import com.yiyan.memorydb.R

/**
 * 快速记录（v5.3.0）· 1×1
 *
 * 桌面 1×1 的位置最贵，所以这里只放一个动作：记一条。
 * 点一下走深链 `com.yiyan.memorydb://capture`，App 打开后直接聚焦输入框。
 *
 * 没有数据依赖，也不需要网络 —— 换主题时只需重画颜色。
 */
object CaptureWidget {
    private const val REQUEST_CODE_BASE = 1400

    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, CaptureWidgetProvider::class.java))
        if (ids.isEmpty()) return

        val theme = WidgetShared.readTheme(context)
        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_capture)
            WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_CAPTURE)
            views.setTextColor(R.id.capture_plus, theme.accent)
            views.setTextColor(R.id.capture_label, theme.meta)
            views.setOnClickPendingIntent(
                R.id.widget_root,
                WidgetShared.appPendingIntent(context, "capture", REQUEST_CODE_BASE + id),
            )
            mgr.updateAppWidget(id, views)
        }
    }
}
