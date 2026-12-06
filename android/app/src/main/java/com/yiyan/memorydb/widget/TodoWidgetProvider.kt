package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.os.Bundle

/**
 * 待办橱窗（v2.13.2）：三视图（今天 / 有期 / 无期）+ 双 chip 按钮 + 文本流直铺；
 * 尺寸变化与数据同步都会触发重绘（行数按实际高度动态计算）。
 */
class TodoWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        WidgetShared.renderTodoWidgets(context)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle
    ) {
        WidgetShared.renderTodoWidgets(context)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        // 清理每实例的视图 / 聚焦状态
        for (id in appWidgetIds) {
            WidgetShared.cleanupTodoState(context, id)
        }
    }
}
