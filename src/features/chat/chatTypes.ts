/**
 * Chat 页面类型定义
 */
import type { ResolvedToolCall } from '@/services/chatBridge';

export type ThinkingEffort = 'high' | 'max';

/**
 * 消息里的图片引用（v3.5.3）
 *
 * 只存路径，不存 base64 —— chat_sessions.messages 是整段 JSON 存 TEXT，
 * 塞 base64 会让会话表迅速膨胀，且每次流式落库都要重写一遍。
 * 发送给模型时再按路径读文件、按需压缩（见 attachmentService.readChatImageForModel）。
 */
export interface ChatImage {
  /** 原图相对路径（v6.3.0 起大小与格式按原图策略：≤10MB 原样存，可能是 .jpg/.png/.webp） */
  path: string;
  /** 缩略图相对路径（长边≤720） */
  thumbPath: string;
  mimeType: string;
}

/**
 * 消息里的视频引用（v6.3.0）
 *
 * 与图片同一套思路：只存路径，字节在 chat-files/ 里。
 * `inlined` 记录「这一条到底有没有真把视频内容发给模型」——
 * 超过内联上限时会退化成「只发首帧」，界面上必须说清楚，
 * 否则用户会以为模型看过整段视频。
 */
export interface ChatVideo {
  /** chat-files/<sessionId>/xxx.mp4 */
  path: string;
  name: string;
  /** 原始字节数 */
  size: number;
  mimeType: string;
  /** 首帧海报（chat-images/<sessionId>/xxx_poster.jpg） */
  posterPath?: string;
  /** 是否已把完整视频内联进请求体 */
  inlined?: boolean;
}

/** 尚未发送的图片（还停在内存里，未落盘；preview 为压缩后的 dataURL） */
export interface PendingChatImage {
  id: string;
  base64: string;
  mimeType: string;
  /** 长边 400 的 dataURL，仅用于输入区预览条 */
  preview: string;
}

/**
 * 尚未发送的视频（v6.3.0）
 *
 * 视频不做预压缩：WebView 里没有可用的转码器，硬压只会更糊。
 * 选择时只记文件与元信息，发送时才落地 + 决定「内联」还是「只发首帧」。
 */
export interface PendingChatVideo {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  /** 原始 File（发送时落地/内联用） */
  file?: File;
  /** 首帧海报 dataURL（选择时抽，只在内存里） */
  poster?: string;
  /**
   * 关键帧 dataURL 列表（v7.0.0，通常 4 张，8%/34%/60%/86%）。
   *
   * 发送时这些帧会以 image_url 块真正发给模型 —— `video_url` 是非标准字段，
   * SOLO 通道会静默丢弃，只有帧是各通道都认的。poster 仍然取第一帧。
   */
  frames?: string[];
  /** 视频时长（毫秒），拿不到就不显示 */
  durationMs?: number;
}

/**
 * 尚未发送的文本文件（v3.6.3，v4.2.0 加原始 File 引用）
 *
 * 发送时两件事同时发生：
 * - 内容（可能只贴开头，见 buildChatFileBlock）拼进 user 消息正文
 * - 原始字节落一份到 chat-files/<sessionId>/，消息里给出路径，
 *   AI 可以用 copy_file 原样搬进作品（不用重打内容）
 */
export interface PendingChatFile {
  id: string;
  name: string;
  /** 原始字节数（展示用） */
  size: number;
  text: string;
  /** 读取时是否因超长被截断 */
  truncated: boolean;
  /** 原始 File（发送时落地用；只在内存里，不落库） */
  file?: File;
  /** 已落地的本地副本路径（chat-files/…） */
  cachePath?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  reasoningContent?: string;  // 思维链内容
  timestamp: number;
  isThinking?: boolean;
  thinkingEffort?: ThinkingEffort;
  model?: string;  // 该消息使用的模型

  /** 用户消息随附的图片（v3.5.3；只有 role='user' 会用） */
  images?: ChatImage[];

  /** 用户消息随附的视频（v6.3.0；只有 role='user' 会用） */
  videos?: ChatVideo[];

  /** assistant 触发工具调用时的原始 tool_calls（OpenAI 结构，用于重建 apiMessages） */
  toolCalls?: ResolvedToolCall[];
  /** 工具执行结果摘要（UI 展示用，与 toolCalls 一一对应） */
  toolCallResults?: { name: string; success: boolean; summary: string }[];
  /** role='tool' 时关联的 tool_call_id（用于重建 apiMessages） */
  toolCallId?: string;
  /** role='tool' 时对应的工具名（v3.6.5：用于把文件类结果渲染成可点卡片） */
  toolName?: string;
  /**
   * v7.3.0：工具产出的图片（view_image 用），随 tool 消息一起存进会话。
   *
   * 以前这些图只活在当轮 loopMessages 里，下一轮重建上下文就丢了 →
   * 模型以为没看过图（重复调 view_image）+ 前缀少了几块图 → 缓存不命中。
   * 重建 apiMessages 时会在连续的 tool 消息之后合并成一条 user 多模态消息，
   * 与 loop 内的发送形态保持逐字节一致。
   */
  toolMedia?: Array<{ dataUrl: string; label?: string }>;

  /**
   * 危险操作等待用户确认（删除类工具）。
   * 以独立消息渲染成「确认 / 取消」按钮，用户点击后状态变为 approved / rejected，
   * agent loop 拿到结果才继续。
   */
  confirmRequest?: {
    id: string;
    toolName: string;
    summary: string;
    status: 'pending' | 'approved' | 'rejected';
    /** 可选：确认内容的预览（如 Soul 新版全文），在卡片内折叠展示 */
    preview?: string;
  };

  /**
   * v7.0.2：只给眼睛看、不进上下文的本地消息。
   *
   * 用于「⚠️ 流内错误（4011）…」这类**客户端自己生成**的提示：
   * 它不是模型说过的话，塞回 messages 会污染上下文（模型会以为自己上一条就回了这个），
   * 还会白烧 token。主人明确要求：报错信息不要发给 AI。
   * 重建请求时（buildApiMessage）遇到 localOnly 直接丢弃，历史照旧显示。
   */
  localOnly?: boolean;

  /**
   * 2026-12-24：后台任务回执消息（role 仍是 user，发给模型时就是普通文本消息）。
   *
   * 只影响界面展示（渲染成轻卡片而不是用户气泡）；拼进 API 历史时与普通
   * `role:'user'` 纯文本消息逐字节一致，不破坏前缀缓存。
   * 目前用于 draw_image 后台绘制完成回执（尾部追加，不改旧消息）。
   */
  systemNotice?: boolean;
}

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  /** 消息条数（摘要态用；完整会话里等于 messages.length） */
  messageCount?: number;
  createdAt: number;
  updatedAt: number;
  model?: string;  // 对话级模型覆盖（留空则用全局默认）
  mcpEnabledTools?: string[];  // 该对话启用的 MCP 工具
  mcpSearchResults?: SearchSelectedResult[];  // MCP 搜索结果选择
  /** 该对话的深度思考开关（v2.11.0 对话级持久化：切走/退出重进不丢失） */
  thinkingEnabled?: boolean;
  /** 该对话的思考强度（v2.11.0 对话级持久化） */
  thinkingEffort?: ThinkingEffort;
  /**
   * 上下文压缩记录（v5.6.0）
   *
   * 只有聊到接近窗口上限（90%）时才做一次：把较早的对话压成一段摘要，
   * 之后请求只带「摘要 + 最近若干轮」。摘要持久化，前缀从此稳定，缓存照样命中。
   */
  compaction?: {
    at: number;
    /** AI 产出的摘要正文 */
    summary: string;
    /** 被摘要掉的消息条数（展示用） */
    coveredCount: number;
    /** 分界消息 id：这条（含）之前的内容都已在摘要里 */
    upToMsgId: string;
  };
}

export interface SearchSelectedResult {
  entryId: string;
  content: string;
  source?: string;
}