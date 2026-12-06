package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/**
 * 转盘小组件 Provider（v2.14.0）：宽 1 高 2 竖条（任意尺寸自适应）。
 *
 * 注意：
 * - updatePeriodMillis=0（不做周期刷新；盘序由 App 侧同步驱动）
 * - 实现 onAppWidgetOptionsChanged：拖动改尺寸时即时重排（竖条/横条自适应）
 */
class WheelWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        WheelWidget.renderWidgets(context)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: android.os.Bundle
    ) {
        WheelWidget.renderWidgets(context)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        for (id in appWidgetIds) {
            WheelWidget.cleanup(context, id)
        }
    }
}
