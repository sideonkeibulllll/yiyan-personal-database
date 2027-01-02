/**
 * 类型定义
 */

export interface Entry {
  id: string;
  content: string;
  source?: string;
  groupId?: string;
  supplement?: string;
  isStarred: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  copyCount: number;
  tags?: Tag[];
  /** 图片附件列表（查询时联表填充，不影响文本属性） */
  attachments?: Attachment[];
}

/**
 * 条目瘦索引（大后期启动优化）
 *
 * 只带列表/筛选/随机需要的字段 + 一小段正文预览，不把整份正文和附件路径常驻内存。
 * 真正要展示正文时再按 id 取完整 Entry。
 */
export interface EntryIndex {
  id: string;
  /** 正文前 160 字，用于列表/通知/小组件预览 */
  preview: string;
  source?: string;
  groupId?: string;
  isStarred: boolean;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  copyCount: number;
  tags?: Tag[];
  attachmentCount: number;
}

/** 图片附件展示模式 */
export type AttachmentDisplayMode = 'inline' | 'badge';

/** 图片附件 */
export interface Attachment {
  id: string;
  entryId: string;
  /** 原图相对路径（相对于 Filesystem 根目录） */
  filePath: string;
  /** 缩略图相对路径 */
  thumbPath: string;
  /** MIME 类型，如 image/jpeg */
  mimeType: string;
  /** 排序序号（小在前） */
  sortOrder: number;
  /** 创建时间戳 */
  createdAt: number;
}

export interface Tag {
  id: string;
  name: string;
  createdAt: number;
  /** 标签颜色（hex 或 CSS 颜色名） */
  color?: string;
  /** 智能标签：保存的搜索条件 */
  isSmart?: boolean;
  /** 智能标签的搜索条件 */
  searchCriteria?: {
    keyword?: string;
    tagIds?: string[];
    isStarred?: boolean;
    hasAttachment?: boolean;
  };
}

export interface Group {
  id: string;
  name: string;
  sortOrder: number;
}

export interface Link {
  id: string;
  sourceId: string;
  targetId: string;
  description?: string;
  createdAt: number;
}

export interface RandomConfig {
  /** 每屏随机卡片数 */
  cardsPerPage: number;
  /** 图片附件展示模式：inline=原图直接展示，badge=仅显示附件标识 */
  attachmentDisplayMode: AttachmentDisplayMode;
  /** 长文本折叠阈值（字数），超过则折叠并显示「展开」按钮；0 表示不折叠 */
  contentCollapseLength: number;
}

/**
 * 「记忆来信」配置（v2.12.0，主动触达模块）
 *
 * ⚠️ 归属声明：本配置属于「通知体验」模块（见 services/notifyService.ts，
 * 该文件是唯一消费门面）。写入只允许走 settingsStore.updateNotifyConfig，
 * 读取渲染由 NotifyPanel 负责；任何其他位置引用本配置前先读 notifyService
 * 顶部的「对外契约」注释，避免散落式引用。
 *
 * 未来扩展方向（AI 写信人格、时间胶囊、待办提醒开关等）：向此结构**追加可选字段**，
 * 由 DEFAULT_SETTINGS / settingsStore 的 sanitizeNotify 兜底，保证旧配置向后兼容。
 */
/** 定时投递时间点（v3.1.0）：每天在指定时刻额外投一条，与 dailyCount 互相独立 */
export interface FixedTimeSlot {
  /** 唯一 id（用于 React key 和操作） */
  id: string;
  /** "HH:mm" 24 小时制 */
  time: string;
  /** 是否启用（关闭后不投递但保留配置） */
  enabled: boolean;
}

export interface NotifySettings {
  /** 总开关（默认关；开启时才申请系统通知权限） */
  enabled: boolean;
  /** 投递窗口 · 起始小时（0-23，含） */
  windowStart: number;
  /** 投递窗口 · 结束小时（1-24，不含，22 表示「22:00 前」） */
  windowEnd: number;
  /** 每天不定时投递条数（1-3），在窗口内随机时刻投递 */
  dailyCount: number;
  /**
   * 来信候选筛选（v2.14.0）：限定「哪些卡可以被选为来信」。
   * 与随机页筛选同语义（标签 / 时间 / 星标），不填 = 全部卡片。
   * ⚠️ 与随机页的筛选**各自独立**（随机页存 localStorage，这里进设置/云备份）。
   * 结构见 utils/entryFilterState.ts 的 EntryFilterState（此处内联，保持本文件零依赖）。
   */
  filter?: {
    /** 选中的标签 id（空 = 不限标签） */
    tagIds: string[];
    /** 星标状态：undefined=全部 / true=仅星标 / false=仅未星标 */
    starred?: boolean;
    /** 时间范围（按修改时间；无 preset = 不限） */
    timeRange: { preset?: '1d' | '3d' | '7d' | 'custom'; from?: string; to?: string };
  };
  /**
   * 定时投递列表（v3.1.0）：每天在指定时间点各投一条通知，
   * 与 dailyCount 完全独立（不会导致 dailyCount 减少）。
   */
  fixedTimes?: FixedTimeSlot[];
}

/**
 * 小组件背景样式（v2.15.0 / +ultra v2.15.1）
 * - 'default'：现有不透明深棕底（字迹最稳）
 * - 'blend'  ：透亮融合 —— 半透明底（约 69%），让壁纸透出来但不突兀
 * - 'ultra'  ：极致透明 —— 几乎全透（约 10% 薄纱），最大程度露出壁纸，
 *              靠文字投影保证可读（styles.xml 的 WidgetTextShadow）
 *
 * ⚠️ 真·背景虚化（毛玻璃）在 AppWidget 上做不到（小组件由 launcher 进程绘制，
 *    无法跨窗口采样其背后内容）→ 只能做「半透明融合」的视觉近似。
 */
export type WidgetStyle = 'default' | 'blend' | 'ultra';

/** 可单独配置样式的小组件种类（键名与原生 WidgetShared 的样式键对齐） */
export type WidgetStyleTarget =
  | 'memory'
  | 'memoryRefresh'
  | 'todo'
  | 'niko'
  | 'wheel'
  | 'clock'
  /* v5.3.0 新增四件套 */
  | 'today'
  | 'week'
  | 'worry'
  | 'capture';

/** 各小组件的样式映射（每个组件独立） */
export type WidgetStyleMap = Record<WidgetStyleTarget, WidgetStyle>;

/**
 * 「桌面橱窗」配置（v2.14.0）
 *
 * ⚠️ 归属声明：本配置属于「桌面橱窗」模块（见 services/widgetService.ts）。
 * 写入只允许走 settingsStore.updateWidgetConfig，
 * 读取渲染由 WidgetPanel / WidgetStylePanel 负责。
 *
 * 未来扩展方向（橱窗布局偏好、换卡频率等）：向此结构**追加可选字段**，
 * 由 DEFAULT_SETTINGS / settingsStore 的 sanitizeWidget 兜底，保证旧配置向后兼容。
 */
export interface WidgetSettings {
  /**
   * 展示候选筛选（v2.14.0）：限定「哪些卡可以被选为橱窗展示」。
   * 与随机页 / 记忆来信筛选同语义（标签 / 时间 / 星标），不填 = 全部卡片。
   * 结构见 utils/entryFilterState.ts 的 EntryFilterState（此处内联，保持本文件零依赖）。
   */
  filter?: {
    /** 选中的标签 id（空 = 不限标签） */
    tagIds: string[];
    /** 星标状态：undefined=全部 / true=仅星标 / false=仅未星标 */
    starred?: boolean;
    /** 时间范围（按修改时间；无 preset = 不限） */
    timeRange: { preset?: '1d' | '3d' | '7d' | 'custom'; from?: string; to?: string };
  };
  /** 各小组件的背景样式（v2.15.0）：每种组件独立配置 */
  styles: WidgetStyleMap;
  /**
   * niko 挂件（v2.16.0）：是否在底层叠一个放大居中的数字时钟（HH : mm）。
   * ⚠️ 与背景样式**不互斥** —— 可单独开关，和 default/blend/ultra 任意组合
   *    （时钟是数字层、样式是背景层，两者互不影响）。
   */
  nikoClock: boolean;
  /**
   * 每天自动刷新次数（v3.1.0，1-10）。
   * 把全天均分 N 段，每段一个时间点；到点后原生 baseIndex 自动推进到下一组候选。
   * 「换一张」按钮仍可手动翻看全部 N 条候选。
   */
  dailyAutoRefresh: number;
}

// ==================== 待办相关类型 ====================

/** 待办状态 */
export type TodoStatus = 'pending' | 'done';

/** 待办搜索时间筛选 */
export type TodoSearchTimeFilter = 'future' | 'expired' | 'expiredOverMonth' | 'all';

/** 待办项 */
export interface Todo {
  id: string;
  title: string;
  note?: string;
  status: TodoStatus;
  startTime?: number;
  endTime?: number;
  /** 今日处理（代替星标） */
  isToday: boolean;
  /** 标签 ID 列表 */
  tagIds?: string[];
  /** 标签对象列表（查询时联表填充） */
  tags?: TodoTag[];
  /** 创建时间 */
  createdAt: number;
  /** 更新时间 */
  updatedAt: number;
  /** 完成时间 */
  completedAt?: number;
  /** 软删除时间（回收站） */
  deletedAt?: number;
  /** 日期文件夹（YYYY-MM-DD） */
  folderDate: string;
  /** c: 图片附件列表（待办附件，删除待办时不保留） */
  attachments?: TodoAttachment[];
}

/** c: 待办图片附件 */
export interface TodoAttachment {
  id: string;
  todoId: string;
  /** 原图相对路径 */
  filePath: string;
  /** 缩略图相对路径 */
  thumbPath: string;
  /** MIME 类型 */
  mimeType: string;
  /** 排序序号 */
  sortOrder: number;
  /** 创建时间戳 */
  createdAt: number;
}

/** 待办标签（独立标签池） */
export interface TodoTag {
  id: string;
  name: string;
  /** 标签颜色（hex 或 CSS 颜色名） */
  color?: string;
  createdAt: number;
}

/** 待办模板 */
export interface TodoTemplate {
  id: string;
  name: string;
  /**
   * 自动应用规则（v3.5.0）：周几多选，逗号分隔的 ISO 数字（1=周一 … 7=周日）。
   * 例："1,2,3,4,5" = 工作日每天自动应用；空/undefined = 不自动应用。
   */
  autoWeekdays?: string;
  createdAt: number;
  updatedAt: number;
}

/** 模板中的待办项 */
export interface TodoTemplateItem {
  id: string;
  templateId: string;
  title: string;
  note?: string;
  /** 相对开始时间（分钟偏移，0 = 模板应用的当天 0 点） */
  startTime?: number;
  /** 相对结束时间（分钟偏移） */
  endTime?: number;
  isToday: boolean;
  /** 标签 ID 列表（JSON 字符串） */
  tagIds?: string;
  sortOrder: number;
}

/** 倒计时显示格式 */
export type CountdownFormat = 'full' | 'compact' | 'daysOnly';

/** 倒计时显示位置 */
export type CountdownPosition = 'aboveBottomNav' | 'pageTop' | 'floating';

/** 待办配置 */
export interface TodoConfig {
  /** 是否显示倒计时条 */
  showCountdown: boolean;
  /** 倒计时格式 */
  countdownFormat: CountdownFormat;
  /** 倒计时位置 */
  countdownPosition: CountdownPosition;
  /** 删除前确认 */
  confirmDelete: boolean;
  /** 回收站自动清理天数 */
  recycleBinRetentionDays: number;
}

/** 待办默认配置 */
export const DEFAULT_TODO_CONFIG: TodoConfig = {
  showCountdown: true,
  countdownFormat: 'full',
  countdownPosition: 'aboveBottomNav',
  confirmDelete: true,
  recycleBinRetentionDays: 30,
};

/**
 * Cloudflare 中转站配置（v2.7.0）
 *
 * 密钥不再打包进安装包：token 由用户在设置页手填，存在这里（settings → localStorage）。
 * 其余字段留空时回退到 config/cloudflare.ts 的默认值。
 */
export interface CloudConfig {
  /** 中转站地址（留空用默认） */
  url?: string;
  /** 中转站密钥 —— 唯一必填项 */
  token?: string;
  /** D1 逻辑库名（默认 memory） */
  db?: string;
  /** R2 逻辑桶名（默认 memory） */
  bucket?: string;
  /** R2 附件公开域名（留空用默认） */
  publicDomain?: string;
}

/**
 * 在线状态（v6.1.0）：把本应用当 sleepy 客户端，往自建状态页推「我在干什么」。
 *
 * 为什么放在设置里而不是独立存储：
 *  - 与「设备互通」「云端备份」同属「这台设备对外」的口径，云备份可一并带走；
 *  - 密钥沿用手填策略（同 CloudConfig）：不打包、不进仓库，防止别人拿包冒名顶替。
 *
 * 上报粒度（A 模块级，经主人确认）：
 *  - 自己：`记忆库 · 聊天`（只到功能模块，不带会话名 / 记录标题 / 作品名）；
 *  - 其他应用：只有应用名（Android 侧 UsageStats 的上限，拿不到对方页面）。
 */
export interface PresenceSettings {
  /** 总开关（默认关；关掉 = 完全静默，连心跳都不发） */
  enabled: boolean;
  /** 是否监听所有其他应用（不勾 = 仅上报本应用页面，隐私最强） */
  watchOthers: boolean;
  /** 设备显示名（服务器 show_name，多设备区分用） */
  deviceName: string;
  /** 上报密钥 —— 与服务器 main.secret 一致，手填 */
  secret: string;
  /** 状态页地址（留空用内置 DEFAULT_PRESENCE_SERVER） */
  server?: string;
}

/** 内置状态页地址（服务器地址留空时用这个） */
export const DEFAULT_PRESENCE_SERVER = 'https://sleepy.traesite.cn';

/** 设备固定 ID：一台手机一个 id，重装也不变，避免服务器上堆重复设备 */
export const PRESENCE_DEVICE_ID = 'yiyan-android';

export interface Settings {
  ai: AIConfig;
  context: ContextConfig;
  push: PushConfig;
  random: RandomConfig;
  /** 待办配置 */
  todo: TodoConfig;
  /** 记忆来信（主动触达，v2.12.0） */
  notify: NotifySettings;
  /** 桌面橱窗配置（v2.14.0） */
  widget: WidgetSettings;
  /** 主题（v5.1.0）：只存挑中的预设与自定义主色，其余档位由 themeService 推导 */
  theme: ThemeSettings;
  /** Cloudflare 中转站配置（密钥手填） */
  cloud?: CloudConfig;
  /** 在线状态（v6.1.0：对外展示「我在干什么」） */
  presence: PresenceSettings;
  /** 设备互通（v7.7.0：服务端 / 客户端，局域网同步） */
  sync: SyncConfig;
}

/**
 * 配色强度（v5.2.0）
 * 温柔 = 暗底为主，主题色只做动作；
 * 浸润 = 整页带上一层主题色温，仍是暗色；
 * 浓染 = 底和结构面都上色，主色变成"地面"。
 */
export type ThemeStrength = 'soft' | 'wash' | 'deep';

/** 主题设置（v5.1.0，v5.2.0 加配色强度） */
export interface ThemeSettings {
  /** 预设 id（coral / pine / night / paper / ingot / plum / celadon / ash / custom） */
  preset: string;
  /** 自定义主色（#rrggbb），preset === 'custom' 时生效 */
  customAccent?: string;
  /** 配色强度；老配置没有这个字段时按温柔处理，界面与升级前一致 */
  strength: ThemeStrength;
}

/** 工具调用上限配置（chat agent loop） */
export interface ToolOptions {
  /**
   * agent loop 最多循环轮数（每轮 = 一次模型请求 + 一批工具执行；默认 12，范围 0~60）。
   * **0 = 不限制**（v7.0.3），跑到模型不再调工具或用户手动停止为止。
   */
  maxIterations?: number;
  /**
   * 单次对话累计工具调用次数预算（默认 20，范围 0~200）。
   * **0 = 不设预算**（v7.0.3）。
   */
  maxToolCalls?: number;
}

/** Soul 人格档案最大字数（设置页编辑、AI 写入、怕了么弹框共用上限；legacy soul 字段用） */
export const SOUL_MAX_CHARS = 4000;

// ============ Soul 事实库（v3.4.0）============
// 档案进化：soul 文本 → 结构化事实（settings.ai.soulFacts）+ 场景渲染。
// soul 字段降级为 legacy（迁移后清空）；注入统一走 renderSoulPortrait 渲染。

/** Soul 事实库分类（只存事实与状态；不含「倾向」——避免滑向约束 AI 行为） */
export type SoulFactCategory = 'identity' | 'situation' | 'state' | 'goal' | 'history';

/** 分类中文标签（UI / 渲染共用） */
export const SOUL_CATEGORY_LABELS: Record<SoulFactCategory, string> = {
  identity: '身份',
  situation: '处境',
  state: '状态',
  goal: '目标',
  history: '经历',
};

/** 单条 Soul 事实 */
export interface SoulFact {
  id: string;
  /** 事实正文（≤ SOUL_FACT_CONTENT_MAX 字，超出截断） */
  content: string;
  category: SoulFactCategory;
  /** 来源：ai = AI 提议；user = 手动添加；migrated = 旧档案迁移 */
  source: 'ai' | 'user' | 'migrated';
  /** 废除 = 保留历史（软删）；仅手动删除才物理移除 */
  status: 'active' | 'retired';
  createdAt: number;
  updatedAt: number;
}

/** AI 的一组事实变更（update_soul 参数 / 怕了么 soulUpdate / 蒸馏输出共用） */
export interface SoulChanges {
  add: Array<{ content: string; category?: SoulFactCategory }>;
  update: Array<{ factId?: string; matchText?: string; content: string; category?: SoulFactCategory }>;
  retire: Array<{ factId?: string; matchText?: string }>;
}

/** Soul 事实库条数上限（超出时变更被拒） */
export const SOUL_FACTS_MAX = 300;
/** 单条事实字数上限 */
export const SOUL_FACT_CONTENT_MAX = 200;
/** chat 注入渲染预算（字符） */
export const SOUL_PORTRAIT_CHAT_MAX = 1200;
/** 怕了么注入渲染预算（字符） */
export const SOUL_PORTRAIT_WORRY_MAX = 800;

/**
 * Soul 事实库数据清洗（normalizeSettings / 备份恢复时用）。
 * 只过滤无效项；**绝不因缺省清空**（坏数据逐项剔除，合法数据原样保留）。
 */
export function sanitizeSoulFacts(raw: unknown): SoulFact[] {
  if (!Array.isArray(raw)) return [];
  const validCats = ['identity', 'situation', 'state', 'goal', 'history'];
  const out: SoulFact[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const content = typeof f.content === 'string' ? f.content.trim() : '';
    if (!content) continue;
    const id = typeof f.id === 'string' && f.id
      ? f.id
      : `fact_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({
      id,
      content: content.length > SOUL_FACT_CONTENT_MAX ? content.slice(0, SOUL_FACT_CONTENT_MAX) : content,
      category: validCats.includes(String(f.category)) ? (f.category as SoulFactCategory) : 'situation',
      source: f.source === 'user' || f.source === 'migrated' ? f.source : 'ai',
      status: f.status === 'retired' ? 'retired' : 'active',
      createdAt: typeof f.createdAt === 'number' ? f.createdAt : Date.now(),
      updatedAt: typeof f.updatedAt === 'number' ? f.updatedAt : Date.now(),
    });
    if (out.length >= 1000) break;
  }
  return out;
}

export interface AIConfig {
  apiKey: string;
  model: string;
  baseURL: string;
  isDeepSeek: boolean;
  deepSeekOptions: DeepSeekOptions;
  prompts: PromptConfig;
  /** 工具调用上限（设置页「AI 配置」可调） */
  toolOptions?: ToolOptions;
  /** 智能标签功能配置 */
  smartTag?: SmartTagOptions;
  /** 智能组建议配置 */
  smartGroup?: SmartGroupOptions;
  /** 连线建议配置 */
  connectionSuggestion?: ConnectionSuggestionOptions;
  /** GLM 模型配置（免费模型池，非 chat 场景自动轮询） */
  glm?: GLMConfig;
  /** Chat Soul 提示词（对话系统提示词） */
  chatSoul?: string;
  /**
   * Soul 人格档案（v3.3.0，legacy）：旧版单文本档案。
   * v3.4.0 起由 soulFacts 事实库取代（迁移后清空）；未迁移时仍直接注入（兼容期）。
   */
  soul?: string;
  /**
   * Soul 事实库（v3.4.0）：结构化事实数组，档案的唯一事实源。
   * 注入时经 renderSoulPortrait 渲染；AI 只能提议变更（update_soul 工具），用户确认后才写入。
   */
  soulFacts?: SoulFact[];
  /** 数据选择器「最近」勾选项数量 */
  recentPickerCount?: number;
  /** 当前激活的付费提供商（v2.5.0 新增，缺省按 isDeepSeek 推导） */
  provider?: AIProviderId;
  /** 各付费提供商的独立配置（v2.5.0 新增，互不影响） */
  providers?: AIProvidersConfig;
  /**
   * 手动指定「支持看图」的模型（v3.6.3）。
   * 键为 `providerId::model`（见 utils/modelCapability 的 visionKey），
   * 优先于模型名启发式 —— 用来救那些名字看不出来但确实能吃图的第三方模型。
   */
  visionModels?: string[];
  /**
   * 提示词库（v3.6.0）：手工维护的可复用提示词。
   * 存在 settings 里 → 随本地备份 zip 与设备互传走（云备份不含设置，这是既有边界）。
   */
  promptLibrary?: SavedPrompt[];
  /**
   * MCP 分组配置（v3.6.0）：缺省（undefined）表示用 services/mcpGroups 的内置定义。
   * 只在「选择层」生效，运行时仍是 session.mcpEnabledTools 扁平数组。
   */
  mcpGroups?: McpGroupConfig[];
  /**
   * 联网搜索配置（v3.6.7）：web_search / web_fetch 走哪个引擎。
   * 缺省用秘塔；只认这一个引擎，不做自动降级。
   */
  webSearch?: WebSearchConfig;
  /**
   * 本地 OpenAI 兼容端点（v7.0.3）：打开后本机 `127.0.0.1:<port>/v1`
   * 会变成一个有 TRAE 额度的标准 OpenAI 服务，供 DSH Go 等客户端使用。
   */
  localApi?: LocalApiConfig;
}

/**
 * 本地 OpenAI 兼容端点配置（v7.0.3）。
 *
 * ⚠️ 只监听 127.0.0.1 —— 同一 WiFi 下的其他设备访问不到（这是有意的：
 * 端口一旦对外，等于把主人的 TRAE 免费额度开给整个局域网）。
 */
/**
 * 一条本地端点访问密钥（v7.1.0）。
 *
 * 专业 API 平台都是「一个服务多把 key」：不同客户端各用一把，谁能停用、
 * 谁在用、什么时候用过，一眼可见。只有一个字符串时做不到这些。
 */
export interface LocalApiKeyEntry {
  /** 内部唯一 id（`kl_` 开头），只用于列表操作，不参与鉴权 */
  id: string;
  /** 备注用途，如「DSH Go」「ChatBox」；空则界面显示「未命名密钥」 */
  name: string;
  /** 密钥明文本体（`sk_yiyan_…`）；⚠️ 不写进备份，见 backupService 的脱敏 */
  key: string;
  /** 停用后立即 401，但配置保留（换客户端/临时断掉用这个，比删了再建省事） */
  enabled: boolean;
  createdAt: number;
  /** 最后一次通过鉴权的时间（由端点转发层回写，30 秒节流） */
  lastUsedAt?: number;
}

export interface LocalApiConfig {
  /** 是否随应用启动 */
  enabled: boolean;
  /** 期望监听端口；被占用时系统会另分配，实际端口以运行状态为准 */
  port: number;
  /**
   * 访问密钥列表（v7.1.0）。任一 `enabled` 的条目都能通过鉴权。
   *
   * 老版本只有一个字符串 `apiKey`；settingsStore 的 sanitizeLocalApi 会在
   * 读取时把它迁移成这里的一条记录，所以升级后旧客户端不会失效。
   */
  keys?: LocalApiKeyEntry[];
  /**
   * @deprecated v7.1.0 起改用 {@link keys}。
   *
   * 保留只为读取老数据（迁移的唯一入口是 settingsStore 的 sanitizeLocalApi）；
   * 新代码**只读 keys**，不要再往这里写。
   */
  apiKey?: string;
}

/** 本地端点的默认端口（避开 8080 一类常被占用的） */
export const LOCAL_API_DEFAULT_PORT = 4127;

/**
 * 生成一个本地端点访问密钥（`sk_yiyan_` + 48 位 hex）。
 *
 * ⚠️ 分隔符必须是**下划线**不能是横杠：DSH 这类客户端要求「凭据名只能包含字母、
 * 数字和下划线」，用 `sk-yiyan-…` 会让同一串既当不了值也填不进凭据名。
 */
export function generateLocalApiKey(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `sk_yiyan_${hex}`;
}

/* ============ 设备互通（v7.7.0，服务器-客户端模型） ============ */

/** 设备互通服务端的一条访问密钥（客户端请求时必须带上，否则 401） */
export interface SyncKeyEntry {
  /** 内部唯一 id（`ks_` 开头），只用于列表操作，不参与鉴权 */
  id: string;
  /** 备注用途，如「我的平板」；空则界面显示「未命名密钥」 */
  name: string;
  /** 密钥明文本体（`sk_sync_…`）；⚠️ 不写进备份，见 syncKeys 的脱敏 */
  key: string;
  /** 停用后立即 401，但配置保留 */
  enabled: boolean;
  createdAt: number;
  /** 最后一次通过鉴权的时间（服务端回写，30 秒节流） */
  lastUsedAt?: number;
}

/** 客户端保存的一台对端设备（服务端地址 + 密钥） */
export interface SyncServerEntry {
  id: string;
  /** 备注名（握手时默认取对方设备名） */
  name: string;
  /** 对方局域网地址（IP 或主机名） */
  host: string;
  /** 对方监听端口 */
  port: number;
  /** 对方服务端的一把访问密钥（⚠️ 不进备份） */
  key: string;
  addedAt: number;
  /** 最近一次成功握手的时间 */
  lastSeenAt?: number;
}

export interface SyncConfig {
  /** 是否随应用启动本机服务端（允许其他设备连接） */
  enabled: boolean;
  /** 服务端监听端口；被占用时系统另分配，实际端口以运行状态为准 */
  port: number;
  /** 服务端访问密钥列表（任意一把 enabled 即可通过鉴权） */
  keys?: SyncKeyEntry[];
  /** 客户端保存的对端设备列表 */
  servers?: SyncServerEntry[];
}

/** 设备互通默认端口（挨着本地 AI 端点的 4127，但互不共用） */
export const SYNC_DEFAULT_PORT = 4128;

/** 生成一把设备互通访问密钥（`sk_sync_` + 48 位 hex） */
export function generateSyncKey(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `sk_sync_${hex}`;
}

/** 联网搜索可用的引擎 ID（v3.6.7 只留两家，都用 Key 换质量）。 */
export type WebSearchEngineId = 'metaso' | 'deepseek';

/**
 * 联网搜索配置（v3.6.7）。
 *
 * 只认「你在这里选的那一个」，**不做自动降级**：失败就把上游原因返给 AI，
 * 速度更快、花费可预期（不会以为在用免费的秘塔，实际在花 DeepSeek 的钱）。
 */
export interface WebSearchConfig {
  /** 用哪个引擎（缺省秘塔） */
  engine: WebSearchEngineId;
  /** 秘塔 API Key（mk- 开头，metaso.cn 的 API 页面申请） */
  metasoKey?: string;
}

/** AI 提供商 ID */
export type AIProviderId = 'deepseek' | 'siliconflow' | 'trae' | 'openrouter';

/** 单个提供商的独立配置 */
export interface ProviderEntry {
  /** 该提供商的 API Key（各自独立保存，切换时无需重填） */
  apiKey: string;
  /** API Base URL（不含结尾斜杠） */
  baseURL: string;
  /** 当前选用的模型 */
  model: string;
  /** 可选模型候选列表（用于设置页与 chat 页下拉） */
  models: string[];
  /**
   * 已启用的模型子集（v3.5.0 新增）。
   * 缺省或空数组表示「全部启用」，保证老配置升级后行为不变。
   */
  enabledModels?: string[];
  /**
   * TRAE 多账号时当前手动选中的账号身份（v3.5.0，值为 credentialId）。
   * 身份来自凭据本身（uid，缺省退到设备指纹），**不是昵称** —— 昵称会变，
   * 用它当 key 会导致「改了显示名，选的账号就丢了」。
   * 缺省表示未指定，行为回落到轮换。
   */
  activeCredentialUid?: string;
}

/** 取某提供商实际可用的模型列表（未配置启停时回落到全量候选）。 */
export function getEnabledModels(entry: ProviderEntry | undefined): string[] {
  if (!entry) return [];
  const enabled = entry.enabledModels;
  if (Array.isArray(enabled) && enabled.length > 0) {
    const known = new Set(entry.models);
    const kept = enabled.filter(m => known.has(m));
    if (kept.length > 0) return kept;
  }
  return entry.models;
}

/** 各提供商的配置集合 */
export type AIProvidersConfig = Record<AIProviderId, ProviderEntry>;

/** 提供商元信息（展示名 + 默认配置） */
export interface ProviderPreset {
  id: AIProviderId;
  /** 显示名称 */
  label: string;
  /** 默认 Base URL */
  baseURL: string;
  /** 默认模型 */
  defaultModel: string;
  /** 可选模型候选 */
  models: string[];
  /** API Key 输入框占位符 */
  keyPlaceholder: string;
}

/**
 * 内置提供商预设表（v2.5.0 新增）。
 * 切换提供商时用其 baseURL / defaultModel 自动填充。
 */
export const PROVIDER_PRESETS: Record<AIProviderId, ProviderPreset> = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseURL: 'https://api.deepseek.com',
    defaultModel: 'deepseek-v4-flash',
    models: ['deepseek-v4-flash', 'deepseek-v4-pro'],
    keyPlaceholder: 'sk-...',
  },
  siliconflow: {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    baseURL: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    models: [
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'deepseek-ai/DeepSeek-V4-Flash',
      'deepseek-ai/DeepSeek-V4-Pro',
    ],
    keyPlaceholder: 'sk-...',
  },
  /**
   * TRAE（字节）—— 手机内直连。
   * 凭据不是单个 key，而是一整包 JSON（access_token / refresh_token /
   * machine_id / device_id），因此提示语直接说明粘贴格式。
   */
  trae: {
    id: 'trae',
    label: 'TRAE（字节·免 Key）',
    baseURL: 'https://trae-api-cn.mchost.guru',
    defaultModel: 'DeepSeek-V4.1-Flash',
    // v3.6.4：对齐 TRAE 官方「内置模型」文档（docs.trae.cn/ide_trae-built-in-models）
    //
    // v7.0.3 大清理：文档里有 ≠ SOLO 通道服务得了。下面这些当初是照文档抄的，
    // 实测（三条通道全试）一律 4001「param is invalid」，等于点了就报错，已移除：
    //   DeepSeek-V4-Flash / DeepSeek-V4-Pro / Seed-2.1-Pro-0915 / Seed-2.1-Turbo /
    //   Seed-Code / Seed-Evolving
    // 留下的每一个都单独发过请求验证（event:output 才算通过）。
    models: [
      'DeepSeek-V4.1-Flash',
      'DeepSeek-V4-Pro',
      'GLM-5.3',
      'GLM-5.3-Flash',
      'GLM-5.3-FlashX',
      'GLM-5.2',
      'Kimi-K3',
      // 2027-01-02：按 TRAE 目录逐个实测可用后补进（见 test/trea/README.md 第 9 节）。
      // GLM-5.4 / Qwen4-Max / MiniMax-M4-Highspeed / Kimi-K3.1-Pro(-Highspeed) 要套餐
      // （流内 1005 plan=5），没加。
      'Kimi-K3.2-Flash',
      'Kimi-K2.8-Preview',
      'MiMo-V2.6-Flash',
      'MiMo-V2.6-Pro',
      'MiniMax-M3',
      'MiniMax-M3.1-Flash',
      'MiniMax-M4',
      'Qwen3.8-Flash',
      'Qwen3.8-Max',
      'Qwen3.7-Plus',
      'Step-5-Preview',
      'Seed-2.2-Turbo',
      'Coze-2.2-Turbo',
      'Seed-Code',
    ],
    keyPlaceholder: '粘贴 TRAE 凭据 JSON（含 access_token / refresh_token / machine_id / device_id）',
  },
  /**
   * OpenRouter —— 标准 OpenAI 协议且开放 CORS，手机端可直接流式调用。
   * 模型只放实测能跑的免费池（`:free` 后缀），付费模型可自行添加。
   */
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter（免费池）',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    models: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'nvidia/nemotron-3.5-lightning:free',
      'nvidia/nemotron-3.5-super-vl:free',
      'inclusionai/ling-3.2-flash:free',
      'baidu/ernie-5.5-flash-preview:free',
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'liquid/lfm-3-1.7b:free',
    ],
    keyPlaceholder: 'sk-or-v1-...',
  },
};

/** 提供商的稳定遍历顺序 */
export const AI_PROVIDER_ORDER: AIProviderId[] = ['trae', 'openrouter', 'deepseek', 'siliconflow'];

/** 根据 ID 取预设（找不到回落到 deepseek） */
export function getProviderPreset(id: AIProviderId): ProviderPreset {
  return PROVIDER_PRESETS[id] || PROVIDER_PRESETS.deepseek;
}

/**
 * 从任意（可能是老版本的）AIConfig 推导出 providers 配置。
 *
 * 迁移规则：
 * - 若已存在 providers，逐项补全缺失字段（防止新版本新增 provider 后老数据缺项）
 * - 否则用旧版扁平字段（apiKey / baseURL / model）灌入「当前 provider」对应的槽位
 */
export function migrateAIConfig(config: AIConfig): AIConfig {
  // v2.5.1: openai 提供商已移除。老配置若指向 openai（或 isDeepSeek=false），一律回落到 deepseek，
  // 避免 providers 里出现已不存在的 key 导致读写 undefined。
  const rawProvider = config.provider as string | undefined;
  const providerId: AIProviderId =
    rawProvider === 'trae' ? 'trae'
      : rawProvider === 'openrouter' ? 'openrouter'
        : rawProvider === 'siliconflow' ? 'siliconflow'
          : rawProvider === 'deepseek' ? 'deepseek'
            : (rawProvider === 'openai' || config.isDeepSeek === false) ? 'deepseek'
              : (config.isDeepSeek ? 'deepseek' : 'deepseek');

  const existing = config.providers as Record<string, ProviderEntry> | undefined;
  const providers = {} as AIProvidersConfig;

  for (const id of AI_PROVIDER_ORDER) {
    const preset = PROVIDER_PRESETS[id];
    const prev = existing?.[id];
    // 老配置：只把旧扁平字段灌入当前 provider，其它用 preset 默认值
    const isLegacySlot = !prev && id === providerId;
    const model = prev?.model ?? (isLegacySlot && config.model ? config.model : preset.defaultModel);
    // v3.6.4：官方模型表会新增（如 DeepSeek-V4.1-Flash），老配置不能因为「已有 models」
    // 就永远看不到新模型 —— 取并集：预设在前，老配置里多出来的（自定义/旧名）保留在后。
    const models = prev?.models?.length
      ? [...new Set([...preset.models, ...prev.models])]
      : [...preset.models];
    // v3.6.3：模型多的提供商不再默认「全部勾选」（TRAE 16 个 / OpenRouter 8 个，
    // 全勾会把 chat 页模型下拉撑爆）。首次迁移时只勾当前模型，其余由用户按需勾选。
    const collapseEnabled = id === 'trae' || id === 'openrouter';
    // 当前模型不在候选表里时（老配置手填过），勾第一个候选而不是勾一个不存在的名字
    const collapsed = models.includes(model) ? model : models[0];
    const enabledModels = prev?.enabledModels
      ?? (collapseEnabled && collapsed !== undefined ? [collapsed] : undefined);
    // ⚠️ 以旧对象为底再覆盖规范字段。
    // 这里曾经是「白名单重建」（只列 apiKey/baseURL/model/models），结果是
    // activeCredentialUid 每次启动都被静默洗掉（选中的账号永远回落「自动轮换」），
    // 且以后往 ProviderEntry 里新增任何字段都会重演。别改回白名单。
    providers[id] = {
      ...prev,
      apiKey: prev?.apiKey ?? (isLegacySlot ? (config.apiKey || '') : ''),
      baseURL: prev?.baseURL ?? (isLegacySlot && config.baseURL ? config.baseURL : preset.baseURL),
      model,
      models,
      ...(enabledModels !== undefined ? { enabledModels } : {}),
    };
  }

  return {
    ...config,
    provider: providerId,
    isDeepSeek: providerId === 'deepseek',
    providers,
    // 扁平字段保持同步，供未迁移的旧代码路径读取
    apiKey: providers[providerId].apiKey,
    baseURL: providers[providerId].baseURL,
    model: providers[providerId].model,
  };
}

export interface DeepSeekOptions {
  temperature: number;
  maxTokens: number;
}

/**
 * 智能标签功能配置
 */
export interface SmartTagOptions {
  /** 用于标签建议的最近标签数量 */
  recentTagCount: number;
  /** 标签建议专用提示词（独立于 prompts.tagSuggestion）*/
  tagSuggestPrompt: string;
  /** AI 返回标签数量上限 */
  maxTags: number;
  /** AI 返回标签数量下限 */
  minTags: number;
}

/** 智能组建议配置 */
export interface SmartGroupOptions {
  /** 用于组建议的最近条目数量 */
  recentEntryCount: number;
  /** 组建议提示词 */
  groupSuggestPrompt: string;
}

/** 连线建议配置 */
export interface ConnectionSuggestionOptions {
  /** 用于连线建议的最近条目数量 */
  recentEntryCount: number;
  /** 连线建议提示词 */
  connectionSuggestPrompt: string;
}

/** GLM 模型配置（免费模型池） */
export interface GLMConfig {
  /** 是否启用 GLM 免费模型池（非 chat 场景自动轮询） */
  enabled: boolean;
  /** GLM API Key */
  apiKey: string;
  /** GLM 模型名称（保留字段，实际由 FREE_MODEL_POOL 轮询） */
  model: string;
  /** GLM API Base URL */
  baseURL: string;
}

/**
 * GLM 免费模型池（v2.5.0）。
 *
 * 设计初衷：这些是智谱提供的免费模型，无需用户手动选择，
 * 非 chat 场景（标签/分组/连线建议等简单任务）按顺序轮询请求，
 * 分摊单模型的配额压力。用户只需开关 + Key。
 */
export const GLM_FREE_MODEL_POOL: string[] = [
  'glm-4-flash',
  'glm-4-flash-250414',
  'glm-z1-flash',
];

export interface PromptConfig {
  tagSuggestion: string;
  relationSuggestion: string;
  dialogueContext: string;
  autoLink: string;
  /** 组建议提示词 */
  groupSuggestion: string;
  /** 连线建议提示词 */
  connectionSuggestion: string;
}

/**
 * 提示词库条目（v3.6.0）
 *
 * 定位是「资产台账」而不是聊天记录的缓存：只由用户在设置面板手工录入，
 * 或经 MCP 的 save_prompt 显式写入。Chat 页只读不写（挂载/插入不改内容）。
 */
export interface SavedPrompt {
  id: string;
  /** 名称：Chat 面板列表和输入区胶囊上显示的就是它 */
  title: string;
  /** 一句话场景说明（列表副标题，方便挑的时候不用点开） */
  scene?: string;
  /** 正文：整段原样挂载/插入，不做变量替换 */
  content: string;
  /** 置顶：始终排在列表最前 */
  pinned?: boolean;
  /**
   * 归档：不硬删，默认从列表与 Chat 面板里隐藏（0/1）。
   * 提示词是长期资产，误删代价高，所以给一个「收起来」的中间态。
   */
  archived?: 0 | 1;
  /** 用过几次（挂载即 +1，用于「常用优先」排序与「这条真在用吗」的判断） */
  useCount?: number;
  /** 最后一次使用时间（毫秒时间戳） */
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * MCP 分组成员（v3.6.0）
 *
 * 分组只是 Chat 面板的「勾选视图」：真正决定发给模型什么工具的仍然是
 * session.mcpEnabledTools 这个扁平数组，所以改分组永远不会改坏运行时行为。
 */
export interface McpGroupConfig {
  /** 内置组用固定 id（entry/todo/memo/soul/prompt…），自定义组是 g_xxx */
  id: string;
  label: string;
  /** 图标（沿用现有 MCP 面板的 emoji 风格） */
  icon: string;
  desc?: string;
  tools: string[];
  /**
   * 工具集版本（v4.2.0）：出厂组新增工具时递增。
   * 老配置存的 toolsEpoch 更低 → 解析时把该组的新工具补进来（只补不删，一次性），
   * 否则升级后用户会「看不到新工具」还以为没更新。
   */
  toolsEpoch?: number;
  /** 内置组不可删除（可以停用、可以改工具集） */
  builtin: boolean;
  /**
   * 是否启用：启用的组才会出现在 Chat 的 MCP 面板，关掉整组就不可用。
   * 注意：新对话永远是「零工具」起步，不存在「默认勾选」这回事——
   * 想用哪组就自己点一下（避免自动挂 20+ 工具抬高每轮 token）。
   */
  visible: boolean;
}

export interface ContextConfig {
  recentWindow: number;
  tagContext?: string;
  enableLongTermMemory: boolean;
}

export interface PushConfig {
  enabled: boolean;
  similarityThreshold: number;
}

export const DEFAULT_PROMPTS: PromptConfig = {
  tagSuggestion: `你是一个标签建议助手。请分析以下文本内容，推荐 3-5 个合适的标签。
要求：
1. 标签简洁，2-6 个字
2. 从内容主题、情感、用途三个维度考虑
3. 避免过于宽泛的标签（如"其他"）
4. 只返回标签列表，每行一个，不要解释

上下文（最近录入的内容）：
{context}

当前条目内容：
{content}`,

  relationSuggestion: `你是一个知识关联助手。请分析以下两条内容的关系。
请用一句话描述它们之间的关联性（如"反驳了"、"扩展了"、"举例了"、"同一主题不同角度"等）。
如果认为没有明显关联，请说"无明显关联"。

条目A：{contentA}

条目B：{contentB}`,

  // e.2: 对话上下文提示词简化为仅提供 {currentEntry} {recentEntries} 字段
  dialogueContext: `你是一个个人知识管理助手。用户正在围绕一条笔记展开对话。
请基于以下上下文提供帮助：

【当前条目】
{currentEntry}

【近期关注】
{recentEntries}

请记住：
1. 你的角色是辅助思考，不是代替思考
2. 回答简洁有洞察
3. 可以主动指出与其他条目的潜在关联
4. 语气友好自然`,

  autoLink: `请分析新录入的内容是否与数据库中已有的条目高度相关。
如果相关，请列出最相关的 3 条，并简要说明关联原因。
如果不相关，返回"未发现明显关联"。

新条目：{newEntry}

候选条目（最近 50 条）：
{candidates}`,

  // e.1: 组建议提示词
  groupSuggestion: `你是一个分组建议助手。请分析以下条目内容，推荐 1-3 个合适的分组。
要求：
1. 分组名简洁，2-8 个字
2. 从内容主题、用途、领域三个维度考虑
3. 优先复用已有的分组
4. 只返回分组列表，每行一个，不要解释

已有分组：
{existingGroups}

最近条目内容：
{recentEntries}`,

  // b.4: 连线建议提示词
  connectionSuggestion: `你是一个知识关联发现助手。请分析以下条目，找出可能有关联的条目对。
要求：
1. 找出 3-5 组有关联的条目对
2. 用一句话描述每对条目的关联
3. 返回格式：ID1 → ID2: 关联描述

最近条目列表：
{entries}`,
};

export const DEFAULT_SETTINGS: Settings = {
  ai: {
    apiKey: '',
    model: 'deepseek-v4-flash',
    baseURL: 'https://api.deepseek.com',
    isDeepSeek: true,
    deepSeekOptions: {
      temperature: 0.7,
      maxTokens: 2000,
    },
    prompts: DEFAULT_PROMPTS,
    // 提示词库出厂为空（内置 8 条由管理面板「导入内置」显式写入，
    // 这样删掉之后不会被 normalizeSettings 复活）
    promptLibrary: [],
    // mcpGroups 故意不设默认值：undefined = 用 services/mcpGroups 的内置组定义
    toolOptions: {
      maxIterations: 12,
      maxToolCalls: 20,
    },
    smartTag: {
      recentTagCount: 50,
      tagSuggestPrompt: `你是一个标签建议助手。请分析以下文本内容，结合用户最近使用过的标签，推荐 {minTags}-{maxTags} 个合适的标签。

要求：
1. 标签简洁，2-6 个字
2. 优先复用最近使用过的标签
3. 从内容主题、情感、用途三个维度考虑
4. 避免过于宽泛的标签（如"其他"）
5. 只返回标签列表，每行一个，不要解释

用户最近使用过的标签：
{recentTags}

当前条目内容：
{content}`,
      maxTags: 6,
      minTags: 1,
    },
    smartGroup: {
      recentEntryCount: 50,
      groupSuggestPrompt: `你是一个分组建议助手。请分析以下条目内容，推荐 1-3 个合适的分组。
要求：
1. 分组名简洁，2-8 个字
2. 从内容主题、用途、领域三个维度考虑
3. 优先复用已有的分组
4. 只返回分组列表，每行一个，不要解释

已有分组：
{existingGroups}

最近条目内容：
{recentEntries}`,
    },
    connectionSuggestion: {
      recentEntryCount: 100,
      connectionSuggestPrompt: `你是一个知识关联发现助手。请分析以下条目，找出可能有关联的条目对。
要求：
1. 找出 3-5 组有关联的条目对
2. 用一句话描述每对条目的关联
3. 返回格式：ID1 → ID2: 关联描述

最近条目列表：
{entries}`,
    },
    glm: {
      enabled: false,
      apiKey: '',
      model: 'glm-4-flash',
      baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    },
    provider: 'deepseek',
    providers: {
      deepseek: {
        apiKey: '',
        baseURL: PROVIDER_PRESETS.deepseek.baseURL,
        model: PROVIDER_PRESETS.deepseek.defaultModel,
        models: [...PROVIDER_PRESETS.deepseek.models],
      },
      siliconflow: {
        apiKey: '',
        baseURL: PROVIDER_PRESETS.siliconflow.baseURL,
        model: PROVIDER_PRESETS.siliconflow.defaultModel,
        models: [...PROVIDER_PRESETS.siliconflow.models],
      },
      trae: {
        apiKey: '',
        baseURL: PROVIDER_PRESETS.trae.baseURL,
        model: PROVIDER_PRESETS.trae.defaultModel,
        models: [...PROVIDER_PRESETS.trae.models],
      },
      openrouter: {
        apiKey: '',
        baseURL: PROVIDER_PRESETS.openrouter.baseURL,
        model: PROVIDER_PRESETS.openrouter.defaultModel,
        models: [...PROVIDER_PRESETS.openrouter.models],
      },
    },
    chatSoul: '',
    soul: '',
    soulFacts: [],
    recentPickerCount: 30,
  },
  context: {
    recentWindow: 20,
    enableLongTermMemory: false,
  },
  push: {
    enabled: false,
    similarityThreshold: 0.7,
  },
  random: {
    cardsPerPage: 7,
    attachmentDisplayMode: 'inline',
    contentCollapseLength: 300,
  },
  /** 记忆来信（v2.12.0）：默认关闭，由用户在设置页主动开启（开启时才申请系统权限） */
  notify: {
    enabled: false,
    windowStart: 10,
    windowEnd: 22,
    dailyCount: 1,
    fixedTimes: [],
  },
  /** 桌面橱窗（v2.14.0）：默认不筛选（全部卡片都可能被选到）+ 全部组件默认样式 */
  widget: {
    filter: { tagIds: [], timeRange: {} },
    styles: {
      memory: 'default',
      memoryRefresh: 'default',
      todo: 'default',
      niko: 'default',
      wheel: 'default',
      clock: 'default',
      today: 'default',
      week: 'default',
      worry: 'default',
      capture: 'default',
    },
    nikoClock: false,
    dailyAutoRefresh: 3,
  },
  todo: DEFAULT_TODO_CONFIG,
  /** 主题（v5.1.0）：默认就是原来那套珊瑚；强度默认温柔，和升级前一致 */
  theme: { preset: 'coral', strength: 'soft' },
  // Cloudflare 中转站（v2.7.0）：密钥由用户手填，这里默认全空
  cloud: {
    url: '',
    token: '',
    db: 'memory',
    bucket: 'memory',
    publicDomain: '',
  },
  // 在线状态（v6.1.0）：默认全关、密钥空 —— 不打开就一个字都不会发出去
  presence: {
    enabled: false,
    watchOthers: false,
    deviceName: '记忆库',
    secret: '',
  },
  // 设备互通（v7.7.0）：默认关闭，端口 4128（挨着本地 AI 端点但独立）
  sync: {
    enabled: false,
    port: SYNC_DEFAULT_PORT,
  },
};

/** ============ 决定转盘（v2.3.0） ============ */

/** 转盘选项 */
export interface WheelOption {
  /** 选项名（最长 12 字） */
  name: string;
  /** 权重 1–99，决定扇区角度占比 */
  weight: number;
}

/** 转盘历史记录（保留最近若干条） */
export interface WheelHistoryItem {
  /** 抽中的选项名 */
  text: string;
  /** 抽中时间戳 */
  time: number;
  /** 扇区索引（用于显示对应色点） */
  index: number;
}

/** 一个转盘（一条数据库记录） */
export interface Wheel {
  id: string;
  /** 转盘名 */
  name: string;
  /** 选项列表（内嵌 JSON 存储） */
  options: WheelOption[];
  /** 最近记录（内嵌 JSON 存储） */
  history: WheelHistoryItem[];
  /** 是否开启音效 */
  soundEnabled: boolean;
  /**
   * 抽中后是否把该选项从列表移除（"抽一个少一个"模式）。
   * 每个转盘独立记忆。移除到只剩 1 个时停止，GO 自动禁用。
   */
  removeAfterSpin?: boolean;
  createdAt: number;
  updatedAt: number;
  /** 软删除标记 */
  isDeleted?: number;
}

/** ============ 备忘录（v2.3.0） ============ */

/** 一篇备忘录 */
export interface MemoDoc {
  id: string;
  /** 标题（取正文首个 # 标题，或"未命名"） */
  title: string;
  /** Markdown 正文 */
  content: string;
  /** 上次聚焦的标题纯文本（进入时自动跳转到该 # 标题） */
  lastAnchor: string | null;
  createdAt: number;
  updatedAt: number;
  isDeleted?: number;
}

/** ============ 怕了么（消除担心） ============ */

/** 三种结局的类型标识 */
export type WorryOutcomeType = 'worst' | 'normal' | 'best';

/** 一张结局卡（最坏 / 普通 / 最好） */
export interface WorryOutcome {
  type: WorryOutcomeType;
  /** AI 生成（或用户手填）的结局文案 */
  text: string;
  /** 用户给出的原始概率 0–100 */
  rawProb: number;
  /** 用户是否已「确定」过这张卡（翻卡流程中；断点续接用） */
  confirmed?: boolean;
}

/** 归一化后的概率（三数之和恒为 100） */
export interface WorryNormalizedProbs {
  worst: number;
  normal: number;
  best: number;
}

/** 反转牌收获点（"即使发生，我也会获得"） */
export interface WorryFlipPoint {
  /** 收获标题（≤6 字） */
  title: string;
  /** 一句话说明（≤40 字） */
  desc: string;
}

/** 一次担心的调和记录（一条 localStorage 记录） */
export interface WorryRecord {
  id: string;
  /** 担心内容 */
  content: string;
  /** 前测：初始担心程度 1–10 */
  scoreBefore: number;
  /** 后测：结束担心程度 1–10（未完成时 null） */
  scoreAfter: number | null;
  /** 三张结局卡（AI 生成前为空数组） */
  outcomes: WorryOutcome[];
  /** 归一化概率（未推进到第 4 步时为 null） */
  normalizedProbs: WorryNormalizedProbs | null;
  /** 反转牌 3 个收获点（未生成 / 被跳过时为空数组） */
  flipPoints: WorryFlipPoint[];
  /** 是否跳过了反转牌（第 4 步点「下一步」） */
  skippedFlip: boolean;
  /** draft = 进行中（断点续接）；completed = 已完成 */
  status: 'draft' | 'completed';
  /** 当前推进到第几步（1–6；completed 时置 7） */
  step: number;
  createdAt: number;
  updatedAt: number;
  /** 软删除标记 */
  isDeleted?: number;
}

/**
 * 「怕了么」里 AI 提议的 Soul 档案变更（v3.3.0 引入；v3.4.0 升级为结构化变更组）。
 * 反转牌生成时若 AI 附带 soulUpdate，会**挂到「怕了么」主页等待确认**；
 * 确认后经 applySoulChanges 应用到事实库，否则永不更新；新的建议直接覆盖旧的。
 */
export interface WorryPendingSoul {
  /** AI 写的更新理由（为什么更新、改了什么，给用户看） */
  reason: string;
  /** 结构化变更组（add / update / retire） */
  changes: SoulChanges;
  createdAt: number;
}
