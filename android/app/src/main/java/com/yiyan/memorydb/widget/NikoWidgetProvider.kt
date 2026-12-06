package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/**
 * niko 挂件 Provider（v2.13.3）
 *
 * 注意：不实现 onAppWidgetOptionsChanged —— 动画是 fitCenter 等比缩放，
 * 系统会自动按新尺寸布局；主动重绘会打断/重置动画播放。
 */
class NikoWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        NikoWidget.renderWidgets(context)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        for (id in appWidgetIds) {
            NikoWidget.cleanup(context, id)
        }
    }
}
