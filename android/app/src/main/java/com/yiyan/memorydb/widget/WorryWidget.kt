package com.yiyan.memorydb.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.widget.RemoteViews
import com.yiyan.memorydb.R

/**
 * 怕了么（v5.3.0）· 2×2
 *
 * 只做一件事：把「正在心里的那件事」摆到桌面上，点一下接着聊。
 * 同一时间最多一条进行中的担心（见 worryDatabase），所以这里只有单条内容，不是列表。
 * 没有进行中的担心时显示一句安心的空态，而不是一块空白。
 */
object WorryWidget {
    private const val REQUEST_CODE_BASE = 1300

    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, WorryWidgetProvider::class.java))
        if (ids.isEmpty()) return

        val theme = WidgetShared.readTheme(context)
        val overview = WidgetShared.readOverview(context)
        val fresh = overview != null && WidgetShared.isOverviewToday(overview, System.currentTimeMillis())

        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_worry)
            WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_WORRY)
            fill(views, theme, overview, fresh)
            views.setOnClickPendingIntent(
                R.id.widget_root,
                WidgetShared.appPendingIntent(context, "worries", REQUEST_CODE_BASE + id),
            )
            mgr.updateAppWidget(id, views)
        }
    }

    private fun fill(
        views: RemoteViews,
        theme: WidgetShared.Theme,
        overview: WidgetShared.Overview?,
        fresh: Boolean,
    ) {
        views.setTextColor(R.id.worry_label, theme.title)
        views.setTextColor(R.id.worry_body, theme.body)
        views.setTextColor(R.id.worry_footer, theme.meta)
        views.setTextColor(R.id.worry_chip, theme.accent)
        views.setInt(R.id.worry_chip, "setBackgroundColor", theme.chipBg)

        val draft = if (fresh && overview != null) overview.worryDraft else ""
        val total = if (fresh && overview != null) overview.worryTotal else 0

        if (draft.isNotEmpty()) {
            views.setTextViewText(R.id.worry_label, "还在心里")
            views.setTextViewText(R.id.worry_body, draft)
            views.setTextViewText(R.id.worry_chip, "聊两句")
            views.setTextViewText(
                R.id.worry_footer,
                if (total > 1) "一共聊过 $total 次" else "点一下接着想",
            )
        } else if (!fresh) {
            views.setTextViewText(R.id.worry_label, "怕了么")
            views.setTextViewText(R.id.worry_body, "打开应用看看心里有什么")
            views.setTextViewText(R.id.worry_chip, "写一条")
            views.setTextViewText(R.id.worry_footer, "")
        } else {
            views.setTextViewText(R.id.worry_label, "最近没有挂心的事")
            views.setTextViewText(R.id.worry_body, "心里空着也挺好。真有什么事，随时说。")
            views.setTextViewText(R.id.worry_chip, "记一件")
            views.setTextViewText(
                R.id.worry_footer,
                if (total > 0) "过去聊过 $total 次" else "",
            )
        }
    }
}
