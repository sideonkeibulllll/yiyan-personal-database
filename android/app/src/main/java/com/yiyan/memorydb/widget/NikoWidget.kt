package com.yiyan.memorydb.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import com.yiyan.memorydb.R

/**
 * niko 挂件（v2.13.3）· 第 4 个桌面橱窗形态
 *
 * - 4×2 横条组件：一只挂在绳子上的 niko（**预渲染循环动画**，由系统自播放，无需 App 常驻）
 * - 右上角「状态」chip：循环切换 摆动 → 静看 → 吸左 → 吸右
 * - 静看状态时出现「戳一下」chip：轮流 静看(idle) → 暴击(hit) → 眩晕(dizzy) → 静看…
 * - 点击 niko 本体 → 打开记忆库
 *
 * 动画资源（drawable-nodpi/niko_*.webp，AnimatedImageDrawable，API 28+）：
 *  由 drawable-v28/niko_anim_*.xml（<animated-image autoStart>）引用；
 *  低版本由 drawable/niko_anim_*.xml（静态帧）兜底。
 *  ⚠️ 每次 updateAppWidget 会重建视图并重置动画 —— 只在状态/互动变化时重绘，不做周期刷新。
 *
 * SharedPreferences（yiyan_widget，与 WidgetShared 共用同一文件）：
 *  - niko_state_<id>  当前状态（0=摆动 1=静看 2=吸左 3=吸右）
 *  - niko_sub_<id>    互动子状态（0=静看 1=暴击 2=眩晕，仅静看时生效）
 */
object NikoWidget {
    /** 状态循环顺序（与 chip 文案、STATE_ANIMS 同序） */
    private val STATE_NAMES = arrayOf("摆动", "静看", "吸左", "吸右")

    /** 状态对应动画资源 */
    private val STATE_ANIMS = intArrayOf(
        R.drawable.niko_anim_swing,
        R.drawable.niko_anim_idle,
        R.drawable.niko_anim_wall_left,
        R.drawable.niko_anim_wall_right,
    )

    private fun prefs(context: Context) =
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)

    private fun stateKey(widgetId: Int) = "niko_state_$widgetId"
    private fun subKey(widgetId: Int) = "niko_sub_$widgetId"

    /** 删除实例时清理状态 */
    fun cleanup(context: Context, widgetId: Int) {
        prefs(context).edit().remove(stateKey(widgetId)).remove(subKey(widgetId)).apply()
    }

    /** 「状态」按钮：循环切换 摆动 → 静看 → 吸左 → 吸右 */
    fun switchState(context: Context, widgetId: Int) {
        val p = prefs(context)
        val next = (p.getInt(stateKey(widgetId), 0) + 1) % STATE_NAMES.size
        p.edit().putInt(stateKey(widgetId), next).apply()
        renderWidgets(context)
    }

    /** 「戳一下」按钮（仅静看时可见）：轮流 静看 → 暴击 → 眩晕 → 静看… */
    fun poke(context: Context, widgetId: Int) {
        val p = prefs(context)
        val next = (p.getInt(subKey(widgetId), 0) + 1) % 3
        p.edit().putInt(subKey(widgetId), next).apply()
        renderWidgets(context)
    }

    /** 重绘全部 niko 挂件实例 */
    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, NikoWidgetProvider::class.java))
        if (ids.isEmpty()) return
        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_niko)
            fillViews(context, id, views)
            mgr.updateAppWidget(id, views)
        }
    }

    /** 填充单个实例 */
    private fun fillViews(context: Context, widgetId: Int, views: RemoteViews) {
        WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_NIKO)
        // v2.16.0：底层时钟开关（与背景样式不互斥，可叠加）
        views.setViewVisibility(
            R.id.niko_clock,
            if (WidgetShared.isNikoClockEnabled(context)) View.VISIBLE else View.GONE,
        )
        val p = prefs(context)
        val stateCount = STATE_NAMES.size
        val state = ((p.getInt(stateKey(widgetId), 0) % stateCount) + stateCount) % stateCount

        // 状态 chip：显示当前状态名，点击循环切换
        views.setTextViewText(R.id.niko_chip_state, STATE_NAMES[state])
        views.setOnClickPendingIntent(
            R.id.niko_chip_state,
            actionPendingIntent(context, widgetId, NikoActionReceiver.ACTION_SWITCH_STATE),
        )

        var animRes = STATE_ANIMS[state]
        if (state == 1) {
            // 静看：出现「戳一下」；子状态决定画面（0=静看 1=暴击 2=眩晕）
            views.setViewVisibility(R.id.niko_chip_poke, View.VISIBLE)
            views.setTextViewText(R.id.niko_chip_poke, "戳一下")
            views.setOnClickPendingIntent(
                R.id.niko_chip_poke,
                actionPendingIntent(context, widgetId, NikoActionReceiver.ACTION_POKE),
            )
            when (p.getInt(subKey(widgetId), 0) % 3) {
                1 -> animRes = R.drawable.niko_anim_hit
                2 -> animRes = R.drawable.niko_anim_dizzy
            }
        } else {
            views.setViewVisibility(R.id.niko_chip_poke, View.GONE)
        }
        views.setImageViewResource(R.id.niko_img, animRes)

        // 点 niko 主体 → 打开记忆库
        views.setOnClickPendingIntent(R.id.niko_img, openAppPendingIntent(context))
    }

    /* ═══════════ PendingIntent ═══════════ */

    /** 点按钮 → 广播给 NikoActionReceiver（widgetId 作为 extra，requestCode 按实例唯一化） */
    private fun actionPendingIntent(context: Context, widgetId: Int, action: String): PendingIntent {
        val intent = Intent(context, NikoActionReceiver::class.java).apply {
            this.action = action
            putExtra(NikoActionReceiver.EXTRA_WIDGET_ID, widgetId)
        }
        val rc = (widgetId % 100_000_000) * 10 + if (action == NikoActionReceiver.ACTION_POKE) 6 else 5
        return PendingIntent.getBroadcast(
            context,
            rc,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** 点 niko → 打开记忆库 */
    private fun openAppPendingIntent(context: Context): PendingIntent {
        val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?: Intent(Intent.ACTION_MAIN).setPackage(context.packageName)
        return PendingIntent.getActivity(
            context,
            7,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
