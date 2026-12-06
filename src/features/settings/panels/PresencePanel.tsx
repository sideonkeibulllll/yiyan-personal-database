/**
 * 设置面板 - 在线状态（v6.1.0）
 *
 * 独立性声明：
 *  - 本面板是 services/statusReporter 门面在 UI 层的唯一消费方；
 *  - 配置统一经 settingsStore.updatePresenceConfig 写入（禁止直写 settings）；
 *  - 原生交互（权限、服务启停）全部走 statusReporter 导出函数，不直接碰插件。
 *
 * 三项核心设置（经主人确认）：
 *  ① 启用 —— 总开关，关掉就彻底静默；
 *  ② 启用监听所有其他应用 —— 不勾 = 仅上报本应用页面（隐私最强）；
 *  ③ 设备名称 —— 服务器上的 show_name；
 *  另外密钥手填（不打包、不进仓库，防止拿包冒名顶替）。
 *
 * 隐私口径（A 模块级）：只报功能模块名，不带会话名 / 记录标题 / 作品名。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { IconChevronRight } from '@/components/icons';
import { useSettingsStore } from '@/stores/settingsStore';
import { DEFAULT_PRESENCE_SERVER } from '@/types';
import {
  getPresenceRuntime,
  openUsageAccessSettings,
  testPresenceReport,
} from '@/services/statusReporter';
import type { PresenceRuntime } from '@/services/statusReporter';
import './PresencePanel.css';

export function PresencePanel() {
  const navigate = useNavigate();
  const presence = useSettingsStore(state => state.settings.presence);
  const updatePresenceConfig = useSettingsStore(state => state.updatePresenceConfig);

  const [runtime, setRuntime] = useState<PresenceRuntime | null>(null);
  const [deviceName, setDeviceName] = useState(presence.deviceName);
  const [secret, setSecret] = useState(presence.secret);
  const [server, setServer] = useState(presence.server || '');
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2600);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  const refreshRuntime = useCallback(async () => {
    setRuntime(await getPresenceRuntime());
  }, []);

  useEffect(() => {
    void refreshRuntime();
  }, [refreshRuntime, presence.enabled, presence.watchOthers, presence.secret]);

  // 外部改动（云备份恢复 / 重置）时同步输入框，避免显示旧值
  useEffect(() => { setDeviceName(presence.deviceName); }, [presence.deviceName]);
  useEffect(() => { setSecret(presence.secret); }, [presence.secret]);
  useEffect(() => { setServer(presence.server || ''); }, [presence.server]);

  const native = runtime?.native ?? true;
  /** 三个前提：开了总开关 + 填了密钥（没密钥发不出去） */
  const armed = presence.enabled && presence.secret.length > 0;

  const commitDeviceName = () => {
    const next = deviceName.trim();
    if (next && next !== presence.deviceName) updatePresenceConfig({ deviceName: next });
  };

  const commitSecret = () => {
    const next = secret.trim();
    if (next !== presence.secret) updatePresenceConfig({ secret: next });
  };

  const commitServer = () => {
    const next = server.trim();
    if (next !== (presence.server || '')) updatePresenceConfig({ server: next });
  };

  const handleTest = () => {
    if (!armed) {
      showToast('先打开总开关并填写密钥');
      return;
    }
    testPresenceReport();
    showToast('已发送一次；几秒后看状态页');
    window.setTimeout(() => { void refreshRuntime(); }, 2500);
  };

  const lastResultText = runtime?.lastResult
    ? `${runtime.lastResult.ok ? '成功' : '失败'} · ${runtime.lastResult.message}`
    : '还没发过';

  return (
    <div className="settings-panel-content">
      <h2 className="panel-title">在线状态</h2>
      <div className="form-hint presence-intro">
        让自建状态页显示这台设备正在干什么。只报<b>功能模块名</b>
        （聊天 / 待办 / 文件与作品…），<b>不报</b>会话名、记录内容、作品名。
        其他应用最多只到应用名 —— 这是安卓系统的上限，不是我们偷懒。
      </div>

      {/* 状态页入口（v6.2.0）：只读公开接口，不填密钥也能看 */}
      <button type="button" className="presence-entry" onClick={() => navigate('/sleepy')}>
        <span className="presence-entry-text">
          <span className="presence-entry-title">打开状态页</span>
          <span className="presence-entry-hint">看这台设备在别人眼里长什么样 · 只读，不需要密钥</span>
        </span>
        <IconChevronRight size={18} />
      </button>

      {!native && (
        <div className="presence-unsupported">
          在线状态只在<b>安卓端</b>生效喵。网页版 / 桌面版打开这个面板只能改配置，不会真的上报。
        </div>
      )}

      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={presence.enabled}
            onChange={e => updatePresenceConfig({ enabled: e.target.checked })}
          />
          <span>启用</span>
        </label>
        <span className="form-hint">
          关掉后立即静默：不再有任何周期性上报（只会补一句「未在使用」告诉服务器下线）。
        </span>
      </div>

      {presence.enabled && (
        <>
          <div className="form-group">
            <label className="form-checkbox">
              <input
                type="checkbox"
                checked={presence.watchOthers}
                onChange={e => updatePresenceConfig({ watchOthers: e.target.checked })}
              />
              <span>启用监听所有其他应用</span>
            </label>
            <span className="form-hint">
              不勾 = 只上报本应用页面（最省电、最隐私）。
              勾上后会常驻一个前台服务，通知栏会有一行「在线状态同步中」；
              切到微信、浏览器时状态页会显示那个应用的名字。
            </span>
          </div>

          {presence.watchOthers && (
            <div className="presence-perm-row">
              <span className={runtime?.usageAccess ? 'presence-perm-text ok' : 'presence-perm-text'}>
                {runtime?.usageAccess
                  ? '已授予「使用情况访问」权限'
                  : '未授予「使用情况访问」权限 —— 拿不到当前前台应用，只能报本应用'}
              </span>
              {!runtime?.usageAccess && (
                <button className="settings-link-btn" onClick={() => { void openUsageAccessSettings(); }}>
                  去授权
                </button>
              )}
            </div>
          )}

          <div className="form-group">
            <label className="form-label">设备名称</label>
            <input
              className="form-input glass"
              value={deviceName}
              maxLength={24}
              placeholder="记忆库"
              onChange={e => setDeviceName(e.target.value)}
              onBlur={commitDeviceName}
            />
            <span className="form-hint">状态页上显示的名字，多台设备靠它区分（最多 24 字）。</span>
          </div>

          <div className="form-group">
            <label className="form-label">上报密钥</label>
            <input
              className="form-input glass"
              type="password"
              value={secret}
              placeholder="与状态页服务器的 secret 一致"
              onChange={e => setSecret(e.target.value)}
              onBlur={commitSecret}
            />
            <span className="form-hint">
              手填、只存本机。故意不打包进安装包 —— 分发包谁都能拆，密钥一进包就等于公开。
            </span>
          </div>

          <div className="form-group">
            <label className="form-label">状态页地址</label>
            <input
              className="form-input glass"
              value={server}
              placeholder={DEFAULT_PRESENCE_SERVER}
              onChange={e => setServer(e.target.value)}
              onBlur={commitServer}
            />
            <span className="form-hint">留空就用内置地址；换域名或自测时才需要改。</span>
          </div>

          <div className="presence-runtime">
            <div className="presence-runtime-row">
              <span>前台服务</span>
              <span>{runtime?.serviceRunning ? '运行中' : armed && presence.watchOthers ? '待启动' : '未启用'}</span>
            </div>
            <div className="presence-runtime-row">
              <span>最近一次上报</span>
              <span>{lastResultText}</span>
            </div>
            {!presence.secret && (
              <div className="presence-warn">还没填密钥，开了总开关也不会发出去。</div>
            )}
          </div>

          <div className="presence-actions">
            <button className="settings-link-btn" onClick={handleTest}>立即试一下</button>
            <button className="settings-link-btn" onClick={() => { void refreshRuntime(); }}>刷新状态</button>
          </div>
        </>
      )}

      {toast && <div className="presence-toast">{toast}</div>}
    </div>
  );
}
