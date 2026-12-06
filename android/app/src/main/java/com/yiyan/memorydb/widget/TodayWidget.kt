package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.widget.RemoteViews
import com.yiyan.memorydb.R
import java.util.Calendar
import java.util.Locale

/**
 * 今日（v5.3.0）· 2×2
 *
 * 回答一个问题：「今天怎么样」。
 * 左边大日期 + 周几，右边两行状态（记了几条 / 待办还剩几件），底部一句正在挂心的事。
 *
 * 数据来自概览快照（overview_json），不是实时查询 —— 组件运行在 launcher 进程，读不到数据库。
 * 跨天时快照的 dateKey 对不上，显示「打开应用看今天」，绝不把昨天的数字挂到今天。
 * 点击走深链回首页。
 */
object TodayWidget {
    private val WEEK_LABELS = arrayOf("周日", "周一", "周二", "周三", "周四", "周五", "周六")

    /** PendingIntent requestCode 基数（用 widgetId 偏移，避免多实例互相覆盖） */
    private const val REQUEST_CODE_BASE = 1100

    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, TodayWidgetProvider::class.java))
        if (ids.isEmpty()) return

        val theme = WidgetShared.readTheme(context)
        val overview = WidgetShared.readOverview(context)
        val fresh = overview != null && WidgetShared.isOverviewToday(overview, System.currentTimeMillis())
        val cal = Calendar.getInstance()

        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_today)
            WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_TODAY)
            fill(views, cal, theme, overview, fresh)
            // requestCode 用 widgetId：多个实例才不会共用一个 PendingIntent
            views.setOnClickPendingIntent(
                R.id.widget_root,
                WidgetShared.appPendingIntent(context, "", REQUEST_CODE_BASE + id),
            )
            mgr.updateAppWidget(id, views)
        }
    }

    private fun fill(
        views: RemoteViews,
        cal: Calendar,
        theme: WidgetShared.Theme,
        overview: WidgetShared.Overview?,
        fresh: Boolean,
    ) {
        views.setTextViewText(
            R.id.today_date,
            String.format(Locale.US, "%d/%d", cal.get(Calendar.MONTH) + 1, cal.get(Calendar.DAY_OF_MONTH)),
        )
        views.setTextViewText(R.id.today_weekday, WEEK_LABELS[cal.get(Calendar.DAY_OF_WEEK) - 1])
        views.setTextColor(R.id.today_date, theme.accent)
        views.setTextColor(R.id.today_weekday, theme.meta)
        views.setTextColor(R.id.today_entries, theme.body)
        views.setTextColor(R.id.today_todos, theme.meta)
        views.setTextColor(R.id.today_worry, theme.meta)
        // 分隔线是 background 不是文字色，只能走 setBackgroundColor
        views.setInt(R.id.today_divider, "setBackgroundColor", theme.divider)

        if (!fresh || overview == null) {
            views.setTextViewText(R.id.today_entries, "打开应用看今天")
            views.setTextViewText(R.id.today_todos, "")
            views.setTextViewText(R.id.today_worry, "")
        } else {
            val entries = overview.todayEntries
            views.setTextViewText(
                R.id.today_entries,
                if (entries > 0) "今天记了 $entries 条" else "今天还没记",
            )

            val pending = overview.todayTodoPending
            val total = overview.todayTodoTotal
            views.setTextViewText(
                R.id.today_todos,
                when {
                    total == 0 -> "今天没有待办"
                    pending == 0 -> "今天 $total 件都做完了"
                    else -> "待办还剩 $pending 件"
                },
            )

            views.setTextViewText(
                R.id.today_worry,
                overview.worryDraft.ifEmpty { "最近没有挂心的事" },
            )
        }
    }
}
