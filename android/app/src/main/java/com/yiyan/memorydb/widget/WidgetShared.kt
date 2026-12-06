package com.yiyan.memorydb.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import com.yiyan.memorydb.R
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

/**
 * 桌面橱窗 · 共享逻辑（v2.13.3）
 *
 * 展示计划 / 待办快照的 JSON 结构与 JS 侧 src/utils/widgetPlan.ts 对齐 —— 改结构必须两边同步。
 * SharedPreferences（yiyan_widget）：
 *  - plan_json        记忆卡片展示计划（14 天）
 *  - todo_json        待办快照（三视图 v2：today / timed / untimed）
 *  - display_index    当前展示游标（「换一张」推进）
 *  - last_base_index  上次算得的基准索引（跨天自动回到今天）
 *  - todo_view_<id>   待办橱窗 · 当前视图（0=今天 1=有期 2=无期）
 *  - todo_focus_<id>  待办橱窗 · 聚焦游标（「聚焦」按钮轮换放大）
 *
 * 自适应：
 *  - 记忆卡片（v2.13.1 起）：按高度切换「标准 / 大版」布局；
 *    v2.13.2 起正文 maxLines 按实际高度动态计算
 *    （TextView.setMaxLines 带 @RemotableViewMethod 注解，属官方支持的远程调用）
 *  - 待办橱窗（v2.13.2）：小列表为 5 条标题文本流直铺，超出可用高度直接截断；
 *    若「完全截掉（一个字都没露出）」的条数 ≥2 —— 收紧每条至多 3 行重试 → 2 行 → 1 行，
 *    只截掉 ≤1 条即接受（「聚焦」轮换能把它送上去）。
 *  - 待办橱窗（v2.13.3）：双 chip 移到右下角（hero 独占整行）；紧凑模式
 *    （高度 < TODO_COMPACT_MIN_HEIGHT_DP，约 1 格高）隐藏小列表，仅保留 hero + 按钮。
 */
object WidgetShared {
    const val PREFS_NAME = "yiyan_widget"
    const val KEY_PLAN = "plan_json"
    const val KEY_TODO = "todo_json"
    const val KEY_DISPLAY_INDEX = "display_index"
    const val KEY_LAST_BASE = "last_base_index"

    /** 转盘小组件（v2.14.0）：盘计划 + 原生转动结果待回传 */
    const val KEY_WHEEL_PLAN = "wheel_plan_json"
    const val KEY_WHEEL_PENDING = "wheel_pending_result_json"

    /**
     * 各组件背景样式（v2.15.0）：JSON `{"memory":"default","memoryRefresh":"blend",...}`。
     * 键与 JS 侧 types 的 WidgetStyleTarget 对齐；值非 "blend" 一律按 default 处理。
     */
    const val KEY_STYLES = "widget_styles_json"

    /**
     * 桌面配色（v5.3.0）：JSON `{accent,title,body,meta,divider,chipBg}`，值均为 #AARRGGBB。
     * 由 JS 侧 utils/widgetPlan.buildWidgetTheme 按 App 当前主题算好下发 —— 原生不做任何推导。
     * 背景不参与：三档样式本身就是"和壁纸的关系"，染底会让透亮/极致透明失去意义。
     */
    const val KEY_THEME = "widget_theme_json"

    /** 概览快照（v5.3.0）：「今日 / 周视图 / 怕了么」三个组件共用 */
    const val KEY_OVERVIEW = "overview_json"

    /**
     * niko 挂件 · 是否在底层叠一个大号时钟（v2.16.0）。
     * 与背景样式**不互斥**：可单独开关，和 default/blend/ultra 任意组合。
     */
    const val KEY_NIKO_CLOCK = "niko_clock_enabled"

    /* 样式键（与 JS WidgetStyleTarget 对齐） */
    const val STYLE_MEMORY = "memory"
    const val STYLE_MEMORY_REFRESH = "memoryRefresh"
    const val STYLE_TODO = "todo"
    const val STYLE_NIKO = "niko"
    const val STYLE_WHEEL = "wheel"
    const val STYLE_CLOCK = "clock"
    /** v5.3.0 新增：今日 / 周视图 / 怕了么 / 快速记录 */
    const val STYLE_TODAY = "today"
    const val STYLE_WEEK = "week"
    const val STYLE_WORRY = "worry"
    const val STYLE_CAPTURE = "capture"

    /** 超过该高度（dp）使用「大版」记忆卡片布局 */
    private const val LARGE_MIN_HEIGHT = 200

    /** 深链 scheme（与 AndroidManifest 的 intent-filter / strings.xml 一致） */
    const val DEEP_LINK_SCHEME = "com.yiyan.memorydb"

    /** 待办视图循环顺序（与 JS TodoViewId 对齐：今天 → 有期 → 无期） */
    private val TODO_VIEW_NAMES = arrayOf("今天", "有期", "无期")
    private val TODO_VIEW_KEYS = arrayOf("today", "timed", "untimed")

    /** 待办小列表字号（sp；与 widget_todo.xml 的 todo_list_text 一致） */
    private const val TODO_LIST_SIZE_SP = 13f

    /** 紧凑模式阈值（dp；约 1 格高）：低于此高度隐藏小列表 + 分隔线，仅保留 hero + 按钮（v2.13.3 / 分隔线 v2.16.0） */
    private const val TODO_COMPACT_MIN_HEIGHT_DP = 180

    data class PlanItem(
        val at: Long,
        val entryId: String,
        val title: String,
        val body: String,
    )

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /* ═══════════ 记忆卡片 · 计划 ═══════════ */

    /** 读取计划（无计划 / 结构非法 → null） */
    fun readPlan(context: Context): List<PlanItem>? {
        val raw = prefs(context).getString(KEY_PLAN, null) ?: return null
        return try {
            val obj = JSONObject(raw)
            if (obj.optInt("version") != 1) return null
            val arr = obj.optJSONArray("items") ?: return null
            val list = ArrayList<PlanItem>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                list.add(
                    PlanItem(
                        at = o.optLong("at", 0L),
                        entryId = o.optString("entryId", ""),
                        title = o.optString("title", ""),
                        body = o.optString("body", ""),
                    )
                )
            }
            list.ifEmpty { null }
        } catch (e: Exception) {
            null
        }
    }

    /**
     * 基准索引：最后一个 at <= now 的项；都未生效时取 0。
     * v2.16.0：一天多条候选（10 条同日 at）时，回退到该「生效日」的第一条
     * ——否则会落到当天最后一条（默认展示应该是第 1 条）。
     */
    fun baseIndex(plan: List<PlanItem>, now: Long): Int {
        var idx = 0
        for (i in plan.indices) {
            if (plan[i].at <= now) idx = i else break
        }
        while (idx > 0 && plan[idx - 1].at == plan[idx].at) idx--
        return idx
    }

    /**
     * 解析当前应展示的索引：
     * - 时间推进到新的一天（baseIndex 变化）→ 游标回到基准（跨天自动回到「今天该看的」）
     * - 「换一张」的游标由 advanceDisplayIndex 单独推进（同一天内保持）
     */
    fun resolveDisplayIndex(context: Context, plan: List<PlanItem>): Int {
        val base = baseIndex(plan, System.currentTimeMillis())
        val p = prefs(context)
        val lastBase = p.getInt(KEY_LAST_BASE, -1)
        var display = p.getInt(KEY_DISPLAY_INDEX, 0)
        if (base != lastBase) {
            display = base
            p.edit().putInt(KEY_DISPLAY_INDEX, display).putInt(KEY_LAST_BASE, base).apply()
        }
        return display.coerceIn(0, plan.size - 1)
    }

    /** 「换一张」：游标 +1，到末尾回绕到第一张（可无限循环，v2.16.0） */
    fun advanceDisplayIndex(context: Context, plan: List<PlanItem>): Int {
        val next = (resolveDisplayIndex(context, plan) + 1) % plan.size
        prefs(context).edit().putInt(KEY_DISPLAY_INDEX, next).apply()
        return next
    }

    /* ═══════════ 待办快照 ═══════════ */

    /** 读取待办快照（无快照 / 非 v2 结构 → null，等 App 打开后重写） */
    fun readTodoSnapshot(context: Context): JSONObject? {
        val raw = prefs(context).getString(KEY_TODO, null) ?: return null
        return try {
            JSONObject(raw).takeIf { it.optInt("version") == 2 }
        } catch (e: Exception) {
            null
        }
    }

    /** 快照是否「今天」生成（跨天降级判断） */
    private fun snapshotIsToday(snapshot: JSONObject): Boolean {
        return snapshot.optString("dateKey", "") == todayKey()
    }

    private fun todayKey(): String {
        val c = Calendar.getInstance()
        val m = c.get(Calendar.MONTH) + 1
        val d = c.get(Calendar.DAY_OF_MONTH)
        val mm = if (m < 10) "0$m" else "$m"
        val dd = if (d < 10) "0$d" else "$d"
        return "${c.get(Calendar.YEAR)}-$mm-$dd"
    }

    /* ═══════════ 待办状态（每实例） ═══════════ */

    private fun todoViewKey(widgetId: Int) = "todo_view_$widgetId"
    private fun todoFocusKey(widgetId: Int) = "todo_focus_$widgetId"

    /** 删除实例时清理状态键（TodoWidgetProvider.onDeleted 调用） */
    fun cleanupTodoState(context: Context, widgetId: Int) {
        prefs(context).edit().remove(todoViewKey(widgetId)).remove(todoFocusKey(widgetId)).apply()
    }

    /** 「视图」按钮：循环切换 今天 → 有期 → 无期 */
    fun switchTodoView(context: Context, widgetId: Int) {
        val p = prefs(context)
        val next = (p.getInt(todoViewKey(widgetId), 0) + 1) % TODO_VIEW_KEYS.size
        p.edit().putInt(todoViewKey(widgetId), next).apply()
        renderTodoWidgets(context)
    }

    /** 「聚焦」按钮：轮换放大下一条（渲染时按当前视图条数取模回绕） */
    fun cycleTodoFocus(context: Context, widgetId: Int) {
        val p = prefs(context)
        p.edit().putInt(todoFocusKey(widgetId), p.getInt(todoFocusKey(widgetId), 0) + 1).apply()
        renderTodoWidgets(context)
    }

    /* ═══════════ 尺寸与文本测量工具 ═══════════ */

    private fun isLandscape(context: Context): Boolean =
        context.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE

    /**
     * 小组件实际尺寸（dp）。
     * Android 惯例对调：竖屏 w=MIN_WIDTH / h=MAX_HEIGHT；横屏 w=MAX_WIDTH / h=MIN_HEIGHT。
     */
    private fun widgetSizeDp(context: Context, mgr: AppWidgetManager, widgetId: Int): Pair<Int, Int> {
        return try {
            val o = mgr.getAppWidgetOptions(widgetId)
            val minW = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0)
            val maxW = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 0)
            val minH = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0)
            val maxH = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0)
            if (isLandscape(context)) {
                Pair(maxOf(maxW, 80), maxOf(minH, 80))
            } else {
                Pair(maxOf(minW, 80), maxOf(maxH, 80))
            }
        } catch (e: Exception) {
            Pair(110, 110)
        }
    }

    private fun spToPx(context: Context, sp: Float): Float =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, context.resources.displayMetrics)

    /** 单行高度（px）：字号 sp 的 fontSpacing × 行距倍数（与 TextView 渲染口径一致） */
    private fun lineHeightPx(context: Context, sizeSp: Float, mult: Float = 1f): Float {
        val paint = TextPaint()
        paint.textSize = spToPx(context, sizeSp)
        return paint.fontSpacing * mult
    }

    /** 构建离屏 StaticLayout（与 TextView 同一排布引擎；旧构造器兼容 minSdk 22） */
    @Suppress("DEPRECATION")
    private fun buildLayout(context: Context, text: String, sizeSp: Float, widthPx: Int): StaticLayout {
        val paint = TextPaint()
        paint.textSize = spToPx(context, sizeSp)
        return StaticLayout(
            text, paint, widthPx, Layout.Alignment.ALIGN_NORMAL, 1.0f, 0.0f, true,
        )
    }

    /** 精确测量文本在给定宽度下的折行数 */
    private fun measuredLineCount(context: Context, text: String, sizeSp: Float, widthPx: Int): Int {
        if (text.isEmpty() || widthPx <= 0) return 1
        return maxOf(buildLayout(context, text, sizeSp, widthPx).lineCount, 1)
    }

    /** 把文本裁剪到最多 cap 行（行边界精确到字符） */
    private fun clipTextToLines(context: Context, text: String, cap: Int, sizeSp: Float, widthPx: Int): String {
        if (cap <= 0 || text.isEmpty() || widthPx <= 0) return ""
        val layout = buildLayout(context, text, sizeSp, widthPx)
        if (layout.lineCount <= cap) return text
        val end = layout.getLineEnd(cap - 1).coerceAtMost(text.length)
        return text.substring(0, end).trimEnd()
    }

    /* ═══════════ 样式（v2.15.0） ═══════════ */

    /** 样式取值（与 JS WidgetStyle 对齐） */
    private const val STYLE_VALUE_DEFAULT = "default"
    private const val STYLE_VALUE_BLEND = "blend"
    private const val STYLE_VALUE_ULTRA = "ultra"

    /**
     * 读取某组件的样式值。
     * 无样式 JSON / 结构非法 / 值不认识 → "default"（现有不透明底）。
     */
    private fun readStyle(context: Context, key: String): String {
        val raw = prefs(context).getString(KEY_STYLES, null) ?: return STYLE_VALUE_DEFAULT
        return try {
            when (val v = JSONObject(raw).optString(key, STYLE_VALUE_DEFAULT)) {
                STYLE_VALUE_BLEND, STYLE_VALUE_ULTRA -> v
                else -> STYLE_VALUE_DEFAULT
            }
        } catch (e: Exception) {
            STYLE_VALUE_DEFAULT
        }
    }

    /**
     * 按组件样式切换背景层。
     *
     * 布局中固定放了三个全尺寸背景层（空 TextView，RemoteViews 白名单控件）：
     * `widget_bg_default`（@drawable/widget_bg）/ `widget_bg_blend`（@drawable/widget_bg_blend）
     * / `widget_bg_ultra`（@drawable/widget_bg_ultra）。按样式只显示其中一个。
     * 用 setViewVisibility 切换 —— 不用 setBackgroundResource 反射（非 @RemotableViewMethod）。
     */
    fun applyWidgetBackground(context: Context, views: RemoteViews, key: String) {
        val style = readStyle(context, key)
        views.setViewVisibility(R.id.widget_bg_default, if (style == STYLE_VALUE_DEFAULT) View.VISIBLE else View.GONE)
        views.setViewVisibility(R.id.widget_bg_blend, if (style == STYLE_VALUE_BLEND) View.VISIBLE else View.GONE)
        views.setViewVisibility(R.id.widget_bg_ultra, if (style == STYLE_VALUE_ULTRA) View.VISIBLE else View.GONE)
    }

    /* ═══════════ 桌面配色（v5.3.0） ═══════════ */

    /**
     * 桌面配色。值全部由 JS 算好，这里只负责解析。
     * 没下发过（老版本升级上来）时用原来那套琥珀 —— 界面与升级前一致。
     */
    data class Theme(
        val accent: Int,
        /** 标题：主色的浅档（超透明模式下要能压在浅壁纸上） */
        val title: Int,
        val body: Int,
        val meta: Int,
        val divider: Int,
        val chipBg: Int,
    )

    private val DEFAULT_THEME = Theme(
        accent = 0xFFFAC775.toInt(),
        title = 0xFFFAC775.toInt(),
        body = 0xFFEF9F27.toInt(),
        meta = 0xFFBA7517.toInt(),
        divider = 0x33EF9F27,
        chipBg = 0x1AEF9F27,
    )

    fun readTheme(context: Context): Theme {
        val raw = prefs(context).getString(KEY_THEME, null) ?: return DEFAULT_THEME
        return try {
            val o = JSONObject(raw)
            Theme(
                accent = parseColor(o.optString("accent", ""), DEFAULT_THEME.accent),
                title = parseColor(o.optString("title", ""), DEFAULT_THEME.title),
                body = parseColor(o.optString("body", ""), DEFAULT_THEME.body),
                meta = parseColor(o.optString("meta", ""), DEFAULT_THEME.meta),
                divider = parseColor(o.optString("divider", ""), DEFAULT_THEME.divider),
                chipBg = parseColor(o.optString("chipBg", ""), DEFAULT_THEME.chipBg),
            )
        } catch (e: Exception) {
            DEFAULT_THEME
        }
    }

    /** 颜色解析兜底：坏值不让整块组件塌成透明 */
    private fun parseColor(value: String, fallback: Int): Int {
        if (value.isEmpty()) return fallback
        return try {
            Color.parseColor(value)
        } catch (e: Exception) {
            fallback
        }
    }

    /* ═══════════ 概览快照（v5.3.0） ═══════════ */

    /** 概览（与 JS 侧 utils/widgetPlan 的 WidgetOverview 对齐） */
    data class Overview(
        val dateKey: String,
        val todayEntries: Int,
        val todayTodoPending: Int,
        val todayTodoTotal: Int,
        val weekCounts: IntArray,
        val weekDays: IntArray,
        val worryDraft: String,
        val worryTotal: Int,
    )

    /** 读取概览（无 / 结构错 / 不是今天 → null，调用方显示「打开应用」态） */
    fun readOverview(context: Context): Overview? {
        val raw = prefs(context).getString(KEY_OVERVIEW, null) ?: return null
        return try {
            val o = JSONObject(raw)
            if (o.optInt("version") != 1) return null
            val wc = o.optJSONArray("weekCounts") ?: JSONArray()
            val wd = o.optJSONArray("weekDays") ?: JSONArray()
            val counts = IntArray(wc.length()) { wc.optInt(it, 0) }
            val days = IntArray(wd.length()) { wd.optInt(it, 0) }
            Overview(
                dateKey = o.optString("dateKey", ""),
                todayEntries = o.optInt("todayEntries", 0),
                todayTodoPending = o.optInt("todayTodoPending", 0),
                todayTodoTotal = o.optInt("todayTodoTotal", 0),
                weekCounts = counts,
                weekDays = days,
                worryDraft = o.optString("worryDraft", ""),
                worryTotal = o.optInt("worryTotal", 0),
            )
        } catch (e: Exception) {
            null
        }
    }

    /** 概览是不是"今天"的（跨天要显示「打开应用」，不能把昨天的数字挂到今天） */
    fun isOverviewToday(overview: Overview, now: Long): Boolean {
        val c = Calendar.getInstance().apply { timeInMillis = now }
        val key = String.format(
            Locale.US,
            "%04d-%02d-%02d",
            c.get(Calendar.YEAR),
            c.get(Calendar.MONTH) + 1,
            c.get(Calendar.DAY_OF_MONTH),
        )
        return overview.dateKey == key
    }

    /** niko 挂件是否显示底层时钟（v2.16.0；默认关） */
    fun isNikoClockEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_NIKO_CLOCK, false)

    /**
     * 时钟组件 · 按实际宽度测量并用 [RemoteViews.setTextViewTextSize] 显式设置字号。
     *
     * 问题：layout 里的 autoSize 在部分 launcher 上不生效 → 组件过小时出现 "xx:…" 截断。
     * 解决：离屏测量 "00 : 00 : 00"（含秒、最宽情况）在可用宽度内单行放得下的最大字号，
     * 由 ClockWidget 调 setTextViewTextSize 下发。
     * 高度不足时再按高度上限收窄（保证不被竖裁剪）。
     */
    fun fitClockTextSize(context: Context, mgr: AppWidgetManager, widgetId: Int): Float {
        val (wDp, hDp) = widgetSizeDp(context, mgr, widgetId)
        val density = context.resources.displayMetrics.density
        // layout 里左右各 6dp padding
        val availWidthPx = ((wDp - 12f).coerceAtLeast(0f) * density).toInt()
        val availHeightPx = (hDp * density).toInt()
        val sample = "00 : 00 : 00"
        // 从大到小试（granularity 2sp）
        val sizes = (48 downTo 10 step 2).toList()
        var best = 10f
        for (s in sizes) {
            if (measuredLineCount(context, sample, s.toFloat(), availWidthPx) <= 1 &&
                lineHeightPx(context, s.toFloat()) <= availHeightPx
            ) {
                best = s.toFloat()
                break
            }
        }
        return best
    }

    /* ═══════════ 渲染入口 ═══════════ */

    /** 全量重绘（记忆卡片两种形态 + 待办橱窗 + 转盘组件 + 时钟组件 + 概览三件套） */
    fun renderAll(context: Context) {
        renderMemoryWidgets(context)
        renderTodoWidgets(context)
        WheelWidget.renderWidgets(context)
        ClockWidget.renderWidgets(context)
        renderOverviewWidgets(context)
    }

    /** 概览类组件重绘（v5.3.0）：今日 / 周视图 / 怕了么 / 快速记录 */
    fun renderOverviewWidgets(context: Context) {
        TodayWidget.renderWidgets(context)
        WeekWidget.renderWidgets(context)
        WorryWidget.renderWidgets(context)
        CaptureWidget.renderWidgets(context)
    }

    /**
     * 样式变更后的全量重绘（v2.15.0）：renderAll + niko 挂件。
     * niko 平时不参与 refreshAll 重绘（会被重置动画），但样式变更必须重绘才能换底，
     * 故单列此入口，仅在样式下发时调用。
     */
    fun renderAllForStyleChange(context: Context) {
        renderAll(context)
        NikoWidget.renderWidgets(context)
    }

    /** 重绘记忆卡片（基础版 + 换一张版） */
    fun renderMemoryWidgets(context: Context) {
        renderMemoryInstances(context, MemoryWidgetProvider::class.java, false)
        renderMemoryInstances(context, MemoryWidgetRefreshProvider::class.java, true)
    }

    /** 重绘待办橱窗（三视图 + 文本流） */
    fun renderTodoWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, TodoWidgetProvider::class.java))
        if (ids.isEmpty()) return
        val snapshot = readTodoSnapshot(context)
        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_todo)
            fillTodoViews(context, mgr, id, views, snapshot)
            mgr.updateAppWidget(id, views)
        }
    }

    /** 重绘某种记忆卡片形态的全部实例（布局与正文行数按高度自适应） */
    fun renderMemoryInstances(context: Context, cls: Class<*>, isRefresh: Boolean) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, cls))
        if (ids.isEmpty()) return
        val plan = readPlan(context)
        for (id in ids) {
            val large = isLargeWidget(context, mgr, id)
            val layoutId = memoryLayoutId(isRefresh, large)
            val views = RemoteViews(context.packageName, layoutId)
            fillMemoryViews(context, mgr, id, views, isRefresh, large, plan)
            mgr.updateAppWidget(id, views)
        }
    }

    /** 按高度判断是否使用「大版」记忆卡片布局 */
    private fun isLargeWidget(context: Context, mgr: AppWidgetManager, widgetId: Int): Boolean {
        val (_, h) = widgetSizeDp(context, mgr, widgetId)
        return h >= LARGE_MIN_HEIGHT
    }

    private fun memoryLayoutId(isRefresh: Boolean, large: Boolean): Int {
        return when {
            isRefresh && large -> R.layout.widget_memory_refresh_large
            isRefresh -> R.layout.widget_memory_refresh
            large -> R.layout.widget_memory_large
            else -> R.layout.widget_memory
        }
    }

    /**
     * 记忆卡片正文行数：按实际高度与字号动态计算（v2.13.2 无级自适应）。
     * 保守向下取整（floor），宁可少显示半行也不出现半行裁剪。
     */
    private fun memoryBodyMaxLines(context: Context, mgr: AppWidgetManager, widgetId: Int, isLarge: Boolean): Int {
        val (_, hDp) = widgetSizeDp(context, mgr, widgetId)
        val density = context.resources.displayMetrics.density
        val padDp = if (isLarge) 20f else 16f
        val titleSize = if (isLarge) 13f else 12f
        val footerSize = if (isLarge) 12f else 11f
        val bodyMarginDp = if (isLarge) 8f else 6f
        val footerMarginDp = 8f
        // 固定开销（px）：上下 padding + 标题行 + 签名行 + 两个 margin
        val fixedPx = (padDp * 2 + bodyMarginDp + footerMarginDp) * density +
            lineHeightPx(context, titleSize) + lineHeightPx(context, footerSize)
        val lineH = lineHeightPx(context, if (isLarge) 16f else 15f, if (isLarge) 1.3f else 1.25f)
        val availablePx = hDp * density - fixedPx
        val lines = (availablePx / lineH).toInt()
        return lines.coerceIn(2, 60)
    }

    /** 填充记忆卡片（四种布局共用 title / body / footer / root 的 id） */
    private fun fillMemoryViews(
        context: Context,
        mgr: AppWidgetManager,
        widgetId: Int,
        views: RemoteViews,
        isRefresh: Boolean,
        isLarge: Boolean,
        plan: List<PlanItem>?,
    ) {
        applyWidgetBackground(context, views, if (isRefresh) STYLE_MEMORY_REFRESH else STYLE_MEMORY)
        // v5.3.0：跟随 App 主题（标题=主色浅档 / 正文=文字主色 / 脚注=三级字）
        val theme = readTheme(context)
        views.setTextColor(R.id.widget_title, theme.title)
        views.setTextColor(R.id.widget_body, theme.body)
        views.setTextColor(R.id.widget_footer, theme.meta)
        val item = plan?.let { it[resolveDisplayIndex(context, it)] }
        if (item == null) {
            views.setTextViewText(R.id.widget_title, "记忆库")
            views.setTextViewText(R.id.widget_body, "轻触打开，收一封新的记忆来信")
            views.setOnClickPendingIntent(R.id.widget_root, openAppPendingIntent(context, null))
        } else {
            views.setTextViewText(R.id.widget_title, item.title)
            views.setTextViewText(R.id.widget_body, item.body)
            views.setOnClickPendingIntent(R.id.widget_root, openAppPendingIntent(context, item.entryId))
        }
        if (isRefresh) {
            views.setOnClickPendingIntent(R.id.widget_refresh_btn, refreshPendingIntent(context))
        }
        // v2.13.2：正文行数按实际尺寸动态设置（setMaxLines 为 @RemotableViewMethod 官方支持）
        views.setInt(R.id.widget_body, "setMaxLines", memoryBodyMaxLines(context, mgr, widgetId, isLarge))
    }

    /**
     * 填充待办橱窗：
     * - 双 chip：当前视图名（点击循环切换）+「聚焦」（点击轮换放大下一条），均为本地广播、不依赖 App 进程
     * - hero：聚焦游标指向的条目；小列表：其余标题文本流直铺（收紧规则见 buildTodoListText）
     * - 空态 / 跨天降级：三视图各自的温柔提示
     */
    private fun fillTodoViews(
        context: Context,
        mgr: AppWidgetManager,
        widgetId: Int,
        views: RemoteViews,
        snapshot: JSONObject?,
    ) {
        applyWidgetBackground(context, views, STYLE_TODO)
        // v5.3.0：跟随 App 主题
        val todoTheme = readTheme(context)
        views.setTextColor(R.id.todo_hero_title, todoTheme.title)
        views.setTextColor(R.id.todo_hero_meta, todoTheme.meta)
        views.setTextColor(R.id.todo_list_text, todoTheme.body)
        views.setTextColor(R.id.todo_chip_view, todoTheme.title)
        views.setTextColor(R.id.todo_chip_focus, todoTheme.title)
        views.setInt(R.id.todo_divider, "setBackgroundColor", todoTheme.divider)
        // 整个组件点击 → 打开待办页
        views.setOnClickPendingIntent(R.id.widget_root, openTodoPendingIntent(context))

        // 双 chip 按钮
        val p = prefs(context)
        val size = TODO_VIEW_KEYS.size
        val viewIdx = ((p.getInt(todoViewKey(widgetId), 0) % size) + size) % size
        views.setTextViewText(R.id.todo_chip_view, TODO_VIEW_NAMES[viewIdx])
        views.setOnClickPendingIntent(
            R.id.todo_chip_view,
            todoActionPendingIntent(context, widgetId, TodoActionReceiver.ACTION_SWITCH_VIEW),
        )
        views.setOnClickPendingIntent(
            R.id.todo_chip_focus,
            todoActionPendingIntent(context, widgetId, TodoActionReceiver.ACTION_CYCLE_FOCUS),
        )

        if (snapshot == null) {
            setTodoEmpty(views, "待办清单", "打开记忆库，同步今天的事")
            return
        }
        if (!snapshotIsToday(snapshot)) {
            setTodoEmpty(views, "新的一天", "打开记忆库，看看今天的事")
            return
        }

        val viewKey = TODO_VIEW_KEYS[viewIdx]
        val arr: JSONArray = snapshot.optJSONObject("views")
            ?.optJSONObject(viewKey)
            ?.optJSONArray("items")
            ?: JSONArray()
        val count = arr.length()
        if (count == 0) {
            when (viewKey) {
                "timed" -> setTodoEmpty(views, "暂无带时期的事", "有起止时间的待办会出现在这里")
                "untimed" -> setTodoEmpty(views, "暂无无时期的事", "勾了「今日处理」的待办会出现在这里")
                else -> setTodoEmpty(views, "今天没有要处理的事", "好好休息，或者去存一条新的记忆")
            }
            return
        }

        // hero：聚焦游标指向的条目（「聚焦」轮换放大）
        val focusRaw = p.getInt(todoFocusKey(widgetId), 0)
        val focusIdx = ((focusRaw % count) + count) % count
        val hero = arr.optJSONObject(focusIdx)
        val heroTitle = hero?.optString("title", "") ?: ""
        views.setTextViewText(R.id.todo_hero_title, heroTitle)
        views.setTextViewText(R.id.todo_hero_meta, buildHeroMeta(hero, viewKey))

        // v2.13.3：紧凑模式（约 1 格高，组件最小 2×1）——隐藏小列表，仅保留 hero + 按钮
        // v2.16.0：分隔线一并隐藏 —— 之前只藏小列表，1 格高时分隔线仍占位，把右下角按钮挤出可视区
        val (_, hDp) = widgetSizeDp(context, mgr, widgetId)
        val compact = hDp < TODO_COMPACT_MIN_HEIGHT_DP
        views.setViewVisibility(R.id.todo_list_text, if (compact) View.GONE else View.VISIBLE)
        views.setViewVisibility(R.id.todo_divider, if (compact) View.GONE else View.VISIBLE)
        if (compact) return

        // 小列表：其余条目（快照最多 6 条 → 最多 5 条）→ 文本流直铺 + 收紧规则
        val restTitles = ArrayList<String>(maxOf(count - 1, 0))
        for (i in 0 until count) {
            if (i == focusIdx) continue
            restTitles.add(arr.optJSONObject(i)?.optString("title", "") ?: "")
        }
        val (listText, listLines) = buildTodoListText(context, mgr, widgetId, heroTitle, restTitles)
        views.setTextViewText(R.id.todo_list_text, listText)
        views.setInt(R.id.todo_list_text, "setMaxLines", maxOf(1, listLines))
    }

    /** 空态 / 降级统一入口 */
    private fun setTodoEmpty(views: RemoteViews, title: String, meta: String) {
        views.setTextViewText(R.id.todo_hero_title, title)
        views.setTextViewText(R.id.todo_hero_meta, meta)
        views.setTextViewText(R.id.todo_list_text, "")
    }

    /** hero 第二行：「时间 · 备注」；都为空时按视图给温柔兜底 */
    private fun buildHeroMeta(hero: JSONObject?, viewKey: String): String {
        if (hero == null) return ""
        val time = hero.optString("timeText", "")
        val note = hero.optString("note", "")
        return when {
            time.isNotEmpty() && note.isNotEmpty() -> "$time · $note"
            time.isNotEmpty() -> time
            note.isNotEmpty() -> note
            viewKey == "timed" -> "带时期的待办"
            viewKey == "untimed" -> "今天要处理的事"
            else -> "今天处理"
        }
    }

    /**
     * 小列表文本流 + 「收紧行数」规则（v2.13.2）：
     * - 标题们换行拼接直铺，每条自然折行，超出可用高度直接截掉
     * - 模拟铺排后若「完全截掉（一个字都没露出）」的条数 ≥2：
     *   收紧每条至多 3 行重试 → 2 行 → 1 行；只截掉 ≤1 条即接受
     *   （被截掉的那条「聚焦」轮换能把它送上去）
     *
     * @return Pair(拼接文本, 列表可显示行数)，行数用于 setMaxLines（底部超出以「…」收尾）
     */
    private fun buildTodoListText(
        context: Context,
        mgr: AppWidgetManager,
        widgetId: Int,
        heroTitle: String,
        titles: List<String>,
    ): Pair<String, Int> {
        val density = context.resources.displayMetrics.density
        val (wDp, hDp) = widgetSizeDp(context, mgr, widgetId)

        // 内容宽度（px）：组件宽 - root padding(16×2)
        val contentWidthPx = ((wDp - 32) * density).toInt().coerceAtLeast(60)

        // 列表可用高度（px）：总高 - root padding(32dp) - divider 区(19dp) - 底部 chips 行(28dp)
        //   - 缓冲(6dp) - hero 区（实测；v2.13.3 起 hero 独占整行宽度）
        val heroTitleLines = minOf(measuredLineCount(context, heroTitle, 16f, contentWidthPx), 2)
        val heroBlockPx = heroTitleLines * lineHeightPx(context, 16f) +
            3 * density + lineHeightPx(context, 12f)
        val fixedPx = (32 + 19 + 28 + 6) * density + heroBlockPx
        val availablePx = hDp * density - fixedPx
        val maxListLines = (availablePx / lineHeightPx(context, TODO_LIST_SIZE_SP)).toInt().coerceAtLeast(1)

        if (titles.isEmpty()) return Pair("", maxListLines)

        // 自然行数测量
        val natural = titles.map { measuredLineCount(context, it, TODO_LIST_SIZE_SP, contentWidthPx) }

        // 收紧规则：cap ∈ {不限 → 3 → 2 → 1}，选第一个「完全截掉 ≤1 条」的
        var chosenCap = 1
        for (cap in intArrayOf(Int.MAX_VALUE, 3, 2, 1)) {
            val dead = countFullyHidden(natural.map { minOf(it, cap) }, maxListLines)
            chosenCap = cap
            if (dead <= 1) break
        }

        // 按 cap 裁剪每条 → 换行拼接
        val text = titles.joinToString("\n") { t ->
            if (chosenCap == Int.MAX_VALUE) t else clipTextToLines(context, t, chosenCap, TODO_LIST_SIZE_SP, contentWidthPx)
        }
        return Pair(text, maxListLines)
    }

    /** 模拟铺排：返回「一个字都没露出」的条数（前 j-1 条已把 L 行吃满 → 第 j 条完全不可见） */
    private fun countFullyHidden(perItemLines: List<Int>, totalLines: Int): Int {
        var acc = 0
        var dead = 0
        for (n in perItemLines) {
            if (acc >= totalLines) dead++
            acc += n
        }
        return dead
    }

    /* ═══════════ PendingIntent ═══════════ */

    /** 点卡片 → 深链打开浏览页（entryId 为空时普通启动） */
    private fun openAppPendingIntent(context: Context, entryId: String?): PendingIntent {
        val intent: Intent = if (entryId.isNullOrEmpty()) {
            context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?: Intent(Intent.ACTION_MAIN).setPackage(context.packageName)
        } else {
            Intent(Intent.ACTION_VIEW, Uri.parse("$DEEP_LINK_SCHEME://entry/$entryId")).apply {
                setPackage(context.packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return PendingIntent.getActivity(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /** 点待办橱窗 → 深链打开待办页 */
    private fun openTodoPendingIntent(context: Context): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse("$DEEP_LINK_SCHEME://todo")).apply {
            setPackage(context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return PendingIntent.getActivity(
            context,
            2,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /**
     * 新组件（v5.3.0）通用点击：走深链；path 为空则普通启动 App。
     * requestCode 由调用方给，避免和上面几个撞车（0 卡片 / 1 换一张 / 2 待办）。
     */
    fun appPendingIntent(context: Context, path: String, requestCode: Int): PendingIntent {
        val intent: Intent = if (path.isEmpty()) {
            context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?: Intent(Intent.ACTION_MAIN).setPackage(context.packageName)
        } else {
            Intent(Intent.ACTION_VIEW, Uri.parse("$DEEP_LINK_SCHEME://$path")).apply {
                setPackage(context.packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /** 点「换一张」→ 广播给 WidgetRefreshReceiver */
    private fun refreshPendingIntent(context: Context): PendingIntent {
        val intent = Intent(context, WidgetRefreshReceiver::class.java).apply {
            action = WidgetRefreshReceiver.ACTION_REFRESH
        }
        return PendingIntent.getBroadcast(
            context,
            1,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /** 点「视图 / 聚焦」→ 广播给 TodoActionReceiver（widgetId 作为 extra） */
    private fun todoActionPendingIntent(context: Context, widgetId: Int, action: String): PendingIntent {
        val intent = Intent(context, TodoActionReceiver::class.java).apply {
            this.action = action
            putExtra(TodoActionReceiver.EXTRA_WIDGET_ID, widgetId)
        }
        // requestCode 按实例唯一（widgetId*10+n），避免 FLAG_UPDATE_CURRENT 相互覆盖
        val rc = (widgetId % 100_000_000) * 10 + if (action == TodoActionReceiver.ACTION_CYCLE_FOCUS) 4 else 3
        return PendingIntent.getBroadcast(
            context,
            rc,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }
}
