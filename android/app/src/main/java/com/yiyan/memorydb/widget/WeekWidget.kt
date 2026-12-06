package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.graphics.Color
import android.widget.RemoteViews
import com.yiyan.memorydb.R
import java.util.Calendar
import java.util.Locale

/**
 * 周视图（v5.3.0）· 4×2
 *
 * 七格，每格的色深按当天记录条数决定 —— 一眼看出「最近有没有断」。
 * 值来自概览快照的 weekCounts（下标 0 = 6 天前，最后一个是今天），不读数据库。
 * 今天那一格用主色描边标出来；点击走深链回首页。
 *
 * 色块用 setInt(..., "setBackgroundColor", ...) 上色，所以圆角靠 layout 里
 * 每一格的 drawable 提供（widget_week_cell），染色不改变形状。
 */
object WeekWidget {
    private const val REQUEST_CODE_BASE = 1200
    private const val CELL_COUNT = 7

    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, WeekWidgetProvider::class.java))
        if (ids.isEmpty()) return

        val theme = WidgetShared.readTheme(context)
        val overview = WidgetShared.readOverview(context)
        val fresh = overview != null && WidgetShared.isOverviewToday(overview, System.currentTimeMillis())

        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_week)
            WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_WEEK)
            fill(context, views, theme, overview, fresh)
            views.setOnClickPendingIntent(
                R.id.widget_root,
                WidgetShared.appPendingIntent(context, "", REQUEST_CODE_BASE + id),
            )
            mgr.updateAppWidget(id, views)
        }
    }

    private fun fill(
        context: Context,
        views: RemoteViews,
        theme: WidgetShared.Theme,
        overview: WidgetShared.Overview?,
        fresh: Boolean,
    ) {
        views.setTextColor(R.id.week_title, theme.title)
        views.setTextColor(R.id.week_meta, theme.meta)

        val counts = if (fresh && overview != null) overview.weekCounts else IntArray(CELL_COUNT)
        val days = if (fresh && overview != null && overview.weekDays.isNotEmpty()) {
            overview.weekDays
        } else {
            // 没有快照时用日历兜底出日号，格子至少排得整齐
            val cal = Calendar.getInstance()
            IntArray(CELL_COUNT) { i ->
                val c = cal.clone() as Calendar
                c.add(Calendar.DAY_OF_MONTH, i - (CELL_COUNT - 1))
                c.get(Calendar.DAY_OF_MONTH)
            }
        }

        val max = counts.maxOrNull() ?: 0
        val total = counts.sum()
        views.setTextViewText(
            R.id.week_meta,
            when {
                !fresh -> "打开应用看这一周"
                total == 0 -> "这周还没记"
                else -> "这周 $total 条"
            },
        )

        for (i in 0 until CELL_COUNT) {
            val barId = context.resources.getIdentifier("week_bar_$i", "id", context.packageName)
            val dayId = context.resources.getIdentifier("week_day_$i", "id", context.packageName)
            if (barId == 0 || dayId == 0) continue

            val n = counts.getOrElse(i) { 0 }
            // 30 起步：0 条也留一格浅浅的底，七根柱子才连成一条带
            val alpha = if (max <= 0) 30 else 30 + (n * 190) / max
            views.setInt(barId, "setBackgroundColor", withAlpha(theme.accent, alpha))

            views.setTextViewText(dayId, days.getOrElse(i) { 0 }.toString())
            views.setTextColor(dayId, if (i == CELL_COUNT - 1) theme.accent else theme.meta)
        }
    }

    /** 给一支颜色换 alpha（0–255），色相不动 */
    private fun withAlpha(color: Int, alpha: Int): Int =
        Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))
}
