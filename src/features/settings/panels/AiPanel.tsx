/**
 * 设置面板 - AI 配置
 *
 * settings 数据在 zustand store 中，面板直接订阅，行为与原先一致。
 */
import { useEffect, useMemo, useState } from 'react';
import { useSettingsStore } from '@/stores/settingsStore';
import { MemoryManagerPanel } from './MemoryManagerPanel';
import { SoulManagerPanel } from './SoulManagerPanel';
import { listMemories } from '@/services/aiMemory';
import { countActiveSoulFacts } from '@/services/soulFacts';
import type { AIProviderId, ProviderEntry } from '@/types';
import { AI_PROVIDER_ORDER, PROVIDER_PRESETS, getProviderPreset, getEnabledModels, LOCAL_API_DEFAULT_PORT } from '@/types';
import { visionKey } from '@/utils/modelCapability';
import {
  credentialId,
  parseCredentials,
  fetchAllCredits,
  claimAllCheckin,
  type TraeAccountCredits,
  type TraeCheckinResult,
} from '@/services/aiProviders/trae';
import { updateTraeDrawPreference } from '@/services/traeImage';
import {
  getLocalApiStatus,
  hasNativeLocalApi,
  startLocalApiServer,
  stopLocalApiServer,
} from '@/services/localServerNative';
import { commitNumberInput, blurOnEnter } from '@/utils/numberInput';

interface AiPanelProps {
  markDirty: (field: string) => void;
}

/** 数值兜底：非法输入回落默认值，并夹紧到 [min, max] */
function clampNumber(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(v)));
}

export function AiPanel({ markDirty }: AiPanelProps) {
  const settings = useSettingsStore(state => state.settings);
  const updateAIConfig = useSettingsStore(state => state.updateAIConfig);
  const updateContextConfig = useSettingsStore(state => state.updateContextConfig);
  const updatePushConfig = useSettingsStore(state => state.updatePushConfig);
  const [newModel, setNewModel] = useState('');
  // v2.11.0: 长期记忆管理面板（v3.4.0 起定位为「素材收件箱」）
  const [showMemoryManager, setShowMemoryManager] = useState(false);
  const [memoryCount, setMemoryCount] = useState(() => listMemories().length);
  // v3.4.0: Soul 事实库管理面板
  const [showSoulManager, setShowSoulManager] = useState(false);
  const [soulFactCount, setSoulFactCount] = useState(() => countActiveSoulFacts());
  // TRAE：多账号积分与签到（查询/签到对所有账号生效，调用模型时手动选一个）
  const [credits, setCredits] = useState<TraeAccountCredits[] | null>(null);
  const [creditsBusy, setCreditsBusy] = useState(false);
  const [creditsMsg, setCreditsMsg] = useState('');
  /** 上一次「一键签到」的逐账号结果（v3.6.3：不再把失败说成「今日已签」） */
  const [checkinResults, setCheckinResults] = useState<TraeCheckinResult[] | null>(null);
  // v7.0.3：本地 OpenAI 兼容端点（给 DSH Go / ChatBox 这类客户端用）
  const [localApiStatus, setLocalApiStatus] = useState<{ running: boolean; port: number }>({ running: false, port: 0 });
  const [localApiBusy, setLocalApiBusy] = useState(false);
  const [localApiError, setLocalApiError] = useState('');

  // v2.5.1: openai 已移除，兜底为 deepseek
  const providerId: AIProviderId = settings.ai.provider || 'deepseek';
  const preset = getProviderPreset(providerId);
  const entry: ProviderEntry = settings.ai.providers?.[providerId] ?? {
    apiKey: settings.ai.apiKey,
    baseURL: settings.ai.baseURL,
    model: settings.ai.model,
    models: [...preset.models],
  };

  /** 更新当前提供商的某个字段（保持 providers 结构与扁平字段同步） */
  const patchProvider = (patch: Partial<ProviderEntry>) => {
    const next: ProviderEntry = { ...entry, ...patch };
    updateAIConfig({
      providers: { ...settings.ai.providers!, [providerId]: next },
      // 扁平字段同步，兼容未迁移的旧读取路径
      apiKey: next.apiKey,
      baseURL: next.baseURL,
      model: next.model,
      isDeepSeek: providerId === 'deepseek',
    });
  };

  /** 本地端点的当前配置（老设置里没有这个字段时按关闭处理） */
  const localApiConfig = settings.ai.localApi ?? { enabled: false, port: LOCAL_API_DEFAULT_PORT };

  // 挂载/配置变化时读一次真实的运行状态（进程级服务可能还在跑）
  useEffect(() => {
    let alive = true;
    void getLocalApiStatus().then((status) => {
      if (alive) setLocalApiStatus(status);
    });
    return () => {
      alive = false;
    };
  }, [settings.ai.localApi?.enabled, settings.ai.localApi?.port]);

  /**
   * 应用本地端点配置。
   *
   * 直到真起来了才写进 settings —— 端口被占/权限缺失时宁可保持开关原状，
   * 也不要让主人看到一个「已开启」但其实没在监听的状态。
   */
  const applyLocalApi = async (enabled: boolean, port: number) => {
    setLocalApiBusy(true);
    setLocalApiError('');
    try {
      if (enabled) {
        const result = await startLocalApiServer(port);
        setLocalApiStatus({ running: true, port: result.port });
      } else {
        await stopLocalApiServer();
        setLocalApiStatus({ running: false, port: 0 });
      }
      updateAIConfig({ localApi: { enabled, port } });
      markDirty('ai.localApi');
    } catch (error) {
      setLocalApiError(error instanceof Error ? error.message : String(error));
      setLocalApiStatus({ running: false, port: 0 });
    } finally {
      setLocalApiBusy(false);
    }
  };

  /* === v2.5.1: 模型列表增删（仅硅基流动开放编辑） === */
  const addModel = () => {
    const name = newModel.trim();
    if (!name) return;
    if (entry.models.includes(name)) { setNewModel(''); return; }
    patchProvider({ models: [...entry.models, name] });
    setNewModel('');
    markDirty('ai.providers');
  };

  const removeModel = (name: string) => {
    // 至少保留 1 个模型
    if (entry.models.length <= 1) return;
    const next = entry.models.filter(m => m !== name);
    // 若删掉的正是当前选用模型，自动切到列表首个
    const nextSelected = entry.model === name ? next[0] : entry.model;
    patchProvider({ models: next, model: nextSelected });
    markDirty('ai.providers');
  };

  /** 切换到另一个提供商：自动填入该提供商的已存配置（无则用预设默认值） */
  const switchProvider = (id: AIProviderId) => {
    if (id === providerId) return;
    const p = PROVIDER_PRESETS[id];
    const saved = settings.ai.providers?.[id];
    // v3.6.3：模型多的提供商（TRAE / OpenRouter）首次进入只勾当前模型，
    // 不再「全选」把 chat 页下拉撑爆；其余提供商维持全量。
    const collapse = id === 'trae' || id === 'openrouter';
    const base: ProviderEntry = saved ?? {
      apiKey: '',
      baseURL: p.baseURL,
      model: p.defaultModel,
      models: [...p.models],
    };
    const needDefault = collapse && !(base.enabledModels?.length);
    const collapsed = base.models.includes(base.model) ? base.model : base.models[0];
    const target: ProviderEntry = needDefault && collapsed !== undefined
      ? { ...base, enabledModels: [collapsed] }
      : base;
    updateAIConfig({
      provider: id,
      // settings 一定经过 migrateAIConfig 归一化，providers 四项齐全
      providers: { ...settings.ai.providers!, [id]: target },
      apiKey: target.apiKey,
      baseURL: target.baseURL,
      model: target.model,
      isDeepSeek: id === 'deepseek',
    });
    markDirty('ai.provider');
  };

  /** v3.6.3：当前模型是否被手动指定为「支持看图」 */
  const visionOverrideKey = visionKey(providerId, entry.model);
  const visionOverrideOn = (settings.ai.visionModels ?? []).includes(visionOverrideKey);
  const toggleVisionOverride = () => {
    const current = settings.ai.visionModels ?? [];
    const next = visionOverrideOn
      ? current.filter(k => k !== visionOverrideKey)
      : [...current, visionOverrideKey];
    updateAIConfig({ visionModels: next });
    markDirty('ai.visionModels');
  };

  /* === TRAE：凭据解析 + 积分/签到 === */

  /** 已配置的 TRAE 账号（每行一个）。 */
  const traeAccounts = useMemo(
    () => (providerId === 'trae' ? parseCredentials(entry.apiKey) : []),
    [providerId, entry.apiKey],
  );
  const traeAccountCount = traeAccounts.length;

  /**
   * 当前选中账号的身份键（不是昵称）。
   * 存档里的 uid 已经不在凭据列表里（账号被删/换了凭据）时，下拉不能显示空白，
   * 按「自动轮换」呈现 —— 实际调用也会回落轮换，界面与行为一致。
   */
  const activeAccountId = entry.activeCredentialUid ?? '';
  const activeAccountMissing =
    activeAccountId.length > 0 && !traeAccounts.some(account => credentialId(account) === activeAccountId);

  /** 当前提供商实际可选的模型（受「启用」勾选约束，未配置时等于全量）。 */
  const selectableModels = getEnabledModels(entry);

  const refreshCredits = async () => {
    if (traeAccountCount === 0) {
      setCreditsMsg('请先粘贴有效的 TRAE 凭据');
      return;
    }
    setCreditsBusy(true);
    setCreditsMsg('');
    try {
      const list = await fetchAllCredits(entry.apiKey);
      setCredits(list);
      // 画图账号倾向：余额最多的号记下来（画图时直接用，不再实时查积分防风控）
      updateTraeDrawPreference(list);
    } catch (error) {
      setCreditsMsg(error instanceof Error ? error.message : '读取积分失败');
    } finally {
      setCreditsBusy(false);
    }
  };

  const handleCheckinAll = async () => {
    if (traeAccountCount === 0) {
      setCreditsMsg('请先粘贴有效的 TRAE 凭据');
      return;
    }
    setCreditsBusy(true);
    setCreditsMsg('');
    setCheckinResults(null);
    try {
      const results = await claimAllCheckin(entry.apiKey);
      setCheckinResults(results);
      // 逐账号统计：成功 / 今日已签 / 失败，三类分开说，不再一律显示「均已签到」
      const success = results.filter(item => item.ok && !item.skipped);
      const skipped = results.filter(item => item.skipped);
      const failed = results.filter(item => !item.ok);
      const gained = success.reduce((sum, item) => sum + item.credits, 0);

      if (failed.length > 0) {
        setCreditsMsg(
          `签到结束：成功 ${success.length} 个、已签 ${skipped.length} 个、失败 ${failed.length} 个（失败原因见下方逐条）`
        );
      } else if (success.length > 0) {
        setCreditsMsg(`签到成功 ${success.length} 个账号，共获得 ${gained} 积分`);
      } else {
        setCreditsMsg(`${skipped.length} 个账号今日均已签到`);
      }
      setCredits(await fetchAllCredits(entry.apiKey).then(list => {
        updateTraeDrawPreference(list);
        return list;
      }));
    } catch (error) {
      setCreditsMsg(error instanceof Error ? error.message : '签到失败');
    } finally {
      setCreditsBusy(false);
    }
  };

  /** 切换某个模型的启用状态（取消勾选即从 chat 页下拉里移除）。 */
  const toggleModel = (name: string) => {
    const current = getEnabledModels(entry);
    const next = current.includes(name)
      ? current.filter(m => m !== name)
      : [...current, name];
    if (next.length === 0) return;
    // 当前选用的模型被取消时，自动切到剩下的第一个
    const nextSelected = next.includes(entry.model) ? entry.model : next[0];
    patchProvider({ enabledModels: next, model: nextSelected });
    markDirty('ai.providers');
  };

  return (
    <div className="settings-panel-content">
      <h2 className="panel-title">AI 配置</h2>

      <div className="form-group">
        <label className="form-label">AI 提供商</label>
        <select
          className="form-input glass"
          value={providerId}
          onChange={e => switchProvider(e.target.value as AIProviderId)}
        >
          {AI_PROVIDER_ORDER.map(id => (
            <option key={id} value={id}>{PROVIDER_PRESETS[id].label}</option>
          ))}
        </select>
        <span className="form-hint">每个提供商的配置独立保存，切换不会互相影响</span>
      </div>

      <div className="form-group">
        <label className="form-label">{providerId === 'trae' ? 'TRAE 凭据' : 'API Key'}</label>
        {providerId === 'trae' ? (
          <textarea
            className="form-input glass"
            rows={4}
            value={entry.apiKey}
            onChange={e => { patchProvider({ apiKey: e.target.value }); markDirty('ai.providers'); setCredits(null); setCreditsMsg(''); setCheckinResults(null); }}
            placeholder={preset.keyPlaceholder}
            spellCheck={false}
          />
        ) : (
          <input
            type="password"
            className="form-input glass"
            value={entry.apiKey}
            onChange={e => { patchProvider({ apiKey: e.target.value }); markDirty('ai.providers'); }}
            placeholder={preset.keyPlaceholder}
          />
        )}
        {providerId === 'trae' && (
          <span className="form-hint">
            每行一个账号的 JSON（含 access_token / refresh_token / machine_id / device_id），
            多账号自动轮换
            {traeAccountCount > 1 ? `；当前已配置 ${traeAccountCount} 个` : ''}
          </span>
        )}
      </div>

      {/* TRAE：多账号积分与签到 */}
      {providerId === 'trae' && (
        <>
          <div className="settings-subsection-title">TRAE 账户</div>

          <div className="form-group">
            <label className="form-label">当前使用账号</label>
            <select
              className="form-input glass"
              value={activeAccountMissing ? '' : activeAccountId}
              onChange={e => { patchProvider({ activeCredentialUid: e.target.value }); markDirty('ai.providers'); }}
              disabled={traeAccountCount === 0}
            >
              {traeAccountCount === 0 && <option value="">（未配置账号）</option>}
              {traeAccountCount > 0 && activeAccountMissing && <option value="">自动轮换（原账号已不在列表中）</option>}
              {traeAccountCount > 1 && !activeAccountMissing && <option value="">自动轮换</option>}
              {traeAccounts.map(account => {
                // 展示名直接取凭据里的昵称，不再等「刷新积分」回来才变 —— 否则同一行
                // 会先显示 uid 尾号、点完刷新才变成昵称，看着像换了账号。
                const id = credentialId(account);
                const label = account.nickname ?? `账号 ${id.slice(-6)}`;
                return <option key={id} value={id}>{label}</option>;
              })}
            </select>
            <span className="form-hint">
              选中项绑定凭据本身（uid），昵称只是显示名，改了也不影响；选「自动轮换」则每次轮流使用
            </span>
          </div>

          <div className="form-group">
            <div className="model-manage-row">
              <span className="model-manage-name">
                {credits === null ? '积分：未读取' : `共 ${credits.length} 个账号`}
              </span>
              <button
                type="button"
                className="model-manage-add-btn"
                onClick={refreshCredits}
                disabled={creditsBusy || traeAccountCount === 0}
              >
                {creditsBusy ? '处理中…' : '刷新全部'}
              </button>
            </div>

            {credits?.map(item => (
              <div key={item.uid} className="model-manage-row">
                <span className="model-manage-name">
                  {item.error !== undefined
                    ? `${item.label}｜${item.error}`
                    : `${item.label}｜${item.totalBalance.toFixed(2)} 积分｜${item.checkedIn ? '已签到' : '未签到'}`}
                </span>
              </div>
            ))}

            {/* 上一次签到的逐账号结果（失败原因直接摊开，方便判断是限流还是凭据问题） */}
            {checkinResults?.map(item => (
              <div key={`checkin-${item.uid}`} className="model-manage-row">
                <span className="model-manage-name">
                  {item.ok
                    ? (item.skipped
                      ? `${item.label}｜今日已签到`
                      : `${item.label}｜签到成功 +${item.credits} 积分`)
                    : `${item.label}｜签到失败：${item.message}`}
                </span>
              </div>
            ))}

            <div className="model-manage-row">
              <span className="model-manage-name">
                {credits === null ? '每日签到可得积分' : '对所有账号执行签到'}
              </span>
              <button
                type="button"
                className="model-manage-add-btn"
                onClick={handleCheckinAll}
                disabled={creditsBusy || traeAccountCount === 0}
              >
                一键签到
              </button>
            </div>

            {creditsMsg.length > 0 && <span className="form-hint">{creditsMsg}</span>}
            <span className="form-hint">签到与积分查询对全部账号生效，每天一次</span>
          </div>
        </>
      )}

      {/* TRAE 的接口地址固定，不给用户改的机会，免得填错 */}
      {providerId !== 'trae' && (
        <div className="form-group">
          <label className="form-label">API 地址</label>
          <input
            type="text"
            className="form-input glass"
            value={entry.baseURL}
            onChange={e => { patchProvider({ baseURL: e.target.value }); markDirty('ai.providers'); }}
            placeholder={preset.baseURL}
          />
        </div>
      )}

      <div className="form-group">
        <label className="form-label">模型</label>
        <select
          className="form-input glass"
          value={entry.model}
          onChange={e => { patchProvider({ model: e.target.value }); markDirty('ai.providers'); }}
        >
          {/* 若当前模型不在候选里（历史手填值），补一个选项避免它被吞掉 */}
          {!selectableModels.includes(entry.model) && entry.model && (
            <option value={entry.model}>{entry.model}</option>
          )}
          {selectableModels.map(m => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
        <span className="form-hint">
          {providerId === 'trae'
            ? '只有下方勾选的模型会出现在这里，以及 chat 页的模型下拉中'
            : '选择该提供商下要使用的模型'}
        </span>
      </div>

      {/* v3.6.3：图片能力手动覆盖（模型名看不出来但确实能吃图时用） */}
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={visionOverrideOn}
            onChange={toggleVisionOverride}
          />
          <span>该模型支持看图</span>
        </label>
        <span className="form-hint">
          只对「{entry.model}」生效。自动判断漏掉的第三方模型（比如中转站的 v4.1-flash）勾上后 chat 里图片入口就会亮起。
        </span>
      </div>

      {/* 勾选要启用的模型（模型多的提供商才需要，避免 chat 页下拉过长） */}
      {(providerId === 'trae' || providerId === 'openrouter') && (
        <>
          <div className="settings-subsection-title">启用模型</div>
          <div className="form-group">
            <div className="model-manage-row">
              <span className="model-manage-name">
                已勾选 {selectableModels.length} / {entry.models.length}
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="model-manage-add-btn"
                  onClick={() => { patchProvider({ enabledModels: [...entry.models] }); markDirty('ai.providers'); }}
                  title="全部勾选（chat 页下拉会变长）"
                >
                  全选
                </button>
                <button
                  type="button"
                  className="model-manage-add-btn"
                  onClick={() => { patchProvider({ enabledModels: [entry.model] }); markDirty('ai.providers'); }}
                  title="只保留当前使用的模型"
                >
                  仅当前
                </button>
              </div>
            </div>
            {entry.models.map(name => {
              const checked = selectableModels.includes(name);
              return (
                <label key={name} className="model-manage-row" style={{ cursor: 'pointer' }}>
                  <span className="model-manage-name">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleModel(name)}
                      style={{ marginRight: 8 }}
                    />
                    {name}
                  </span>
                </label>
              );
            })}
            <span className="form-hint">至少保留一个；取消勾选当前使用中的模型会自动切到剩下的第一个</span>
          </div>
        </>
      )}

      {/* v2.5.1: 模型列表编辑（仅硅基流动开放，其余提供商模型固定） */}
      {providerId === 'siliconflow' && (
        <>
          <div className="settings-subsection-title">管理模型列表</div>
          <div className="form-group">
            {entry.models.length === 0 && (
              <span className="form-hint">（暂无模型，请添加）</span>
            )}
            {entry.models.map(m => (
              <div key={m} className="model-manage-row">
                <span className="model-manage-name">{m}</span>
                <button
                  type="button"
                  className="model-manage-del"
                  onClick={() => removeModel(m)}
                  disabled={entry.models.length <= 1}
                  title={entry.models.length <= 1 ? '至少保留一个模型' : '删除'}
                >
                  删除
                </button>
              </div>
            ))}
            <span className="form-hint">至少保留一个模型；删除当前选用的模型会自动切到列表首个</span>
          </div>
          <div className="form-group">
            <label className="form-label">添加模型</label>
            <div className="model-manage-add">
              <input
                type="text"
                className="form-input glass"
                value={newModel}
                onChange={e => setNewModel(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addModel(); } }}
                placeholder="如 deepseek-ai/DeepSeek-V4-Flash"
              />
              <button type="button" className="model-manage-add-btn" onClick={addModel}>
                添加
              </button>
            </div>
            <span className="form-hint">填入硅基流动支持的模型名，回车或点「添加」即可</span>
          </div>
        </>
      )}

      {providerId === 'deepseek' && (
        <>
          <div className="form-group">
            <label className="form-label">Temperature</label>
            <input
              type="number"
              className="form-input glass"
              defaultValue={settings.ai.deepSeekOptions.temperature}
              onBlur={e => {
                const prev = settings.ai.deepSeekOptions.temperature;
                const v = commitNumberInput(e.currentTarget, prev, 0, 2, true);
                if (v !== prev) {
                  updateAIConfig({ deepSeekOptions: { ...settings.ai.deepSeekOptions, temperature: v } });
                  markDirty('ai.deepSeekOptions.temperature');
                }
              }}
              onKeyDown={blurOnEnter}
              min="0" max="2" step="0.1"
            />
          </div>
          <div className="form-group">
            <label className="form-label">Max Tokens</label>
            <input
              type="number"
              className="form-input glass"
              defaultValue={settings.ai.deepSeekOptions.maxTokens}
              onBlur={e => {
                const prev = settings.ai.deepSeekOptions.maxTokens;
                const v = commitNumberInput(e.currentTarget, prev, 100, 32000);
                if (v !== prev) {
                  updateAIConfig({ deepSeekOptions: { ...settings.ai.deepSeekOptions, maxTokens: v } });
                  markDirty('ai.deepSeekOptions.maxTokens');
                }
              }}
              onKeyDown={blurOnEnter}
              min="100" max="32000" step="100"
            />
          </div>
        </>
      )}

      {/* 智能标签配置 */}
      <div className="settings-subsection-title">智能标签</div>
      <div className="form-group">
        <label className="form-label">最近使用标签数量</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.smartTag?.recentTagCount ?? 50}
          onBlur={e => {
            const prev = settings.ai.smartTag?.recentTagCount ?? 50;
            const v = commitNumberInput(e.currentTarget, prev, 5, 200);
            if (v !== prev) {
              updateAIConfig({
                smartTag: {
                  ...settings.ai.smartTag!,
                  recentTagCount: v,
                  maxTags: settings.ai.smartTag?.maxTags ?? 6,
                  minTags: settings.ai.smartTag?.minTags ?? 1,
                  tagSuggestPrompt: settings.ai.smartTag?.tagSuggestPrompt || '',
                },
              });
              markDirty('ai.smartTag.recentTagCount');
            }
          }}
          onKeyDown={blurOnEnter}
          min="5" max="200" step="5"
        />
        <span className="form-hint">标签建议时发送给 AI 的最近标签数（越多越准，但耗 token）</span>
      </div>
      <div className="form-group">
        <label className="form-label">最大返回标签数</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.smartTag?.maxTags ?? 6}
          onBlur={e => {
            const prev = settings.ai.smartTag?.maxTags ?? 6;
            const v = commitNumberInput(e.currentTarget, prev, 1, 20);
            if (v !== prev) {
              updateAIConfig({
                smartTag: {
                  ...settings.ai.smartTag!,
                  maxTags: v,
                  minTags: settings.ai.smartTag?.minTags ?? 1,
                  recentTagCount: settings.ai.smartTag?.recentTagCount ?? 50,
                  tagSuggestPrompt: settings.ai.smartTag?.tagSuggestPrompt || '',
                },
              });
              markDirty('ai.smartTag.maxTags');
            }
          }}
          onKeyDown={blurOnEnter}
          min="1" max="20" step="1"
        />
        <span className="form-hint">AI 返回标签数量上限（默认 6）</span>
      </div>
      <div className="form-group">
        <label className="form-label">最小返回标签数</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.smartTag?.minTags ?? 1}
          onBlur={e => {
            const prev = settings.ai.smartTag?.minTags ?? 1;
            const v = commitNumberInput(e.currentTarget, prev, 0, 20);
            if (v !== prev) {
              updateAIConfig({
                smartTag: {
                  ...settings.ai.smartTag!,
                  minTags: v,
                  maxTags: settings.ai.smartTag?.maxTags ?? 6,
                  recentTagCount: settings.ai.smartTag?.recentTagCount ?? 50,
                  tagSuggestPrompt: settings.ai.smartTag?.tagSuggestPrompt || '',
                },
              });
              markDirty('ai.smartTag.minTags');
            }
          }}
          onKeyDown={blurOnEnter}
          min="0" max="20" step="1"
        />
        <span className="form-hint">AI 返回标签数量下限（默认 1）</span>
      </div>
      {/* 标签建议提示词已移至「提示词」面板，避免重复 */}

      {/* e.1: 组建议配置（提示词已移至「提示词」面板） */}
      <div className="settings-subsection-title">智能组建议</div>
      <div className="form-group">
        <label className="form-label">最近条目数量</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.smartGroup?.recentEntryCount ?? 50}
          onBlur={e => {
            const prev = settings.ai.smartGroup?.recentEntryCount ?? 50;
            const v = commitNumberInput(e.currentTarget, prev, 5, 500);
            if (v !== prev) {
              updateAIConfig({
                smartGroup: {
                  ...settings.ai.smartGroup!,
                  recentEntryCount: v,
                  groupSuggestPrompt: settings.ai.smartGroup?.groupSuggestPrompt || '',
                },
              });
              markDirty('ai.smartGroup.recentEntryCount');
            }
          }}
          onKeyDown={blurOnEnter}
          min="5" max="500" step="5"
        />
        <span className="form-hint">用于组建议的最近条目数量（默认 50）</span>
      </div>
      {/* 组建议提示词已移至「提示词」面板，避免重复 */}

      {/* 连线建议配置 */}
      <div className="settings-subsection-title">连线建议</div>
      <div className="form-group">
        <label className="form-label">最近条目数量</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.connectionSuggestion?.recentEntryCount ?? 100}
          onBlur={e => {
            const prev = settings.ai.connectionSuggestion?.recentEntryCount ?? 100;
            const v = commitNumberInput(e.currentTarget, prev, 10, 1000);
            if (v !== prev) {
              updateAIConfig({
                connectionSuggestion: {
                  ...settings.ai.connectionSuggestion!,
                  recentEntryCount: v,
                  connectionSuggestPrompt: settings.ai.connectionSuggestion?.connectionSuggestPrompt || '',
                },
              });
              markDirty('ai.connectionSuggestion.recentEntryCount');
            }
          }}
          onKeyDown={blurOnEnter}
          min="10" max="1000" step="10"
        />
        <span className="form-hint">用于连线建议的最近条目数量（默认 100）</span>
      </div>

      {/* e.2: Chat Soul 提示词 */}
      <div className="settings-subsection-title">Chat Soul</div>
      <div className="form-group">
        <label className="form-label">Chat Soul 提示词</label>
        <textarea
          className="form-input glass"
          style={{ minHeight: '100px', fontFamily: 'monospace', fontSize: 'var(--text-sm)', resize: 'vertical' }}
          value={settings.ai.chatSoul ?? ''}
          onChange={e => { updateAIConfig({ chatSoul: e.target.value }); markDirty('ai.chatSoul'); }}
          placeholder="对话系统提示词，定义 AI 的角色和风格"
          rows={5}
        />
        <span className="form-hint">用于定制 AI 对话时的角色性格和回复风格</span>
      </div>

      {/* v3.4.0: Soul 事实库（档案进化） */}
      <div className="settings-subsection-title">Soul 事实档案</div>
      <div className="form-group">
        <span className="form-hint">
          供 AI 了解你本人（与上面的 Chat Soul 不同——那份定义 AI 的角色风格）。
          只存事实与状态，不存指令与偏好；AI 只能提议变更，必须经你确认后才会写入。
        </span>
        <button
          className="settings-link-btn"
          type="button"
          onClick={() => setShowSoulManager(true)}
        >
          管理事实库（{soulFactCount} 条）
        </button>
        {(settings.ai.soul ?? '').trim() && (
          <span className="form-hint">
            检测到旧版档案文本（{(settings.ai.soul ?? '').length} 字，尚未整理）——可在「管理事实库」里用 AI 拆解为事实条目。
          </span>
        )}
      </div>

      {/* 工具调用上限（chat agent loop 预算） */}
      <div className="settings-subsection-title">工具调用</div>
      <div className="form-group">
        <label className="form-label">最大循环轮数</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.toolOptions?.maxIterations ?? 12}
          onBlur={e => {
            const prev = settings.ai.toolOptions?.maxIterations ?? 12;
            // v7.0.3：下限放到 0 = 不限制轮数（只受用户手动停止约束）
            const v = commitNumberInput(e.currentTarget, prev, 0, 60);
            if (v !== prev) {
              updateAIConfig({ toolOptions: { ...settings.ai.toolOptions, maxIterations: v } });
              markDirty('ai.toolOptions.maxIterations');
            }
          }}
          onKeyDown={blurOnEnter}
          min="0" max="60" step="1"
        />
        <span className="form-hint">单次对话最多几轮「模型请求 + 工具执行」（默认 12，范围 0~60）。thinking 模型往往一轮只发 1~2 个工具，觉得不够用就调大这个；<strong>填 0 = 不限轮数</strong>，跑到模型自己不再调工具或你手动停止为止。</span>
      </div>
      <div className="form-group">
        <label className="form-label">最大工具调用次数</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.toolOptions?.maxToolCalls ?? 20}
          onBlur={e => {
            const prev = settings.ai.toolOptions?.maxToolCalls ?? 20;
            const v = commitNumberInput(e.currentTarget, prev, 0, 200);
            if (v !== prev) {
              updateAIConfig({ toolOptions: { ...settings.ai.toolOptions, maxToolCalls: v } });
              markDirty('ai.toolOptions.maxToolCalls');
            }
          }}
          onKeyDown={blurOnEnter}
          min="0" max="200" step="1"
        />
        <span className="form-hint">单次对话累计的工具调用总预算（默认 20，范围 0~200）；<strong>填 0 = 不设预算</strong>。不限制时一段长任务可能会持续很久并消耗较多额度，请留意。</span>
      </div>

      {/* 本地 OpenAI 兼容端点（v7.0.3）：给 DSH Go 这类标准客户端用 */}
      <div className="settings-subsection-title">本地 AI 端点</div>
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={localApiConfig.enabled}
            disabled={localApiBusy}
            onChange={e => void applyLocalApi(e.currentTarget.checked, localApiConfig.port)}
          />
          <span>允许其他应用通过本机端口使用 TRAE 额度</span>
        </label>
        <span className="form-hint">
          打开后 127.0.0.1:{localApiConfig.port}/v1 就是一个标准 OpenAI 端点，DSH Go、ChatBox
          这类客户端填这个地址加任意 API Key 就能用。请求会被翻译成 SOLO 协议转给 TRAE。
          只监听本机回环，同一 WiFi 下的其他设备访问不到。
        </span>
        {localApiStatus.running && (
          <span className="form-hint">
            运行中：http://127.0.0.1:{localApiStatus.port}/v1
          </span>
        )}
        {localApiError.length > 0 && <span className="form-hint">启动失败：{localApiError}</span>}
        {!hasNativeLocalApi() && (
          <span className="form-hint">浏览器预览里没有原生服务，此功能只在手机端生效。</span>
        )}
      </div>
      <div className="form-group">
        <label className="form-label">监听端口</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={localApiConfig.port}
          onBlur={e => {
            const prev = localApiConfig.port;
            const v = commitNumberInput(e.currentTarget, prev, 1024, 65535);
            // 端口是运行态的一部分：开启时就地重启，关闭时只记下新值
            if (v !== prev) void applyLocalApi(localApiConfig.enabled, v);
          }}
          onKeyDown={blurOnEnter}
          min="1024" max="65535" step="1"
        />
        <span className="form-hint">
          默认 {LOCAL_API_DEFAULT_PORT}。被占用时系统会另分配，实际端口以上面的状态为准（改端口会重启端点）。
        </span>
      </div>

      {/* f: 数据选择器配置 */}
      <div className="settings-subsection-title">数据选择器</div>
      <div className="form-group">
        <label className="form-label">「最近」勾选项数量</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.ai.recentPickerCount ?? 30}
          onBlur={e => {
            const prev = settings.ai.recentPickerCount ?? 30;
            const v = commitNumberInput(e.currentTarget, prev, 5, 200);
            if (v !== prev) {
              updateAIConfig({ recentPickerCount: v });
              markDirty('ai.recentPickerCount');
            }
          }}
          onKeyDown={blurOnEnter}
          min="5" max="200" step="5"
        />
        <span className="form-hint">数据选择器中「最近」区域显示的条目数（默认 30）</span>
      </div>

      {/* 上下文范围配置 */}
      <div className="settings-subsection-title">上下文范围</div>
      <div className="form-group">
        <label className="form-label">近期条目数量</label>
        <input
          type="number"
          className="form-input glass"
          defaultValue={settings.context.recentWindow}
          onBlur={e => {
            const prev = settings.context.recentWindow;
            const v = commitNumberInput(e.currentTarget, prev, 1, 200);
            if (v !== prev) {
              updateContextConfig({ recentWindow: v });
              markDirty('context.recentWindow');
            }
          }}
          onKeyDown={blurOnEnter}
          min="1" max="200" step="1"
        />
        <span className="form-hint">AI 对话时参考的最近条目数（越大上下文越丰富，但耗 token）</span>
      </div>
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={settings.context.enableLongTermMemory ?? false}
            onChange={e => { updateContextConfig({ enableLongTermMemory: e.target.checked }); markDirty('context.enableLongTermMemory'); }}
          />
          <span>启用素材收件箱</span>
        </label>
        <span className="form-hint">
          AI 会把对话中值得留存的素材暂存到收件箱（全本地存储、不上传）。开启后对话中也会参考收件箱内容；
          素材可在「Soul 事实档案 → 管理事实库 → 从收件箱提炼」里升级为正式事实。
        </span>
        <button
          className="settings-link-btn"
          type="button"
          onClick={() => setShowMemoryManager(true)}
        >
          管理收件箱（{memoryCount} 条）
        </button>
      </div>

      {/* 主动推送配置 */}
      <div className="settings-subsection-title">主动推送</div>
      <div className="form-group">
        <label className="form-checkbox">
          <input
            type="checkbox"
            checked={settings.push?.enabled ?? false}
            onChange={e => { updatePushConfig({ enabled: e.target.checked }); markDirty('push.enabled'); }}
          />
          <span>启用主动推送</span>
        </label>
        <span className="form-hint">录入新条目时，AI 自动推送相关历史条目</span>
      </div>
      <div className="form-group">
        <label className="form-label">相似度阈值</label>
        <input
          type="range"
          className="form-input"
          style={{ padding: 0 }}
          value={settings.push?.similarityThreshold ?? 0.7}
          onChange={e => { updatePushConfig({ similarityThreshold: parseFloat(e.target.value) }); markDirty('push.similarityThreshold'); }}
          min="0.3" max="1" step="0.05"
        />
        <span className="form-hint">值越高要求越严格（当前: {(settings.push?.similarityThreshold ?? 0.7).toFixed(2)}）</span>
      </div>

      {/* v2.11.0: 长期记忆管理面板（素材收件箱） */}
      {showMemoryManager && (
        <MemoryManagerPanel
          onClose={() => { setShowMemoryManager(false); setMemoryCount(listMemories().length); }}
          onChanged={() => setMemoryCount(listMemories().length)}
        />
      )}

      {/* v3.4.0: Soul 事实库管理面板 */}
      {showSoulManager && (
        <SoulManagerPanel
          onClose={() => { setShowSoulManager(false); setSoulFactCount(countActiveSoulFacts()); }}
          onFactsChanged={() => setSoulFactCount(countActiveSoulFacts())}
        />
      )}
    </div>
  );
}