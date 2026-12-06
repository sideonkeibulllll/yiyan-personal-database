package com.yiyan.memorydb.widget

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import com.yiyan.memorydb.R
import org.json.JSONArray
import org.json.JSONObject
import java.util.Random

/**
 * 转盘小组件（v2.14.0）· 第 5 个桌面橱窗形态
 *
 * 布局：**宽 1 高 2 竖条**（最小宽 1 高 1，任意尺寸自适应）
 *  - 顶部：盘名（左）+ 小红点（右；仅「转动后移除选项」模式亮）
 *  - 中部：结果区（大字，跳字时白色，定格后金色）
 *  - 底部：「换」「转动」两个文字按钮
 *
 * 两个按钮（本地广播，无需 App 常驻）：
 *  - 「换」：按盘序切下一个盘（环形），结果区清空为「?」
 *  - 「转动」：跳字老虎机 —— 连发多次重绘跳随机选项，最后定格真实结果（金色）
 *
 * ⚠️ 跳字机制：RemoteViews 是静态快照、无法持续重绘 → 用 **AlarmManager.setExact 自唤醒**
 *    连发（每跳一次设一个 ~110ms 后的闹钟，广播回到本 Receiver 推进一格）。
 *    不依赖 App 进程常驻；系统闹钟精度足够跑马灯观感。
 *
 * ⚠️ 结果不写 localStorage（原生写不了）→ 定格时把结果写入 prefs
 *    `wheel_pending_result_json`，App 下次启动由 JS 侧 consumePendingSpinResult() 补写 history + MRU。
 *
 * SharedPreferences（yiyan_widget，与 WidgetShared 共用同一文件）：
 *  - wheel_plan_json          盘计划（盘序 + 每盘选项快照，JS 侧下发）
 *  - wheel_index_<id>         当前盘序号（「换」推进；跨刷新保持）
 *  - wheel_result_<id>        当前显示的结果文字（空格=未转过显示「?」）
 *  - wheel_hops_<id>          跳字进度（0=未跳；>0=正在跳，表示还剩几跳）
 *  - wheel_final_<id>         本次最终结果文字（跳完定格用）
 *  - wheel_final_index_<id>   本次最终结果索引
 *  - wheel_last_<id>          上次结果索引（连击惩罚用）
 */
object WheelWidget {
    /** 每跳间隔（ms）—— 跑马灯观感 */
    private const val HOP_INTERVAL_MS = 110L

    /** 总跳数（含定格那一下） */
    private const val SPIN_HOPS = 6

    /** 「连续抽到同一个」惩罚系数（与 App 内 pickWeightedIndex 一致） */
    private const val REPEAT_PENALTY = 0.25

    /** 结果区未转动时的占位符 */
    private const val PLACEHOLDER = "?"

    private fun prefs(context: Context) =
        context.getSharedPreferences(WidgetShared.PREFS_NAME, Context.MODE_PRIVATE)

    private fun indexKey(id: Int) = "wheel_index_$id"
    private fun resultKey(id: Int) = "wheel_result_$id"
    private fun hopsKey(id: Int) = "wheel_hops_$id"
    private fun finalKey(id: Int) = "wheel_final_$id"
    private fun finalIdxKey(id: Int) = "wheel_final_index_$id"
    private fun lastKey(id: Int) = "wheel_last_$id"

    /** 删除实例时清理状态（WheelWidgetProvider.onDeleted 调用） */
    fun cleanup(context: Context, widgetId: Int) {
        prefs(context).edit()
            .remove(indexKey(widgetId))
            .remove(resultKey(widgetId))
            .remove(hopsKey(widgetId))
            .remove(finalKey(widgetId))
            .remove(finalIdxKey(widgetId))
            .remove(lastKey(widgetId))
            .apply()
    }

    /* ═══════════ 盘计划解析 ═══════════ */

    data class Option(val name: String, val weight: Int)
    data class Wheel(val id: String, val name: String, val removeAfterSpin: Boolean, val options: List<Option>)

    /** 读取盘计划（JS 侧下发；无 / 结构非法 → null） */
    fun readPlan(context: Context): List<Wheel>? {
        val raw = prefs(context).getString(WidgetShared.KEY_WHEEL_PLAN, null) ?: return null
        return try {
            val obj = JSONObject(raw)
            if (obj.optInt("version") != 1) return null
            val arr = obj.optJSONArray("wheels") ?: return null
            val out = ArrayList<Wheel>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val optsArr = o.optJSONArray("options") ?: JSONArray()
                val opts = ArrayList<Option>(optsArr.length())
                for (j in 0 until optsArr.length()) {
                    val oo = optsArr.optJSONObject(j) ?: continue
                    opts.add(Option(oo.optString("name", ""), maxOf(1, oo.optInt("weight", 1))))
                }
                out.add(
                    Wheel(
                        id = o.optString("id", ""),
                        name = o.optString("name", ""),
                        removeAfterSpin = o.optBoolean("removeAfterSpin", false),
                        options = opts,
                    )
                )
            }
            out
        } catch (e: Exception) {
            null
        }
    }

    /* ═══════════ 渲染 ═══════════ */

    /** 重绘全部转盘实例 */
    fun renderWidgets(context: Context) {
        val mgr = AppWidgetManager.getInstance(context)
        val ids = mgr.getAppWidgetIds(ComponentName(context, WheelWidgetProvider::class.java))
        if (ids.isEmpty()) return
        val plan = readPlan(context)
        for (id in ids) {
            val views = RemoteViews(context.packageName, R.layout.widget_wheel)
            fillViews(context, id, views, plan)
            mgr.updateAppWidget(id, views)
        }
    }

    /** 填充单个实例 */
    private fun fillViews(context: Context, widgetId: Int, views: RemoteViews, plan: List<Wheel>?) {
        WidgetShared.applyWidgetBackground(context, views, WidgetShared.STYLE_WHEEL)
        // v5.3.0：跟随 App 主题 —— 结果是主角用主色，盘名用标题色，两个按钮分主次
        val theme = WidgetShared.readTheme(context)
        views.setTextColor(R.id.wheel_name, theme.title)
        views.setTextColor(R.id.wheel_result, theme.accent)
        views.setTextColor(R.id.wheel_btn_swap, theme.body)
        views.setTextColor(R.id.wheel_btn_spin, theme.accent)
        val p = prefs(context)

        // 两个按钮（始终可点）
        views.setOnClickPendingIntent(
            R.id.wheel_btn_swap,
            actionPendingIntent(context, widgetId, WheelActionReceiver.ACTION_SWAP),
        )
        views.setOnClickPendingIntent(
            R.id.wheel_btn_spin,
            actionPendingIntent(context, widgetId, WheelActionReceiver.ACTION_SPIN),
        )

        if (plan == null || plan.isEmpty()) {
            views.setTextViewText(R.id.wheel_name, "转盘")
            views.setTextViewText(R.id.wheel_result, PLACEHOLDER)
            views.setViewVisibility(R.id.wheel_dot, View.GONE)
            views.setOnClickPendingIntent(R.id.wheel_root, openWheelPendingIntent(context, null))
            return
        }

        val idx = ((p.getInt(indexKey(widgetId), 0) % plan.size) + plan.size) % plan.size
        val wheel = plan[idx]

        views.setTextViewText(R.id.wheel_name, wheel.name)

        // 红点：仅「转动后移除选项」模式显示
        views.setViewVisibility(
            R.id.wheel_dot,
            if (wheel.removeAfterSpin) View.VISIBLE else View.GONE,
        )

        // 结果区：跳字中显示中间态；否则显示当前结果（未转过 → ?）
        val hops = p.getInt(hopsKey(widgetId), 0)
        val result = p.getString(resultKey(widgetId), "") ?: ""
        views.setTextViewText(R.id.wheel_result, if (hops > 0) result else result.ifEmpty { PLACEHOLDER })

        // 整卡点击 → 打开该盘（带 wheelId 深链）
        views.setOnClickPendingIntent(R.id.wheel_root, openWheelPendingIntent(context, wheel.id))
    }

    /* ═══════════ 交互：「换」 ═══════════ */

    /** 「换」：盘序 +1（环形），清空结果回到「?」，中断进行中的跳字 */
    fun swapNext(context: Context, widgetId: Int) {
        val plan = readPlan(context) ?: return
        if (plan.isEmpty()) return
        val p = prefs(context)
        val next = ((p.getInt(indexKey(widgetId), 0) + 1) % plan.size + plan.size) % plan.size
        p.edit()
            .putInt(indexKey(widgetId), next)
            .putInt(hopsKey(widgetId), 0)
            .remove(resultKey(widgetId))
            .apply()
        renderWidgets(context)
    }

    /* ═══════════ 交互：「转动」（跳字老虎机） ═══════════ */

    /**
     * 启动一次转动：先算出最终结果（真实加权抽选），再把结果藏起来，
     * 用随机中间态跳 SPIN_HOPS-1 次，最后一次定格真实结果。
     */
    fun startSpin(context: Context, widgetId: Int) {
        val plan = readPlan(context) ?: return
        if (plan.isEmpty()) return
        val p = prefs(context)
        val idx = ((p.getInt(indexKey(widgetId), 0) % plan.size) + plan.size) % plan.size
        val wheel = plan[idx]
        if (wheel.options.size < 2) {
            // 选项不足：直接显示提示，不跳字
            p.edit().putInt(hopsKey(widgetId), 0).putString(resultKey(widgetId), "选项不足").apply()
            renderWidgets(context)
            return
        }

        // 1. 真实加权抽选（含连击惩罚）
        val lastIdx = p.getInt(lastKey(widgetId), -1)
        val picked = pickWeighted(wheel.options, lastIdx)
        val finalName = wheel.options[picked].name

        // 2. 藏起结果，开始跳字
        p.edit()
            .putInt(hopsKey(widgetId), SPIN_HOPS)
            .putString(finalKey(widgetId), finalName)
            .putInt(finalIdxKey(widgetId), picked)
            .putString(resultKey(widgetId), randomOptionName(wheel.options))
            .apply()
        renderWidgets(context)
        scheduleHop(context, widgetId)
    }

    /**
     * 推进一跳（由 AlarmManager 唤醒 WheelActionReceiver 调用）：
     * - 还剩 >1 跳 → 换随机中间态，重绘，再排下一次
     * - 最后一跳 → 定格真实结果（金色）+ 记 prefs 待回传 + 更新连击基准
     */
    fun advanceHop(context: Context, widgetId: Int) {
        val plan = readPlan(context) ?: return
        if (plan.isEmpty()) return
        val p = prefs(context)
        val hops = p.getInt(hopsKey(widgetId), 0)
        if (hops <= 0) return

        val idx = ((p.getInt(indexKey(widgetId), 0) % plan.size) + plan.size) % plan.size
        val wheel = plan[idx]

        val remaining = hops - 1
        if (remaining > 0) {
            // 中间态：随机一个选项名
            p.edit()
                .putInt(hopsKey(widgetId), remaining)
                .putString(resultKey(widgetId), randomOptionName(wheel.options))
                .apply()
            renderWidgets(context)
            scheduleHop(context, widgetId)
        } else {
            // 定格：真实结果
            val finalName = p.getString(finalKey(widgetId), "") ?: ""
            val finalIdx = p.getInt(finalIdxKey(widgetId), 0)
            p.edit()
                .putInt(hopsKey(widgetId), 0)
                .putString(resultKey(widgetId), finalName)
                .putInt(lastKey(widgetId), finalIdx)
                .apply()
            renderWidgets(context)
            // 写「待回传结果」→ App 下次启动补写 history + MRU
            writePendingResult(context, wheel.id, finalName, finalIdx)
        }
    }

    /** 排下一次跳字闹钟（~110ms 后自唤醒本 Receiver） */
    private fun scheduleHop(context: Context, widgetId: Int) {
        val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val intent = Intent(context, WheelActionReceiver::class.java).apply {
            action = WheelActionReceiver.ACTION_HOP
            putExtra(WheelActionReceiver.EXTRA_WIDGET_ID, widgetId)
        }
        val rc = (widgetId % 100_000_000) * 10 + 8
        val pi = PendingIntent.getBroadcast(
            context, rc, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val triggerAt = SystemClock.elapsedRealtime() + HOP_INTERVAL_MS
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                // 精确闹钟（无权限时降级 —— 跳字变慢但可用）
                am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME, triggerAt, pi)
            } else {
                am.setExact(AlarmManager.ELAPSED_REALTIME, triggerAt, pi)
            }
        } catch (e: Exception) {
            // 兜底：非精确（跑马灯会略慢，但不至于卡死）
            am.set(AlarmManager.ELAPSED_REALTIME, triggerAt, pi)
        }
    }

    /** 写「原生转动结果」待 App 回传（覆盖式：只保留最近一次） */
    private fun writePendingResult(context: Context, wheelId: String, text: String, index: Int) {
        if (wheelId.isEmpty()) return
        try {
            val obj = JSONObject()
                .put("wheelId", wheelId)
                .put("text", text)
                .put("index", index)
                .put("at", System.currentTimeMillis())
            prefs(context).edit().putString(WidgetShared.KEY_WHEEL_PENDING, obj.toString()).apply()
        } catch (e: Exception) {
            // 忽略：结果回传失败不影响组件本身
        }
    }

    /* ═══════════ 抽选工具 ═══════════ */

    /** 加权抽选（复刻 App 内 pickWeightedIndex：≥3 项且存在上次结果时对上次降权） */
    private fun pickWeighted(options: List<Option>, lastIndex: Int): Int {
        if (options.isEmpty()) return -1
        if (options.size == 1) return 0
        val rnd = Random()
        if (options.size >= 3 && lastIndex in options.indices) {
            val weights = DoubleArray(options.size) { i ->
                val base = maxOf(1, options[i].weight).toDouble()
                if (i == lastIndex) base * REPEAT_PENALTY else base
            }
            val total = weights.sum()
            var r = rnd.nextDouble() * total
            for (i in weights.indices) {
                r -= weights[i]
                if (r <= 0) return i
            }
            return weights.size - 1
        }
        val total = options.sumOf { maxOf(1, it.weight).toInt() }
        var r = rnd.nextInt(maxOf(1, total))
        for (i in options.indices) {
            r -= maxOf(1, options[i].weight)
            if (r < 0) return i
        }
        return options.size - 1
    }

    private fun randomOptionName(options: List<Option>): String {
        if (options.isEmpty()) return ""
        return options[Random().nextInt(options.size)].name
    }

    /* ═══════════ PendingIntent ═══════════ */

    /** 点按钮 → 广播给 WheelActionReceiver（widgetId extra，requestCode 按实例唯一化） */
    private fun actionPendingIntent(context: Context, widgetId: Int, action: String): PendingIntent {
        val intent = Intent(context, WheelActionReceiver::class.java).apply {
            this.action = action
            putExtra(WheelActionReceiver.EXTRA_WIDGET_ID, widgetId)
        }
        val slot = when (action) {
            WheelActionReceiver.ACTION_SPIN -> 1
            else -> 0
        }
        val rc = (widgetId % 100_000_000) * 10 + slot
        return PendingIntent.getBroadcast(
            context, rc, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** 点整卡 → 深链打开该盘（wheelId 为空时普通启动） */
    private fun openWheelPendingIntent(context: Context, wheelId: String?): PendingIntent {
        val intent: Intent = if (wheelId.isNullOrEmpty()) {
            context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?: Intent(Intent.ACTION_MAIN).setPackage(context.packageName)
        } else {
            Intent(Intent.ACTION_VIEW, Uri.parse("${WidgetShared.DEEP_LINK_SCHEME}://wheel/$wheelId")).apply {
                setPackage(context.packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return PendingIntent.getActivity(
            context, 9, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
