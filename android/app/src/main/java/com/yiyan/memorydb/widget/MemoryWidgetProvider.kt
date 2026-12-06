package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.os.Bundle
import com.yiyan.memorydb.R

/** 桌面橱窗 · 基础卡片（无按钮，每天安静地换一张；布局按尺寸自适应） */
class MemoryWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        WidgetShared.renderMemoryInstances(context, MemoryWidgetProvider::class.java, false)
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle
    ) {
        // 桌面拖动改变尺寸 → 重新选择布局并渲染（v2.13.1 自适应）
        WidgetShared.renderMemoryInstances(context, MemoryWidgetProvider::class.java, false)
    }
}
