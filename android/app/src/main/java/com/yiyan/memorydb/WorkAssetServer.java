package com.yiyan.memorydb;

import android.content.Context;
import android.net.Uri;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 作品文件的本地服务（v5.9.0）
 *
 * 为什么要有这个类：
 * 以前预览作品是「JS 把文件读成 base64 → 拼进 srcdoc → iframe 解析」。
 * 这条路有两个死结：内容必须整份过 JS 堆（base64 再放大 4/3），
 * 而且 srcdoc 没有 URL 语义，所有相对路径 / 站内跳转都得靠正则和垫片去补。
 * 40MB 的 wav 在 32 位 renderer 上会直接把渲染进程顶到 OOM。
 *
 * 现在把文件树挂在一个 URL 前缀下，让 WebView 自己去取：
 *
 *     /__work__/<作品名>/<相对路径>
 *
 * iframe / img / audio / video / CSS url() / fetch 全部天然可用，
 * 字节只经过 Java 的文件流，不进 JS。
 *
 * ⚠️ 三个不能省的点：
 * 1. Range 必须自己实现。Capacitor 的 WebViewLocalServer 虽然会写 206 头，
 *    但流没有 skip，返回的是从头开始的数据 —— 音频拖进度会错位。
 * 2. 路径必须做 canonical 校验，不能只信 JS 层的 sanitizeRelPath。
 * 3. CORS 必须给 *：iframe 是 sandbox 不带 allow-same-origin 的不透明源，
 *    它发起的 fetch 会被当成跨域。
 */
public class WorkAssetServer {

    public static final String PREFIX = "/__work__/";

    /** 宿主脚本：由前端 public/__work-host.js 提供，cap sync 后落在 assets/public 下 */
    private static final String HOST_SCRIPT_NAME = "__work-host.js";
    private static final String HOST_SCRIPT_ASSET = "public/__work-host.js";

    /** JS 侧在打开作品前落下的 appData 快照（见 workLibrary.writeWorkAppDataSnapshot） */
    private static final String APPDATA_FILE = ".yiyan-appdata.json";

    /** 超过这个大小的 html 不注入（宁可少个「继续上次」，也不要把大文档整份读进内存） */
    private static final long INJECT_LIMIT = 4L * 1024 * 1024;

    private static final Map<String, String> EXTRA_MIME = new HashMap<>();

    static {
        EXTRA_MIME.put("md", "text/markdown");
        EXTRA_MIME.put("markdown", "text/markdown");
        EXTRA_MIME.put("txt", "text/plain");
        EXTRA_MIME.put("log", "text/plain");
        EXTRA_MIME.put("json", "application/json");
        EXTRA_MIME.put("js", "text/javascript");
        EXTRA_MIME.put("mjs", "text/javascript");
        EXTRA_MIME.put("css", "text/css");
        EXTRA_MIME.put("csv", "text/csv");
        EXTRA_MIME.put("yml", "text/yaml");
        EXTRA_MIME.put("yaml", "text/yaml");
        EXTRA_MIME.put("xml", "application/xml");
        EXTRA_MIME.put("svg", "image/svg+xml");
        EXTRA_MIME.put("avif", "image/avif");
        EXTRA_MIME.put("ico", "image/x-icon");
        EXTRA_MIME.put("webp", "image/webp");
        EXTRA_MIME.put("wav", "audio/wav");
        EXTRA_MIME.put("mp3", "audio/mpeg");
        EXTRA_MIME.put("m4a", "audio/mp4");
        EXTRA_MIME.put("aac", "audio/aac");
        EXTRA_MIME.put("ogg", "audio/ogg");
        EXTRA_MIME.put("oga", "audio/ogg");
        EXTRA_MIME.put("opus", "audio/ogg");
        EXTRA_MIME.put("flac", "audio/flac");
        EXTRA_MIME.put("weba", "audio/webm");
        EXTRA_MIME.put("mp4", "video/mp4");
        EXTRA_MIME.put("m4v", "video/mp4");
        EXTRA_MIME.put("webm", "video/webm");
        EXTRA_MIME.put("ogv", "video/ogg");
        EXTRA_MIME.put("mov", "video/quicktime");
        EXTRA_MIME.put("woff", "font/woff");
        EXTRA_MIME.put("woff2", "font/woff2");
        EXTRA_MIME.put("ttf", "font/ttf");
        EXTRA_MIME.put("otf", "font/otf");
    }

    private final Context context;
    private final File worksRoot;
    private volatile String hostScript;

    public WorkAssetServer(Context context) {
        this.context = context.getApplicationContext();
        // Directory.Data 在 Android 上就是 getFilesDir()，作品都在 <files>/works/<名>/
        this.worksRoot = new File(this.context.getFilesDir(), "works");
    }

    /**
     * 命中前缀就返回响应，否则返回 null（交回 Capacitor 的本地服务）。
     * 注意：这个方法在**非 UI 线程**被调用，不能碰 WebView。
     */
    public WebResourceResponse handle(WebResourceRequest request) {
        if (request == null) return null;
        Uri url = request.getUrl();
        if (url == null) return null;
        String path = url.getPath();
        if (path == null || !path.startsWith(PREFIX)) return null;

        String rest = path.substring(PREFIX.length());
        int slash = rest.indexOf('/');
        String rawWork = slash < 0 ? rest : rest.substring(0, slash);
        String rawRel = slash < 0 ? "" : rest.substring(slash + 1);
        if (rawWork.isEmpty()) return notFound();
        // v6.1.0 安全红线：作品名这一段也必须校验。
        // 以前只校验了 target 是否在 workDir 内，但 workDir 自己就是
        // new File(worksRoot, rawWork) —— rawWork 为 ".." 或 "..%2F.."（Uri 会解码 %2F）
        // 时 workDir 已经跳出 works/，后面的 canonical 前缀检查等于自己检查自己。
        if (!isSafeWorkName(rawWork)) return forbidden();

        // 宿主脚本按作品分发：开头会塞进这个作品的 appData，作品脚本一读就有值
        if (HOST_SCRIPT_NAME.equals(rawRel)) {
            return scriptResponse(rawWork);
        }

        File workDir = new File(worksRoot, rawWork);
        File target;
        try {
            String worksRootCanonical = worksRoot.getCanonicalPath();
            String workCanonical = workDir.getCanonicalPath();
            // 必须是 works/ 的直接子目录，防止 ".." / 编码斜杠把根目录抬高
            File parent = new File(workCanonical).getParentFile();
            if (parent == null || !parent.getCanonicalPath().equals(worksRootCanonical)) {
                return forbidden();
            }
            target = rawRel.isEmpty() ? workDir : new File(workDir, rawRel);
            String targetCanonical = target.getCanonicalPath();
            // 安全红线：解析掉 .. 之后必须仍在自己的作品目录内
            if (!targetCanonical.equals(workCanonical)
                    && !targetCanonical.startsWith(workCanonical + File.separator)) {
                return forbidden();
            }
        } catch (IOException e) {
            return notFound();
        }

        if (target.isDirectory()) {
            target = new File(target, "index.html");
        }
        if (!target.isFile()) return notFound();

        // 用实际文件名推断 MIME：目录请求（/__work__/作品/）的 rawRel 是空串，
        // 按 rawRel 算会得到 application/octet-stream，index.html 就不会被当网页渲染。
        String mime = mimeOf(target.getName());
        long length = target.length();
        boolean isHtml = "text/html".equals(mime);

        // 只有 html 需要改写（注入宿主脚本），且只在非 Range 请求时做
        if (isHtml && length <= INJECT_LIMIT && !hasRange(request)) {
            try {
                byte[] body = injectHostScript(readAll(target), rawWork);
                Map<String, String> headers = baseHeaders();
                headers.put("Content-Length", String.valueOf(body.length));
                return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers,
                        new ByteArrayInputStream(body));
            } catch (IOException e) {
                return notFound();
            }
        }

        return streamResponse(target, length, mime, request);
    }

    /* ==================== 响应构造 ==================== */

    private WebResourceResponse streamResponse(File file, long length, String mime, WebResourceRequest request) {
        long start = 0;
        long end = length - 1;
        boolean partial = false;

        String range = request.getRequestHeaders().get("Range");
        if (range != null && range.startsWith("bytes=")) {
            String spec = range.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash >= 0) {
                String from = spec.substring(0, dash).trim();
                String to = spec.substring(dash + 1).trim();
                try {
                    if (from.isEmpty()) {
                        // bytes=-N：最后 N 个字节
                        long suffix = Long.parseLong(to);
                        start = Math.max(0, length - suffix);
                        partial = true;
                    } else {
                        start = Long.parseLong(from);
                        if (!to.isEmpty()) end = Math.min(length - 1, Long.parseLong(to));
                        partial = true;
                    }
                } catch (NumberFormatException e) {
                    start = 0;
                    end = length - 1;
                    partial = false;
                }
            }
        }

        if (length <= 0) {
            Map<String, String> headers = baseHeaders();
            headers.put("Content-Length", "0");
            return new WebResourceResponse(mime, encodingFor(mime), 200, "OK", headers,
                    new ByteArrayInputStream(new byte[0]));
        }

        if (start < 0 || start >= length || start > end) {
            Map<String, String> headers = baseHeaders();
            headers.put("Content-Range", "bytes */" + length);
            return new WebResourceResponse(mime, encodingFor(mime), 416, "Range Not Satisfiable", headers,
                    new ByteArrayInputStream(new byte[0]));
        }

        try {
            FileInputStream fis = new FileInputStream(file);
            if (start > 0) {
                fis.getChannel().position(start);
            }
            long count = end - start + 1;
            InputStream body = new BoundedInputStream(fis, count);

            Map<String, String> headers = baseHeaders();
            headers.put("Accept-Ranges", "bytes");
            headers.put("Content-Length", String.valueOf(count));
            if (partial) {
                headers.put("Content-Range", "bytes " + start + "-" + end + "/" + length);
            }
            return new WebResourceResponse(
                    mime,
                    encodingFor(mime),
                    partial ? 206 : 200,
                    partial ? "Partial Content" : "OK",
                    headers,
                    body);
        } catch (IOException e) {
            return notFound();
        }
    }

    private Map<String, String> baseHeaders() {
        Map<String, String> headers = new HashMap<>();
        // sandbox iframe 是不透明源，取自己域下的资源也算跨域
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "no-cache");
        return headers;
    }

    private WebResourceResponse scriptResponse(String workName) {
        // appData 的权威副本在 JS 侧（IndexedDB），打开作品前会先落一份到这个文件；
        // native 读它内联进脚本开头，作品首帧就能读到正确的 localStorage。
        String js = "window.__YIYAN_APPDATA__=" + readAppDataJson(workName) + ";\n" + readHostScript();
        byte[] body = js.getBytes(StandardCharsets.UTF_8);
        Map<String, String> headers = baseHeaders();
        headers.put("Content-Length", String.valueOf(body.length));
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse("text/javascript", "UTF-8", 200, "OK", headers,
                new ByteArrayInputStream(body));
    }

    /** 作品名只允许单段，禁止 .. 和分隔符（"." / ".." 都是路径段，不是名字） */
    private static boolean isSafeWorkName(String name) {
        return !name.isEmpty()
                && !name.equals(".")
                && !name.equals("..")
                && !name.contains("/")
                && !name.contains("\\")
                && !name.contains("..");
    }

    /** 读作品目录下的 appData 快照；缺失或损坏一律当空对象 */
    private String readAppDataJson(String workName) {
        File file = new File(new File(worksRoot, workName), APPDATA_FILE);
        if (!file.isFile() || file.length() > INJECT_LIMIT) return "{}";
        try {
            String text = new String(readAll(file), StandardCharsets.UTF_8).trim();
            if (text.isEmpty() || text.charAt(0) != '{') return "{}";
            return text.replace("<", "\\u003c");
        } catch (IOException e) {
            return "{}";
        }
    }

    private WebResourceResponse notFound() {
        return htmlError(404, "这个文件不在作品里");
    }

    private WebResourceResponse forbidden() {
        return htmlError(403, "路径越界");
    }

    private WebResourceResponse htmlError(int code, String message) {
        String html = "<!doctype html><meta charset=\"utf-8\">"
                + "<body style=\"margin:0;display:grid;place-items:center;height:100vh;"
                + "background:#0c0c10;color:#8b8b96;font:14px system-ui\">"
                + "<p>" + message + "</p></body>";
        byte[] body = html.getBytes(StandardCharsets.UTF_8);
        Map<String, String> headers = baseHeaders();
        headers.put("Content-Length", String.valueOf(body.length));
        return new WebResourceResponse("text/html", "UTF-8", code, code == 403 ? "Forbidden" : "Not Found",
                headers, new ByteArrayInputStream(body));
    }

    /* ==================== 注入 ==================== */

    private boolean hasRange(WebResourceRequest request) {
        return request.getRequestHeaders().get("Range") != null;
    }

    private byte[] readAll(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.min(file.length(), INJECT_LIMIT));
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    /**
     * 往 html 里插一行宿主脚本。
     *
     * 整个处理用 ISO-8859-1 做「字节 ↔ 字符」的一对一映射：
     * 这样无论作品是 UTF-8、GBK 还是别的编码，原始字节都不会被重新编码破坏，
     * 而我们插入的标签本身是纯 ASCII。
     */
    private byte[] injectHostScript(byte[] raw, String workName) {
        String html = new String(raw, StandardCharsets.ISO_8859_1);
        if (html.contains(HOST_SCRIPT_NAME)) return raw;

        String tag = "<script src=\"" + PREFIX + encodeSegment(workName) + "/" + HOST_SCRIPT_NAME + "\"></script>";

        int at = indexOfIgnoreCase(html, "</head>");
        String out;
        if (at >= 0) {
            out = html.substring(0, at) + tag + html.substring(at);
        } else {
            int bodyAt = indexOfIgnoreCase(html, "<body");
            out = bodyAt >= 0
                    ? html.substring(0, bodyAt) + tag + html.substring(bodyAt)
                    : tag + html;
        }
        return out.getBytes(StandardCharsets.ISO_8859_1);
    }

    private static int indexOfIgnoreCase(String haystack, String needle) {
        int limit = haystack.length() - needle.length();
        for (int i = 0; i <= limit; i++) {
            if (haystack.regionMatches(true, i, needle, 0, needle.length())) return i;
        }
        return -1;
    }

    private static String encodeSegment(String value) {
        try {
            // 路径段不能用 + 表示空格
            return URLEncoder.encode(value, "UTF-8").replace("+", "%20");
        } catch (UnsupportedEncodingException e) {
            return value;
        }
    }

    private String readHostScript() {
        String cached = hostScript;
        if (cached != null) return cached;
        String text = "";
        try (InputStream in = context.getAssets().open(HOST_SCRIPT_ASSET)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
            text = new String(out.toByteArray(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            // 没打进包也不致命：页面照常打开，只是少了宿主能力
            text = "";
        }
        hostScript = text;
        return text;
    }

    /* ==================== MIME ==================== */

    private static String mimeOf(String rel) {
        String ext = "";
        int dot = rel.lastIndexOf('.');
        if (dot >= 0 && dot < rel.length() - 1) {
            ext = rel.substring(dot + 1).toLowerCase(Locale.ROOT);
        }
        if (ext.isEmpty()) return "application/octet-stream";
        String extra = EXTRA_MIME.get(ext);
        if (extra != null) return extra;
        String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        if (guessed != null) return guessed;
        if ("html".equals(ext) || "htm".equals(ext)) return "text/html";
        return "application/octet-stream";
    }

    private static String encodingFor(String mime) {
        if (mime.startsWith("text/")
                || "application/json".equals(mime)
                || "application/xml".equals(mime)
                || "image/svg+xml".equals(mime)) {
            return "UTF-8";
        }
        return null;
    }

    /* ==================== 限长流 ==================== */

    /**
     * 只放行前 limit 个字节。
     * WebResourceResponse 只接受 InputStream，没法直接告诉它「到这儿为止」，
     * 而 Range 的语义要求精确截断，所以包一层。
     */
    private static final class BoundedInputStream extends InputStream {

        private final InputStream inner;
        private long remaining;

        BoundedInputStream(InputStream inner, long limit) {
            this.inner = inner;
            this.remaining = limit;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = inner.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] buf, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int want = (int) Math.min(len, remaining);
            int n = inner.read(buf, off, want);
            if (n > 0) remaining -= n;
            return n;
        }

        @Override
        public int available() throws IOException {
            return (int) Math.min(inner.available(), remaining);
        }

        @Override
        public void close() throws IOException {
            inner.close();
        }
    }
}
