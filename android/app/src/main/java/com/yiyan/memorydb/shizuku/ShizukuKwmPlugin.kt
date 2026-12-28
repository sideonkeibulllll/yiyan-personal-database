package com.yiyan.memorydb.shizuku

import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import moe.shizuku.server.IRemoteProcess
import moe.shizuku.server.IShizukuService
import rikka.shizuku.Shizuku
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference

/**
 * Shizuku 读取波点音乐下载目录 · JS 桥（v7.6.0）
 *
 * ## 为什么需要它
 *
 * Android 11+ 下，即使拿到「所有文件访问权限」，应用也不能读别的应用的
 * Android/data 目录，系统文件选择器同样进不去。主人的波点音乐把 .kwm 放在
 * `/storage/emulated/0/Android/data/cn.wenyu.bodian/files/BodianMusic/music/`，
 * 所以只能借 Shizuku 的 shell（uid 2000）身份代读。
 *
 * ## 本插件只做三件事（目录写死，不开放任意路径）
 *
 *   status()                         Shizuku 是否安装 / 服务是否运行 / 本应用是否已授权
 *   requestPermission()              发起 Shizuku 授权请求（用户在 Shizuku 弹窗里允许）
 *   listMusic()                      列出固定目录下的 .kwm（name / size / mtime）
 *   importToCache({ name })          shell `cat` 把源文件流式复制到应用缓存
 *   readCacheChunk({ path, offset, length })  分块读缓存（3MiB base64，避免撑爆 WebView 桥）
 *   deleteCache({ path })            清理缓存副本
 *   deleteSource({ name })           转换结果保存成功后删除源 .kwm（仅固定目录内的文件）
 *
 * ## 为什么自己包 IShizukuService.newProcess
 *
 * Shizuku API 13.1.5 的 `Shizuku.newProcess` 已改为 private（README 标了 deprecated），
 * 但对 AIDL 服务端的 `newProcess` 仍在。这里通过 `Shizuku.getBinder()` 拿到服务代理
 * 并自行包一层 `RemoteProc`（与官方 `ShizukuRemoteProcess` 相同的流处理方式），
 * 所有命令都走 `/system/bin/sh -c script sh <arg>`，路径只通过 `$1` 位置参数传入，
 * 不拼接字符串，避免空格 / 中文 / 特殊字符注入。
 *
 * 安全边界：
 * - 源目录写死为波点音乐的 music 目录，只接受 `.kwm` 的纯文件名（无 `/`、`\`、`..`）
 * - 缓存读写限定在 `cacheDir/kwm-import/` 内，防路径穿越
 * - 删除源文件不带 `-r`，只删固定目录下的单文件
 *
 * 注册方式：MainActivity.onCreate 中按 SDK>=24 守卫后 registerPlugin(ShizukuKwmPlugin::class.java)
 * 对应 JS：src/services/shizukuKwm.ts
 */
@CapacitorPlugin(name = "ShizukuKwm")
class ShizukuKwmPlugin : Plugin() {

    private companion object {
        const val TAG = "YiyanShizukuKwm"

        /** 波点音乐下载目录（写死，不接受 JS 传入路径） */
        const val BODIAN_MUSIC_DIR = "/storage/emulated/0/Android/data/cn.wenyu.bodian/files/BodianMusic/music"
        /**
         * Shizuku 正式包的 applicationId 是 moe.shizuku.privileged.api
         * （不是 API 权限里的 moe.shizuku.manager；13.5 实测确认）。
         */
        const val SHIZUKU_PACKAGE = "moe.shizuku.privileged.api"
        const val REQUEST_CODE = 4207
        const val CACHE_SUBDIR = "kwm-import"
        const val MAX_CHUNK = 3 * 1024 * 1024
        const val COPY_BUFFER = 64 * 1024
        const val MAX_SHELL_OUTPUT = 4 * 1024 * 1024

        /**
         * 列目录脚本：目录通过 $1 传入；`./$f` 避免以 '-' 开头的文件名被当参数。
         * 输出格式：`size\tmtime\t./name`，每行一个 .kwm 文件；目录不存在 exit 3。
         */
        val LIST_SCRIPT = listOf(
            "dir=\"\$1\"",
            "if [ ! -d \"\$dir\" ]; then echo '波点音乐下载目录不存在' >&2; exit 3; fi",
            "cd \"\$dir\" || exit 4",
            "for f in *.kwm; do",
            "  [ -f \"\$f\" ] || continue",
            "  stat -c '%s\t%Y\t%n' \"./\$f\" 2>/dev/null || true",
            "done",
            "exit 0",
        ).joinToString("\n")

        /** 以 shell 身份原样输出源文件字节；源路径通过 $1 传入 */
        val CAT_SCRIPT = "exec /system/bin/cat \"\$1\""

        /** 只删除固定目录里的单文件；不存在时给出明确报错（exit 4） */
        val DELETE_SCRIPT = listOf(
            "if [ ! -f \"\$1\" ]; then echo '文件不存在或已被删除' >&2; exit 4; fi",
            "rm \"\$1\"",
        ).joinToString("\n")
    }

    private data class KwmEntry(val name: String, val size: Long, val mtime: Long)
    private data class ShellResult(val exitCode: Int, val stdout: String, val stderr: String)

    @Volatile
    private var pendingPermissionCall: PluginCall? = null

    private val permissionListener = Shizuku.OnRequestPermissionResultListener { requestCode, grantResult ->
        if (requestCode != REQUEST_CODE) return@OnRequestPermissionResultListener
        val call = pendingPermissionCall
        pendingPermissionCall = null
        call?.resolve(JSObject().put("granted", grantResult == PackageManager.PERMISSION_GRANTED))
    }

    override fun load() {
        super.load()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                Shizuku.addRequestPermissionResultListener(permissionListener)
            } catch (t: Throwable) {
                Log.w(TAG, "register Shizuku permission listener failed", t)
            }
        }
    }

    override fun handleOnDestroy() {
        super.handleOnDestroy()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            runCatching { Shizuku.removeRequestPermissionResultListener(permissionListener) }
        }
        val call = pendingPermissionCall
        pendingPermissionCall = null
        call?.reject("页面已关闭，授权请求已取消")
    }

    // ==================== Shizuku 状态 / 授权 ====================

    private fun isShizukuInstalled(): Boolean {
        return try {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(SHIZUKU_PACKAGE, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        } catch (_: Throwable) {
            false
        }
    }

    @PluginMethod
    fun status(call: PluginCall) {
        var installed = false
        var running = false
        var authorized = false
        try {
            installed = isShizukuInstalled()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                running = Shizuku.pingBinder()
                if (running) {
                    authorized = Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
                }
            }
        } catch (t: Throwable) {
            Log.w(TAG, "query Shizuku status failed", t)
            running = false
            authorized = false
        }
        val out = JSObject()
            .put("installed", installed)
            .put("running", running)
            .put("authorized", authorized)
            .put("supported", Build.VERSION.SDK_INT >= Build.VERSION_CODES.N)
        call.resolve(out)
    }

    @PluginMethod
    fun requestPermission(call: PluginCall) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
                call.reject("系统版本过低：Shizuku 需要 Android 7.0 及以上")
                return
            }
            if (!isShizukuInstalled()) {
                call.reject("未安装 Shizuku")
                return
            }
            if (!Shizuku.pingBinder()) {
                call.reject("Shizuku 服务未运行，请先启动 Shizuku")
                return
            }
            if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
                call.resolve(JSObject().put("granted", true))
                return
            }
            if (pendingPermissionCall != null) {
                call.reject("授权请求正在进行，请稍候")
                return
            }
            pendingPermissionCall = call
            Shizuku.requestPermission(REQUEST_CODE)
        } catch (t: Throwable) {
            pendingPermissionCall = null
            Log.w(TAG, "request Shizuku permission failed", t)
            call.reject(friendlyError(t))
        }
    }

    // ==================== 目录列表 / 导入 / 删除 ====================

    @PluginMethod
    fun listMusic(call: PluginCall) {
        try {
            requireService()
            val res = execShell(LIST_SCRIPT, BODIAN_MUSIC_DIR)
            if (res.exitCode != 0) {
                val msg = res.stderr.ifBlank {
                    if (res.exitCode == 3) "波点音乐下载目录不存在" else "读取目录失败（exit ${res.exitCode}）"
                }
                call.reject(msg)
                return
            }
            val entries = ArrayList<KwmEntry>()
            for (line in res.stdout.lineSequence()) {
                if (line.isBlank()) continue
                val t1 = line.indexOf('\t')
                if (t1 <= 0) continue
                val t2 = line.indexOf('\t', t1 + 1)
                if (t2 <= t1 + 1) continue
                val size = line.substring(0, t1).trim().toLongOrNull() ?: continue
                val mtime = line.substring(t1 + 1, t2).trim().toLongOrNull() ?: continue
                var name = line.substring(t2 + 1)
                if (name.startsWith("./")) name = name.substring(2)
                if (!isValidKwmName(name)) continue
                entries.add(KwmEntry(name, size, mtime))
            }
            entries.sortWith(compareByDescending<KwmEntry> { it.mtime }.thenByDescending { it.name })
            val arr = JSArray()
            for (e in entries) {
                arr.put(
                    JSObject()
                        .put("name", e.name)
                        .put("size", e.size)
                        .put("mtime", e.mtime)
                )
            }
            call.resolve(JSObject().put("files", arr))
        } catch (t: Throwable) {
            Log.w(TAG, "listMusic failed", t)
            call.reject(friendlyError(t))
        }
    }

    @PluginMethod
    fun importToCache(call: PluginCall) {
        val name = call.getString("name")
        if (name == null || !isValidKwmName(name)) {
            call.reject("非法文件名")
            return
        }
        val proc: RemoteProc
        try {
            proc = startShell(CAT_SCRIPT, "$BODIAN_MUSIC_DIR/$name")
        } catch (t: Throwable) {
            Log.w(TAG, "importToCache start process failed", t)
            call.reject(friendlyError(t))
            return
        }

        val relPath = "$CACHE_SUBDIR/${UUID.randomUUID()}.kwm"
        val target = resolveCachePath(relPath)
        target.parentFile?.mkdirs()
        val errRef = AtomicReference("")
        val errThread = Thread {
            try {
                proc.error().use { errRef.set(readAll(it, MAX_SHELL_OUTPUT).toString(Charsets.UTF_8)) }
            } catch (_: Throwable) {
                /* 忽略：错误流读不到不影响主流程 */
            }
        }

        try {
            errThread.start()
            var total = 0L
            proc.output().use { input ->
                FileOutputStream(target, false).use { out ->
                    val buf = ByteArray(COPY_BUFFER)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        if (n == 0) continue
                        out.write(buf, 0, n)
                        total += n
                    }
                }
            }
            val exit = proc.waitFor()
            errThread.join(3000)
            if (exit != 0) {
                target.delete()
                call.reject("读取失败：${errRef.get().trim().ifBlank { "exit $exit" }}")
                return
            }
            call.resolve(JSObject().put("path", relPath).put("size", total))
        } catch (t: Throwable) {
            target.delete()
            errThread.interrupt()
            Log.w(TAG, "importToCache failed", t)
            call.reject(friendlyError(t))
        } finally {
            proc.destroy()
        }
    }

    @PluginMethod
    fun readCacheChunk(call: PluginCall) {
        val relPath = call.getString("path")
        if (relPath == null) {
            call.reject("缺少 path")
            return
        }
        val offset = call.getLong("offset") ?: 0L
        val length = call.getLong("length") ?: MAX_CHUNK.toLong()
        if (offset < 0 || length <= 0 || length > MAX_CHUNK) {
            call.reject("非法读取范围")
            return
        }
        try {
            val target = resolveCachePath(relPath)
            if (!target.isFile) {
                call.reject("缓存文件不存在")
                return
            }
            RandomAccessFile(target, "r").use { raf ->
                val size = raf.length()
                if (offset >= size) {
                    call.resolve(JSObject().put("data", "").put("eof", true).put("size", size))
                    return
                }
                val want = minOf(length, size - offset).toInt()
                val buf = ByteArray(want)
                raf.seek(offset)
                var read = 0
                while (read < want) {
                    val n = raf.read(buf, read, want - read)
                    if (n < 0) break
                    read += n
                }
                val bytes = if (read == want) buf else buf.copyOf(read)
                val data = Base64.encodeToString(bytes, Base64.NO_WRAP)
                call.resolve(
                    JSObject()
                        .put("data", data)
                        .put("eof", offset + read >= size)
                        .put("size", size)
                )
            }
        } catch (t: Throwable) {
            Log.w(TAG, "readCacheChunk failed", t)
            call.reject(friendlyError(t))
        }
    }

    @PluginMethod
    fun deleteCache(call: PluginCall) {
        val relPath = call.getString("path")
        if (relPath == null) {
            call.reject("缺少 path")
            return
        }
        try {
            val target = resolveCachePath(relPath)
            val deleted = target.exists() && target.delete()
            call.resolve(JSObject().put("deleted", deleted))
        } catch (t: Throwable) {
            Log.w(TAG, "deleteCache failed", t)
            call.reject(friendlyError(t))
        }
    }

    @PluginMethod
    fun deleteSource(call: PluginCall) {
        val name = call.getString("name")
        if (name == null || !isValidKwmName(name)) {
            call.reject("非法文件名")
            return
        }
        try {
            requireService()
            val res = execShell(DELETE_SCRIPT, "$BODIAN_MUSIC_DIR/$name")
            if (res.exitCode != 0) {
                val msg = res.stderr.ifBlank { "删除失败（exit ${res.exitCode}）" }
                call.reject(msg)
                return
            }
            call.resolve(JSObject().put("ok", true))
        } catch (t: Throwable) {
            Log.w(TAG, "deleteSource failed", t)
            call.reject(friendlyError(t))
        }
    }

    // ==================== Shizuku 进程 / 文件工具 ====================

    /** 校验并获取 Shizuku 服务代理；未满足条件时抛出带中文提示的异常 */
    private fun requireService(): IShizukuService {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            throw IllegalStateException("系统版本过低：Shizuku 需要 Android 7.0 及以上")
        }
        if (!isShizukuInstalled()) {
            throw IllegalStateException("未安装 Shizuku")
        }
        if (!Shizuku.pingBinder()) {
            throw IllegalStateException("Shizuku 服务未运行，请先启动 Shizuku")
        }
        if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            throw SecurityException("尚未在 Shizuku 中授权本应用")
        }
        val binder = Shizuku.getBinder() ?: throw IllegalStateException("Shizuku 服务未运行，请先启动 Shizuku")
        return IShizukuService.Stub.asInterface(binder)
    }

    private fun startShell(script: String, arg: String): RemoteProc {
        val service = requireService()
        val cmd = arrayOf("/system/bin/sh", "-c", script, "sh", arg)
        return RemoteProc(service.newProcess(cmd, null, null))
    }

    /** 执行一小段 shell 命令并收集 stdout / stderr（只用于列表与删除这类短输出） */
    private fun execShell(script: String, arg: String): ShellResult {
        val proc = startShell(script, arg)
        val errRef = AtomicReference("")
        val errThread = Thread {
            try {
                proc.error().use { errRef.set(readAll(it, MAX_SHELL_OUTPUT).toString(Charsets.UTF_8)) }
            } catch (_: Throwable) {
                /* 忽略 */
            }
        }
        try {
            errThread.start()
            val stdout = proc.output().use { readAll(it, MAX_SHELL_OUTPUT).toString(Charsets.UTF_8) }
            val exit = proc.waitFor()
            errThread.join(3000)
            return ShellResult(exit, stdout, errRef.get().trim())
        } finally {
            proc.destroy()
        }
    }

    private fun readAll(input: InputStream, limit: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(COPY_BUFFER)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (n == 0) continue
            if (out.size() + n > limit) throw IllegalStateException("命令输出过大")
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    private fun isValidKwmName(name: String): Boolean {
        if (name.isEmpty() || name.length > 255) return false
        if (name == "." || name == "..") return false
        if (name.contains('/') || name.contains('\\') || name.contains('\u0000')) return false
        return name.endsWith(".kwm")
    }

    /** 只允许解析到 `cacheDir/kwm-import/` 下的相对路径 */
    private fun resolveCachePath(relPath: String): File {
        if (relPath.isBlank() || relPath.contains("..") || relPath.contains("\\") || relPath.startsWith("/")) {
            throw IllegalArgumentException("非法缓存路径")
        }
        val cacheRoot = context.cacheDir.canonicalFile
        val subRoot = File(cacheRoot, CACHE_SUBDIR).canonicalFile
        val target = File(cacheRoot, relPath).canonicalFile
        if (!target.path.startsWith(subRoot.path + File.separator)) {
            throw IllegalArgumentException("非法缓存路径")
        }
        return target
    }

    private fun friendlyError(t: Throwable): String {
        var cur: Throwable? = t
        while (cur != null) {
            val msg = cur.message
            if (!msg.isNullOrBlank()) return msg
            cur = cur.cause
        }
        return "Shizuku 操作失败"
    }

    /**
     * 对 IRemoteProcess 的最小包装（等价于官方 ShizukuRemoteProcess 的流处理部分）。
     * 注意：官方类构造器是包内可见，这里直接读 ParcelFileDescriptor 建流。
     */
    private class RemoteProc(private val remote: IRemoteProcess) {
        fun output(): InputStream = ParcelFileDescriptor.AutoCloseInputStream(remote.getInputStream())
        fun error(): InputStream = ParcelFileDescriptor.AutoCloseInputStream(remote.getErrorStream())
        fun waitFor(): Int = remote.waitFor()
        fun destroy() {
            runCatching { remote.destroy() }
        }
    }
}
