package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * 桌面橱窗 · JS 桥（v2.13.1）
 *
 * 与 JS 侧 src/services/widgetService.ts 的 YiyanWidgetPlugin 接口对齐：
 *   setPlan(plan) / getPlan()        记忆卡片展示计划
 *   setTodo(snapshot) / getTodo()    待办快照
 *   getStatus()                      三类实例数量
 *   refreshAll()                     全量重绘（不改数据）
 *
 * 注册方式：MainActivity.onCreate 中 registerPlugin(WidgetBridgePlugin::class.java)
 */
@CapacitorPlugin(name = "YiyanWidget")
class WidgetBridgePlugin : Plugin() {

    @PluginMethod
    fun setPlan(call: PluginCall) {
        val plan = call.getString("plan")
        if (plan.isNullOrEmpty()) {
            call.reject("plan is required")
            return
        }
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(WidgetShared.KEY_PLAN, plan)
            .putInt(WidgetShared.KEY_DISPLAY_INDEX, 0)
            .putInt(WidgetShared.KEY_LAST_BASE, 0)
            .apply()
        WidgetShared.renderMemoryWidgets(context)
        call.resolve()
    }

    @PluginMethod
    fun getPlan(call: PluginCall) {
        val raw = context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(WidgetShared.KEY_PLAN, null)
        call.resolve(JSObject().put("plan", raw))
    }

    @PluginMethod
    fun setTodo(call: PluginCall) {
        val snapshot = call.getString("snapshot")
        if (snapshot.isNullOrEmpty()) {
            call.reject("snapshot is required")
            return
        }
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(WidgetShared.KEY_TODO, snapshot)
            .apply()
        WidgetShared.renderTodoWidgets(context)
        call.resolve()
    }

    @PluginMethod
    fun getTodo(call: PluginCall) {
        val raw = context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(WidgetShared.KEY_TODO, null)
        call.resolve(JSObject().put("snapshot", raw))
    }

    @PluginMethod
    fun setWheelPlan(call: PluginCall) {
        val plan = call.getString("plan")
        if (plan.isNullOrEmpty()) {
            call.reject("plan is required")
            return
        }
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(WidgetShared.KEY_WHEEL_PLAN, plan)
            .apply()
        WheelWidget.renderWidgets(context)
        call.resolve()
    }

    @PluginMethod
    fun getWheelPlan(call: PluginCall) {
        val raw = context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(WidgetShared.KEY_WHEEL_PLAN, null)
        call.resolve(JSObject().put("plan", raw))
    }

    /**
     * 读取并清空「原生转动结果」（App 补写 history 用）。
     * 原子：读取后立即移除，避免同一结果被消费两次。
     */
    @PluginMethod
    fun takeWheelResult(call: PluginCall) {
        val prefs = context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(WidgetShared.KEY_WHEEL_PENDING, null)
        if (raw != null) {
            prefs.edit().remove(WidgetShared.KEY_WHEEL_PENDING).apply()
        }
        call.resolve(JSObject().put("pending", raw))
    }

    /**
     * 写入各组件背景样式（v2.15.0）：JSON `{"memory":"default","memoryRefresh":"blend",...}`。
     * 与 JS 侧 types 的 WidgetStyleTarget 对齐；写入后全量重绘（含 niko）。
     *
     * v2.16.0 追加 nikoClock：niko 挂件是否在底层叠一个大号时钟（与背景样式不互斥）。
     */
    @PluginMethod
    fun setStyles(call: PluginCall) {
        val styles = call.getString("styles")
        if (styles.isNullOrEmpty()) {
            call.reject("styles is required")
            return
        }
        val nikoClock = call.getBoolean("nikoClock", false) ?: false
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(WidgetShared.KEY_STYLES, styles)
            .putBoolean(WidgetShared.KEY_NIKO_CLOCK, nikoClock)
            .apply()
        WidgetShared.renderAllForStyleChange(context)
        call.resolve()
    }

    /**
     * 写入桌面配色（v5.3.0）：JSON `{accent,title,body,meta,divider,chipBg}`（#AARRGGBB）。
     * 由 JS 按 App 当前主题算好；写入后全量重绘 —— 所有组件的文字与强调色都从这一个包取。
     */
    @PluginMethod
    fun setTheme(call: PluginCall) {
        val theme = call.getString("theme")
        if (theme.isNullOrEmpty()) {
            call.reject("theme is required")
            return
        }
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(WidgetShared.KEY_THEME, theme)
            .apply()
        WidgetShared.renderAllForStyleChange(context)
        call.resolve()
    }

    /** 写入概览快照（v5.3.0）：「今日 / 周视图 / 怕了么」三个组件共用 */
    @PluginMethod
    fun setOverview(call: PluginCall) {
        val snapshot = call.getString("snapshot")
        if (snapshot.isNullOrEmpty()) {
            call.reject("snapshot is required")
            return
        }
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(WidgetShared.KEY_OVERVIEW, snapshot)
            .apply()
        WidgetShared.renderOverviewWidgets(context)
        call.resolve()
    }

    @PluginMethod
    fun getOverview(call: PluginCall) {
        val raw = context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(WidgetShared.KEY_OVERVIEW, null)
        call.resolve(JSObject().put("snapshot", raw))
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        val mgr = AppWidgetManager.getInstance(context)
        fun count(cls: Class<*>) = mgr.getAppWidgetIds(ComponentName(context, cls)).size
        call.resolve(
            JSObject()
                .put("baseCount", count(MemoryWidgetProvider::class.java))
                .put("refreshCount", count(MemoryWidgetRefreshProvider::class.java))
                .put("todoCount", count(TodoWidgetProvider::class.java))
                .put("wheelCount", count(WheelWidgetProvider::class.java))
                .put("clockCount", count(ClockWidgetProvider::class.java))
                .put("nikoCount", count(NikoWidgetProvider::class.java))
                // v5.3.0 概览四件套
                .put("todayCount", count(TodayWidgetProvider::class.java))
                .put("weekCount", count(WeekWidgetProvider::class.java))
                .put("worryCount", count(WorryWidgetProvider::class.java))
                .put("captureCount", count(CaptureWidgetProvider::class.java))
        )
    }

    @PluginMethod
    fun refreshAll(call: PluginCall) {
        WidgetShared.renderAll(context)
        call.resolve()
    }
}
