package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.os.Bundle
import com.yiyan.memorydb.R

/** 桌面橱窗 · 带「换一张」的变体（右上角小按钮，点一下看下一张；布局按尺寸自适应） */
class MemoryWidgetRefreshProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        WidgetShared.renderMemoryInstances(context, MemoryWidgetRefreshProvider::class.java, true)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle
    ) {
        WidgetShared.renderMemoryInstances(context, MemoryWidgetRefreshProvider::class.java, true)
    }
}
