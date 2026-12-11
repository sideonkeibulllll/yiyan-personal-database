/**
 * 本地 AI 端点 · 访问密钥管理（v7.1.0）
 *
 * 端点从「一个 apiKey 字符串」升级成「一组带备注的密钥」。本文件是这类数据的
 * 唯一口径，三处消费者共用：
 *
 *  - `settingsStore.sanitizeLocalApi`：读盘 / 云恢复 / 手改 localStorage 时的清洗与迁移
 *  - `LocalApiPanel`：列表增删改查 + 掩码显示
 *  - `backupService`：备份前脱敏（密钥不进备份文件）
 *
 * ⚠️ 本文件必须保持纯函数 + 零依赖（只碰 types），否则 settingsStore 引它会成环。
 */
import {
  generateLocalApiKey,
  LOCAL_API_DEFAULT_PORT,
  type LocalApiConfig,
  type LocalApiKeyEntry,
} from '@/types';

/** 最多允许几条密钥（够 20 个客户端用；再多列表也没人看得过来了） */
export const LOCAL_API_KEY_MAX = 20;

/** 备注名上限（面板一行放得下） */
const NAME_MAX = 32;

/** 生成内部 id：只做列表标识，不参与鉴权 */
function newKeyId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj !== undefined && typeof cryptoObj.randomUUID === 'function') {
    return `kl_${cryptoObj.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  return `kl_${Math.random().toString(16).slice(2, 14)}`;
}

/** 建一条新密钥（默认启用） */
export function newLocalApiKeyEntry(name?: string): LocalApiKeyEntry {
  return {
    id: newKeyId(),
    name: normalizeKeyName(name),
    key: generateLocalApiKey(),
    enabled: true,
    createdAt: Date.now(),
  };
}

function normalizeKeyName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, NAME_MAX);
}

/**
 * 掩码显示：`sk_yiyan_…a1b2`。
 *
 * 保留前缀 + 尾 4 位，中间全隐 —— 和各家 API 平台一致：够核对自己填的是哪一把，
 * 又不会让人从截图里把密钥捞走。
 */
export function maskLocalApiKey(key: string): string {
  const text = key.trim();
  if (text.length === 0) return '';
  const tail = text.slice(-4);
  const head = text.startsWith('sk_yiyan_')
    ? 'sk_yiyan_'
    : text.startsWith('sk-')
      ? 'sk-'
      : '';
  return `${head}…${tail}`;
}

/**
 * 清洗一条密钥记录。返回 null 表示这条无效（key 为空 / 结构不对），应当丢弃。
 *
 * ⚠️ key 为空必须丢：备份恢复回来的是脱敏版本（key 被抹成空串），
 * 一旦保留就会变成一条「永远鉴权失败」的幽灵条目。
 */
function sanitizeEntry(raw: unknown, seen: Set<string>): LocalApiKeyEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const key = typeof r.key === 'string' ? r.key.trim() : '';
  if (key.length === 0 || key.length > 200) return null;
  // 同一把密钥出现两次只会让人更困惑（而且哪条删了都不对）
  if (seen.has(key)) return null;
  seen.add(key);

  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) && r.createdAt > 0
    ? Math.round(r.createdAt)
    : Date.now();
  const lastUsedAt = typeof r.lastUsedAt === 'number' && Number.isFinite(r.lastUsedAt) && r.lastUsedAt > 0
    ? Math.round(r.lastUsedAt)
    : undefined;

  const id = typeof r.id === 'string' && r.id.length > 0 ? r.id.slice(0, 40) : newKeyId();
  const entry: LocalApiKeyEntry = {
    id,
    name: normalizeKeyName(r.name),
    key,
    enabled: r.enabled !== false,
    createdAt,
  };
  if (lastUsedAt !== undefined) entry.lastUsedAt = lastUsedAt;
  return entry;
}

/**
 * 清洗密钥数组。
 *
 * 去重按「key 本体」而不是 id：id 是内部发的，但手改数据 / 云恢复可能带重复 id，
 * 而重复 key 是实打实的安全隐患（删一把还有一把能进）。
 */
export function sanitizeLocalApiKeys(raw: unknown): LocalApiKeyEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const seenIds = new Set<string>();
  const result: LocalApiKeyEntry[] = [];
  for (const item of raw) {
    const entry = sanitizeEntry(item, seen);
    if (entry === null) continue;
    // id 撞了就地换一个，别让 React key 打架
    if (seenIds.has(entry.id)) entry.id = newKeyId();
    seenIds.add(entry.id);
    result.push(entry);
    if (result.length >= LOCAL_API_KEY_MAX) break;
  }
  return result;
}

/**
 * 清洗整个 localApi 配置，并做 **v7.0.4 → v7.1.0 的单 key 迁移**。
 *
 * 迁移规则：没有 `keys`（或为空）但老 `apiKey` 有值 → 变成一条启用中的密钥，
 * 备注「默认密钥」。迁移完不再回写 `apiKey`，新代码只认 keys。
 */
export function sanitizeLocalApiConfig(raw: unknown): LocalApiConfig | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;

  const portRaw = typeof r.port === 'number' && Number.isFinite(r.port) ? Math.round(r.port) : 0;
  let keys = sanitizeLocalApiKeys(r.keys);

  if (keys.length === 0) {
    const legacy = typeof r.apiKey === 'string' ? r.apiKey.trim() : '';
    if (legacy.length > 0) {
      keys = [
        {
          id: newKeyId(),
          name: '默认密钥',
          key: legacy,
          enabled: true,
          createdAt: Date.now(),
        },
      ];
    }
  }

  const config: LocalApiConfig = {
    enabled: r.enabled === true,
    port: portRaw >= 1024 && portRaw <= 65535 ? portRaw : LOCAL_API_DEFAULT_PORT,
  };
  // 空数组不落字段：面板靠「有没有启用中的密钥」判断要不要补一条，
  // 留个空数组和没有字段在语义上没区别，少存一点
  if (keys.length > 0) config.keys = keys;
  return config;
}

/** 取所有**启用中**的密钥明文（端点鉴权用；停用的不参与比对） */
export function activeLocalApiKeys(config: LocalApiConfig | undefined): string[] {
  if (config === undefined) return [];
  return (config.keys ?? []).filter(entry => entry.enabled).map(entry => entry.key);
}

/**
 * 保证至少**存在**一条密钥，否则补一条。
 *
 * 没密钥的端点等于「谁都能用主人的 TRAE 额度」，所以开机拉起和进面板时都要兜这一手。
 *
 * ⚠️ 判断依据是「一条都没有」而不是「一条启用的都没有」：把密钥全停用是主人
 * **主动自锁**（端点谁也连不上，比开着更安全），自动补一把反而把锁撬了。
 * 纯函数：没改动就原样返回同一个对象。
 */
export function ensureLocalApiKey(config: LocalApiConfig): {
  config: LocalApiConfig;
  added: LocalApiKeyEntry | null;
} {
  if ((config.keys ?? []).length > 0) return { config, added: null };
  const entry = newLocalApiKeyEntry('默认密钥');
  return { config: { ...config, keys: [entry] }, added: entry };
}

/**
 * 备份脱敏：把密钥明文抹掉，只留「这一台机器上有哪几把、叫什么、开没开」。
 *
 * 备份文件躺在 Documents 里，很容易被网盘同步出去 —— 密钥不该跟着走。
 * 恢复时 {@link restoreLocalApiKeys} 会把本机的真密钥塞回去，所以脱敏不影响本机自恢复。
 */
export function redactLocalApiKeysForBackup<T extends { ai?: { localApi?: LocalApiConfig } }>(settings: T): T {
  const localApi = settings.ai?.localApi;
  if (localApi === undefined) return settings;
  const keys = localApi.keys;
  if (keys === undefined || keys.length === 0) return settings;
  return {
    ...settings,
    ai: {
      ...settings.ai,
      localApi: {
        ...localApi,
        keys: keys.map(entry => ({ ...entry, key: '' })),
      },
    },
  };
}

/**
 * 恢复时把**本机**的密钥塞回备份带回来的配置。
 *
 * 语义：备份负责「有哪些客户端、开没开、叫什么」，本机负责「密钥值是什么」。
 * 这样换机恢复不会把旧机器的密钥复活，同机恢复也不会把自己的 key 洗掉。
 */
export function restoreLocalApiKeys(
  incoming: { ai?: { localApi?: LocalApiConfig } },
  currentKeys: LocalApiKeyEntry[] | undefined,
): void {
  const localApi = incoming.ai?.localApi;
  if (localApi === undefined) return;
  if (currentKeys === undefined || currentKeys.length === 0) {
    // 本机没有密钥 → 让脱敏条目被 sanitize 丢掉，之后由 ensureLocalApiKey 补新的
    delete localApi.keys;
    return;
  }
  localApi.keys = currentKeys;
}
