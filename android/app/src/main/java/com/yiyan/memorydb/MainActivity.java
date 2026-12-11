package com.yiyan.memorydb;

import android.annotation.TargetApi;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.widget.Toast;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.yiyan.memorydb.trae.LocalHttpServerPlugin;
import com.yiyan.memorydb.trae.TraeStreamPlugin;
import com.yiyan.memorydb.widget.WidgetBridgePlugin;
import com.yiyan.memorydb.status.StatusReporterPlugin;

/**
 * 应用主 Activity
 *
 * v2.4.3 起加入冷启动耗时打点（不改变任何行为，仅输出日志）。
 * 排查「启动慢」时用：
 *     adb logcat -s YiyanStartup
 * 输出形如：
 *     [Startup] onCreate 开始 (+XXX ms 自类加载)
 *     [Startup] super.onCreate 结束（含插件注册 + WebView 初始化）= XXX ms，累计 +XXX ms
 *
 * 说明：PluginManager 在 BridgeActivity.onCreate 里同步注册全部 Capacitor 插件，
 * 是原生侧最重的一段（尤其 @capacitor-community/sqlite 要加载 native 库）。
 * 有了这个打点就能确认它在总耗时里的真实占比，避免凭感觉优化。
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "YiyanStartup";

    /** 进程级起点：类加载时记录，尽量贴近「用户点击图标」的时刻 */
    private static final long PROCESS_START = System.currentTimeMillis();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        Log.i(TAG, "[Startup] onCreate 开始 (+" + (System.currentTimeMillis() - PROCESS_START) + " ms 自类加载)");
        long t0 = System.currentTimeMillis();

        // 桌面橱窗桥接（v2.13.0）：必须在 super.onCreate 之前注册
        registerPlugin(WidgetBridgePlugin.class);

        // 在线状态桥接（v6.1.0）：同样在 super.onCreate 之前注册
        registerPlugin(StatusReporterPlugin.class);

        // TRAE 流式通道（v7.0.3）：绕开 WebView CORS 发官方请求头，并保持真流式。
        // 详见 trae/TraeStreamPlugin.kt 的类注释 —— 缺了它 TRAE 只会回 Failed to fetch。
        registerPlugin(TraeStreamPlugin.class);

        // 本地 OpenAI 兼容端点（v7.0.3）：让 DSH Go 之类的标准客户端走本机端口用我们的 TRAE。
        // 传输层在 trae/LocalHttpServerCore.kt，业务在 src/services/localApiServer.ts。
        registerPlugin(LocalHttpServerPlugin.class);

        super.onCreate(savedInstanceState);

        installWebViewClients();

        long t1 = System.currentTimeMillis();
        Log.i(TAG, "[Startup] super.onCreate 结束（含插件注册 + WebView 初始化）= " + (t1 - t0) + " ms");
    }

    /**
     * 装 WebViewClient —— 两层职责叠在同一个 client 上：
     *
     * ① WorkAssetClient：给作品 iframe 提供 `/__work__/...` 的文件服务（v5.9.0）。
     *    这段在 6.2.1 修原生文件时被整块丢掉过，直接后果就是
     *    「文件与作品」点进每个作品都是纯白：iframe.src 的请求没人接，
     *    落到 Capacitor 的 assets 查找，拿回一个空 404。
     *    ⚠️ 改这个文件时不要把它删掉，WorkAssetServer 只有在这里才被用上。
     * ② RenderProcessGuardClient：在 ① 之上加渲染进程崩溃兜底（API 26+）。
     *
     * 保证 minSdk 22 的老设备不会因为类里出现新 API 类型而在加载时炸掉：
     * 版本不够时只装 ①，不加载 RenderProcessGuardClient 这个类。
     */
    private void installWebViewClients() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        WorkAssetServer assets = new WorkAssetServer(this);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            webView.setWebViewClient(new WorkAssetClient(getBridge(), assets));
        } else {
            webView.setWebViewClient(new RenderProcessGuardClient(this, getBridge(), assets));
        }
    }

    /**
     * 作品文件服务（v5.9.0）：命中 `/__work__/` 自己返回文件，其余请求原样交回 Capacitor。
     * `WorkAssetServer.handle` 在非 UI 线程调用，不能在这里碰 WebView。
     */
    private static class WorkAssetClient extends BridgeWebViewClient {

        private final WorkAssetServer assets;

        WorkAssetClient(Bridge bridge, WorkAssetServer assets) {
            super(bridge);
            this.assets = assets;
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            WebResourceResponse response = assets.handle(request);
            if (response != null) return response;
            return super.shouldInterceptRequest(view, request);
        }
    }

    /**
     * WebView 渲染进程兜底。
     *
     * 默认的 BridgeWebViewClient 不处理 onRenderProcessGone，渲染进程一崩，
     * Chromium 会直接 abort 整个应用（日志：
     * "Render process (...) 's crash wasn't handled by all associated webviews,
     * triggering application crash."）。
     */
    @TargetApi(Build.VERSION_CODES.O)
    private static final class RenderProcessGuardClient extends WorkAssetClient {

        private final MainActivity activity;
        private long lastRecoveryAt = 0;

        RenderProcessGuardClient(MainActivity activity, Bridge bridge, WorkAssetServer assets) {
            super(bridge, assets);
            this.activity = activity;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            boolean didCrash = detail != null && detail.didCrash();
            int priority = detail != null ? detail.rendererPriorityAtExit() : 0;
            Log.e(TAG, "[WebView] renderer gone: didCrash=" + didCrash + ", priority=" + priority);

            long now = System.currentTimeMillis();
            boolean canRecover = now - lastRecoveryAt > 5000;
            lastRecoveryAt = now;
            if (!canRecover) {
                Log.e(TAG, "[WebView] renderer crashed again within 5s, skip auto reload");
                return true;
            }

            activity.runOnUiThread(() -> {
                if (activity.isFinishing() || activity.isDestroyed()) return;
                Toast.makeText(
                        activity.getApplicationContext(),
                        "页面渲染进程崩溃，正在重新加载…",
                        Toast.LENGTH_LONG
                ).show();
                activity.recreate();
            });
            // 返回 true = 已接管，避免 Chromium 把整个应用进程一起 abort
            return true;
        }
    }
}
