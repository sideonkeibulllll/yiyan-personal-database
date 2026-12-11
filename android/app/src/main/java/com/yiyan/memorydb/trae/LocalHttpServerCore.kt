package com.yiyan.memorydb.trae

import android.util.Base64
import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 本地 OpenAI 兼容端点的传输层（v7.0.3）
 *
 * ## 为什么不能用 `@cantoo/capacitor-http-server`
 *
 * 那个插件的 `respond()` 只有 `bodyText / bodyBase64 / bodyFilePath` 三种回法，
 * `Content-Length` 由它自己算，**没有 chunked 流式写入**，而且未应答请求 60 秒就
 * 返 504。DSH 这类 agent 的一个轮次经常超过 60 秒，用它必然是「转圈到超时」。
 *
 * 所以这里自己写一个最小 HTTP/1.1 服务：
 *  - 只监听 **127.0.0.1**（不暴露到局域网，别改）
 *  - 请求解析完就把「事件」交给 JS（`LocalHttpServerPlugin`），本层不含业务逻辑
 *  - 响应支持一次性写（`respond`）与 chunked 流式写（`streamStart/Chunk/End`）
 *
 * ## 线程模型
 *
 * accept 一个线程，每个连接一个线程（连接会一直挂着等 JS 分块写回）。
 * 所有写操作在 `Pending` 的锁里做，保证同一个请求不会被交错写坏。
 *
 * 挂在 `object` 上而不是 Plugin 上：Plugin 随 Activity 走，而服务要活到进程结束
 * （Activity 重建时不该掉线）。
 */
object LocalHttpServerCore {

    private const val TAG = "YiyanLocalApi"

    /** 只在本机回环上监听 —— 强烈建议保持，改 0.0.0.0 等于把免费额度开给全网 */
    private const val BIND_HOST = "127.0.0.1"

    /** 请求体上限（对话历史可能很大，但 8MB 足够，超过就是误用） */
    private const val MAX_BODY_BYTES = 8 * 1024 * 1024

    /** 读请求的超时（不是响应超时：响应由 JS 决定多久，可能几分钟） */
    private const val READ_TIMEOUT_MS = 30_000

    /** 请求进来后多久没写完响应就放弃（兜住 JS 侧崩溃/卡死的情况） */
    private const val RESPONSE_IDLE_TIMEOUT_MS = 15 * 60 * 1000L

    /** JS 侧收到的请求（字段与 TS 的 LocalApiRequest 对齐） */
    data class IncomingRequest(
        val requestId: String,
        val method: String,
        val path: String,
        val query: String,
        val headers: Map<String, String>,
        val body: String,
    )

    /** JS 侧要实现的回调（在本层的工作线程上调用，实现方自己负责切线程） */
    interface Listener {
        fun onLocalRequest(request: IncomingRequest)
    }

    private var serverSocket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()
    private val pending = ConcurrentHashMap<String, Pending>()
    private val running = AtomicBoolean(false)

    @Volatile
    private var listener: Listener? = null

    /** 起服务；`port = 0` 时由系统分配。返回实际监听端口 */
    @Synchronized
    fun start(port: Int, callback: Listener): Int {
        stop()
        listener = callback
        val socket = ServerSocket()
        socket.reuseAddress = true
        socket.bind(InetSocketAddress(InetAddress.getByName(BIND_HOST), port), 16)
        serverSocket = socket
        running.set(true)
        val actualPort = socket.localPort
        pool.execute { acceptLoop(socket) }
        Log.i(TAG, "本地 API 已监听 $BIND_HOST:$actualPort")
        return actualPort
    }

    @Synchronized
    fun stop() {
        running.set(false)
        listener = null
        try {
            serverSocket?.close()
        } catch (_: Exception) {
            /* 已关闭 */
        }
        serverSocket = null
        // 把所有还挂着的连接一起放掉，否则 JS 那边会留一堆等不到回应的流
        for (key in pending.keys.toList()) {
            pending.remove(key)?.closeQuietly()
        }
    }

    fun isRunning(): Boolean = running.get() && serverSocket != null

    /** 当前监听端口（没在跑时返回 0） */
    fun currentPort(): Int = if (isRunning()) serverSocket?.localPort ?: 0 else 0

    /** 正在处理中的请求数（诊断并发问题用） */
    fun activeCount(): Int = pending.size

    /** 一次性响应 */
    fun respond(requestId: String, status: Int, headers: Map<String, String>, body: String): Boolean {
        val target = pending.remove(requestId) ?: return false
        return target.writeOnce(status, headers, body)
    }

    /**
     * 一次性响应（二进制，v7.0.5）。
     *
     * JS 侧只能把图片以 base64 传过桥，这里解码成字节再按字节写。
     * **不能走 `respond`**：那条路会把字符串按 UTF-8 编码，图片里 0x80 以上的字节
     * 会被替换成 U+FFFD，客户端最终拿到的是废图。
     */
    fun respondBase64(requestId: String, status: Int, headers: Map<String, String>, base64: String): Boolean {
        val target = pending.remove(requestId) ?: return false
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "base64 解码失败: ${e.message}")
            return target.writeOnce(
                400,
                mapOf("Content-Type" to "text/plain; charset=utf-8"),
                "图片响应解码失败",
            )
        }
        return target.writeOnceBytes(status, headers, bytes)
    }

    /** 开始流式响应（写头 + 进入 chunked 模式） */
    fun streamStart(requestId: String, status: Int, headers: Map<String, String>): Boolean {
        val target = pending[requestId] ?: return false
        return target.beginStream(status, headers)
    }

    /** 写一块流式正文；`text` 为空会被忽略 */
    fun streamChunk(requestId: String, text: String): Boolean {
        val target = pending[requestId] ?: return false
        return target.writeChunk(text)
    }

    /** 结束流式响应 */
    fun streamEnd(requestId: String): Boolean {
        val target = pending.remove(requestId) ?: return false
        return target.endStream()
    }

    /** 主动掐断一个请求（客户端断开时 JS 会调） */
    fun abort(requestId: String) {
        pending.remove(requestId)?.closeQuietly()
    }

    // ── 内部实现 ──

    private fun acceptLoop(socket: ServerSocket) {
        while (running.get()) {
            try {
                val client = socket.accept()
                // 每次接受新连接顺带清理死请求（放循环外就只在启动时清一次，等于没清）
                pruneStale()
                pool.execute { handleClient(client) }
            } catch (e: Exception) {
                if (running.get()) Log.w(TAG, "accept 中断: ${e.message}")
            }
        }
    }

    /** 清掉迟迟没有人回应的请求（JS 崩了 / 页面切走） */
    private fun pruneStale() {
        val now = System.currentTimeMillis()
        for ((key, value) in pending) {
            if (now - value.createdAt > RESPONSE_IDLE_TIMEOUT_MS) {
                Log.w(TAG, "请求超时未响应，丢弃: $key")
                pending.remove(key)?.closeQuietly()
            }
        }
    }

    private fun handleClient(client: Socket) {
        var requestId: String? = null
        try {
            client.soTimeout = READ_TIMEOUT_MS
            val input = BufferedInputStream(client.getInputStream())

            val requestLine = readLine(input) ?: return
            val parts = requestLine.split(' ').filter { it.isNotEmpty() }
            if (parts.size < 2) return
            val method = parts[0].uppercase()
            val target = parts[1]
            val questionMark = target.indexOf('?')
            val path = if (questionMark >= 0) target.substring(0, questionMark) else target
            val query = if (questionMark >= 0) target.substring(questionMark + 1) else ""

            val headers = LinkedHashMap<String, String>()
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon <= 0) continue
                headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
            }

            val body = readBody(input, headers)
            if (body == null) {
                writeRawAndClose(client, 413, "Payload Too Large", "请求体超过 ${MAX_BODY_BYTES} 字节")
                return
            }

            val handler = listener
            if (handler == null) {
                writeRawAndClose(client, 503, "Service Unavailable", "本地端点未启动")
                return
            }

            val id = UUID.randomUUID().toString()
            requestId = id
            pending[id] = Pending(client)
            Log.i(TAG, "→ $method $path (${body.length} 字符)")

            try {
                handler.onLocalRequest(
                    IncomingRequest(
                        requestId = id,
                        method = method,
                        path = path,
                        query = query,
                        headers = headers,
                        body = body,
                    ),
                )
            } catch (e: Exception) {
                /* 回调抛错时必须回一个明确的 500。
                 * 直接关连接的话客户端只会看到「连接被重置/一直没响应」，
                 * 表现就是 DSH 那种「卡住不动」—— 排查起来像服务端死了。 */
                Log.e(TAG, "回调抛错: ${e.message}")
                pending.remove(id)?.writeOnce(
                    500,
                    mapOf("Content-Type" to "application/json; charset=utf-8"),
                    """{"error":{"message":"本地端点内部错误"}}""",
                )
                requestId = null
            }
            // 连接故意不关：等 JS 调 respond / streamStart…streamEnd
        } catch (e: Exception) {
            Log.w(TAG, "处理连接失败: ${e.message}")
            requestId?.let { pending.remove(it)?.closeQuietly() }
            closeQuietly(client)
        }
    }

    private fun closeQuietly(client: Socket) {
        try {
            client.close()
        } catch (_: Exception) {
            /* 已关闭 */
        }
    }

    /** 逐字节读一行（不用 BufferedReader，避免把后面的二进制 body 吃掉） */
    private fun readLine(input: InputStream): String? {
        val buffer = StringBuilder()
        var previous = -1
        while (true) {
            val byte = input.read()
            if (byte == -1) return if (buffer.isEmpty()) null else buffer.toString()
            if (byte == '\n'.code) {
                if (previous == '\r'.code && buffer.isNotEmpty()) buffer.setLength(buffer.length - 1)
                return buffer.toString()
            }
            buffer.append(byte.toChar())
            previous = byte
        }
    }

    /** 读请求体；超过上限返回 null */
    private fun readBody(input: InputStream, headers: Map<String, String>): String? {
        if (headers["transfer-encoding"]?.lowercase()?.contains("chunked") == true) {
            return readChunkedBody(input)
        }
        val length = headers["content-length"]?.toLongOrNull() ?: 0L
        if (length <= 0L) return ""
        if (length > MAX_BODY_BYTES) return null
        val bytes = ByteArray(length.toInt())
        var offset = 0
        while (offset < bytes.size) {
            val read = input.read(bytes, offset, bytes.size - offset)
            if (read <= 0) break
            offset += read
        }
        return String(bytes, 0, offset, Charsets.UTF_8)
    }

    private fun readChunkedBody(input: InputStream): String? {
        val out = StringBuilder()
        var total = 0
        while (true) {
            val sizeLine = readLine(input) ?: break
            val sizeHex = sizeLine.trim().substringBefore(';').trim()
            val size = sizeHex.toIntOrNull(16) ?: break
            if (size == 0) {
                readLine(input) // 吃掉结尾的空行
                break
            }
            total += size
            if (total > MAX_BODY_BYTES) return null
            val bytes = ByteArray(size)
            var offset = 0
            while (offset < size) {
                val read = input.read(bytes, offset, size - offset)
                if (read <= 0) break
                offset += read
            }
            out.append(String(bytes, 0, offset, Charsets.UTF_8))
            readLine(input) // 每块末尾的 CRLF
        }
        return out.toString()
    }

    private fun writeRawAndClose(client: Socket, status: Int, reason: String, message: String) {
        try {
            val bytes = message.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status $reason\r\n" +
                "Content-Type: text/plain; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\n" +
                "Connection: close\r\n\r\n"
            val out = BufferedOutputStream(client.getOutputStream())
            out.write(head.toByteArray(Charsets.UTF_8))
            out.write(bytes)
            out.flush()
        } catch (_: Exception) {
            /* 客户端已走 */
        } finally {
            try {
                client.close()
            } catch (_: Exception) {
                /* 已关闭 */
            }
        }
    }

    /** 一个挂起中的响应：持有 socket 与输出流，所有写都在锁内 */
    private class Pending(val socket: Socket) {
        val createdAt: Long = System.currentTimeMillis()
        private val out = BufferedOutputStream(socket.getOutputStream())
        private var closed = false
        private var streaming = false

        @Synchronized
        fun writeOnce(status: Int, headers: Map<String, String>, body: String): Boolean =
            writeOnceBytes(status, headers, body.toByteArray(Charsets.UTF_8))

        /** 按字节写（图片走这条；monitor 可重入，被 writeOnce 调用没问题） */
        @Synchronized
        fun writeOnceBytes(status: Int, headers: Map<String, String>, bytes: ByteArray): Boolean {
            if (closed) return false
            return try {
                writeHeader(status, headers, "Content-Length: ${bytes.size}\r\n")
                out.write(bytes)
                out.flush()
                true
            } catch (e: Exception) {
                Log.w(TAG, "写响应失败: ${e.message}")
                false
            } finally {
                closeQuietly()
            }
        }

        @Synchronized
        fun beginStream(status: Int, headers: Map<String, String>): Boolean {
            if (closed) return false
            streaming = true
            return try {
                writeHeader(status, headers, "Transfer-Encoding: chunked\r\n")
                out.flush()
                true
            } catch (e: Exception) {
                Log.w(TAG, "开始流式失败: ${e.message}")
                closeQuietly()
                false
            }
        }

        @Synchronized
        fun writeChunk(text: String): Boolean {
            if (closed || !streaming || text.isEmpty()) return false
            return try {
                val bytes = text.toByteArray(Charsets.UTF_8)
                out.write("${Integer.toHexString(bytes.size)}\r\n".toByteArray(Charsets.UTF_8))
                out.write(bytes)
                out.write("\r\n".toByteArray(Charsets.UTF_8))
                out.flush()
                true
            } catch (e: Exception) {
                Log.w(TAG, "写流失败: ${e.message}")
                closeQuietly()
                false
            }
        }

        @Synchronized
        fun endStream(): Boolean {
            if (closed) return false
            return try {
                if (streaming) {
                    out.write("0\r\n\r\n".toByteArray(Charsets.UTF_8))
                    out.flush()
                }
                true
            } catch (e: Exception) {
                Log.w(TAG, "结束流失败: ${e.message}")
                false
            } finally {
                closeQuietly()
            }
        }

        private fun writeHeader(status: Int, headers: Map<String, String>, extra: String) {
            val builder = StringBuilder()
            builder.append("HTTP/1.1 $status ${reasonOf(status)}\r\n")
            for ((name, value) in headers) {
                // 长度类头由我们自己算，避免和 extra 冲突
                val lower = name.lowercase()
                if (lower == "content-length" || lower == "transfer-encoding") continue
                builder.append(name).append(": ").append(value).append("\r\n")
            }
            builder.append("Connection: close\r\n")
            builder.append(extra)
            builder.append("\r\n")
            out.write(builder.toString().toByteArray(Charsets.UTF_8))
        }

        @Synchronized
        fun closeQuietly() {
            if (closed) return
            closed = true
            try {
                out.flush()
            } catch (_: Exception) {
                /* 忽略 */
            }
            try {
                socket.close()
            } catch (_: Exception) {
                /* 已关闭 */
            }
        }

        private fun reasonOf(status: Int): String = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            413 -> "Payload Too Large"
            500 -> "Internal Server Error"
            502 -> "Bad Gateway"
            else -> "OK"
        }
    }
}
