package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/**
 * 时钟小组件 Provider（v2.16.0）：宽 1 高 2（任意尺寸自适应）。
 *
 * 注意：
 * - updatePeriodMillis=0（时间由 TextClock 自更新，无需周期刷新）
 * - 实现 onAppWidgetOptionsChanged：拖动改尺寸时重绘（保留背景样式）
 * - 无实例级状态，onDeleted 无需清理
 */
class ClockWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        ClockWidget.renderWidgets(context)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: android.os.Bundle
    ) {
        ClockWidget.renderWidgets(context)
    }
}
