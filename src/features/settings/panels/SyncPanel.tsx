/**
 * 设置面板 - 设备互通（v7.7.0，服务端 / 客户端）
 *
 * 模型与「本地 AI 端点」一致：
 *  - 服务端：本机开端口 + 访问密钥列表，其他设备带密钥连进来
 *  - 客户端：填对方 地址 + 端口 + 密钥，握手成功后保存，之后可勾选内容「拉取」或「推送」
 *
 * 同步内容可逐项勾选（syncParts.ts）：条目/待办/聊天/图片附件/作品/本地数据。
 * 传输全部走原生（SyncServer 插件），大包走 Cache 临时文件，不经过 WebView fetch。
 */
import { useEffect, useState } from 'react';
import { useSettingsStore } from '@/stores/settingsStore';
import { SYNC_DEFAULT_PORT, type SyncKeyEntry, type SyncServerEntry } from '@/types';
import { ALL_SYNC_PARTS, SYNC_PARTS, describeSyncParts, type SyncPartId } from '@/services/syncParts';
import {
  getLanIps,
  getSyncServerStatus,
  hasNativeSyncServer,
  startSyncServer,
  stopSyncServer,
} from '@/services/syncServerNative';
import {
  fetchSyncParts,
  probeSyncServer,
  pullFromServer,
  pushToServer,
  type RemoteSyncPart,
  type SyncTarget,
} from '@/services/syncClient';
import {
  ensureSyncKey,
  maskSyncKey,
  newSyncKeyEntry,
  normalizeSyncHost,
  normalizeSyncPort,
  sanitizeSyncKeys,
  sanitizeSyncServers,
} from '@/utils/syncKeys';
import { commitNumberInput, blurOnEnter } from '@/utils/numberInput';
import type { RestoreResult } from '@/services/backupTypes';

interface SyncPanelProps {
  markDirty: (field: string) => void;
}

/** 相对时间（同 LocalApiPanel 的口径，精确到分钟就够） */
function formatLastUsed(at: number | undefined): string {
  if (at === undefined) return '从未使用';
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 24 * 60 * 60_000) return `${Math.floor(diff / (60 * 60_000))} 小时前`;
  const days = Math.floor(diff / (24 * 60 * 60_000));
  if (days < 30) return `${days} 天前`;
  return new Date(at).toLocaleDateString();
}

function newServerId(): string {
  return `sv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 同步结果 → 一行可读摘要 */
function formatRestoreResult(action: string, r: RestoreResult): string {
  const bits: string[] = [];
  const push = (label: string, imported: number | undefined, skipped: number | undefined) => {
    if ((imported ?? 0) === 0 && (skipped ?? 0) === 0) return;
    bits.push(`${label} +${imported ?? 0}${(skipped ?? 0) > 0 ? `/跳过 ${skipped}` : ''}`);
  };
  push('条目', r.entriesImported, r.entriesSkipped);
  push('待办', r.todosImported, r.todosSkipped);
  push('标签', r.tagsImported, r.tagsSkipped);
  push('分组', r.groupsImported, r.groupsSkipped);
  push('对话', r.chatSessionsImported, r.chatSessionsSkipped);
  if ((r.chatImagesRestored ?? 0) > 0) bits.push(`聊天图片 +${r.chatImagesRestored}`);
  if ((r.filesRestored ?? 0) > 0) bits.push(`文件 +${r.filesRestored}`);
  if ((r.memoImagesRestored ?? 0) > 0) bits.push(`备忘录图片 +${r.memoImagesRestored}`);
  if ((r.localDataRestored ?? 0) > 0) bits.push(`本地数据 +${r.localDataRestored}`);
  if (r.errors.length > 0) {
    bits.push(`错误 ${r.errors.length} 条（${r.errors.slice(0, 2).join('；')}）`);
  }
  return bits.length > 0
    ? `✅ ${action}完成：${bits.join(' · ')}`
    : `✅ ${action}完成：没有新增内容（已有的内容会按 id 跳过）`;
}

export function SyncPanel({ markDirty }: SyncPanelProps) {
  const settings = useSettingsStore(state => state.settings);
  const updateSyncConfig = useSettingsStore(state => state.updateSyncConfig);

  const config = settings.sync;
  const port = config?.port ?? SYNC_DEFAULT_PORT;
  const keys = config?.keys ?? [];
  const servers = config?.servers ?? [];
  const activeKeyCount = keys.filter(entry => entry.enabled).length;

  /* ================= 服务端状态 ================= */
  const [serverStatus, setServerStatus] = useState<{ running: boolean; port: number; active?: number }>({
    running: false,
    port: 0,
  });
  const [serverBusy, setServerBusy] = useState(false);
  const [serverError, setServerError] = useState('');
  const [lanIps, setLanIps] = useState<string[]>([]);
  const [ipsLoading, setIpsLoading] = useState(false);
  const [copiedText, setCopiedText] = useState('');

  /* 密钥列表 UI 状态（同 LocalApiPanel） */
  const [revealedId, setRevealedId] = useState('');
  const [newKeyName, setNewKeyName] = useState('');
  const [freshKeyId, setFreshKeyId] = useState('');

  /* ================= 客户端状态 ================= */
  const [selectedServerId, setSelectedServerId] = useState('');
  const [addName, setAddName] = useState('');
  const [addHost, setAddHost] = useState('');
  const [addPort, setAddPort] = useState(String(SYNC_DEFAULT_PORT));
  const [addKey, setAddKey] = useState('');
  const [adding, setAdding] = useState(false);
  const [clientMessage, setClientMessage] = useState('');
  const [selectedParts, setSelectedParts] = useState<SyncPartId[]>([...ALL_SYNC_PARTS]);
  const [remoteParts, setRemoteParts] = useState<RemoteSyncPart[]>([]);
  const [remotePartsLoading, setRemotePartsLoading] = useState(false);
  const [transferBusy, setTransferBusy] = useState(false);

  const nativeOk = hasNativeSyncServer();
  const selectedServer = servers.find(s => s.id === selectedServerId) ?? null;

  /* ---------- 服务端：读写密钥 / 开关 ---------- */

  const writeKeys = (next: SyncKeyEntry[]) => {
    updateSyncConfig({ keys: sanitizeSyncKeys(next) });
    markDirty('sync.keys');
  };

  /** 首次进来一把密钥都没有就自动补一条（服务端没密钥等于自锁，面板先替主人铺好） */
  useEffect(() => {
    if (keys.length > 0) return;
    writeKeys([newSyncKeyEntry('默认密钥')]);
    // 只在条数变化时触发；keys/config 每次渲染都是新对象
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys.length]);

  const refreshServerStatus = async () => {
    const [status, ips] = await Promise.all([getSyncServerStatus(), getLanIps()]);
    setServerStatus(status);
    setLanIps(ips);
  };

  useEffect(() => {
    void refreshServerStatus();
    // 配置里开关或端口变了，重新读一次真实状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.enabled, port]);

  const applyServer = async (enabled: boolean, nextPort: number) => {
    setServerBusy(true);
    setServerError('');
    try {
      if (enabled) {
        // 没密钥就补一把再开（全部停用 = 主动自锁，不自动补）
        const ensured = ensureSyncKey({ ...config, port: nextPort });
        if (ensured.added !== null) {
          updateSyncConfig({ keys: ensured.config.keys });
        }
        const result = await startSyncServer(nextPort);
        setServerStatus({ running: true, port: result.port });
        updateSyncConfig({ enabled: true, port: nextPort });
        setLanIps(await getLanIps());
      } else {
        await stopSyncServer();
        setServerStatus({ running: false, port: 0 });
        updateSyncConfig({ enabled: false, port: nextPort });
      }
      markDirty('sync');
    } catch (err) {
      setServerError(err instanceof Error ? err.message : String(err));
      setServerStatus({ running: false, port: 0 });
    } finally {
      setServerBusy(false);
    }
  };

  const refreshIps = async () => {
    setIpsLoading(true);
    try {
      setLanIps(await getLanIps());
    } finally {
      setIpsLoading(false);
    }
  };

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedText(text);
      window.setTimeout(() => setCopiedText(''), 1500);
    } catch {
      setServerError('复制失败，请长按手动复制');
    }
  };

  const createKey = () => {
    if (keys.length >= 20) {
      setServerError('最多 20 把密钥，先删掉不用的');
      return;
    }
    setServerError('');
    const entry = newSyncKeyEntry(newKeyName || `密钥 ${keys.length + 1}`);
    writeKeys([...keys, entry]);
    setNewKeyName('');
    setRevealedId(entry.id);
    setFreshKeyId(entry.id);
    window.setTimeout(() => setFreshKeyId(''), 3000);
  };

  const toggleKey = (id: string, enabled: boolean) => {
    writeKeys(keys.map(entry => (entry.id === id ? { ...entry, enabled } : entry)));
  };

  const removeKey = (id: string) => {
    writeKeys(keys.filter(entry => entry.id !== id));
    if (revealedId === id) setRevealedId('');
  };

  /* ---------- 客户端：服务器列表 ---------- */

  const writeServers = (next: SyncServerEntry[]) => {
    updateSyncConfig({ servers: sanitizeSyncServers(next) });
    markDirty('sync.servers');
  };

  const touchServerSeen = (id: string) => {
    writeServers(servers.map(s => (s.id === id ? { ...s, lastSeenAt: Date.now() } : s)));
  };

  const handleAddServer = async () => {
    if (adding) return;
    setClientMessage('');
    const host = normalizeSyncHost(addHost);
    const nextPort = normalizeSyncPort(addPort);
    const key = addKey.trim();
    if (host.length === 0) {
      setClientMessage('❌ 请填写对方的 IP 或主机名（如 192.168.1.5）');
      return;
    }
    if (key.length === 0) {
      setClientMessage('❌ 请填写对方服务端的访问密钥（对方设置页里复制）');
      return;
    }
    setAdding(true);
    setClientMessage(`正在握手 ${host}:${nextPort}…`);
    try {
      const info = await probeSyncServer({ host, port: nextPort, key });
      const existing = servers.find(s => s.host.toLowerCase() === host.toLowerCase() && s.port === nextPort);
      const entry: SyncServerEntry = {
        id: existing?.id ?? newServerId(),
        name: addName.trim().slice(0, 32) || info.deviceName || host,
        host,
        port: nextPort,
        key,
        addedAt: existing?.addedAt ?? Date.now(),
        lastSeenAt: Date.now(),
      };
      writeServers([...servers.filter(s => s.id !== entry.id), entry]);
      setSelectedServerId(entry.id);
      setAddName('');
      setAddHost('');
      setAddKey('');
      setClientMessage(`✅ 已连接 ${info.deviceName}（v${info.appVersion}），可勾选内容后拉取或推送`);
    } catch (err) {
      setClientMessage(`❌ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAdding(false);
    }
  };

  const removeServer = (id: string) => {
    writeServers(servers.filter(s => s.id !== id));
    if (selectedServerId === id) {
      setSelectedServerId('');
      setRemoteParts([]);
    }
  };

  /* ---------- 客户端：选中服务器 → 查对方内容 ---------- */

  useEffect(() => {
    if (!selectedServer) {
      setRemoteParts([]);
      return;
    }
    let alive = true;
    setRemotePartsLoading(true);
    setRemoteParts([]);
    fetchSyncParts({ host: selectedServer.host, port: selectedServer.port, key: selectedServer.key })
      .then(parts => {
        if (alive) setRemoteParts(parts);
      })
      .catch(err => {
        if (alive) setClientMessage(`获取对方内容失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (alive) setRemotePartsLoading(false);
      });
    return () => {
      alive = false;
    };
    // 只跟「选中的服务器身份」走；servers 数组每次更新都是新引用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedServerId]);

  const togglePart = (id: SyncPartId, checked: boolean) => {
    setSelectedParts(prev => {
      const next = checked ? Array.from(new Set([...prev, id])) : prev.filter(p => p !== id);
      // 保持 SYNC_PARTS 顺序
      return ALL_SYNC_PARTS.filter(p => next.includes(p));
    });
  };

  const runTransfer = async (mode: 'pull' | 'push') => {
    if (!selectedServer || transferBusy) return;
    if (selectedParts.length === 0) {
      setClientMessage('请先勾选至少一类同步内容');
      return;
    }
    const target: SyncTarget = {
      host: selectedServer.host,
      port: selectedServer.port,
      key: selectedServer.key,
    };
    const label = selectedServer.name || `${selectedServer.host}:${selectedServer.port}`;
    const partText = describeSyncParts(selectedParts);
    setTransferBusy(true);
    setClientMessage(
      mode === 'pull'
        ? `⏳ 正在从 ${label} 拉取：${partText}…`
        : `⏳ 正在推送到 ${label}：${partText}…`,
    );
    try {
      if (mode === 'pull') {
        const { result } = await pullFromServer(target, selectedParts);
        setClientMessage(formatRestoreResult(`从 ${label} 拉取`, result));
      } else {
        const result = await pushToServer(target, selectedParts);
        setClientMessage(formatRestoreResult(`推送到 ${label}`, result));
      }
      touchServerSeen(selectedServer.id);
    } catch (err) {
      setClientMessage(`❌ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTransferBusy(false);
    }
  };

  /* ================= 渲染 ================= */

  const displayPort = serverStatus.running ? serverStatus.port : port;
  const firstAddress = lanIps.length > 0 ? `${lanIps[0]}:${displayPort}` : '';

  return (
    <div className="settings-panel-content">
      <h2 className="panel-title">设备互通</h2>

      {!nativeOk && (
        <div className="form-hint">
          浏览器预览里没有原生服务与原生网络，此功能只在手机端生效。
        </div>
      )}

      {/* ───────── 服务端 ───────── */}
      <div className="settings-subsection-title">本机作为服务端</div>
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={config?.enabled === true}
            disabled={serverBusy || !nativeOk}
            onChange={e => void applyServer(e.currentTarget.checked, port)}
          />
          <span>允许其他设备连接本机同步数据（开启后随应用自启动）</span>
        </label>
        <span className="form-hint">
          打开后本机会在局域网监听端口，对方在「作为客户端」里填下面的地址和任意一把启用中的密钥即可连接。
          持有合法密钥的客户端推来的数据会自动合并导入（按 id 去重，不覆盖已有条目）。
        </span>
      </div>

      <div className="form-group">
        <label className="form-label">监听端口</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={port}
          disabled={serverBusy || !nativeOk}
          onBlur={e => {
            const prev = port;
            const next = commitNumberInput(e.currentTarget, prev, 1024, 65535);
            if (next !== prev) void applyServer(config?.enabled === true, next);
          }}
          onKeyDown={blurOnEnter}
          min="1024" max="65535" step="1"
        />
        <span className="form-hint">
          默认 {SYNC_DEFAULT_PORT}。被占用时系统会另分配，实际端口看下面的状态。
        </span>
      </div>

      <div className="form-group">
        <span className="form-hint">
          {serverStatus.running
            ? `运行中：端口 ${serverStatus.port}${(serverStatus.active ?? 0) > 0 ? `（正在处理 ${serverStatus.active} 个请求）` : ''}`
            : '未运行'}
        </span>
        {serverError.length > 0 && <span className="form-hint">操作失败：{serverError}</span>}
      </div>

      <div className="settings-subsection-title">本机地址（告诉对方）</div>
      <div className="form-group">
        <div className="sync-local-ip-row">
          <span className="sync-local-ip-label">局域网 IP:</span>
          {ipsLoading ? (
            <span className="sync-local-ip-value loading">获取中...</span>
          ) : firstAddress.length > 0 ? (
            <>
              <span className="sync-local-ip-value">
                {lanIps.map(ip => `${ip}:${displayPort}`).join('  /  ')}
              </span>
              <button
                type="button"
                className="sync-local-ip-copy"
                onClick={() => void copyText(firstAddress)}
              >
                {copiedText === firstAddress ? '已复制' : '复制首个'}
              </button>
            </>
          ) : (
            <span className="sync-local-ip-value empty" onClick={() => void refreshIps()}>
              未获取到本机 IP · 点击重试（先确认已连 WiFi）
            </span>
          )}
        </div>
        <span className="form-hint">
          同 WiFi 下的设备填「IP:端口」（默认 {port}），密钥用下面任意一把启用中的。
        </span>
      </div>

      <div className="settings-subsection-title">服务端访问密钥</div>
      <div className="form-group">
        <div className="local-api-key-head">
          <label className="form-label">访问密钥</label>
          <span className="form-hint">
            {keys.length === 0
              ? '还没有密钥'
              : `共 ${keys.length} 把，其中 ${activeKeyCount} 把启用中`}
          </span>
        </div>

        <div className="model-manage-add">
          <input
            type="text"
            className="form-input glass"
            value={newKeyName}
            placeholder="备注用途，如 我的平板（可留空）"
            maxLength={32}
            onChange={e => setNewKeyName(e.currentTarget.value)}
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
            disabled={keys.length >= 20}
          >
            新建密钥
          </button>
        </div>

        {keys.map(entry => (
          <div
            key={entry.id}
            className={`local-api-key-item${freshKeyId === entry.id ? ' is-fresh' : ''}${entry.enabled ? '' : ' is-off'}`}
          >
            <div className="local-api-key-item-main">
              <div className="local-api-key-item-title">
                <span className="local-api-key-name">{entry.name || '未命名密钥'}</span>
                {freshKeyId === entry.id && <span className="local-api-key-badge">新建</span>}
                {!entry.enabled && <span className="local-api-key-badge is-off">已停用</span>}
              </div>
              <code className="local-api-key-value">
                {revealedId === entry.id ? entry.key : maskSyncKey(entry.key)}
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
                onClick={() => void copyText(entry.key)}
              >
                {copiedText === entry.key ? '已复制' : '复制'}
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
          客户端请求必须在请求头 X-Sync-Key 里带上任意一把启用中的密钥，否则一律 401。
          全部停用 = 主动自锁（谁也连不上）。密钥只存在本机，不会跟着备份文件走。
        </span>
      </div>

      {/* ───────── 客户端 ───────── */}
      <div className="settings-subsection-title">作为客户端连接其他设备</div>
      <div className="form-group">
        <div className="sync-manual-row">
          <input
            type="text"
            className="form-input glass"
            placeholder="备注（可留空）"
            value={addName}
            maxLength={32}
            onChange={e => setAddName(e.target.value)}
          />
        </div>
        <div className="sync-manual-row">
          <input
            type="text"
            className="form-input glass"
            placeholder="对方 IP（如 192.168.1.5）"
            value={addHost}
            onChange={e => setAddHost(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleAddServer(); }}
          />
          <input
            type="number"
            className="form-input glass sync-port-input"
            placeholder="端口"
            value={addPort}
            onChange={e => setAddPort(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleAddServer(); }}
          />
        </div>
        <div className="sync-manual-row">
          <input
            type="text"
            className="form-input glass"
            placeholder="对方服务端的访问密钥（sk_sync_…）"
            value={addKey}
            onChange={e => setAddKey(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleAddServer(); }}
          />
          <button
            type="button"
            className="form-reset-btn"
            onClick={() => void handleAddServer()}
            disabled={adding || !nativeOk}
          >
            {adding ? '握手中…' : '连接并保存'}
          </button>
        </div>
        <span className="form-hint">
          地址要填对方「本机地址」里显示的局域网 IP；密钥从对方设置页复制（用 X-Sync-Key 头）。握手成功后会保存在下面。
        </span>
      </div>

      {servers.length > 0 && (
        <div className="sync-device-list">
          {servers.map(server => (
            <div
              key={server.id}
              className={`sync-device-item${server.id === selectedServerId ? ' is-active' : ''}`}
              onClick={() => setSelectedServerId(server.id)}
              role="button"
            >
              <div className="sync-device-info">
                <span className="sync-device-name">{server.name || '未命名设备'}</span>
                <span className="sync-device-meta">
                  {server.host}:{server.port} · 最近连接 {formatLastUsed(server.lastSeenAt)}
                </span>
              </div>
              <div className="sync-device-actions">
                <button
                  type="button"
                  className="sync-action-btn remove"
                  onClick={e => {
                    e.stopPropagation();
                    removeServer(server.id);
                  }}
                >
                  移除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {selectedServer && (
        <>
          <div className="settings-subsection-title">
            同步内容 · {selectedServer.name || `${selectedServer.host}:${selectedServer.port}`}
          </div>
          <div className="form-group">
            {remotePartsLoading && <span className="form-hint">正在读取对方有哪些内容…</span>}
            <div className="sync-parts-list">
              {SYNC_PARTS.map(def => {
                const remote = remoteParts.find(p => p.id === def.id);
                const checked = selectedParts.includes(def.id);
                return (
                  <label key={def.id} className={`sync-part-item${checked ? ' is-checked' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={transferBusy}
                      onChange={e => togglePart(def.id, e.currentTarget.checked)}
                    />
                    <span className="sync-part-text">
                      <span className="sync-part-label">
                        {def.label}
                        {remote !== undefined && (
                          <span className="sync-part-count">对方 {remote.count} 项</span>
                        )}
                      </span>
                      <span className="sync-part-desc">{def.desc}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="sync-manual-row sync-transfer-actions">
              <button
                type="button"
                className="form-reset-btn"
                disabled={transferBusy || selectedParts.length === 0}
                onClick={() => void runTransfer('pull')}
              >
                {transferBusy ? '传输中…' : '从对方拉取所选'}
              </button>
              <button
                type="button"
                className="form-reset-btn"
                disabled={transferBusy || selectedParts.length === 0}
                onClick={() => void runTransfer('push')}
              >
                {transferBusy ? '传输中…' : '推送到对方所选'}
              </button>
            </div>
            <span className="form-hint">
              两个方向都是合并导入：按 id 去重，已有的跳过，不会覆盖对方或本机已有条目。
              文件与作品建议在 WiFi 下传（体积可能较大）。
            </span>
          </div>
        </>
      )}

      {clientMessage && <div className="form-hint sync-message">{clientMessage}</div>}
    </div>
  );
}
