package com.yiyan.memorydb.fileshare

import android.content.Intent
import android.os.Environment
import android.util.Base64
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream

/**
 * 文件分享 + 分块写盘 · JS 桥（v7.2.0）
 *
 * 给「KWM 转换器」这类工具页用：
 *   writeDocumentsFile({ path, data(base64), append })  分块写入公共 Documents/YiyanKwm/
 *   writeCacheFile({ path, data(base64), append })      分块写入 cacheDir（分享前的临时副本）
 *   shareFile({ path, mimeType?, title? })              唤起系统分享面板（path 相对 cacheDir）
 *
 * 为什么自己写而不是用 @capacitor/filesystem：
 * 它的 WriteFileOptions 没有 append，整份 60MB 音频一次转 base64 会撑爆 WebView 桥；
 * 分块写要 native 侧 FileOutputStream(append=true) 才能把内存压住。
 *
 * 契约（src/services/kwmFile.ts）：
 *   - 所有 path 都是相对路径，禁止 `..` / 绝对路径 / 反斜杠穿越；
 *   - shareFile 只允许分享 cacheDir 内的文件 —— 不做任意文件外泄通道。
 *
 * 注册方式：MainActivity.onCreate 中 registerPlugin(FileSharePlugin::class.java)
 * FileProvider authority：`${applicationId}.fileprovider`，file_paths.xml 已声明 cache-path。
 */
@CapacitorPlugin(name = "FileShare")
class FileSharePlugin : Plugin() {

    private companion object {
        const val EXPORT_DIR = "YiyanKwm"
    }

    /** 把相对路径安全地拼到根目录下；非法路径返回 null */
    private fun safeResolve(root: File, relPath: String): File? {
        if (relPath.isBlank()) return null
        if (relPath.contains("..") || relPath.contains("\\") || relPath.startsWith("/")) return null
        val rootCanonical = root.canonicalFile
        val target = File(rootCanonical, relPath).canonicalFile
        if (!target.path.startsWith(rootCanonical.path + File.separator)) return null
        return target
    }

    private fun writeChunk(root: File, relPath: String, data: String, append: Boolean) {
        val target = safeResolve(root, relPath) ?: throw IllegalArgumentException("非法路径")
        target.parentFile?.mkdirs()
        val bytes = Base64.decode(data, Base64.DEFAULT)
        FileOutputStream(target, append).use { out ->
            out.write(bytes)
        }
    }

    @PluginMethod
    fun writeDocumentsFile(call: PluginCall) {
        val relPath = call.getString("path")
        val data = call.getString("data")
        val append = call.getBoolean("append", false) ?: false
        if (relPath.isNullOrBlank() || data == null) {
            call.reject("缺少 path 或 data")
            return
        }
        try {
            @Suppress("DEPRECATION")
            val documents = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
            writeChunk(documents, "$EXPORT_DIR/$relPath", data, append)
            val result = JSObject()
            result.put("where", "Documents/$EXPORT_DIR/$relPath")
            call.resolve(result)
        } catch (e: Exception) {
            call.reject(e.message ?: "写入 Documents 失败", e)
        }
    }

    @PluginMethod
    fun writeCacheFile(call: PluginCall) {
        val relPath = call.getString("path")
        val data = call.getString("data")
        val append = call.getBoolean("append", false) ?: false
        if (relPath.isNullOrBlank() || data == null) {
            call.reject("缺少 path 或 data")
            return
        }
        try {
            writeChunk(context.cacheDir, relPath, data, append)
            call.resolve(JSObject())
        } catch (e: Exception) {
            call.reject(e.message ?: "写入缓存失败", e)
        }
    }

    @PluginMethod
    fun shareFile(call: PluginCall) {
        val relPath = call.getString("path")
        if (relPath.isNullOrBlank()) {
            call.reject("缺少 path")
            return
        }
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        val title = call.getString("title") ?: "分享文件"

        try {
            val target = safeResolve(context.cacheDir, relPath)
            if (target == null) {
                call.reject("路径不在缓存目录内")
                return
            }
            if (!target.exists()) {
                call.reject("待分享文件不存在")
                return
            }
            val authority = context.packageName + ".fileprovider"
            val contentUri = FileProvider.getUriForFile(context, authority, target)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, contentUri)
                putExtra(Intent.EXTRA_SUBJECT, title)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(send, title).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(chooser)
            call.resolve(JSObject())
        } catch (e: Exception) {
            call.reject(e.message ?: "分享失败", e)
        }
    }
}
