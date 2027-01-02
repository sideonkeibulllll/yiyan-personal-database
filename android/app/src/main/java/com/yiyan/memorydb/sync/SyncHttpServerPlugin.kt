package com.yiyan.memorydb.sync

import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URL
import java.util.Collections
import java.util.UUID
import java.util.concurrent.Executors

/**
 * 设备互通 · JS 桥（v7.7.0）
 *
 * 对外契约（与 src/services/syncServerNative.ts 对齐）：
 *  - `start({ port })` → `{ port }`；`stop()`；`status()` → `{ running, port, active }`
 *  - `lanIps()` → `{ ips: [...] }`（本机局域网 IPv4，原生枚举网卡，不依赖 STUN）
 *  - `respond({ requestId, status, headers, body })`       小响应（JSON）
 *  - `respondFile({ requestId, status, headers, filePath })` 文件响应（zip，相对 Cache 路径）
 *  - `httpRequest({ method, url, headers, body?, bodyFilePath?, toFile?, timeoutMs? })`
 *      客户端原生 HTTP：头 / 小 body 直接带；大 body 读缓存文件流式上传；
 *      `toFile=true` 且 2xx 时把响应流写进缓存文件（大包下载不过桥）
 *  - 事件 `syncRequest`：`{ requestId, method, path, query, headers, bodyFilePath?, bodyBytes, remoteIp }`
 *
 * ⚠️ 所有写回方法返回 `{ ok }`：false 表示该请求已不在（客户端断开 / 超时回收）。
 */
@CapacitorPlugin(name = "SyncServer")
class SyncHttpServerPlugin : Plugin(), SyncHttpServerCore.Listener {

    private companion object {
        const val TAG = "YiyanSync"
        const val CONNECT_TIMEOUT_MS = 8_000
    }

    /** 客户端 HTTP 在后台线程跑，别堵 Capacitor 的桥线程 */
    private val httpPool = Executors.newCachedThreadPool()

    // ── 服务端 ──

    @PluginMethod
    fun start(call: PluginCall) {
        val port = call.getInt("port", 0) ?: 0
        try {
            val actualPort = SyncHttpServerCore.start(port, context.cacheDir, this)
            // 前台服务保活；失败不致命（App 在前台时照常能收）
            SyncServerService.start(context)
            call.resolve(JSObject().put("port", actualPort))
        } catch (e: Exception) {
            Log.e(TAG, "设备互通服务启动失败: ${e.message}")
            call.reject("设备互通服务启动失败：${e.message}")
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        SyncHttpServerCore.stop()
        SyncServerService.stop(context)
        call.resolve()
    }

    @PluginMethod
    fun status(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("running", SyncHttpServerCore.isRunning())
                .put("port", SyncHttpServerCore.currentPort())
                .put("active", SyncHttpServerCore.activeCount()),
        )
    }

    /**
     * 本机局域网 IPv4 列表。
     * 优先 wlan（WiFi），其次 eth，最后其它（跳过 loopback / 链路本地；蜂窝与 VPN 排最后）。
     */
    @PluginMethod
    fun lanIps(call: PluginCall) {
        val ranked = ArrayList<Pair<Int, String>>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            if (interfaces != null) {
                for (ni in Collections.list(interfaces)) {
                    if (!ni.isUp || ni.isLoopback) continue
                    val name = ni.name.lowercase()
                    val priority = when {
                        name.startsWith("wlan") || name.startsWith("swlan") || name.startsWith("ap") -> 0
                        name.startsWith("eth") -> 1
                        name.startsWith("rmnet") || name.startsWith("ccmni") ||
                            name.startsWith("tun") || name.startsWith("dummy") -> 4
                        else -> 2
                    }
                    for (addr in Collections.list(ni.inetAddresses)) {
                        if (addr !is Inet4Address) continue
                        if (addr.isLoopbackAddress || addr.isLinkLocalAddress) continue
                        val ip = addr.hostAddress ?: continue
                        if (ip.startsWith("127.")) continue
                        ranked.add(priority to ip)
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "枚举网卡失败: ${e.message}")
        }
        val ips = ranked.sortedBy { it.first }.map { it.second }.distinct()
        val array = com.getcapacitor.JSArray()
        for (ip in ips) array.put(ip)
        call.resolve(JSObject().put("ips", array))
    }

    @PluginMethod
    fun respond(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val status = call.getInt("status", 200) ?: 200
        val ok = SyncHttpServerCore.respond(requestId, status, readHeaders(call), call.getString("body") ?: "")
        call.resolve(JSObject().put("ok", ok))
    }

    @PluginMethod
    fun respondFile(call: PluginCall) {
        val requestId = call.getString("requestId")
        if (requestId.isNullOrBlank()) {
            call.reject("requestId is required")
            return
        }
        val filePath = call.getString("filePath")
        if (filePath.isNullOrBlank()) {
            call.reject("filePath is required")
            return
        }
        val status = call.getInt("status", 200) ?: 200
        val ok = SyncHttpServerCore.respondFile(requestId, status, readHeaders(call), filePath)
        call.resolve(JSObject().put("ok", ok))
    }

    /** HTTP 请求到达（工作线程）→ 切 UI 线程通知 JS */
    override fun onSyncRequest(request: SyncHttpServerCore.IncomingRequest) {
        val payload = JSObject().apply {
            put("requestId", request.requestId)
            put("method", request.method)
            put("path", request.path)
            put("query", request.query)
            put("headers", JSObject.fromJSONObject(toJson(request.headers)))
            put("bodyFilePath", request.bodyFilePath ?: "")
            put("bodyBytes", request.bodyBytes)
            put("remoteIp", request.remoteIp ?: "")
        }
        val activity = bridge?.activity
        if (activity == null) {
            notifyListeners("syncRequest", payload)
        } else {
            activity.runOnUiThread { notifyListeners("syncRequest", payload) }
        }
    }

    // ── 客户端原生 HTTP ──

    @PluginMethod
    fun httpRequest(call: PluginCall) {
        val method = (call.getString("method") ?: "GET").uppercase()
        val url = call.getString("url")
        if (url.isNullOrBlank()) {
            call.reject("url is required")
            return
        }
        val headers = call.getObject("headers")
        val body = call.getString("body")
        val bodyFilePath = call.getString("bodyFilePath")
        val toFile = call.getBoolean("toFile") ?: false
        val timeoutMs = call.getInt("timeoutMs") ?: 120_000
        val cacheRoot = context.cacheDir

        httpPool.execute {
            val result = JSObject()
            var conn: HttpURLConnection? = null
            try {
                val http = URL(url).openConnection() as HttpURLConnection
                conn = http
                http.requestMethod = method
                http.connectTimeout = CONNECT_TIMEOUT_MS
                http.readTimeout = timeoutMs
                http.instanceFollowRedirects = false
                http.useCaches = false
                if (headers != null) {
                    val keys = headers.keys()
                    while (keys.hasNext()) {
                        val key = keys.next()
                        val value = headers.optString(key, "")
                        if (key.isNotEmpty()) http.setRequestProperty(key, value)
                    }
                }

                if (body != null) {
                    val bytes = body.toByteArray(Charsets.UTF_8)
                    http.doOutput = true
                    http.setFixedLengthStreamingMode(bytes.size)
                    http.outputStream.use { it.write(bytes) }
                } else if (!bodyFilePath.isNullOrEmpty()) {
                    val file = resolveCacheFile(cacheRoot, bodyFilePath)
                    if (file == null || !file.isFile) {
                        call.resolve(JSObject().put("status", 0).put("error", "上传文件不存在: $bodyFilePath"))
                        return@execute
                    }
                    http.doOutput = true
                    http.setFixedLengthStreamingMode(file.length())
                    http.outputStream.use { out ->
                        FileInputStream(file).use { fin -> fin.copyTo(out, 64 * 1024) }
                    }
                }

                val status = http.responseCode
                val respHeaders = JSObject()
                for ((name, values) in http.headerFields) {
                    if (name == null) continue
                    respHeaders.put(name.lowercase(), values.joinToString(", "))
                }
                result.put("status", status)
                result.put("headers", respHeaders)

                if (status in 200..299 && toFile) {
                    val tmpDir = File(cacheRoot, SyncHttpServerCore.TEMP_DIR)
                    tmpDir.mkdirs()
                    val outFile = File(tmpDir, "resp-${UUID.randomUUID()}.bin")
                    var bytes = 0L
                    http.inputStream.use { input ->
                        FileOutputStream(outFile).use { out -> bytes = input.copyTo(out, 64 * 1024) }
                    }
                    result.put("filePath", "${SyncHttpServerCore.TEMP_DIR}/${outFile.name}")
                    result.put("bytes", bytes)
                } else {
                    val stream = if (status >= 400) http.errorStream else http.inputStream
                    val text = try {
                        stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                    } catch (_: Exception) {
                        ""
                    }
                    result.put("body", text)
                }
            } catch (e: Exception) {
                result.put("status", 0)
                result.put("error", e.message ?: e.javaClass.simpleName)
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Exception) {
                    /* 忽略 */
                }
            }
            call.resolve(result)
        }
    }

    /** 把相对 Cache 的路径解析成真实文件（越界返回 null） */
    private fun resolveCacheFile(root: File, relPath: String): File? {
        return try {
            val base = root.canonicalFile
            val target = File(base, relPath).canonicalFile
            val prefix = base.path + File.separator
            if (target.path == base.path || target.path.startsWith(prefix)) target else null
        } catch (_: Exception) {
            null
        }
    }

    private fun readHeaders(call: PluginCall): Map<String, String> {
        val source = call.getObject("headers") ?: return emptyMap()
        val result = LinkedHashMap<String, String>()
        val keys = source.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = source.optString(key, "")
            if (value.isNotEmpty()) result[key] = value
        }
        return result
    }

    private fun toJson(map: Map<String, String>): org.json.JSONObject {
        val json = org.json.JSONObject()
        for ((key, value) in map) json.put(key, value)
        return json
    }
}
