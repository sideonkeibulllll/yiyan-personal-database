/**
 * Chat 页面工具函数与常量
 */
import type { ChatSession } from './chatTypes';
import { AI_PROVIDER_ORDER, PROVIDER_PRESETS, getEnabledModels } from '@/types';

/** 旧 key，仅用于兼容性检查 */
const SESSIONS_KEY = 'yiyan_chat_sessions';

/** 同步加载会话：仅用于初始化 state，后续 useEffect 会从 DB 重新加载 */
export function loadSessionsSync(): ChatSession[] {
  try {
    const stored = localStorage.getItem(SESSIONS_KEY);
    if (stored) return JSON.parse(stored);
  } catch { /* ignore */ }
  return [];
}

export function createId(): string {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

export function generateTitle(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= 20) return trimmed || '新对话';
  return trimmed.slice(0, 20) + '…';
}

/**
 * 模型选项（v2.5.1：支持跨提供商分组）。
 *
 * - `value` 为 `providerId::model` 复合键（选中后自动联动对应的 baseURL / apiKey）
 * - `group` 为分组标题（同一提供商的选项共享）
 * - 全局默认项 value 为 `''`
 */
export interface ModelOption {
  value: string;
  label: string;
  /** 分组标题（非空时该选项上方会渲染一条分组线） */
  group?: string;
}

/** 复合值的分隔符（模型名里不会出现，硅基流动用 `/`，这里用 `::`） */
const MODEL_SEP = '::';

/**
 * 生成跨提供商的模型选择器选项（按 provider 分组）。
 *
 * v2.5.1：不再只列「当前激活提供商」的模型——而是把**所有提供商**的模型分组列出，
 * 这样主人可以直接在 chat 页切换提供商，无需回设置页。
 */
export function buildModelOptions(ai: {
  provider?: import('@/types').AIProviderId;
  isDeepSeek?: boolean;
  providers?: Partial<import('@/types').AIProvidersConfig>;
}): ModelOption[] {
  const options: ModelOption[] = [{ value: '', label: '全局默认' }];

  for (const pid of AI_PROVIDER_ORDER) {
    const entry = ai.providers?.[pid];
    const preset = PROVIDER_PRESETS[pid];
    // 尊重设置页的「启用模型」勾选；未配置时回落到全量候选
    const models = entry ? getEnabledModels(entry) : preset.models;
    const groupLabel = preset.label;

    for (const m of models) {
      options.push({
        value: `${pid}${MODEL_SEP}${m}`,
        label: m,
        group: groupLabel,
      });
    }
  }

  // e.4 / v2.5.0: 智能 GLM（免费模型池）
  options.push({ value: '__glm_smart__', label: '智能 GLM（免费池）' });

  return options;
}

/**
 * 解析模型选择器的复合值。
 *
 * - `providerId::model` → 拆出提供商与模型名
 * - 裸模型名（旧会话）→ providerId 为 null，由调用方回落到「当前激活提供商」
 */
export function parseModelValue(value: string): { providerId: import('@/types').AIProviderId | null; model: string } {
  if (!value) return { providerId: null, model: '' };
  if (value === '__glm_smart__') return { providerId: null, model: value };
  const idx = value.indexOf(MODEL_SEP);
  if (idx === -1) return { providerId: null, model: value };
  const pid = value.slice(0, idx) as import('@/types').AIProviderId;
  const model = value.slice(idx + MODEL_SEP.length);
  return { providerId: pid, model };
}

/** 格式化时间（时:分） */
export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

/** 格式化日期（今天显示时间、昨天、更早显示日期） */
export function formatDate(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 86400000) return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  if (diff < 172800000) return '昨天';
  return new Date(ts).toLocaleDateString('zh-CN');
}

// ===== API 消息安全截断（v2.7.4）=====

/** 传给大模型 API 的工具调用（OpenAI 兼容格式） */
export interface ApiToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

/**
 * 多模态内容块（v3.5.3）
 *
 * 纯文本消息仍用 string（改动面最小、兼容所有网关）；
 * 只有「带图片的用户消息」才升级成块数组 —— OpenAI / DeepSeek /
 * OpenRouter 的标准格式，SiliconFlow 同样兼容。
 */
export type ApiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  /** v6.3.0：视频内联（OpenAI 多模态扩展写法，能否吃下由模型/通道决定） */
  | { type: 'video_url'; video_url: { url: string } };

/** 传给大模型 API 的消息（OpenAI 兼容格式，含 tool_calls / tool_call_id） */
export interface ApiMessage {
  role: string;
  content?: string | ApiContentPart[];
  tool_calls?: ApiToolCall[];
  tool_call_id?: string;
  /**
   * 思考过程回传（v7.3.0）。
   * 思考模型（DeepSeek 系 / TRAE SOLO）要求上一轮 assistant 的思维链带回去：
   * 不带 = 模型忘了自己怎么想的（重复思考）+ 前缀字节对不上 → prompt cache 不命中。
   */
  reasoning_content?: string;
}

/**
 * 构造 user 消息的 content（v3.5.3 / v7.3.0 改）。
 *
 * 三条分支：
 *  1. 带图 → 多模态块数组（纯图消息补一句占位文本，避免空 text 块被网关拒）
 *  2. 历史带图但原图读不到 → 只留 `[图片 × N（原图不可读，未重发）]` 占位
 *  3. 无图 → 原样返回字符串（保持老行为，兼容所有网关）
 *
 * v7.3.0：历史图片不再一律退化成占位——会重新读成 image_url 块发出去，
 * 让请求前缀与上一轮逐字节一致，TRAE 前缀缓存才能命中；view_image 的图同理。
 */
export function buildUserMessageContent(opts: {
  text: string;
  /** 本轮图片/视频块（已从本地文件读成 base64） */
  imageParts?: ApiContentPart[];
  /** 历史消息里的图片数量（>0 时走占位分支） */
  historicalImageCount?: number;
  /** 历史消息里的视频数量（v6.3.0） */
  historicalVideoCount?: number;
}): string | ApiContentPart[] {
  const { text, imageParts, historicalImageCount = 0, historicalVideoCount = 0 } = opts;
  if (imageParts && imageParts.length > 0) {
    const hasVideo = imageParts.some(part => part.type === 'video_url');
    return [
      { type: 'text', text: text || (hasVideo ? '请看这段视频。' : '请看这张图。') },
      ...imageParts,
    ];
  }
  // v7.3.0：历史图片会尽量重发（保持前缀一致、缓存命中）；只有原图文件已经读不到时
  // 才会走到这个占位分支，所以文案是「原图不可读/未重发」。
  const placeholder = [
    historicalImageCount > 0 ? `[图片 × ${historicalImageCount}（原图不可读，未重发）]` : '',
    historicalVideoCount > 0 ? `[视频 × ${historicalVideoCount}（历史视频，未重发）]` : '',
  ].filter(Boolean).join('');
  if (placeholder) {
    return `${text}${text ? '\n' : ''}${placeholder}`;
  }
  return text;
}

/**
 * view_image 等工具产出的图片随下一条 user 多模态消息附上的说明文案（v7.3.0）。
 * loop 内发送与后续轮次重建共用这一句，保证前缀逐字节一致。
 */
export function formatToolImageNote(label?: string): string {
  return `（这是刚读取的图片${label ? `：${label}` : ''}。看完直接回答，不要复述这句说明。）`;
}

/** view_image 图片无法送达视觉模型时的纯文本说明（与 loop 内共用） */
export const TOOL_IMAGE_UNSUPPORTED_NOTE =
  '（说明：刚才 view_image 读到的图片没能附上——当前模型不支持图片输入。只能依据上面的文件信息回答，不要编造图里的内容；需要看图请让用户换一个支持视觉的模型。）';

/**
 * 检测输出是否陷入「复述循环」（v7.3.0）。
 *
 * 主人的口径：**只有明确陷入循环（例如一直复述一些词）才算良性截断**，
 * 其他停止一律视为恶性打断（要走续写）。这里只做保守判定，宁可漏报也不误伤
 * 正常的重复修辞：
 *  1. 末尾出现周期 2~60 的片段连续重复 ≥6 次；
 *  2. 单字符连续重复 ≥24 次（如满屏 `=====`）；
 *  3. 末尾 48 字符的片段在最近 4000 字符里出现 ≥5 次（非连续复述），
 *     且该片段至少含 6 个不同字符（排除分隔线之类）。
 */
export function detectRepetition(text: string): boolean {
  if (!text || text.length < 240) return false;
  const tail = text.slice(-4000);

  // 规则 1：末尾周期重复
  for (let period = 2; period <= 60; period++) {
    if (tail.length < period * 6) continue;
    const unit = tail.slice(-period);
    if (!unit.trim()) continue;
    let repeats = 1;
    let idx = tail.length - period;
    while (idx >= period && tail.slice(idx - period, idx) === unit) {
      repeats++;
      idx -= period;
      if (repeats >= 6) return true;
    }
  }

  // 规则 2：同一字符超长连发
  const lastChar = tail[tail.length - 1];
  if (lastChar && !/\s/.test(lastChar)) {
    let run = 0;
    for (let i = tail.length - 1; i >= 0 && tail[i] === lastChar; i--) run++;
    if (run >= 24) return true;
  }

  // 规则 3：末尾片段在窗口内反复出现
  const probeLen = 48;
  const probe = tail.slice(-probeLen);
  if (probe.trim().length >= 16) {
    const distinct = new Set(probe.replace(/\s/g, '')).size;
    if (distinct >= 6) {
      let count = 0;
      let from = 0;
      while (from <= tail.length - probeLen) {
        const at = tail.indexOf(probe, from);
        if (at === -1) break;
        count++;
        if (count >= 5) return true;
        from = at + 1;
      }
    }
  }
  return false;
}

/**
 * 把用户消息里的「文件块」切出来（v3.6.4）。
 *
 * 发送时会把选中的文本文件拼成 `【文件：name】\n正文\n【文件结束】`，
 * 消息里保留全文（备份/导出天然带着走），但气泡里只渲染一张卡片，
 * 点开跳独立页面看全文 —— 否则一屏全是 html，翻都翻不动。
 */
export interface ChatFileBlock {
  /** 文件名（可能带「（内容过长已截断）」后缀） */
  name: string;
  /** 文件正文（v6.5.0 起已剥掉系统写的元信息行） */
  body: string;
  /** 头里声明的真实字数（老消息没有，退回 body.length） */
  chars?: number;
  /** 头里声明的真实行数（老消息没有，退回 body 行数） */
  lines?: number;
}

/**
 * v6.5.0：消息里挂载的「提示词块」。
 *
 * 以前挂载的提示词是**裸拼**进正文的（`content` 直接 join），结果气泡里是一堵墙、
 * AI 也分不清哪句是模板哪句是用户临场说的话（真实事故：提示词末尾的「11」被当成
 * 用户的提问）。现在发送时包一层 `【提示词：标题】…【提示词结束】`，气泡里折叠成卡片。
 */
export interface ChatPromptBlock {
  /** 提示词标题 */
  name: string;
  /** 提示词正文 */
  body: string;
}

export type ChatContentSegment =
  | { type: 'text'; text: string }
  | { type: 'file'; block: ChatFileBlock; index: number }
  | { type: 'prompt'; block: ChatPromptBlock; index: number };

/**
 * 文件块 / 提示词块的统一匹配器（v6.5.0）。
 *
 * 兼容三种历史形态：
 * - 老文件块：`【文件：name】\n正文\n【文件结束】`（无元信息，终止符裸写）
 * - 老文件块（元信息混在正文里）：正文首行是 `〔本地副本 …〕`，读取时剥掉
 * - 新文件块：`【文件：name｜113 行｜1067 字｜副本 …】\n正文\n【文件结束：name】`
 *
 * 新格式那条**用反向引用来要求终止符重写文件名**：正文里万一出现一行
 * `【文件结束】` 也不会被提前截断（老格式做不到，只能裸匹配——为了兼容已入库的老消息）。
 * 两条必须新在前，否则新格式会被老规则抢先按裸终止符吃掉。
 */
const BLOCK_RE =
  /【文件：(([^】\n｜]+)｜[^】\n]*)】\n([\s\S]*?)\n【文件结束[:：]\2】|【文件：([^】\n]+)】\n([\s\S]*?)\n【文件结束】|【提示词：([^】\n]+)】\n([\s\S]*?)\n【提示词结束】/g;

/** 老格式里系统塞在正文首行的元信息，展示/计数时剥掉（不能让它算进文件字数） */
const LEGACY_FILE_META_RE = /^〔本地副本[^\n]*〕\n?/;

/** 文件头里的元信息分隔符（新格式：name｜113 行｜1067 字｜副本 …） */
const FILE_HEADER_SEP = '｜';

/** 从文件头里取纯文件名（老格式头里没有分隔符，原样返回） */
function fileDisplayName(raw: string): string {
  const idx = raw.indexOf(FILE_HEADER_SEP);
  return (idx < 0 ? raw : raw.slice(0, idx)).trim() || raw.trim();
}

/** 从文件头的 `113 行` / `1067 字` 字段里取数字（取不到就是 undefined） */
function pickHeaderCount(raw: string, unit: '行' | '字'): number | undefined {
  for (const field of raw.split(FILE_HEADER_SEP)) {
    const m = field.trim().match(/^(\d+)\s*(行|字)$/);
    if (m && m[2] === unit) return Number(m[1]);
  }
  return undefined;
}

/** 按块拆分消息正文（没有块时返回单个 text 段）。 */
export function splitChatFileBlocks(content: string): ChatContentSegment[] {
  if (!content || (!content.includes('【文件：') && !content.includes('【提示词：'))) {
    return content ? [{ type: 'text', text: content }] : [];
  }
  const segments: ChatContentSegment[] = [];
  let cursor = 0;
  let fileIndex = 0;
  let promptIndex = 0;
  BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BLOCK_RE.exec(content)) !== null) {
    if (match.index > cursor) {
      const text = content.slice(cursor, match.index).trim();
      if (text) segments.push({ type: 'text', text });
    }
    if (match[6] !== undefined) {
      segments.push({
        type: 'prompt',
        block: { name: match[6].trim(), body: match[7] ?? '' },
        index: promptIndex++,
      });
    } else {
      // 第 1-3 组是新格式（1=整头 2=文件名 3=正文），第 4-5 组是老格式
      const isNew = match[1] !== undefined;
      const header = isNew ? match[1] : match[4];
      const raw = (isNew ? match[3] : match[5]) ?? '';
      segments.push({
        type: 'file',
        block: {
          name: fileDisplayName(header),
          body: raw.replace(LEGACY_FILE_META_RE, ''),
          chars: pickHeaderCount(header, '字'),
          lines: pickHeaderCount(header, '行'),
        },
        index: fileIndex++,
      });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < content.length) {
    const text = content.slice(cursor).trim();
    if (text) segments.push({ type: 'text', text });
  }
  // 正则没命中（格式被手改过）→ 整体当文本，别把消息吞掉
  return segments.length > 0 ? segments : [{ type: 'text', text: content }];
}

/** 消息里是否有需要折叠成卡片的块（文件 / 提示词） */
export function hasBlockSegments(segments: ChatContentSegment[]): boolean {
  return segments.some(seg => seg.type === 'file' || seg.type === 'prompt');
}

/** 文件块在消息里的字符数展示 */
export function formatCharCount(chars: number): string {
  if (chars >= 10000) return `${(chars / 10000).toFixed(1)} 万字`;
  return `${chars} 字`;
}

/** 因上下文截断而缺失的工具结果占位文本 */
export const TRUNCATED_TOOL_PLACEHOLDER = '(工具结果已因上下文过长被截断)';

/**
 * 补齐「缺结果的 assistant(tool_calls)」：在 `out[assistantIndex]` 之后
 * 追加合成的 tool 响应（工具结果被截断时使用）。
 */
function appendMissingToolResults(
  out: ApiMessage[],
  assistantIndex: number,
  answeredIds: Set<string>,
): void {
  const assistant = out[assistantIndex];
  for (const tc of assistant.tool_calls || []) {
    if (!answeredIds.has(tc.id)) {
      out.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: TRUNCATED_TOOL_PLACEHOLDER,
      });
    }
  }
}

/**
 * 修复消息序列的 tool 配对：
 *  - 丢弃「前置没有对应 tool_calls」的孤儿 tool 消息；
 *  - 为「带 tool_calls 却缺 tool 响应」的 assistant 补合成响应。
 */
export function repairToolPairing(messages: ApiMessage[]): ApiMessage[] {
  const out: ApiMessage[] = [];
  let pendingIds: Set<string> | null = null;
  let pendingAssistantIndex = -1;
  let answeredIds = new Set<string>();

  const flushPending = () => {
    if (pendingIds && pendingAssistantIndex >= 0) {
      appendMissingToolResults(out, pendingAssistantIndex, answeredIds);
    }
  };

  for (const msg of messages) {
    if (msg.role === 'tool') {
      const id = msg.tool_call_id || '';
      // 只有能对上前置 tool_calls 的 tool 消息才保留，否则丢弃（避免 400）
      if (pendingIds && pendingIds.has(id)) {
        out.push(msg);
        answeredIds.add(id);
      }
      continue;
    }

    // 进入下一条非 tool 消息前，先把上一组未响应的 tool_calls 补齐
    flushPending();

    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      out.push(msg);
      pendingAssistantIndex = out.length - 1;
      pendingIds = new Set(msg.tool_calls.map(tc => tc.id));
      answeredIds = new Set();
    } else {
      out.push(msg);
      pendingIds = null;
      pendingAssistantIndex = -1;
      answeredIds = new Set();
    }
  }

  flushPending();
  return out;
}

/**
 * 在保证 tool_calls / tool 配对完整的前提下，截取最近 maxHistory 条消息。
 *
 * 为什么需要：ChatPage 原先直接 `.slice(-22)`。历史里一旦存在 agent loop 产生的
 * `assistant(tool_calls)` + `tool` 消息，切点可能正好把这对切开，于是 tool 消息
 * 失去前置的 tool_calls → 服务端返回 400
 * "Messages with role 'tool' must be a response to a preceding message with 'tool_calls'"。
 * 此孤儿会永久留在会话里，导致后续每条消息都报同样的错。
 *
 * 本函数保证输出序列：
 *  1) 不以孤立的 tool 消息开头；
 *  2) 每个 tool 消息都能找到前面带同 id 的 assistant(tool_calls)；
 *  3) 每个带 tool_calls 的 assistant 后面都有对应的 tool 响应。
 */
export function truncateApiMessagesSafely(
  messages: ApiMessage[],
  maxHistory: number,
): ApiMessage[] {
  let result = repairToolPairing(messages);
  if (maxHistory > 0 && result.length > maxHistory) {
    result = result.slice(result.length - maxHistory);
    // 截断后重跑一次配对修复：丢掉新产生的头部孤儿、补齐被切掉的 tool 响应
    result = repairToolPairing(result);
    // 兜底：确保开头不是孤立的 tool
    let i = 0;
    while (i < result.length && result[i].role === 'tool') i++;
    if (i > 0) result = result.slice(i);
  }
  return result;
}

/* === v3.5.0: 输入框草稿（按会话隔离，localStorage 持久化） ===
 * 独立于聊天会话数据库/备份体系：草稿是高频临时内容，单独存 localStorage
 *（不进云备份/设备互传，参照转盘先例），退出聊天页再回来也不丢。
 */
const CHAT_DRAFTS_KEY = 'yiyan_chat_drafts_v1';

/** 读取全部草稿表（解析失败时容错为空表） */
export function loadChatDrafts(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CHAT_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** 写入某会话的草稿（空文本 → 删除该键，保持存储干净） */
export function saveChatDraft(sessionId: string, text: string): void {
  try {
    const drafts = loadChatDrafts();
    if (text) {
      drafts[sessionId] = text;
    } else if (sessionId in drafts) {
      delete drafts[sessionId];
    } else {
      return;
    }
    localStorage.setItem(CHAT_DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    /* 静默：草稿写入失败不阻塞输入 */
  }
}

/** 删除某会话的草稿（删除会话时清理孤儿） */
export function deleteChatDraft(sessionId: string): void {
  try {
    const drafts = loadChatDrafts();
    if (sessionId in drafts) {
      delete drafts[sessionId];
      localStorage.setItem(CHAT_DRAFTS_KEY, JSON.stringify(drafts));
    }
  } catch {
    /* 静默 */
  }
}

/* ===== 媒体降级（v7.0.0）===== */

/**
 * 判断一条报错像不像「参数/媒体被拒」——不是判决，只是「值得换一种发法再试一次」。
 *
 * 旧代码用 `/400/.test(message)` 一把梭，结果把 TRAE 的 **4001**
 * （param is invalid，真因可能是模型 id / 通道 / 思考档位）也算成
 * 「模型不接受图片」，等于替上游编了个原因。这里只认真正的 400/422，
 * 并且必须带上参数类特征词。
 */
export function looksLikeParamRejection(message: string): boolean {
  const text = message || '';
  // 这些是「请求本身太大/太快/没额度」，换发法没用，别拿它当媒体问题
  if (/context length|maximum context|too many tokens|token limit|rate limit|quota|余额|额度/i.test(text)) {
    return false;
  }
  if (/流内错误（4001）/.test(text)) return true;
  // \b400\b 不会命中 4001（4001 是一个整词），这正是旧代码的病根
  const statusHit = /\b(400|422)\b/.test(text);
  if (!statusHit) return false;
  return /param|invalid|unsupported|not support|content|image|video|media|type/i.test(text) || text.length < 400;
}

/**
 * 从请求里去掉媒体块（图片/视频），保留文字。
 *
 * 只作用于「块数组」形态的消息；字符串消息原样返回。
 * 去掉后如果只剩一个 text 块，退回字符串（部分网关对单块数组也会挑刺）。
 */
export function stripMediaParts(
  messages: ApiMessage[],
  opts: { image?: boolean; video?: boolean },
): ApiMessage[] {
  const stripImage = opts.image === true;
  const stripVideo = opts.video === true;
  if (!stripImage && !stripVideo) return messages;

  return messages.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    const kept = msg.content.filter(part => {
      if (stripImage && part.type === 'image_url') return false;
      if (stripVideo && part.type === 'video_url') return false;
      return true;
    });
    if (kept.length === msg.content.length) return msg;
    if (kept.length === 0) {
      return { ...msg, content: '（媒体块已移除）' };
    }
    if (kept.length === 1 && kept[0]!.type === 'text') {
      return { ...msg, content: (kept[0] as { type: 'text'; text: string }).text };
    }
    return { ...msg, content: kept };
  });
}

/** 请求里还剩哪些媒体（降级前判断该先丢谁） */
export function countMediaParts(messages: ApiMessage[]): { images: number; videos: number } {
  let images = 0;
  let videos = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part.type === 'image_url') images += 1;
      if (part.type === 'video_url') videos += 1;
    }
  }
  return { images, videos };
}