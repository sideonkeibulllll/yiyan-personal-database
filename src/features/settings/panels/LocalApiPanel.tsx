/**
 * 设置面板 - 本地 AI 端点（v7.1.0）
 *
 * 从「AI 配置」里独立出来：AI 配置已经很长了，而这块是「给别的应用用的服务」，
 * 跟「这个应用自己用哪个模型」不是一类事，放在一起只会互相干扰。
 *
 * 面板职责：开/关、端口、**多把访问密钥的管理**、真实运行状态。
 *
 * v7.1.0：密钥从「一个字符串」升级成列表 —— 每把有备注名、启用开关、最后使用时间，
 * 这样「DSH 用哪把、ChatBox 用哪把」一目了然，停某一把也不影响其它客户端。
 */
import { useEffect, useState } from 'react';
import { useSettingsStore } from '@/stores/settingsStore';
import { LOCAL_API_DEFAULT_PORT } from '@/types';
import type { LocalApiConfig, LocalApiKeyEntry } from '@/types';
import {
  getLocalApiStatus,
  hasNativeLocalApi,
  startLocalApiServer,
  stopLocalApiServer,
} from '@/services/localServerNative';
import {
  LOCAL_API_KEY_MAX,
  maskLocalApiKey,
  newLocalApiKeyEntry,
  sanitizeLocalApiKeys,
} from '@/utils/localApiKeys';
import { commitNumberInput, blurOnEnter } from '@/utils/numberInput';

interface LocalApiPanelProps {
  markDirty: (field: string) => void;
}

/** 相对时间：最后使用时间用它显示（精确到分钟就够，别搞成时间戳） */
function formatLastUsed(at: number | undefined): string {
  if (at === undefined) return '从未使用';
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚用过';
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 24 * 60 * 60_000) return `${Math.floor(diff / (60 * 60_000))} 小时前`;
  const days = Math.floor(diff / (24 * 60 * 60_000));
  if (days < 30) return `${days} 天前`;
  return new Date(at).toLocaleDateString();
}

export function LocalApiPanel({ markDirty }: LocalApiPanelProps) {
  const settings = useSettingsStore(state => state.settings);
  const updateAIConfig = useSettingsStore(state => state.updateAIConfig);

  const config: LocalApiConfig = settings.ai.localApi ?? {
    enabled: false,
    port: LOCAL_API_DEFAULT_PORT,
  };
  const keys = config.keys ?? [];
  const activeCount = keys.filter(entry => entry.enabled).length;

  const [status, setStatus] = useState<{ running: boolean; port: number; active?: number }>({
    running: false,
    port: 0,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState('');
  /** 哪一把正在「明文显示」；同一时刻只展开一把，避免整个面板全是密钥 */
  const [revealedId, setRevealedId] = useState('');
  /** 新建密钥时的备注名草稿 */
  const [newName, setNewName] = useState('');
  /** 刚建出来的密钥只高亮一次，方便主人立刻复制 */
  const [freshId, setFreshId] = useState('');

  /** 写密钥列表（其余字段原样带上，别把 enabled/port 洗掉） */
  const writeKeys = (next: LocalApiKeyEntry[], field: string) => {
    updateAIConfig({ localApi: { ...config, keys: sanitizeLocalApiKeys(next) } });
    markDirty(field);
  };

  // 首次进来一把密钥都没有就自动补一条：没密钥的端点等于不设防
  // （注意判据是「一条都没有」：全部停用是主人主动自锁，不能自动复活）
  useEffect(() => {
    if (keys.length > 0) return;
    writeKeys([newLocalApiKeyEntry('默认密钥')], 'ai.localApi.keys');
    // 只在「密钥条数」变化时触发；config/keys 每次渲染都是新对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.length]);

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
  const apply = async (enabled: boolean, port: number) => {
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
      updateAIConfig({ localApi: { ...config, enabled, port } });
      markDirty('ai.localApi');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus({ running: false, port: 0 });
    } finally {
      setBusy(false);
    }
  };

  /** 新建一把：备注名可选，生成后立刻把明文展开（这是唯一一次「一眼看到全文」的时机） */
  const createKey = () => {
    if (keys.length >= LOCAL_API_KEY_MAX) {
      setError(`最多 ${LOCAL_API_KEY_MAX} 把密钥，先删掉不用的`);
      return;
    }
    setError('');
    const entry = newLocalApiKeyEntry(newName || `密钥 ${keys.length + 1}`);
    writeKeys([...keys, entry], 'ai.localApi.keys');
    setNewName('');
    setRevealedId(entry.id);
    setFreshId(entry.id);
    window.setTimeout(() => setFreshId(''), 3000);
  };

  const toggleKey = (id: string, enabled: boolean) => {
    writeKeys(
      keys.map(entry => (entry.id === id ? { ...entry, enabled } : entry)),
      'ai.localApi.keys',
    );
  };

  const removeKey = (id: string) => {
    writeKeys(keys.filter(entry => entry.id !== id), 'ai.localApi.keys');
    if (revealedId === id) setRevealedId('');
  };

  const copyKey = async (entry: LocalApiKeyEntry) => {
    try {
      await navigator.clipboard.writeText(entry.key);
      setCopiedId(entry.id);
      window.setTimeout(() => setCopiedId(''), 1500);
    } catch {
      setError('复制失败，请点「显示」后长按密钥手动选择');
    }
  };

  const address = `http://127.0.0.1:${status.running ? status.port : config.port}/v1`;
  const origin = address.replace(/\/v1$/, '');

  return (
    <div className="settings-panel-content">
      <div className="settings-subsection-title">本地 AI 端点</div>
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={config.enabled}
            disabled={busy}
            onChange={e => void apply(e.currentTarget.checked, config.port)}
          />
          <span>允许其他应用通过本机端口使用 TRAE 额度</span>
        </label>
        <span className="form-hint">
          打开后本机会起一个标准 OpenAI 兼容端点，DSH Go、ChatBox 这类客户端填地址 + 密钥即可。
          请求会被翻译成 SOLO 协议转给 TRAE。只监听 127.0.0.1，同一 WiFi 下的其他设备访问不到。
        </span>
      </div>

      <div className="form-group">
        <div className="local-api-key-head">
          <label className="form-label">访问密钥</label>
          <span className="form-hint">
            {keys.length === 0
              ? '还没有密钥'
              : `共 ${keys.length} 把，其中 ${activeCount} 把启用中`}
          </span>
        </div>

        <div className="model-manage-add">
          <input
            type="text"
            className="form-input glass"
            value={newName}
            placeholder="备注用途，如 DSH Go（可留空）"
            maxLength={32}
            onChange={e => setNewName(e.currentTarget.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault();
                createKey();
              }
            }}
          />
          <button
            type="button"
            className="model-manage-add-btn"
            onClick={createKey}
            disabled={keys.length >= LOCAL_API_KEY_MAX}
          >
            新建密钥
          </button>
        </div>

        {keys.map(entry => (
          <div
            key={entry.id}
            className={`local-api-key-item${freshId === entry.id ? ' is-fresh' : ''}${entry.enabled ? '' : ' is-off'}`}
          >
            <div className="local-api-key-item-main">
              <div className="local-api-key-item-title">
                <span className="local-api-key-name">{entry.name || '未命名密钥'}</span>
                {freshId === entry.id && <span className="local-api-key-badge">新建</span>}
                {!entry.enabled && <span className="local-api-key-badge is-off">已停用</span>}
              </div>
              <code className="local-api-key-value">
                {revealedId === entry.id ? entry.key : maskLocalApiKey(entry.key)}
              </code>
              <span className="local-api-key-meta">
                最后使用：{formatLastUsed(entry.lastUsedAt)}
              </span>
            </div>
            <div className="local-api-key-item-actions">
              <button
                type="button"
                className="model-manage-add-btn"
                onClick={() => setRevealedId(revealedId === entry.id ? '' : entry.id)}
              >
                {revealedId === entry.id ? '隐藏' : '显示'}
              </button>
              <button
                type="button"
                className="model-manage-add-btn"
                onClick={() => void copyKey(entry)}
              >
                {copiedId === entry.id ? '已复制' : '复制'}
              </button>
              <button
                type="button"
                className="model-manage-add-btn"
                onClick={() => toggleKey(entry.id, !entry.enabled)}
              >
                {entry.enabled ? '停用' : '启用'}
              </button>
              <button
                type="button"
                className="model-manage-del"
                onClick={() => removeKey(entry.id)}
              >
                删除
              </button>
            </div>
          </div>
        ))}

        <span className="form-hint">
          客户端在 `Authorization: Bearer &lt;密钥&gt;` 或 `x-api-key` 里带上任意一把启用中的密钥即可，否则一律 401。
          「停用」保留配置但立刻拒绝访问，适合临时掐掉某个客户端；「删除」不可恢复。
        </span>
        <span className="form-hint">
          密钥只存在本机（不会跟着备份文件走），换机恢复后需要重新复制给客户端。
          ⚠️ 密钥本身不进上下文、不上云 —— 但设置里其它第三方 Key 仍按老行为随备份走。
        </span>
        {error.length > 0 && <span className="form-hint">操作失败：{error}</span>}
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
            if (next !== prev) void apply(config.enabled, next);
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
          地址填 {address}，API Key 填上面任意一把启用中的密钥。模型 ID 必须用本应用列表里的名字（比如 GLM-5.3），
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
          探活用 `GET /v1`，返回里 `capabilities` 会告诉你这台机器现在能不能画图、`keys` 是当前启用中的密钥数量。
          插件里请用 `response_format: b64_json` 拿图 —— 本机 http 图片在 https 页面里会被混合内容拦掉。
        </span>
      </div>
      <div className="settings-subsection-title">给其他应用 / AI 用（v7.5.0）</div>
      <div className="form-group">
        <span className="form-hint">
          除原样转发外，端点还提供两块对外能力，鉴权仍用上面任意一把启用中的密钥（请求头 Bearer 或 x-api-key）：
        </span>
        <span className="form-hint">
          ① 一句话让端点自己办：`POST {address}/agent`。外部应用只发 messages（不用带 tools），
          端点自己注入工具、执行回环，返回最终答复（标准 OpenAI 响应 / SSE）。
        </span>
        <span className="form-hint">
          ② 标准 MCP：`POST {origin}/mcp`（或 `{address}/mcp`），JSON-RPC 2.0：initialize → tools/list → tools/call。
          另有 `GET {address}/tools/prompt` 返回 Markdown 工具说明书，可直接给别的 AI 读。
        </span>
        <span className="form-hint">
          ⚠️ 删除类工具（delete_*）不对开放给外部调用，update_soul 也不支持废除事实；
          其余工具（含写入 / 改写）会直接生效、不再弹确认卡片。
        </span>
      </div>
    </div>
  );
}
