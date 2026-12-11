package com.yiyan.memorydb.trae

import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * TRAE 流式通道 · JS 桥（v7.0.3）
 *
 * ## 为什么必须有这个插件（别再删）
 *
 * TRAE 服务端要求 `User-Agent` + `X-Device-Id` 两个头**同时**存在，缺任一个就回
 * `4011 your requests have exceeded the rate limit`（伪装限流）。但这两样在 WebView
 * 的 fetch 里都发不出去：
 *  - `User-Agent` 是浏览器的禁止请求头，JS 设不了；
 *  - `X-Device-Id` 不在服务端 CORS 白名单里，一加就预检失败 → `Failed to fetch`。
 *
 * 反过来，CapacitorHttp（原生请求）能带任意头，却是「收完整段才返回」，
 * `response.body.getReader()` 拿不到增量 —— 聊天会变成等几十秒一个字没有。
 *
 * 所以真流式只能由原生自己读：这里用 HttpURLConnection 直接读 SSE 流，
 * 每读到一块就 `notifyListeners("chunk")` 推给 JS。JS 侧
 * `traeStream.ts` 把事件包成标准 `Response` + `ReadableStream`，
 * 于是上层 SSE 解析代码一行都不用改。
 *
 * ## 对外契约（与 src/services/aiProviders/traeStream.ts 对齐）
 *
 * - `stream({ url, body, headers, requestId, connectTimeout, readTimeout })`
 *   resolve `{ status }`（拿到响应头就回，此时正文还在流），
 *   resolve `{ status: 0, error }` 表示连都没连上。
 * - 事件 `chunk` `{ requestId, text }` → 增量正文
 * - 事件 `done`  `{ requestId }`         → 正常结束
 * - 事件 `error` `{ requestId, message }` → 中途失败（主动取消不发）
 * - `cancel({ requestId })` → 断连并停止推送
 *
 * 注册方式：MainActivity.onCreate 中 registerPlugin(TraeStreamPlugin::class.java)
 */
@CapacitorPlugin(name = "TraeStream")
class TraeStreamPlugin : Plugin() {

    private companion object {
        const val TAG = "TraeStream"
        /** 攒多少字符就推一次（太小=频繁跨桥，太大=打字不连贯） */
        const val FLUSH_CHARS = 512
        /** 最长多久推一次（慢速输出时保证有节奏） */
        const val FLUSH_MS = 16L
    }

    /** 正在跑的请求（requestId → 连接），用于 cancel */
    private val live = ConcurrentHashMap<String, HttpURLConnection>()
    private val pool = Executors.newCachedThreadPool()

    @PluginMethod
    fun stream(call: PluginCall) {
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("url is required")
            return
        }
        val body = call.getString("body") ?: ""
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val headers = call.getObject("headers") ?: JSObject()
        val connectTimeout = call.getInt("connectTimeout", 20_000) ?: 20_000
        val readTimeout = call.getInt("readTimeout", 300_000) ?: 300_000

        val payload = body.toByteArray(Charsets.UTF_8)

        pool.execute {
            var conn: HttpURLConnection? = null
            var replied = false
            try {
                conn = (URL(url).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    doInput = true
                    this.connectTimeout = connectTimeout
                    this.readTimeout = readTimeout
                    setFixedLengthStreamingMode(payload.size)
                }
                val names = headers.keys()
                while (names.hasNext()) {
                    val name = names.next()
                    val value = headers.optString(name, "")
                    if (value.isNotEmpty()) conn.setRequestProperty(name, value)
                }

                live[requestId] = conn
                conn.outputStream.use { it.write(payload) }

                val status = conn.responseCode
                replied = true
                reply(call, JSObject().put("status", status))

                val input = if (status in 200..299) conn.inputStream else conn.errorStream
                if (input == null) {
                    emitError(requestId, "响应为空（HTTP $status）")
                    return@execute
                }

                BufferedReader(InputStreamReader(input, Charsets.UTF_8)).use { reader ->
                    val buf = CharArray(4096)
                    val pending = StringBuilder()
                    var lastFlush = System.currentTimeMillis()
                    while (live.containsKey(requestId)) {
                        val n = reader.read(buf)
                        if (n <= 0) break
                        pending.append(buf, 0, n)
                        val now = System.currentTimeMillis()
                        if (pending.length >= FLUSH_CHARS || now - lastFlush >= FLUSH_MS) {
                            emitChunk(requestId, pending.toString())
                            pending.setLength(0)
                            lastFlush = now
                        }
                    }
                    if (pending.isNotEmpty()) emitChunk(requestId, pending.toString())
                }

                // 被 cancel 掉的请求不算正常结束
                if (live.containsKey(requestId)) emitDone(requestId)
            } catch (e: Exception) {
                Log.w(TAG, "stream failed: ${e.message}")
                if (!replied) {
                    reply(call, JSObject().put("status", 0).put("error", e.message ?: "连接失败"))
                }
                if (live.containsKey(requestId)) emitError(requestId, e.message ?: "请求失败")
            } finally {
                live.remove(requestId)
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                    /* 已断开 */
                }
            }
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        // 先摘掉标记再断连：读循环看到 live 里没有了就退出，不会推 done / error
        live.remove(requestId)?.let {
            try {
                it.disconnect()
            } catch (_: Exception) {
                /* 已断开 */
            }
        }
        call.resolve()
    }

    private fun emitChunk(requestId: String, text: String) {
        if (text.isEmpty()) return
        notifyOnUi("chunk", JSObject().put("requestId", requestId).put("text", text))
    }

    private fun emitDone(requestId: String) {
        notifyOnUi("done", JSObject().put("requestId", requestId))
    }

    private fun emitError(requestId: String, message: String) {
        notifyOnUi("error", JSObject().put("requestId", requestId).put("message", message))
    }

    /** 回话与通知都必须在 UI 线程（Capacitor 的 bridge 操作 WebView） */
    private fun reply(call: PluginCall, data: JSObject) {
        onUi { call.resolve(data) }
    }

    private fun notifyOnUi(event: String, data: JSObject) {
        onUi { notifyListeners(event, data) }
    }

    private fun onUi(block: () -> Unit) {
        val activity = bridge?.activity
        if (activity == null) block() else activity.runOnUiThread(block)
    }
}
