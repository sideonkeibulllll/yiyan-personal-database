/**
 * 设置面板 - 网站接口（v6.3.0）
 *
 * 主人的原话是「网站放了 API 接口，希望网站跟手机主应用联动」，
 * 明确选定的最小可用形态是：**只做发送通知** —— 网页 → 本机 HTTP → 通知栏。
 *
 * 独立性声明：
 *  - 配置经 settingsStore.updateSiteApiConfig 写入（sanitize 在 store 里）；
 *  - 服务启停只走 services/siteApiService 导出的函数，不直接碰插件；
 *  - 与「设备互通」（syncService）共享同一个本机 HTTP 实例（services/localServer），
 *    所以端口可能被对方先占 —— 这里如实显示实际端口，而不是死认设置里的数字。
 *
 * 三条硬约束（写进 UI，避免以后自己也想不起来为什么这么设计）：
 *  ① 没口令不给开 —— 127.0.0.1 本机任何应用都能打，没口令等于公开一个通知发射器；
 *  ② 只在安卓端可用 —— 网页版没有本机 HTTP 服务插件；
 *  ③ 网页若是 https，调 http://127.0.0.1 属 mixed content，Chrome 把 loopback
 *     当可信来源通常放行，首次可能弹「访问本地网络」询问。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSettingsStore } from '@/stores/settingsStore';
import { getSiteApiPort, isSiteApiRunning, startSiteApi, stopSiteApi } from '@/services/siteApiService';
import { fireCustomNotification, isNotifySupported } from '@/services/notifyService';
import './SiteApiPanel.css';

/** 12 字节 → 24 位十六进制，够长且能手抄 */
function randomToken(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

/** 复制（WebView 里 navigator.clipboard 可能失效，保留 textarea 兜底） */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 落到兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function SiteApiPanel() {
  const siteApi = useSettingsStore(state => state.settings.siteApi);
  const updateSiteApiConfig = useSettingsStore(state => state.updateSiteApiConfig);

  const [port, setPort] = useState(String(siteApi.port));
  const [token, setToken] = useState(siteApi.token);
  const [showToken, setShowToken] = useState(false);
  const [runtimePort, setRuntimePort] = useState(getSiteApiPort());
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | null>(null);

  const native = isNotifySupported();

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2800);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  // 外部改动（云备份恢复 / 重置）时同步输入框
  useEffect(() => { setPort(String(siteApi.port)); }, [siteApi.port]);
  useEffect(() => { setToken(siteApi.token); }, [siteApi.token]);

  /** 把当前设置同步到运行状态（开关/端口/口令任何一处变了都调它） */
  const sync = useCallback(async () => {
    setBusy(true);
    try {
      const status = await startSiteApi();
      setRuntimePort(status.port ?? getSiteApiPort());
      if (siteApi.enabled && !status.ok) showToast(status.message);
      return status;
    } finally {
      setBusy(false);
    }
  }, [showToast, siteApi.enabled]);

  // 开着的情况下进面板，顺手对一次账（冷启动可能没跑到）
  useEffect(() => {
    void sync();
    // 仅在挂载时同步一次；后续改动由各交互主动调用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const commitPort = () => {
    const n = Number(port.trim());
    if (!Number.isFinite(n) || n < 1024 || n > 65535) {
      showToast('端口要落在 1024–65535');
      setPort(String(siteApi.port));
      return;
    }
    if (n === siteApi.port) return;
    updateSiteApiConfig({ port: Math.round(n) });
    // 端口变了要重启监听（ensureLocalServer 已启动时会复用旧端口，所以必须先停）
    void (async () => {
      await stopSiteApi();
      await startSiteApi();
      setRuntimePort(getSiteApiPort());
    })();
  };

  const commitToken = () => {
    const next = token.trim();
    if (next === siteApi.token) return;
    updateSiteApiConfig({ token: next });
    void sync();
  };

  const handleToggle = (next: boolean) => {
    if (next && !siteApi.token) {
      showToast('先设一个口令（token），否则任何网页都能往通知栏塞字');
      return;
    }
    updateSiteApiConfig({ enabled: next });
    void (async () => {
      setBusy(true);
      try {
        if (next) {
          const status = await startSiteApi();
          setRuntimePort(status.port ?? 0);
          showToast(status.message);
        } else {
          await stopSiteApi();
          setRuntimePort(0);
          showToast('网站接口已关闭');
        }
      } finally {
        setBusy(false);
      }
    })();
  };

  const handleGenerate = () => {
    const next = randomToken();
    setToken(next);
    setShowToken(true);
    updateSiteApiConfig({ token: next, enabled: siteApi.enabled });
    void sync();
    showToast('已生成新口令，旧口令立刻失效');
  };

  const handleCopyToken = async () => {
    if (!siteApi.token) { showToast('还没有口令'); return; }
    const ok = await copyText(siteApi.token);
    showToast(ok ? '口令已复制' : '复制失败，长按输入框手选吧');
  };

  /** 直接发一条（验证通知通道本身） */
  const handleTestNotify = async () => {
    const result = await fireCustomNotification('来自网站', '如果你看到这条，说明通知通道是通的喵');
    showToast(result.message);
  };

  /** 走真实 HTTP 链路打一次 ping（验证端口/CORS 那一段） */
  const handleTestPing = async () => {
    const p = runtimePort;
    if (!p) { showToast('接口还没在监听'); return; }
    try {
      const resp = await fetch(`http://127.0.0.1:${p}/notify/ping`, { method: 'GET' });
      const data = await resp.json() as { ok?: boolean; app?: string };
      showToast(data?.ok ? `通了：${data.app ?? '记忆库'} 在 127.0.0.1:${p}` : `返回异常（HTTP ${resp.status}）`);
    } catch (err) {
      showToast(`连不上：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const running = isSiteApiRunning();
  const effectivePort = runtimePort || siteApi.port;

  const snippet = `<!-- 放在网页里，页面加载后自动检查 -->
<script>
(async () => {
  const PORT  = ${effectivePort};
  const TOKEN = '${siteApi.token || '在这里填口令'}';

  // ① 先探活，判断手机端应用在不在
  try {
    await fetch(\`http://127.0.0.1:\${PORT}/notify/ping\`);
  } catch { return; }              // 应用没开，静默退出

  // ② 发通知
  await fetch(\`http://127.0.0.1:\${PORT}/notify\`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Site-Token': TOKEN,
    },
    body: JSON.stringify({
      title: '归色者',
      body: '今天还没写日记喵',
    }),
  });
})();
</script>`;

  return (
    <div className="settings-panel-content">
      <h2 className="panel-title">网站接口</h2>
      <div className="form-hint site-api-intro">
        让你自己的网页（博客、落地页、小工具）给这台手机发一条<b>本地通知</b>。
        网页决定什么时候发、发什么；应用只负责收下并弹到通知栏 ——
        不读网页内容，也不把任何东西回传给网页。
      </div>

      {!native && (
        <div className="site-api-unsupported">
          网站接口只在<b>安卓端</b>生效喵。网页版没有本机 HTTP 服务插件，
          这里只能改配置，不会真的监听。
        </div>
      )}

      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={siteApi.enabled}
            disabled={busy || !native}
            onChange={e => handleToggle(e.target.checked)}
          />
          <span>启用网站接口</span>
        </label>
        <span className="form-hint">
          开启后会常驻一个前台服务（通知栏一行「网站接口已开启」），
          因为安卓会回收没有前台服务托底的后台监听。
        </span>
      </div>

      <div className="form-group">
        <label className="form-label">端口</label>
        <input
          className="form-input glass site-api-port"
          value={port}
          inputMode="numeric"
          maxLength={5}
          placeholder="8917"
          onChange={e => setPort(e.target.value.replace(/[^\d]/g, ''))}
          onBlur={commitPort}
        />
        <span className="form-hint">
          插件只提供端口，没有「绑定地址」参数 —— 服务实际对整个局域网开放，
          口令是唯一的门。同一 WiFi 下的其他设备只要拿到口令也能发通知，
          所以别用 <code>123456</code> 这种。网页侧写 <code>127.0.0.1</code> 是为了走本机回环，更快也不会被运营商拦。
          若端口被「设备互通」先占了，会共用那个端口 —— 下面的实际端口才是真的。
        </span>
      </div>

      <div className="form-group">
        <label className="form-label">口令（token）</label>
        <div className="site-api-token-row">
          <input
            className="form-input glass site-api-token-input"
            type={showToken ? 'text' : 'password'}
            value={token}
            maxLength={64}
            placeholder="随便一串别人猜不到的字符"
            onChange={e => setToken(e.target.value)}
            onBlur={commitToken}
          />
          <button
            type="button"
            className="site-api-mini-btn"
            onClick={() => setShowToken(v => !v)}
          >
            {showToken ? '隐藏' : '显示'}
          </button>
          <button type="button" className="site-api-mini-btn" onClick={handleGenerate}>
            随机生成
          </button>
        </div>
        <span className="form-hint">
          必需。<b>没有口令不给开</b> —— 127.0.0.1 本机任何应用都能打，
          没口令等于给全世界一个往你通知栏塞字的发射器。改口令后旧口令立刻失效。
        </span>
      </div>

      <div className="site-api-runtime">
        <div className="site-api-runtime-row">
          <span>监听状态</span>
          <span>{running ? `运行中 · 端口 ${effectivePort}（本机写 127.0.0.1）` : '未监听'}</span>
        </div>
        <div className="site-api-runtime-row">
          <span>端点</span>
          <span>GET /notify/ping · POST /notify</span>
        </div>
        {!siteApi.token && (
          <div className="site-api-warn">还没设口令，开关打不开。</div>
        )}
        {siteApi.enabled && siteApi.token && !running && native && (
          <div className="site-api-warn">设置是开着的，但服务没起来 —— 点下面的「重新同步」再试一次。</div>
        )}
      </div>

      <div className="site-api-actions">
        <button className="settings-link-btn" onClick={() => { void sync(); }} disabled={busy}>
          重新同步
        </button>
        <button className="settings-link-btn" onClick={() => { void handleTestPing(); }}>
          测接口连通
        </button>
        <button className="settings-link-btn" onClick={() => { void handleTestNotify(); }}>
          发一条测试通知
        </button>
        <button className="settings-link-btn" onClick={() => { void handleCopyToken(); }}>
          复制口令
        </button>
      </div>

      <div className="site-api-snippet-head">
        <span>网页侧怎么调</span>
        <button
          type="button"
          className="site-api-mini-btn"
          onClick={() => {
            void copyText(snippet).then(ok => showToast(ok ? '示例代码已复制' : '复制失败'));
          }}
        >
          复制这段
        </button>
      </div>
      <pre className="site-api-snippet">{snippet}</pre>
      <span className="form-hint">
        示例里已经带上当前端口和口令，粘到博客里就能用 —— 正因为如此，
        <b>这段别截图发出去</b>。网页若是 https，调 <code>http://127.0.0.1</code> 属于
        mixed content，Chrome 把 loopback 视为可信来源通常放行，
        首次可能弹一次「访问本地网络」的询问。
      </span>

      {toast && <div className="site-api-toast">{toast}</div>}
    </div>
  );
}
