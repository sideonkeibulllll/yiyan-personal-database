package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.os.Bundle

/**
 * 「今日 / 周视图 / 怕了么」三个概览组件的 Provider（v5.3.0）
 *
 * 三者共用同一份概览快照（overview_json），所以渲染入口都指向各自 object 的 renderWidgets，
 * 逻辑集中在 WidgetShared + 各自的 object 里，Provider 只负责转发。
 * 尺寸变化（onAppWidgetOptionsChanged）也要重绘 —— 布局里的字号/行数依赖实际高度。
 */

class TodayWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, mgr: AppWidgetManager, ids: IntArray) {
        TodayWidget.renderWidgets(context)
    }

    override fun onAppWidgetOptionsChanged(context: Context, mgr: AppWidgetManager, id: Int, newOptions: Bundle) {
        TodayWidget.renderWidgets(context)
    }
}

class WeekWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, mgr: AppWidgetManager, ids: IntArray) {
        WeekWidget.renderWidgets(context)
    }

    override fun onAppWidgetOptionsChanged(context: Context, mgr: AppWidgetManager, id: Int, newOptions: Bundle) {
        WeekWidget.renderWidgets(context)
    }
}

class WorryWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, mgr: AppWidgetManager, ids: IntArray) {
        WorryWidget.renderWidgets(context)
    }

    override fun onAppWidgetOptionsChanged(context: Context, mgr: AppWidgetManager, id: Int, newOptions: Bundle) {
        WorryWidget.renderWidgets(context)
    }
}

class CaptureWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, mgr: AppWidgetManager, ids: IntArray) {
        CaptureWidget.renderWidgets(context)
    }
}
