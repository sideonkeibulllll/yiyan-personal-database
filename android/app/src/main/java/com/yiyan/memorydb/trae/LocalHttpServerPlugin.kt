package com.yiyan.memorydb.trae

import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * 本地 OpenAI 兼容端点 · JS 桥（v7.0.3）
 *
 * ## 分工
 *
 * - **这一层**：把 TCP 请求变成 `localRequest` 事件，把 JS 的决定写回 socket。
 * - `LocalHttpServerCore`：真正的 HTTP 解析 / chunked 写（`LocalHttpServerCore.kt`）。
 * - `src/services/localApiServer.ts`：路由与协议翻译（纯 TS，能脱离安卓测试）。
 * - `src/services/localServerNative.ts`：把两边缝起来。
 *
 * ## 对外契约（与 localServerNative.ts 对齐）
 *
 * - `start({ port })` → `{ port }`（0 = 由系统分配）
 * - `stop()`
 * - 事件 `localRequest`：`{ requestId, method, path, query, headers, body }`
 * - `respond({ requestId, status, headers, body })`   一次性
 * - `respondBase64({ requestId, status, headers, bodyBase64 })` 一次性二进制（图片）
 * - `streamStart({ requestId, status, headers })`      开始 chunked
 * - `streamChunk({ requestId, text })`                 写一块
 * - `streamEnd({ requestId })`                         结束
 * - `abort({ requestId })`                             客户端断开时立刻收摊
 *
 * ⚠️ 所有写方法都返回 boolean：`false` 表示那个请求已经不在了（客户端断开或
 * 超时）。JS 侧看到 false 应当 abort 上游 TRAE 请求，别再烧额度。
 */
@CapacitorPlugin(name = "LocalApiServer")
class LocalHttpServerPlugin : Plugin(), LocalHttpServerCore.Listener {

    private companion object {
        const val TAG = "YiyanLocalApi"
    }

    @PluginMethod
    fun start(call: PluginCall) {
        val port = call.getInt("port", 0) ?: 0
        try {
            val actualPort = LocalHttpServerCore.start(port, this)
            // 起前台服务保活；失败不致命（前台运行时依然能用）
            LocalApiService.start(context)
            call.resolve(JSObject().put("port", actualPort).put("host", "127.0.0.1"))
        } catch (e: Exception) {
            Log.e(TAG, "本地端点启动失败: ${e.message}")
            call.reject("本地端点启动失败：${e.message}")
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        LocalHttpServerCore.stop()
        LocalApiService.stop(context)
        call.resolve()
    }

    /** 查询运行状态（设置页展示用，不改变任何东西） */
    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("running", LocalHttpServerCore.isRunning())
                .put("port", LocalHttpServerCore.currentPort())
                .put("active", LocalHttpServerCore.activeCount()),
        )
    }

    @PluginMethod
    fun respond(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val status = call.getInt("status", 200) ?: 200
        val ok = LocalHttpServerCore.respond(requestId, status, readHeaders(call), call.getString("body") ?: "")
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun respondBase64(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val status = call.getInt("status", 200) ?: 200
        val payload = call.getString("bodyBase64") ?: ""
        val ok = LocalHttpServerCore.respondBase64(requestId, status, readHeaders(call), payload)
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun streamStart(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val status = call.getInt("status", 200) ?: 200
        val ok = LocalHttpServerCore.streamStart(requestId, status, readHeaders(call))
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun streamChunk(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val ok = LocalHttpServerCore.streamChunk(requestId, call.getString("text") ?: "")
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun streamEnd(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val ok = LocalHttpServerCore.streamEnd(requestId)
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun abort(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        LocalHttpServerCore.abort(requestId)
        call.resolve()
    }

    /** HTTP 请求到达（在工作线程回调，必须切到 UI 线程才能 notifyListeners） */
    override fun onLocalRequest(request: LocalHttpServerCore.IncomingRequest) {
        val payload = JSObject().apply {
            put("requestId", request.requestId)
            put("method", request.method)
            put("path", request.path)
            put("query", request.query)
            put("headers", JSObject.fromJSONObject(toJson(request.headers)))
            put("body", request.body)
        }
        val activity = bridge?.activity
        if (activity == null) {
            notifyListeners("localRequest", payload)
        } else {
            activity.runOnUiThread { notifyListeners("localRequest", payload) }
        }
    }

    /** 把 JS 传回来的 headers 读成 Map */
    private fun readHeaders(call: PluginCall): Map<String, String> {
        val source = call.getObject("headers") ?: return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (key in source.keys()) {
            val value = source.optString(key, "")
            if (value.isNotEmpty()) result[key] = value
        }
        return result
    }

    /** Map → JSONObject（JSObject.fromJSONObject 只吃 org.json 的对象） */
    private fun toJson(map: Map<String, String>): org.json.JSONObject {
        val json = org.json.JSONObject()
        for ((key, value) in map) json.put(key, value)
        return json
    }
}
