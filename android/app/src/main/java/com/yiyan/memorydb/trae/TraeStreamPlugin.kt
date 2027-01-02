package com.yiyan.memorydb.trae

import android.util.Base64
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.zip.CRC32
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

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
        /** 官方客户端密钥（随客户端分发，非用户凭据）—— 与 src/services/aiProviders/traeAgentTask.ts 对齐 */
        const val BASE_KEY_HEX = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955"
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

    // ── 任务通道辅助能力（2027-01-02 第 8 次 4011 修复） ──

    /**
     * 请求体加封（AES-256-GCM）。
     *
     * 正常走 JS 的 WebCrypto；只有极老 WebView 没有 crypto.subtle 时才回落到这里。
     * 算法必须与 traeAgentTask.sealAgentTaskBody 完全一致：
     * 密钥 = BASE_KEY 前 8 字节与随机盐 XOR；nonce 12 字节；AAD = unix 秒；
     * body = base64(nonce ‖ 密文 ‖ tag)，盐 hex 作 pin。
     */
    @PluginMethod
    fun seal(call: PluginCall) {
        val plain = call.getString("plain")
        if (plain == null) {
            call.reject("plain is required")
            return
        }
        try {
            val key = hexToBytes(BASE_KEY_HEX)
            val salt = ByteArray(8).also { SecureRandom().nextBytes(it) }
            val nonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
            for (i in 0 until 8) key[i] = (key[i].toInt() xor salt[i].toInt()).toByte()
            val at = (System.currentTimeMillis() / 1000).toString()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD(at.toByteArray(Charsets.UTF_8))
            val ct = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            val body = Base64.encodeToString(nonce + ct, Base64.NO_WRAP)
            call.resolve(JSObject().put("body", body).put("pin", bytesToHex(salt)).put("at", at))
        } catch (e: Exception) {
            Log.w(TAG, "seal failed: ${e.message}")
            call.reject(e.message ?: "seal failed")
        }
    }

    /**
     * 图片上传三步（任务通道的发图必须先传成资源 id，不能内联 base64）：
     * 1. POST get_resource_upload_url 要上传地址；2. PUT 图片字节到对象存储；
     * 3. POST commit_resource_upload_result 确认（失败不致命，用 store_uri 当 id）。
     *
     * 为什么必须原生：PUT 到对象存储域会吃 WebView CORS（预检/自定义头都被拦）。
     */
    @PluginMethod
    fun uploadImage(call: PluginCall) {
        val baseUrl = call.getString("baseUrl")
        val dataBase64 = call.getString("dataBase64")
        if (baseUrl.isNullOrBlank() || dataBase64.isNullOrBlank()) {
            call.reject("baseUrl and dataBase64 are required")
            return
        }
        val headers = call.getObject("headers") ?: JSObject()
        val mime = call.getString("mime") ?: "image/png"

        pool.execute {
            try {
                val bytes = Base64.decode(dataBase64, Base64.DEFAULT)
                val ext = when (mime) {
                    "image/jpeg" -> "jpg"
                    "image/webp" -> "webp"
                    "image/gif" -> "gif"
                    else -> "png"
                }
                val target = "${UUID.randomUUID()}.$ext"
                val to = postJson(
                    "$baseUrl/api/ide/v1/get_resource_upload_url",
                    headers,
                    JSONObject().put("targets", JSONArray().put(target)).put("biz_type", "image"),
                )
                val merged = unwrapRecord(to)
                val store = merged.optJSONArray("store_infos")?.optJSONObject(0)
                val storeUri = store?.optString("store_uri", "") ?: ""
                val host = firstString(merged.opt("upload_hosts"))
                if (storeUri.isEmpty() || host.isEmpty()) throw IllegalStateException("上传地址接口没返回可用的存储位置")
                val auth = store?.optString("auth", "") ?: ""
                val putUrl = (if (host.startsWith("http")) host else "https://$host") + "/" + storeUri
                val crc = CRC32().apply { update(bytes) }.value
                val putHeaders = JSONObject()
                    .put("Authorization", auth)
                    .put("Content-CRC32", String.format("%08x", crc))
                    .put("Content-Type", mime)
                putBytes(putUrl, putHeaders, bytes)

                var done: JSONObject? = null
                try {
                    val commit = JSONObject()
                        .put("oids", JSONArray().put(storeUri))
                        .put("success_oids", JSONArray().put(storeUri))
                        .put("biz_type", "image")
                    if (merged.has("session_key") && !merged.isNull("session_key")) {
                        commit.put("session_key", merged.opt("session_key"))
                    }
                    done = postJson("$baseUrl/api/ide/v1/commit_resource_upload_result", headers, commit)
                } catch (e: Exception) {
                    Log.w(TAG, "commit upload skipped: ${e.message}")
                }
                val id = renamedResourceId(done) ?: renamedResourceId(to) ?: storeUri
                call.resolve(JSObject().put("id", id))
            } catch (e: Exception) {
                Log.w(TAG, "uploadImage failed: ${e.message}")
                call.reject(e.message ?: "image upload failed")
            }
        }
    }

    private fun postJson(url: String, headers: JSONObject, body: JSONObject): JSONObject {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            doInput = true
            connectTimeout = 20_000
            readTimeout = 30_000
        }
        val names = headers.keys()
        while (names.hasNext()) {
            val name = names.next()
            val value = headers.optString(name, "")
            if (value.isNotEmpty()) conn.setRequestProperty(name, value)
        }
        val payload = body.toString().toByteArray(Charsets.UTF_8)
        conn.setFixedLengthStreamingMode(payload.size)
        conn.outputStream.use { it.write(payload) }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        conn.disconnect()
        if (status !in 200..299) throw IllegalStateException("HTTP $status ${text.take(160)}")
        return JSONObject(text)
    }

    private fun putBytes(url: String, headers: JSONObject, bytes: ByteArray) {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "PUT"
            doOutput = true
            doInput = true
            connectTimeout = 20_000
            readTimeout = 60_000
            setFixedLengthStreamingMode(bytes.size)
        }
        val names = headers.keys()
        while (names.hasNext()) {
            val name = names.next()
            val value = headers.optString(name, "")
            if (value.isNotEmpty()) conn.setRequestProperty(name, value)
        }
        conn.outputStream.use { it.write(bytes) }
        val status = conn.responseCode
        if (status !in 200..299) {
            val text = conn.errorStream?.bufferedReader()?.use { it.readText() } ?: ""
            conn.disconnect()
            throw IllegalStateException("PUT $status ${text.take(160)}")
        }
        conn.inputStream?.use { it.readBytes() }
        conn.disconnect()
    }

    /** 合并 Result/result/data 包装字段（与被测的 JS 实现一致） */
    private fun unwrapRecord(raw: JSONObject): JSONObject {
        val out = JSONObject(raw.toString())
        for (key in listOf("Result", "result", "data")) {
            val nested = raw.optJSONObject(key) ?: continue
            val it = nested.keys()
            while (it.hasNext()) {
                val k = it.next()
                if (!out.has(k)) out.put(k, nested.opt(k))
            }
        }
        return out
    }

    private fun firstString(value: Any?): String = when (value) {
        null -> ""
        is JSONArray -> if (value.length() > 0) value.optString(0, "") else ""
        is String -> value
        else -> value.toString()
    }

    /** 递归找 override_resource_id（上传确认后 Trae 给图片的新 id） */
    private fun renamedResourceId(value: Any?): String? {
        when (value) {
            is JSONObject -> {
                val direct = value.optString("override_resource_id", "")
                if (direct.isNotEmpty()) return direct
                val it = value.keys()
                while (it.hasNext()) {
                    val id = renamedResourceId(value.opt(it.next()))
                    if (!id.isNullOrEmpty()) return id
                }
            }
            is JSONArray -> {
                for (i in 0 until value.length()) {
                    val id = renamedResourceId(value.opt(i))
                    if (!id.isNullOrEmpty()) return id
                }
            }
        }
        return null
    }

    private fun hexToBytes(hex: String): ByteArray {
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            out[i] = ((Character.digit(hex[i * 2], 16) shl 4) or Character.digit(hex[i * 2 + 1], 16)).toByte()
        }
        return out
    }

    private fun bytesToHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) sb.append(String.format("%02x", b.toInt() and 0xff))
        return sb.toString()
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
