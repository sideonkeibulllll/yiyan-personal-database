package com.yiyan.memorydb.sync

import android.util.Log
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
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
 * 设备互通服务端 · 传输层（v7.7.0）
 *
 * 与本地 AI 端点的 [com.yiyan.memorydb.trae.LocalHttpServerCore] 同源同风格，
 * 但为「局域网大包同步」做了四处关键改动：
 *
 *  - **绑定 0.0.0.0**：要让同一 WiFi 下的其他设备连进来（AI 端点只绑 127.0.0.1）
 *  - **请求体落临时文件**：大 zip 直接写到 `cacheDir/sync-tmp/req-<uuid>.bin`，
 *    只把「相对路径 + 字节数」交给 JS —— 不走 JS 桥，不占内存，上限 512MB
 *  - **响应可流式发文件**：JS 先把 zip 写到缓存目录，再 `respondFile` 让原生按
 *    字节流出（`Content-Length` 由原生算），大包同样不过桥
 *  - **不设 60 秒限制**：打包 / 导入可能要几分钟，只在 30 分钟无回应时回收挂起请求
 *
 * 本层不含任何业务逻辑与鉴权 —— 鉴权在 JS 协议层（syncProtocol.ts），
 * 这一层只负责把 HTTP 搬进搬出。
 */
object SyncHttpServerCore {

    private const val TAG = "YiyanSync"

    /** 监听所有网卡（局域网设备才能访问）。别改成 127.0.0.1，否则其他设备永远连不上 */
    private const val BIND_HOST = "0.0.0.0"

    /** 请求体上限（大包场景：含原图/作品的整体 zip） */
    private const val MAX_BODY_BYTES = 512L * 1024 * 1024

    /** 读请求的超时（不是响应超时：响应由 JS 决定，可能几分钟） */
    private const val READ_TIMEOUT_MS = 60_000

    /** 请求进来后多久没人写响应就回收（兜住 JS 侧崩溃 / 页面被销毁） */
    private const val RESPONSE_IDLE_TIMEOUT_MS = 30 * 60 * 1000L

    /** 临时文件目录名（JS 侧按 `sync-tmp/xxx` 相对路径引用） */
    const val TEMP_DIR = "sync-tmp"

    /** 请求体描述：JS 收到时可直接用 Filesystem 读这个相对缓存路径 */
    data class IncomingRequest(
        val requestId: String,
        val method: String,
        val path: String,
        val query: String,
        val headers: Map<String, String>,
        /** 相对 cacheDir 的路径；无请求体时为 null */
        val bodyFilePath: String?,
        val bodyBytes: Long,
        val remoteIp: String?,
    )

    interface Listener {
        fun onSyncRequest(request: IncomingRequest)
    }

    private var serverSocket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()
    private val pending = ConcurrentHashMap<String, Pending>()
    private val running = AtomicBoolean(false)

    @Volatile
    private var listener: Listener? = null

    @Volatile
    private var cacheDir: File? = null

    /** 起服务；`port = 0` 时由系统分配。返回实际监听端口 */
    @Synchronized
    fun start(port: Int, cacheRoot: File, callback: Listener): Int {
        stop()
        cacheDir = cacheRoot
        val tmpDir = File(cacheRoot, TEMP_DIR)
        tmpDir.mkdirs()
        cleanupStaleFiles(tmpDir)

        listener = callback
        var socket = ServerSocket()
        socket.reuseAddress = true
        try {
            socket.bind(InetSocketAddress(InetAddress.getByName(BIND_HOST), port), 16)
        } catch (e: Exception) {
            // 指定端口被占用时退回系统分配，别让「开服务」直接失败
            if (port == 0) throw e
            Log.w(TAG, "端口 $port 绑定失败（${e.message}），改用系统分配端口")
            try {
                socket.close()
            } catch (_: Exception) {
                /* 忽略 */
            }
            socket = ServerSocket()
            socket.reuseAddress = true
            socket.bind(InetSocketAddress(InetAddress.getByName(BIND_HOST), 0), 16)
        }
        serverSocket = socket
        running.set(true)
        val actualPort = socket.localPort
        pool.execute { acceptLoop(socket) }
        Log.i(TAG, "设备互通服务已监听 $BIND_HOST:$actualPort")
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
        for (key in pending.keys.toList()) {
            pending.remove(key)?.closeQuietly()
        }
    }

    fun isRunning(): Boolean = running.get() && serverSocket != null

    fun currentPort(): Int = if (isRunning()) serverSocket?.localPort ?: 0 else 0

    fun activeCount(): Int = pending.size

    /** 一次性文本响应（JSON 等） */
    fun respond(requestId: String, status: Int, headers: Map<String, String>, body: String): Boolean {
        val target = pending.remove(requestId) ?: return false
        return target.writeOnce(status, headers, body)
    }

    /**
     * 文件响应：`filePath` 为相对 cacheDir 的路径（JS 写好的 zip 等）。
     * 发送完成后删除该临时文件（它在 Cache 目录下，本来就是一次性产物）。
     */
    fun respondFile(requestId: String, status: Int, headers: Map<String, String>, filePath: String): Boolean {
        val target = pending.remove(requestId) ?: return false
        val root = cacheDir
        val file = resolveInside(root, filePath)
        if (file == null || !file.isFile) {
            Log.w(TAG, "响应文件不存在或越界: $filePath")
            return target.writeOnce(
                404,
                mapOf("Content-Type" to "application/json; charset=utf-8"),
                """{"ok":false,"error":"file_not_found","message":"响应文件不存在"}""",
            )
        }
        return try {
            target.writeFile(status, headers, file)
        } finally {
            try {
                file.delete()
            } catch (_: Exception) {
                /* 清理失败不影响响应 */
            }
        }
    }

    // ── 内部实现 ──

    /** 把相对路径解析到 cacheDir 之内；越界（../）返回 null */
    private fun resolveInside(root: File?, relPath: String): File? {
        if (root == null) return null
        return try {
            val base = root.canonicalFile
            val target = File(base, relPath).canonicalFile
            val prefix = base.path + File.separator
            if (target.path == base.path || target.path.startsWith(prefix)) target else null
        } catch (_: Exception) {
            null
        }
    }

    /** 启动时清掉一天前遗留的临时文件（上次异常退出 / JS 崩溃留下的） */
    private fun cleanupStaleFiles(tmpDir: File) {
        val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
        val files = tmpDir.listFiles() ?: return
        var removed = 0
        for (f in files) {
            if (f.isFile && f.lastModified() < cutoff) {
                if (f.delete()) removed++
            }
        }
        if (removed > 0) Log.i(TAG, "清理过期临时文件 $removed 个")
    }

    private fun acceptLoop(socket: ServerSocket) {
        while (running.get()) {
            try {
                val client = socket.accept()
                pruneStale()
                pool.execute { handleClient(client) }
            } catch (e: Exception) {
                if (running.get()) Log.w(TAG, "accept 中断: ${e.message}")
            }
        }
    }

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
        var bodyFile: File? = null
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

            val root = cacheDir
            if (root == null) {
                writeRawAndClose(client, 503, "Service Unavailable", "设备互通服务未就绪")
                return
            }

            // 请求体 → 临时文件（无 body 时为 null）
            val tmpDir = File(root, TEMP_DIR)
            tmpDir.mkdirs()
            val id = UUID.randomUUID().toString()
            val bodyResult = readBodyToFile(input, headers, tmpDir, id)
            if (bodyResult == null) {
                writeRawAndClose(client, 413, "Payload Too Large", "请求体超过 ${MAX_BODY_BYTES} 字节")
                return
            }
            bodyFile = bodyResult.file
            val relBodyPath = bodyFile?.let { "$TEMP_DIR/${it.name}" }
            val bodyBytes = bodyResult.bytes

            val handler = listener
            if (handler == null) {
                writeRawAndClose(client, 503, "Service Unavailable", "设备互通服务未启动")
                return
            }

            requestId = id
            pending[id] = Pending(client, bodyFile)
            bodyFile = null // 所有权交给 Pending，由它负责删除
            val remoteIp = try {
                client.inetAddress?.hostAddress
            } catch (_: Exception) {
                null
            }
            Log.i(TAG, "→ $method $path (${bodyBytes}B) from $remoteIp")

            try {
                handler.onSyncRequest(
                    IncomingRequest(
                        requestId = id,
                        method = method,
                        path = path,
                        query = query,
                        headers = headers,
                        bodyFilePath = relBodyPath,
                        bodyBytes = bodyBytes,
                        remoteIp = remoteIp,
                    ),
                )
            } catch (e: Exception) {
                // 回调抛错必须回明确的 500，否则客户端只会看到「卡住」
                Log.e(TAG, "回调抛错: ${e.message}")
                pending.remove(id)?.writeOnce(
                    500,
                    mapOf("Content-Type" to "application/json; charset=utf-8"),
                    """{"ok":false,"error":"internal_error","message":"服务端内部错误"}""",
                )
                requestId = null
            }
        } catch (e: Exception) {
            Log.w(TAG, "处理连接失败: ${e.message}")
            requestId?.let { pending.remove(it)?.closeQuietly() }
            try {
                bodyFile?.delete()
            } catch (_: Exception) {
                /* 忽略 */
            }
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

    private class BodyResult(val file: File?, val bytes: Long)

    /**
     * 把请求体写到临时文件。
     * 无 body → BodyResult(null, 0)；超过上限 → null。
     */
    private fun readBodyToFile(
        input: InputStream,
        headers: Map<String, String>,
        tmpDir: File,
        id: String,
    ): BodyResult? {
        val chunked = headers["transfer-encoding"]?.lowercase()?.contains("chunked") == true
        val length = headers["content-length"]?.toLongOrNull() ?: -1L
        if (!chunked && length <= 0L) return BodyResult(null, 0L)
        if (!chunked && length > MAX_BODY_BYTES) return null

        val file = File(tmpDir, "req-$id.bin")
        var total = 0L
        try {
            BufferedOutputStream(FileOutputStream(file)).use { out ->
                if (chunked) {
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val sizeLine = readLine(input) ?: break
                        val sizeHex = sizeLine.trim().substringBefore(';').trim()
                        var size = sizeHex.toLongOrNull(16) ?: break
                        if (size == 0L) {
                            readLine(input) // 吃掉结尾空行
                            break
                        }
                        if (total + size > MAX_BODY_BYTES) {
                            out.flush()
                            file.delete()
                            return null
                        }
                        while (size > 0L) {
                            val want = minOf(size, buf.size.toLong()).toInt()
                            val read = input.read(buf, 0, want)
                            if (read <= 0) break
                            out.write(buf, 0, read)
                            size -= read
                            total += read
                        }
                        readLine(input) // 块末尾 CRLF
                    }
                } else {
                    val buf = ByteArray(64 * 1024)
                    var remaining = length
                    while (remaining > 0L) {
                        val want = minOf(remaining, buf.size.toLong()).toInt()
                        val read = input.read(buf, 0, want)
                        if (read <= 0) break
                        out.write(buf, 0, read)
                        remaining -= read
                        total += read
                    }
                }
            }
            return if (total > 0L) BodyResult(file, total) else {
                file.delete()
                BodyResult(null, 0L)
            }
        } catch (e: Exception) {
            try {
                file.delete()
            } catch (_: Exception) {
                /* 忽略 */
            }
            throw e
        }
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
            closeQuietly(client)
        }
    }

    /** 一个挂起中的响应：持有 socket 与请求体临时文件，所有写都在锁内 */
    private class Pending(val socket: Socket, private val requestFile: File?) {
        val createdAt: Long = System.currentTimeMillis()
        private val out = BufferedOutputStream(socket.getOutputStream())
        private var closed = false

        @Synchronized
        fun writeOnce(status: Int, headers: Map<String, String>, body: String): Boolean =
            writeOnceBytes(status, headers, body.toByteArray(Charsets.UTF_8))

        @Synchronized
        private fun writeOnceBytes(status: Int, headers: Map<String, String>, bytes: ByteArray): Boolean {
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
        fun writeFile(status: Int, headers: Map<String, String>, file: File): Boolean {
            if (closed) return false
            return try {
                writeHeader(status, headers, "Content-Length: ${file.length()}\r\n")
                FileInputStream(file).use { fin ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val read = fin.read(buf)
                        if (read <= 0) break
                        out.write(buf, 0, read)
                    }
                }
                out.flush()
                true
            } catch (e: Exception) {
                Log.w(TAG, "写文件响应失败: ${e.message}")
                false
            } finally {
                closeQuietly()
            }
        }

        private fun writeHeader(status: Int, headers: Map<String, String>, extra: String) {
            val builder = StringBuilder()
            builder.append("HTTP/1.1 $status ${reasonOf(status)}\r\n")
            for ((name, value) in headers) {
                val lower = name.lowercase()
                // 长度 / 连接类头由原生控制，避免与 extra 冲突
                if (lower == "content-length" || lower == "transfer-encoding" || lower == "connection") continue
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
            try {
                requestFile?.delete()
            } catch (_: Exception) {
                /* 忽略 */
            }
        }

        private fun reasonOf(status: Int): String = when (status) {
            200 -> "OK"
            204 -> "No Content"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            409 -> "Conflict"
            413 -> "Payload Too Large"
            500 -> "Internal Server Error"
            502 -> "Bad Gateway"
            503 -> "Service Unavailable"
            else -> "OK"
        }
    }
}
