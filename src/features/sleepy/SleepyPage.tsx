/**
 * 状态页 —— sleepy 的本地镜像（v6.2.0）
 *
 * 为什么在 app 里再做一个：主人的状态页是给别人看的「门面」，
 * 自己想看一眼却要开浏览器、还得记域名。这个页面就是那扇门的内侧：
 * 一个只读的、实时刷新的、和你手机同主题的状态镜像。
 *
 * 视觉口径（沿用 theme.css 的惯性）：
 *  - 底色深蓝黑，珊瑚只在「活着 / 动作 / 数字」上出现；
 *  - 不用卡片堆砌，靠明度差分层：一处「现在」，一条统计，一列在场设备；
 *  - 服务端背景图只做纹理（压暗 + 顶部渐隐），不抢正文；
 *  - 数字用等宽数字（tabular-nums），跳动时不左右抖。
 *
 * 隐私：接口是服务器开的公开只读口，不需要密钥；本页不读、不显示 secret。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PageHeader } from '@/components/ui/PageHeader';
import { EmptyState } from '@/components/ui/EmptyState';
import { IconSync, IconWifi } from '@/components/icons';
import {
  deviceActivity,
  deviceApp,
  fetchSleepySummary,
  formatAge,
  statusTone,
} from '@/services/sleepyStatus';
import type { SleepyDevice, SleepySummary } from '@/services/sleepyStatus';
import './SleepyPage.css';

/** 页面可见时的自动刷新间隔。状态是「看一眼」的东西，30 秒够新，也不费电 */
const AUTO_REFRESH_MS = 30_000;

/** 数字一律千分位；undefined 当 0，别在界面上留 `undefined` */
function num(value: number | undefined | null): string {
  return (typeof value === 'number' && Number.isFinite(value) ? value : 0).toLocaleString('zh-CN');
}

/** 挑「现在的主角」：本机优先 → 正在用的在线设备 → 任意在线 → 第一台 */
function pickFocus(data: SleepySummary): SleepyDevice | null {
  const devices = data.devices ?? [];
  if (data.self) return data.self;
  return (
    devices.find(d => d.online !== false && d.using !== false) ??
    devices.find(d => d.online !== false) ??
    devices[0] ??
    null
  );
}

export function SleepyPage() {
  const navigate = useNavigate();
  const [data, setData] = useState<SleepySummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  /** 最近一次成功取数的时刻，用来判断「从后台回来要不要补一次」 */
  const lastOkAt = useRef(0);

  const load = useCallback(async (mode: 'initial' | 'refresh' | 'silent') => {
    if (mode === 'refresh') setRefreshing(true);
    try {
      const next = await fetchSleepySummary();
      setData(next);
      setError('');
      lastOkAt.current = Date.now();
    } catch (e) {
      // 已经有旧数据时不要清空 —— 一次断网不该把整页变成错误页
      const message = e instanceof Error && e.name === 'AbortError'
        ? '请求超时了，检查一下网络'
        : '连不上状态页';
      setError(message);
    } finally {
      setLoading(false);
      if (mode === 'refresh') setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load('initial');
  }, [load]);

  // 自动刷新：只在页面可见时跑，切后台回来若数据已经旧了，立刻补一次
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      void load('silent');
    };
    const timer = window.setInterval(tick, AUTO_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastOkAt.current > AUTO_REFRESH_MS) {
        void load('silent');
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const focus = data ? pickFocus(data) : null;
  const tone = statusTone(data?.status?.color);
  const activity = focus ? deviceActivity(focus) : '';
  const focusApp = deviceApp(focus);
  const ageText = focus ? formatAge(focus.age_seconds) : '';
  const visits = data?.metrics?.visits;
  const deviceCount = data?.device_count ?? data?.devices?.length ?? 0;
  const onlineCount = data?.online_count ?? 0;
  /**
   * 大字的字号分级：
   * 本应用上报的是「聊天 / 文件与作品」这种短词，34 号字撑得起一整屏；
   * 老客户端报的是整条窗口标题（四五十字），再给 34 号就会变成四行墙纸 ——
   * 所以按长度降到 21 / 18 号，并最多两行。
   */
  const activitySize = activity.length > 16 ? ' is-long' : activity.length > 8 ? ' is-medium' : '';

  return (
    <div className="sl-page">
      <PageHeader
        title="状态页"
        subtitle={data?.server?.title || '似了么'}
        showBack
        /* 回设置页的「在线状态」：走 navigate(-1) 会从 TabShell 重挂、落回默认的「AI 配置」 */
        onBack={() => navigate('/settings?tab=presence')}
        sticky
        right={
          <button
            type="button"
            className={`sl-refresh${refreshing ? ' is-spinning' : ''}`}
            onClick={() => { void load('refresh'); }}
            aria-label="刷新"
            disabled={refreshing}
          >
            <IconSync size={18} />
          </button>
        }
      />

      <div className="sl-scroll">
        {data?.backgroundUrl && (
          <div className="sl-bg" style={{ backgroundImage: `url("${data.backgroundUrl}")` }} aria-hidden />
        )}

        {loading && !data && (
          <div className="sl-skeleton" aria-hidden>
            <span className="sl-sk-line is-sm" />
            <span className="sl-sk-line is-lg" />
            <span className="sl-sk-line is-md" />
            <div className="sl-sk-grid">
              <span /><span /><span /><span />
            </div>
          </div>
        )}

        {!loading && !data && (
          <EmptyState
            icon={<IconWifi size={24} />}
            title={error || '连不上状态页'}
            hint="检查一下网络，或到「设置 → 在线状态」看看地址填得对不对。"
            action={
              <button className="sl-retry" onClick={() => { void load('initial'); }}>
                再试一次
              </button>
            }
          />
        )}

        {data && (
          <>
            {/* ══════ 现在 ══════ */}
            <section className="sl-now">
              <div className="sl-site">
                <span className={`sl-dot sl-dot--${tone}`} aria-hidden />
                <span className="sl-site-name">{data.status?.name || '未知'}</span>
                {data.private_mode && <span className="sl-site-tag">仅自己可见</span>}
                {ageText && <span className="sl-site-age">{ageText}</span>}
              </div>

              {focus ? (
                <>
                  <h2 className={`sl-activity${activity === '未在使用' ? ' is-idle' : ''}${activitySize}`}>
                    {activity || '空闲'}
                  </h2>
                  <p className="sl-activity-sub">
                    {focusApp && focusApp !== activity && <span>{focusApp}</span>}
                    {focusApp && focusApp !== activity && <span className="sl-sep">·</span>}
                    <span>{focus.show_name || focus.id}</span>
                    {focus.online === false && <span className="sl-offline">离线</span>}
                  </p>
                </>
              ) : (
                <h2 className="sl-activity is-idle">还没有设备</h2>
              )}

              {data.status?.desc && <p className="sl-desc">{data.status.desc}</p>}
            </section>

            {/* ══════ 统计 ══════ */}
            <section className="sl-stats" aria-label="访问统计">
              <div className="sl-stat">
                <span className="sl-stat-value">{num(visits?.daily)}</span>
                <span className="sl-stat-label">今天</span>
              </div>
              <div className="sl-stat">
                <span className="sl-stat-value">{num(visits?.weekly)}</span>
                <span className="sl-stat-label">本周</span>
              </div>
              <div className="sl-stat">
                <span className="sl-stat-value">{num(visits?.total)}</span>
                <span className="sl-stat-label">累计</span>
              </div>
              <div className="sl-stat">
                <span className="sl-stat-value">{num(data.metrics?.api_calls_today)}</span>
                <span className="sl-stat-label">今日接口</span>
              </div>
            </section>

            {/* ══════ 在场 ══════ */}
            <section className="sl-section">
              <div className="sl-section-head">
                <h3 className="sl-section-title">在场</h3>
                <span className="sl-section-meta">
                  {onlineCount > 0 ? `${onlineCount} 台在线` : '都不在线'}
                  {deviceCount > onlineCount ? ` / 共 ${deviceCount} 台` : ''}
                </span>
              </div>

              {(data.devices ?? []).length === 0 ? (
                <p className="sl-empty-line">还没有设备往这里报过到。</p>
              ) : (
                <ul className="sl-devices">
                  {(data.devices ?? []).map(device => {
                    const live = device.online !== false;
                    const isSelf = device.id === data.self?.id;
                    return (
                      <li key={device.id} className={`sl-device${live ? '' : ' is-offline'}`}>
                        <span className={`sl-device-dot${live ? ' is-live' : ''}`} aria-hidden />
                        <span className="sl-device-name">
                          {device.show_name || device.id}
                          {isSelf && <span className="sl-device-self">本机</span>}
                        </span>
                        <span className="sl-device-what">{deviceActivity(device)}</span>
                        <span className="sl-device-age">{formatAge(device.age_seconds)}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* ══════ 底部 ══════ */}
            <footer className="sl-foot">
              <span>更新于 {data.time_local || data.last_updated_local || '未知'}</span>
              {data.server?.version_str && <span>v{data.server.version_str}</span>}
            </footer>

            {error && <div className="sl-stale">这次刷新没成功，上面是上次的数据。</div>}
          </>
        )}
      </div>
    </div>
  );
}
