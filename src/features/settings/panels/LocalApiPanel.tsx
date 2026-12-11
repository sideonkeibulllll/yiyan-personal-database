/**
 * 设置面板 - 本地 AI 端点（v7.0.4）
 *
 * 从「AI 配置」里独立出来：AI 配置已经很长了，而这块是「给别的应用用的服务」，
 * 跟「这个应用自己用哪个模型」不是一类事，放在一起只会互相干扰。
 *
 * 面板职责：开/关、端口、访问密钥、真实运行状态。
 */
import { useEffect, useState } from 'react';
import { useSettingsStore } from '@/stores/settingsStore';
import { LOCAL_API_DEFAULT_PORT, generateLocalApiKey } from '@/types';
import {
  getLocalApiStatus,
  hasNativeLocalApi,
  startLocalApiServer,
  stopLocalApiServer,
} from '@/services/localServerNative';
import { commitNumberInput, blurOnEnter } from '@/utils/numberInput';

interface LocalApiPanelProps {
  markDirty: (field: string) => void;
}

export function LocalApiPanel({ markDirty }: LocalApiPanelProps) {
  const settings = useSettingsStore(state => state.settings);
  const updateAIConfig = useSettingsStore(state => state.updateAIConfig);

  const config = settings.ai.localApi ?? { enabled: false, port: LOCAL_API_DEFAULT_PORT };
  const apiKey = config.apiKey ?? '';

  const [status, setStatus] = useState<{ running: boolean; port: number; active?: number }>({
    running: false,
    port: 0,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  // 首次进来没有密钥就自动生成一个：没密钥的端点等于不设防，不能留空
  useEffect(() => {
    if (apiKey.length > 0) return;
    updateAIConfig({ localApi: { ...config, apiKey: generateLocalApiKey() } });
    markDirty('ai.localApi.apiKey');
    // config 是每次渲染新建的对象，只以 apiKey 为触发条件
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiKey]);

  // 读真实运行状态（进程级服务可能还在跑，别靠猜）
  useEffect(() => {
    let alive = true;
    void getLocalApiStatus().then(next => {
      if (alive) setStatus(next);
    });
    return () => {
      alive = false;
    };
  }, [settings.ai.localApi?.enabled, settings.ai.localApi?.port]);

  /** 应用配置：真起来了才写进 settings，避免「显示已开启但其实没监听」 */
  const apply = async (enabled: boolean, port: number, key: string) => {
    setBusy(true);
    setError('');
    try {
      if (enabled) {
        const result = await startLocalApiServer(port);
        setStatus({ running: true, port: result.port });
      } else {
        await stopLocalApiServer();
        setStatus({ running: false, port: 0 });
      }
      updateAIConfig({ localApi: { enabled, port, apiKey: key } });
      markDirty('ai.localApi');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus({ running: false, port: 0 });
    } finally {
      setBusy(false);
    }
  };

  const regenerateKey = () => {
    const next = generateLocalApiKey();
    updateAIConfig({ localApi: { ...config, apiKey: next } });
    markDirty('ai.localApi.apiKey');
  };

  const copyKey = async () => {
    if (apiKey.length === 0) return;
    try {
      await navigator.clipboard.writeText(apiKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError('复制失败，请长按密钥手动选择');
    }
  };

  const address = `http://127.0.0.1:${status.running ? status.port : config.port}/v1`;

  return (
    <div className="settings-panel-content">
      <div className="settings-subsection-title">本地 AI 端点</div>
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={config.enabled}
            disabled={busy}
            onChange={e => void apply(e.currentTarget.checked, config.port, apiKey)}
          />
          <span>允许其他应用通过本机端口使用 TRAE 额度</span>
        </label>
        <span className="form-hint">
          打开后本机会起一个标准 OpenAI 兼容端点，DSH Go、ChatBox 这类客户端填地址 + 密钥即可。
          请求会被翻译成 SOLO 协议转给 TRAE。只监听 127.0.0.1，同一 WiFi 下的其他设备访问不到。
        </span>
      </div>

      <div className="form-group">
        <label className="form-label">访问密钥</label>
        <div className="local-api-key-row">
          <input
            type="text"
            className="form-input glass"
            value={apiKey || '（尚未生成）'}
            readOnly
            onFocus={e => e.currentTarget.select()}
          />
          <button type="button" className="model-manage-add-btn" onClick={() => void copyKey()}>
            {copied ? '已复制' : '复制'}
          </button>
          <button type="button" className="model-manage-add-btn" onClick={regenerateKey}>
            重新生成
          </button>
        </div>
        <span className="form-hint">
          客户端在 `Authorization: Bearer &lt;密钥&gt;` 或 `x-api-key` 里带上它，否则一律 401。
          重新生成后已连上的客户端会立刻失效，需要改配置。
        </span>
      </div>

      <div className="form-group">
        <label className="form-label">监听端口</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={config.port}
          onBlur={e => {
            const prev = config.port;
            const next = commitNumberInput(e.currentTarget, prev, 1024, 65535);
            // 端口是运行态的一部分：开启时就地重启，关闭时只记下新值
            if (next !== prev) void apply(config.enabled, next, apiKey);
          }}
          onKeyDown={blurOnEnter}
          min="1024" max="65535" step="1"
        />
        <span className="form-hint">
          默认 {LOCAL_API_DEFAULT_PORT}。被占用时系统会另分配，实际端口看下面状态。
        </span>
      </div>

      <div className="settings-subsection-title">运行状态</div>
      <div className="form-group">
        <span className="form-hint">
          {status.running
            ? `运行中：${address}（正在处理 ${status.active ?? 0} 个请求）`
            : '未运行'}
        </span>
        {error.length > 0 && <span className="form-hint">启动失败：{error}</span>}
        {!hasNativeLocalApi() && (
          <span className="form-hint">浏览器预览里没有原生服务，此功能只在手机端生效。</span>
        )}
      </div>

      <div className="settings-subsection-title">怎么接</div>
      <div className="form-group">
        <span className="form-hint">
          Base URL 必须写 `http://`（明文），**千万不能填 `https://`** —— 这个端点是裸 HTTP/1.1，
          没有 TLS；客户端拿 https 去连会卡在握手，表现是「一直转圈然后超时」。
        </span>
        <span className="form-hint">
          地址填 {address}，API Key 填上面那串。模型 ID 必须用本应用列表里的名字（比如 GLM-5.3），
          手填别的 id 会报 4001。能收图的模型有限（glm-5.3 收图会 3003），拿不准就把「输入类型」设成纯文本。
        </span>
      </div>

      <div className="settings-subsection-title">画图也能接</div>
      <div className="form-group">
        <span className="form-hint">
          同一个 Base URL 兼做 OpenAI 图片接口（`POST /v1/images/generations`），后端是 TRAE 文生图。
          客户端里模型名随便填（`gpt-image-1`、`GPT Image 2` 都行，会被忽略），只有 prompt 有用。
        </span>
        <span className="form-hint">
          尺寸会自动抬到 TRAE 认的范围（最小 1920 边、总像素 3686400~16777216）：
          客户端传 `1024x1024` 实际按 `1920x1920` 出图，约 8.8 积分/张；同一 prompt 重画命中缓存不扣费。
          `n&gt;1` 会逐张生成、逐张扣费。
        </span>
        <span className="form-hint">
          回给客户端的图片链是 `127.0.0.1` 本地地址（应用活着就一直有效），不是 TRAE 的临时签名链；
          应用重启后旧链失效，需要重新生成。浏览器类客户端拉不了本机图，这时改用 `response_format: b64_json`。
        </span>
      </div>

      <div className="settings-subsection-title">给插件 / 网页用</div>
      <div className="form-group">
        <span className="form-hint">
          端点带完整跨域支持（`OPTIONS` 预检 + `Access-Control-Allow-Origin` 回显 + 私有网络放行），
          WebView 或浏览器里的插件可以直接 `fetch` 过来，不会卡在预检上。
        </span>
        <span className="form-hint">
          探活用 `GET /v1`，返回里 `capabilities` 会告诉你这台机器现在能不能画图。
          插件里请用 `response_format: b64_json` 拿图 —— 本机 http 图片在 https 页面里会被混合内容拦掉。
        </span>
      </div>
    </div>
  );
}
