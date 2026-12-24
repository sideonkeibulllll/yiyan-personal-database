/**
 * Chat 页面 v3 — DeepSeek 风格对话界面
 * 
 * 功能：
 * 1. 多轮连续对话 + 历史会话管理（localStorage）
 * 2. 流式响应（SSE）— 分别处理 reasoning_content（思维链）和 content（正文）
 * 3. Markdown 渲染
 * 4. 重命名对话
 * 5. 深度思考模式 + 思考强度控制（high/max）
 * 6. 对话分叉
 * 7. 每个对话可选独立模型（覆盖全局默认）
 * 8. MCP Bridge 按需注入 — 不每轮发送
 * 9. MCP 搜索结果半页选择器
 * 10. 工具调用在流式结束后解析执行
 *
 * 子组件与工具模块已拆分：
 * - components/：左侧栏、头部、消息列表、输入区
 * - chatTypes / chatUtils / chatStream / chatExport：类型、工具函数、流式请求、图片导出
 */

import { useState, useRef, useEffect, useCallback, useMemo, Fragment } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useSettingsStore } from '@/stores/settingsStore';
import {
  buildToolsPayload,
  accumulateToolCallDeltas,
  parseToolArguments,
  executeToolCall,
  formatToolResultMessage,
  formatToolResultForUI,
  DANGEROUS_TOOLS,
  describeToolAction,
  describeToolPreview,
  MEMORY_TOOLS,
  WORK_PARAM_BY_TOOL,
  type ResolvedToolCall,
  type ToolResult,
} from '@/services/chatBridge';
import { getMemoryPromptSection } from '@/services/aiMemory';
import { composePromptText, touchPromptUse } from '@/services/promptLibrary';
import { visibleMcpGroups } from '@/services/mcpGroups';
import { renderSoulPortrait } from '@/services/soulFacts';
import { localDateKey } from '@/utils/localDate';
import { supportsVision, recordProbe, videoCapability, imageCapability } from '@/utils/modelCapability';
import { getDatabase } from '@/services/database';
import { getTodoDatabase } from '@/services/todoDatabase';
import { EntryPickerPanel } from '@/components/EntryPickerPanel';
import { IconBack, IconMore, IconPlus, IconTrash, IconShare, IconCheck, IconClose, IconChevronDown, IconTool, IconClipboard, IconMessage, IconBrain, IconDatabase } from '@/components/icons';
import type { Entry, Todo, AIProviderId } from '@/types';
import {
  loadChatSessionSummaries,
  loadChatSession,
  saveChatSession as saveSessionDb,
  updateChatSessionMeta,
  deleteChatSession as deleteSessionDb,
} from '@/services/chatSessionService';
import type { ChatSessionSummary } from '@/services/types';
import {
  pickImages,
  takePhoto,
  pickChatFiles,
  isTextLikeFile,
  readTextFile,
  docKindOf,
  readDocumentFile,
  CHAT_FILE_MAX_CHARS,
  CHAT_FILES_TOTAL_MAX_CHARS,
  saveChatImage,
  readChatImageForModelCached,
  deleteChatImageDir,
  buildChatFileBlock,
  extractVideoPoster,
  extractVideoFrames,
  saveChatVideoPoster,
} from '@/services/attachmentService';
import { saveChatUpload, saveChatVideo, copyIntoUploads, VIDEO_UPLOAD_MAX_BYTES } from '@/services/chatUploads';
import { Capacitor } from '@capacitor/core';
import { loadSessionsSync, createId, generateTitle, buildModelOptions, parseModelValue, truncateApiMessagesSafely, loadChatDrafts, saveChatDraft, deleteChatDraft, buildUserMessageContent, stripMediaParts, looksLikeParamRejection, detectRepetition, formatToolImageNote, TOOL_IMAGE_UNSUPPORTED_NOTE } from './chatUtils';
import type { ApiMessage, ApiContentPart } from './chatUtils';
import { bindWorkSession, clearCurrentWork, getCurrentWork, setCurrentWork } from '@/services/workContext';
import type { ChatMessage, ChatSession, ChatImage, ChatVideo, PendingChatImage, PendingChatVideo, PendingChatFile, SearchSelectedResult, ThinkingEffort } from './chatTypes';
import { streamChatCompletion } from './chatStream';
import {
  getActiveChatStream,
  getActiveChatSessions,
  setActiveChatStream,
  subscribeChatStream,
  publishChatRunMessages,
  getChatRunMessages,
  subscribeChatRunMessages,
} from './chatRuntime';
import { getContextBudget, estimateTokens } from '@/utils/modelContext';
import { getSessionUsage, recordSessionUsage, clearSessionUsage, type SessionUsage } from './chatUsage';
import { maybeCompact, applyCompaction } from './chatCompact';
import { fetchAllCredits } from '@/services/aiProviders/trae';
import {
  takeDrawReceipts,
  formatDrawReceiptMessage,
  subscribeDrawJobs,
  hasActiveDrawJobs,
  hasUndeliveredDrawReceipts,
} from '@/services/drawJobs';

/** 上次打开的会话 id（v3.6.9：从文件页/全文页返回时用来恢复对话） */
const LAST_CHAT_SESSION_KEY = 'yiyan_chat_last_session_v1';

/** 会话摘要 → UI 会话（messages 先空着，切到时再按需加载） */
function summaryToChatSession(summary: ChatSessionSummary): ChatSession {
  return {
    id: summary.id,
    title: summary.title,
    messages: [],
    messageCount: summary.messageCount,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    model: summary.model,
    mcpEnabledTools: summary.mcpEnabledTools,
    mcpSearchResults: summary.mcpSearchResults,
    thinkingEnabled: summary.thinkingEnabled,
    thinkingEffort: summary.thinkingEffort,
  };
}

/**
 * 把「数据库摘要快照」合并进「内存里那份列表」（v7.0.1）
 *
 * 为什么不能直接用快照替换：
 *  - 新建的对话是**先有内存、后有落库**的（saveSessionDb 是异步的，Android 走
 *    原生 SQLite 桥更慢）。如果期间来一次摘要刷新（进页面 / 别处流结束），
 *    旧快照里没有这条会话 → 整表替换就把它从侧栏抹掉，看着像「新建没生效」，
 *    退出页面重进（那时已落库）才又出现。主人报的就是这个。
 *  - 所以规则是：**快照为主，但内存里已有、快照里没有的一律保留**；
 *    已经加载过正文的会话，正文不能被摘要（messages 为空）顶掉。
 *  - 最后按 updatedAt 倒序 —— 刚动过的对话一定在最上面，不用翻。
 */
function mergeSummarySnapshot(
  summaries: ChatSessionSummary[],
  local: ChatSession[],
): ChatSession[] {
  const merged = new Map<string, ChatSession>();
  for (const summary of summaries) merged.set(summary.id, summaryToChatSession(summary));
  for (const session of local) {
    const fromDb = merged.get(session.id);
    if (!fromDb) {
      // 内存里有、库里还没有（刚新建 / 刚发完还没写进去）→ 保留
      merged.set(session.id, session);
      continue;
    }
    if (session.messages.length > 0) {
      merged.set(session.id, {
        ...fromDb,
        messages: session.messages,
        messageCount: session.messages.length,
        updatedAt: Math.max(fromDb.updatedAt, session.updatedAt),
      });
    }
  }
  return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * 上一次启用过的工具（v5.2.1）
 *
 * v3.6.0 定的是「新对话的工具永远从零开始」，理由是分组只该由人显式开启。
 * 但实际用下来，常开的就那几组 —— 每开一个对话重走一遍「+ → 工具 → 点组」
 * 才是真正的负担。所以改成：新对话继承"你上一次显式选过的那一组"，
 * 不继承任何默认值。想关就在输入框上方那排 chip 上点一下。
 */
const LAST_MCP_TOOLS_KEY = 'yiyan_chat_last_mcp_tools_v1';

function readLastMcpTools(): string[] {
  try {
    const raw = localStorage.getItem(LAST_MCP_TOOLS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function rememberMcpTools(tools: string[]): void {
  try {
    if (tools.length > 0) localStorage.setItem(LAST_MCP_TOOLS_KEY, JSON.stringify(tools));
    else localStorage.removeItem(LAST_MCP_TOOLS_KEY);
  } catch {
    /* 存不下就算了，只是少一次便利，不影响工具本身 */
  }
}

/** 数据库类工具共用一把锁（Capacitor SQLite 并发写收益不大，串行最稳） */
const DB_TOOL_NAMES = new Set([
  'create_card', 'search_cards', 'list_tags', 'list_groups', 'edit_card', 'star_card',
  'edit_group', 'edit_tags', 'link_cards', 'get_card_links', 'delete_card',
  'create_todo', 'search_todos', 'get_today_todos', 'complete_todo', 'edit_todo', 'delete_todo',
  'list_todo_tags', 'create_todo_tag', 'update_todo_tag', 'delete_todo_tag',
  'search_memos', 'read_memo', 'create_memo', 'append_memo', 'update_memo', 'delete_memo',
  'save_ai_memory', 'list_ai_memories', 'update_ai_memory', 'delete_ai_memory',
  'update_soul', 'list_soul_facts', 'list_prompts', 'get_prompt', 'save_prompt',
]);

/**
 * 并行执行的资源键：同键串行、不同键并行。
 *
 * - 同文件读/写：文件键相同 → 按发起顺序串行（读后写、写后读都不会反过来）；
 * - 不同文件写：键不同 → 并行；
 * - list_files / search_in_work / check_work_assets：作品树键，和单文件写不冲突
 *   （同轮同时搜+写时看到旧内容是允许的，AI 应自己分轮）；
 * - 数据库工具：共用 db 键；联网工具每次独立键，可并行。
 */
function toolResourceKeys(
  toolName: string,
  args: Record<string, unknown>,
  index: number,
  sessionId?: string,
): string[] {
  const work = typeof args.work === 'string' ? args.work.trim() : '';
  const toWork = typeof args.to_work === 'string' ? args.to_work.trim() : '';
  const current = work || toWork || getCurrentWork(sessionId);
  const cleanPath = (path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '');
  const fileKey = (path: string) => `work:${current}:file:${cleanPath(path)}`;
  const treeKey = (name = current) => `work:${name}:tree`;
  const path = typeof args.path === 'string' ? args.path.trim() : '';

  switch (toolName) {
    case 'list_files':
    case 'search_in_work':
    case 'check_work_assets':
    case 'set_cover':
    case 'build_catalog':
      return [treeKey()];
    case 'read_files':
    case 'write_files': {
      const files = Array.isArray(args.files) ? args.files : [];
      const keys = files
        .map(file => (file && typeof file === 'object' && typeof (file as { path?: unknown }).path === 'string'
          ? fileKey(String((file as { path: string }).path))
          : ''))
        .filter(Boolean);
      return keys.length > 0 ? Array.from(new Set(keys)) : [`${treeKey()}:multi:${index}`];
    }
    case 'read_file':
    case 'write_file':
    case 'write_image':
    case 'delete_file':
    case 'edit_file':
    case 'view_image':
      return [path ? fileKey(path) : `${treeKey()}:file:${index}`];
    case 'copy_file': {
      const fromWork = typeof args.from_work === 'string' ? args.from_work.trim() : '';
      const keys = new Set<string>([treeKey(toWork || current)]);
      const files = Array.isArray(args.files) ? args.files : [];
      for (const file of files) {
        if (file && typeof file === 'object' && fromWork) {
          const p = (file as { path?: unknown }).path;
          if (typeof p === 'string') keys.add(`work:${fromWork}:file:${cleanPath(p)}`);
        }
      }
      return Array.from(keys);
    }
    case 'render_music': {
      const keys = new Set<string>([`${treeKey()}:music:${index}`]);
      const scorePath = typeof args.scorePath === 'string' ? args.scorePath.trim() : '';
      if (scorePath) keys.add(fileKey(scorePath));
      const output = typeof args.output === 'string' ? args.output.trim() : '';
      if (output) keys.add(fileKey(output));
      return Array.from(keys);
    }
    case 'draw_image':
      return [path ? fileKey(path) : `${treeKey()}:draw:${index}`];
    case 'create_work':
      return [treeKey(typeof args.name === 'string' ? args.name.trim() : current)];
    case 'rename_work':
      return [
        treeKey(typeof args.name === 'string' ? args.name.trim() : current),
        treeKey(typeof args.new_name === 'string' ? args.new_name.trim() : current),
      ];
    case 'delete_work':
      return [treeKey(typeof args.name === 'string' ? args.name.trim() : current)];
    case 'read_upload':
      return [`upload:${typeof args.path === 'string' ? args.path : index}`];
    case 'web_search':
    case 'web_fetch':
      return [`web:${index}`];
    default:
      return [DB_TOOL_NAMES.has(toolName) ? 'db' : `tool:${index}`];
  }
}
/**
 * 在「发出去执行之前」把当前作品固化到 args 里。
 *
 * 并行执行时全局 currentWork 可能被别的调用改掉；先固化既能保证资源键和实际
 * 执行的是同一个作品，也符合「后一个显式 work 覆盖前一个」的规则。
 */
function applyWorkContextToArgs(
  toolName: string,
  args: Record<string, unknown>,
  sessionId?: string,
): Record<string, unknown> {
  const workParam = WORK_PARAM_BY_TOOL[toolName];
  if (!workParam) return args;
  const explicit = typeof args[workParam] === 'string' ? String(args[workParam]).trim() : '';
  if (explicit) {
    // v6.3.0：显式写在会话上 —— 后台 loop 跑到一半用户切成别的对话，也不会写错地方
    setCurrentWork(explicit, sessionId);
    return args;
  }
  const current = getCurrentWork(sessionId);
  return current ? { ...args, [workParam]: current } : args;
}

import { ChatSidebar } from './components/ChatSidebar';
import { ChatMessageList } from './components/ChatMessageList';
import { ChatInputArea } from './components/ChatInputArea';
import './ChatPage.css';

/**
 * 单条视频内联给模型的上限（v6.3.0）。
 *
 * 内联要把整段 mp4 编成 base64 塞进请求体（体积 ×1.33），12MB 的片子
 * 已经接近 16MB 的请求体，再大基本必被网关/服务端拒。超过这条线不硬发，
 * 改成「首帧 + 路径」——模型知道画面是什么，完整文件也还在本地。
 */
const VIDEO_INLINE_MAX_BYTES = 12 * 1024 * 1024;

/** token 数显示：28500 → 28.5k，1200000 → 1.2M */
function fmtTokens(n: number | undefined | null): string {
  if (n === undefined || n === null || !Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/* === Component === */
export function ChatPage() {
  const settings = useSettingsStore(state => state.settings);

  const [sessions, setSessions] = useState<ChatSession[]>(() => loadSessionsSync());
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  /** 正在按需加载某个会话的 messages（摘要态切到详情时） */
  const [sessionLoading, setSessionLoading] = useState(false);
  const [input, setInput] = useState('');
  /** v3.5.3: 待发送图片（只在内存里，发送时才落盘 —— 选完不发的不会留垃圾文件） */
  const [pendingImages, setPendingImages] = useState<PendingChatImage[]>([]);
  /** v3.6.3: 待发送文本文件（内容发送时拼进正文，不落盘） */
  const [pendingFiles, setPendingFiles] = useState<PendingChatFile[]>([]);
  /** v6.3.0: 待发送视频（发送时才落盘）：mp4/mov/webm，带首帧海报 */
  const [pendingVideos, setPendingVideos] = useState<PendingChatVideo[]>([]);
  /** v3.5.0: 输入撤销栈版本号（栈本体在 refs，用它触发按钮可用态刷新） */
  const [historyVersion, setHistoryVersion] = useState(0);
  /** v6.3.1: 正在跑 agent loop 的会话集合（不再只允许一条） */
  const [runningIds, setRunningIds] = useState<Set<string>>(() => new Set());
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /** v7.0.1：每次「新建对话 / 新会话发出第一条」+1，侧栏据此把列表滚回顶部（新行一定看得见） */
  const [historyTopSignal, setHistoryTopSignal] = useState(0);
  const [isMobile, setIsMobile] = useState(() => window.innerWidth < 768);
  /** v4.3.0: 删除轮次后的 5 秒撤销快照（含删除前的完整 messages） */
  const [turnUndo, setTurnUndo] = useState<{ sessionId: string; prev: ChatMessage[]; count: number } | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  // 思考模式
  const [thinkingEnabled, setThinkingEnabled] = useState(false);
  const [thinkingEffort, setThinkingEffort] = useState<ThinkingEffort>('high');

  // MCP 状态
  const [mcpEnabled, setMcpEnabled] = useState(false);
  const [mcpSearchOpen, setMcpSearchOpen] = useState(false);
  const [mcpSearchResults, setMcpSearchResults] = useState<Entry[]>([]);
  const [mcpSearchQuery, setMcpSearchQuery] = useState('');
  const [mcpSearchTagFilter, setMcpSearchTagFilter] = useState('');
  const [mcpSearchGroupFilter, setMcpSearchGroupFilter] = useState('');
  const [mcpSelectedIds, setMcpSelectedIds] = useState<Set<string>>(new Set());
  const [mcpPickerOpen, setMcpPickerOpen] = useState(false);
  const [mcpPickerMode, setMcpPickerMode] = useState<'entry' | 'todo'>('entry');
  // 已激活的 MCP 类型（一次性，发送后清空）
  const [mcpActiveTools, setMcpActiveTools] = useState<string[]>([]);

  /* === v3.6.0: 提示词挂载（只存 id，正文发送时才从库里取 → 改库即时生效） === */
  const [promptPickerOpen, setPromptPickerOpen] = useState(false);
  const [attachedPromptIds, setAttachedPromptIds] = useState<string[]>([]);
  /** 已挂载的条目（库里被删掉的会自动从这里消失） */
  const attachedPrompts = useMemo(() => {
    const library = settings.ai.promptLibrary ?? [];
    return attachedPromptIds
      .map(id => library.find(p => p.id === id))
      .filter((p): p is NonNullable<typeof p> => !!p)
      .map(p => ({ id: p.id, title: p.title, content: p.content }));
  }, [attachedPromptIds, settings.ai.promptLibrary]);
  /** Chat 面板要显示的 MCP 分组（隐藏组不出现） */
  const mcpGroups = useMemo(() => visibleMcpGroups(settings.ai.mcpGroups), [settings.ai.mcpGroups]);

  // 重命名
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // 模型选择
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  /** 顶条 ⋯ 菜单 */
  const [opsMenuOpen, setOpsMenuOpen] = useState(false);
  /** 顶条底色：滚过开头才浮现 */
  const [barScrolled, setBarScrolled] = useState(false);
  /** 是否已经离开底部（决定要不要出「回到底部」小钮） */
  const [atBottom, setAtBottom] = useState(true);
  /** v5.6.0：上下文额度面板（⋮ 菜单里的「上下文额度 xx%」） */
  const [usageOpen, setUsageOpen] = useState(false);
  const [usageInfo, setUsageInfo] = useState<SessionUsage | null>(null);
  /** v5.6.0：正在做一次 AI 上下文压缩（到上限才会出现） */
  const [compactingContext, setCompactingContext] = useState(false);
  /** v5.6.0：压缩抖动保护（连续几次「压完立刻又满」就不再压，避免烧 token） */
  const compactThrashRef = useRef<{ count: number; at: number; warned: boolean }>({ count: 0, at: 0, warned: false });
  /** v5.6.0：TRAE 积分余额（额度面板里点开时查一次，5 分钟内不重复请求） */
  const [traeCredits, setTraeCredits] = useState<number | null>(null);
  const creditsFetchedAtRef = useRef(0);

  // 余额查询
  const [balanceInfo, setBalanceInfo] = useState<{
    currentBalance: number | null;
    lastBalance: number | null;
    isQuerying: boolean;
  }>({ currentBalance: null, lastBalance: null, isQuerying: false });

  // === 任务 2 新增状态 ===
  // 条目选择器面板（上传按钮触发）
  const [entryPickerOpen, setEntryPickerOpen] = useState(false);
  const [pickerSelectedIds, setPickerSelectedIds] = useState<Set<string>>(new Set());
  // e.2: 「最近」勾选项
  const [recentPickerEnabled, setRecentPickerEnabled] = useState(false);
  // 从 QuickMenu「就此内容谈话」跳转来的初始条目
  const [pickerInitialEntryId, setPickerInitialEntryId] = useState<string | undefined>(undefined);
  // “特殊状态”返回按钮：指示从其他页面跳入且未完成对话
  const [returnTarget, setReturnTarget] = useState<string | null>(null);

  // === 分享/选中模式（导出为图片）===
  const [selectMode, setSelectMode] = useState(false);
  const [selectedMsgIds, setSelectedMsgIds] = useState<Set<string>>(new Set());
  const [isExporting, setIsExporting] = useState(false);
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  // 从 QuickMenu「就此内容谈话」跳转处理 + 预备列表消费
  // v2.6.3: 预备列表**不再依赖 entryId** —— 此前只有带 entryId 进来才会读取，
  // 导致「只加了预备、然后直接点底部导航进 Chat」时预备永远不生效。
  useEffect(() => {
    const entryId = searchParams.get('entryId');
    const from = searchParams.get('from');
    const PREPARED_KEY = '__yiyan_prepared_entry_ids__';
    const prepared: string[] = (window as any)[PREPARED_KEY] || [];

    if (!entryId && prepared.length === 0) return;

    if (entryId) setPickerInitialEntryId(entryId);
    const allIds = new Set<string>([...(entryId ? [entryId] : []), ...prepared]);
    setPickerSelectedIds(allIds);
    setEntryPickerOpen(true);
    if (from) {
      setReturnTarget(from);
    }
    // 注意：预备列表在发送对话后清除（handleSend finally 中，且仅当本次确实消费过）
  }, [searchParams]);

  // e.2: 「最近」勾选项 — 自动选中最近 N 条
  const handleRecentPickerToggle = useCallback(async (enabled: boolean) => {
    setRecentPickerEnabled(enabled);
    if (enabled) {
      const count = settings.ai.recentPickerCount ?? 30;
      const db = await getDatabase();
      // 最近 N 条直接走 LIMIT 查询
      const recentIds = (await db.getRecentEntries(count)).map(e => e.id);
      setPickerSelectedIds(new Set(recentIds));
    } else {
      setPickerSelectedIds(new Set());
    }
  }, [settings.ai.recentPickerCount]);

  // === 任务 2：上传按钮处理 ===
  const handleUploadClick = useCallback(() => {
    setPickerInitialEntryId(undefined);
    setEntryPickerOpen(true);
  }, []);

  // 返回按钮（特殊状态栏）
  const handleReturnBack = useCallback(() => {
    if (returnTarget) {
      navigate(returnTarget);
    } else {
      navigate(-1);
    }
    setReturnTarget(null);
  }, [returnTarget, navigate]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /** v6.3.1：按会话存 abort controller —— 并行时不能互相顶掉 */
  const abortRefs = useRef<Map<string, AbortController>>(new Map());
  /**
   * 当前组件自己发起的流（用来区分「别的页面/后台」的流）。
   *
   * v6.5.0：从单个 boolean 改成按会话记。并行对话下 boolean 会被「另一条先结束」
   * 提前置回 false，于是自己这条结束时误判成「别人的流」，走去重载会话列表——
   * 中途会闪一下（列表被换成一堆 messages: [] 的空壳），滚动位置被打回顶部。
   */
  const streamingOwnRef = useRef<Set<string>>(new Set());
  /** 当前会话是否有一条不属于本组件的后台流在跑（v3.6.4） */
  const [externalBusy, setExternalBusy] = useState(false);
  /* v6.3.0：切对话 = 切工作区。
   * 绑定之后，getCurrentWork() / 工具补 work 参数 / 系统提示里的「当前作品」
   * 读到的都是这条对话自己的那一份，新建对话从「还没有当前作品」开始。 */
  useEffect(() => {
    bindWorkSession(currentSessionId);
  }, [currentSessionId]);
  /** 危险操作的确认 resolver：confirmId → resolve(approved)。agent loop 停在这里等用户点击 */
  const confirmResolversRef = useRef<Map<string, (approved: boolean) => void>>(new Map());
  // v2.6.3: 本次发送是否实际消费了「预备列表」（决定发送后是否清除）
  const consumedPreparedRef = useRef(false);

  /* === v6.3.1：并行对话 —— isLoading 从「全局一条」改成「这条会话在不在跑」 ===
   *
   * 旧实现的病根是 `const [isLoading, setIsLoading] = useState(false)`：
   * 一个布尔代表全局，于是任何会话在跑都会 `|| isLoading` 直接 return，
   * 别的对话连发都发不出去。加上 chatRuntime 里 `active` 也是单值 ——
   * 新 run 一起就把前一个顶掉并 abort，等于「切会话 = 杀掉上一个」。
   *
   * 现在：runningIds 记住所有在跑的会话；isLoading 只是「当前会话」的投影，
   * setIsLoading 保留同名同签名（不传会话就是当前会话），所以下面几十处调用
   * 一个字都不用改 —— 只有跨会话的几处显式传 sessionId。
   */
  const currentSessionIdRef = useRef<string | null>(currentSessionId);
  useEffect(() => { currentSessionIdRef.current = currentSessionId; }, [currentSessionId]);

  const isLoading = !!currentSessionId && runningIds.has(currentSessionId);
  const setIsLoading = useCallback((value: boolean, sessionId?: string) => {
    const target = sessionId ?? currentSessionIdRef.current;
    if (!target) return;
    setRunningIds(prev => {
      if (prev.has(target) === value) return prev;
      const next = new Set(prev);
      if (value) next.add(target);
      else next.delete(target);
      return next;
    });
  }, []);

  /** isLoading 镜像：供滚动 effect 在不额外触发重跑的前提下读取最新值 */
  const isLoadingRef = useRef(false);
  /** v2026-12-24：后台绘制回执的「空闲自动轮次」标记（值=目标 sessionId） */
  const autoDrawTurnRef = useRef<string | null>(null);
  /** handleSend 的引用（自动轮次 effect 用；避免把 effect 挂到每次都变的 handleSend 依赖上） */
  const handleSendRef = useRef<(() => Promise<void>) | null>(null);
  /** drawJobs 订阅版本号：变化时重渲染工具卡片并检查是否需要自动起一轮 */
  const [drawJobsVersion, setDrawJobsVersion] = useState(0);
  useEffect(() => subscribeDrawJobs(() => setDrawJobsVersion(v => v + 1)), []);
  /** 用户是否停留在消息底部（v3.8.1：只有本就在底部时才吸附，翻上去看历史不被拽回） */
  const stickToBottomRef = useRef(true);
  /** sessions 最新镜像：流式回调需要在 React state 之外读取/更新最新值 */
  const sessionsRef = useRef<ChatSession[]>(sessions);

  /** 摘要态 → 完整会话：只加载被点开的这一条 messages */
  const loadSessionDetail = useCallback(async (id: string): Promise<ChatSession | null> => {
    const detail = await loadChatSession(id);
    if (!detail) return null;
    const ui = detail as unknown as ChatSession;
    const next = sessionsRef.current.map(s => s.id === id
      ? {
          ...s,
          ...ui,
          // v7.0.1：正文读出来是空的但库里有 message_count 时，**不能**把 messageCount 洗成 0。
          // 否则这条正常对话会被判成「空会话」，之后点「新建对话」就被它顶替（列表看着没变化）。
          messageCount: ui.messages.length > 0 ? ui.messages.length : (s.messageCount ?? 0),
        }
      : s
    );
    sessionsRef.current = next;
    setSessions(next);
    return ui;
  }, []);

  /* === v3.5.0: 输入草稿 & 撤销栈（按会话隔离） ===
   * - 草稿：localStorage 按会话 id 存档（切换保留、退出不丢）
   * - 撤销栈：Map<会话 id, {stack,index}>，切换会话各自保留、互不污染
   * - 空态（未选会话）用 '__none__' 作为虚拟会话键 */
  const inputHistoryMapRef = useRef<Map<string, { stack: string[]; index: number }>>(new Map());
  /** 当前撤销栈所属的会话键（用于检测切换，切换轮吞掉压栈） */
  const historySessionRef = useRef<string | null>(null);
  /** input 最新值镜像（退出页面时兜底 flush 草稿） */
  const inputLiveRef = useRef('');
  /** 上一次参与草稿切换的会话 id（null = 空态） */
  const lastDraftSessionRef = useRef<string | null>(null);
  /** 撤销栈的“上次同步值”：判断 input 变化是否要压栈 */
  const inputRefMirror = useRef('');

  /** 取某会话键的输入撤销栈；不存在则以空串为基线初始化 */
  const getHistoryByKey = useCallback((key: string) => {
    let h = inputHistoryMapRef.current.get(key);
    if (!h) {
      h = { stack: [''], index: 0 };
      inputHistoryMapRef.current.set(key, h);
    }
    return h;
  }, []);

  const currentSession = sessions.find(s => s.id === currentSessionId) || null;
  const messages = currentSession?.messages ?? [];
  const currentModel = currentSession?.model || '';

  // v2.5.1: 当前激活的付费提供商（会话未指定模型时的兜底）
  const activeProviderId: AIProviderId = settings.ai.provider || 'deepseek';
  const activeProvider = settings.ai.providers?.[activeProviderId];
  const providerModel = activeProvider?.model || settings.ai.model || 'deepseek-v4-flash';
  const providerBaseURL = activeProvider?.baseURL || settings.ai.baseURL || 'https://api.deepseek.com';
  const providerAPIKey = activeProvider?.apiKey || settings.ai.apiKey || '';

  /**
   * v2.5.1 关键解离：
   * 会话里存的是模型选择器的复合值 `providerId::model`，
   * 选中哪个模型就用**那个提供商**的 baseURL / apiKey，无需回设置页切 provider。
   * 旧会话存的是裸模型名 → parseModelValue 返回 providerId=null，回落当前激活提供商。
   */
  const parsed = parseModelValue(currentModel);
  const isGlmSession = currentModel === '__glm_smart__';
  const useGlm = isGlmSession && !!settings.ai.glm?.enabled;

  // 实际使用的提供商（GLM 场景除外）
  const effectiveProviderId: AIProviderId = parsed.providerId || activeProviderId;
  const effectiveProvider = settings.ai.providers?.[effectiveProviderId];
  const effProviderBaseURL = effectiveProvider?.baseURL || providerBaseURL;
  const effProviderAPIKey = effectiveProvider?.apiKey || providerAPIKey;

  // e.4: 智能GLM处理
  const effectiveModel = useGlm
    ? (settings.ai.glm?.model || 'glm-4-flash')
    : (parsed.model || providerModel);
  const effectiveBaseURL = useGlm
    ? (settings.ai.glm?.baseURL || 'https://open.bigmodel.cn/api/paas/v4')
    : effProviderBaseURL;
  const effectiveAPIKey = useGlm
    ? (settings.ai.glm?.apiKey || '')
    : effProviderAPIKey;

  // v2.5.1: 模型选项按 provider 分组（跨提供商可选）
  const modelOptions = useMemo(() => buildModelOptions(settings.ai), [settings.ai]);

  /* === v5.6.0：上下文额度 ===
   * 分母用「当前通道真实的 prompt 上限」（见 utils/modelContext），不是拍脑袋的固定值。
   * 分子优先用服务端给的 usage（准），没有就按字符估算（够看趋势）。
   */
  const contextBudget = useMemo(
    () => getContextBudget(effectiveProviderId, effectiveModel || currentModel),
    [effectiveProviderId, effectiveModel, currentModel],
  );
  const estimatedContextTokens = useMemo(() => {
    let chars = 0;
    for (const m of messages) chars += (m.content?.length ?? 0) + (m.reasoningContent?.length ?? 0);
    // 中英混合约 0.75 token/字符（中文≈1，英文≈0.3）
    return Math.ceil(chars * 0.75);
  }, [messages]);
  const contextUsedTokens = Math.max(usageInfo?.input ?? 0, estimatedContextTokens);
  const contextPercent = Math.min(
    100,
    Math.round((contextUsedTokens / Math.max(1, contextBudget.promptMax)) * 100),
  );

  /** 打开额度面板时顺手查一次 TRAE 积分（5 分钟缓存；别的 provider 不查） */
  useEffect(() => {
    if (!usageOpen || effectiveProviderId !== 'trae') return;
    if (Date.now() - creditsFetchedAtRef.current < 5 * 60_000) return;
    const raw = effectiveProvider?.apiKey || '';
    if (!raw) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await fetchAllCredits(raw);
        const total = list.reduce((sum, item) => sum + (item.totalBalance || 0), 0);
        if (cancelled) return;
        setTraeCredits(total);
        creditsFetchedAtRef.current = Date.now();
      } catch {
        /* 查不到就不显示这一行，不影响面板其它内容 */
      }
    })();
    return () => { cancelled = true; };
  }, [usageOpen, effectiveProviderId, effectiveProvider?.apiKey]);

  /** 顶条/模型抽屉上显示的模型名：会话钉着一个已下架的模型时也要有话说 */
  const missingSessionModel = !!currentModel && !modelOptions.some(m => m.value === currentModel);
  const currentModelLabel = modelOptions.find(m => m.value === currentModel)?.label
    || (missingSessionModel ? currentModel.split('::').pop() || currentModel : effectiveModel);

  /* === 图片输入（v3.5.3，v3.6.4 去掉能力拦截）===
   * 模型能力靠猜必然出错（硅基 V4-Flash 纯文本、V4.1-Flash 支持视觉），
   * 所以入口不再置灰、不再弹确认：能发就发，服务端不接受时用 400 文案直说。
   */

  /** 是否展示「拍照」：仅 Android 有原生相机（Web 走文件选择器） */
  const showCameraButton = useMemo(
    () => Capacitor.getPlatform() === 'android',
    []
  );

  /** 把 File 读成 base64（不含 data: 前缀） */
  const fileToBase64 = useCallback((file: File): Promise<{ base64: string; mimeType: string }> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const comma = dataUrl.indexOf(',');
        resolve({
          base64: comma >= 0 ? dataUrl.slice(comma + 1) : '',
          mimeType: file.type || 'image/jpeg',
        });
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }, []);

  /** 生成预览用缩略图（长边 400，避免内存里挂一堆原图 dataURL） */
  const makePreview = useCallback(async (base64: string, mimeType: string): Promise<string> => {
    const dataUrl = `data:${mimeType};base64,${base64}`;
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = dataUrl;
      });
      const ratio = Math.min(1, 400 / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * ratio));
      const h = Math.max(1, Math.round(img.height * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return dataUrl;
      ctx.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', 0.75);
    } catch {
      return dataUrl; // 压缩失败就用原图（预览而已）
    }
  }, []);

  const appendPendingImages = useCallback(async (items: { base64: string; mimeType: string }[]) => {
    if (items.length === 0) return;
    const withPreview = await Promise.all(items.map(async it => ({
      id: createId(),
      base64: it.base64,
      mimeType: it.mimeType,
      preview: await makePreview(it.base64, it.mimeType),
    })));
    // 单条消息最多 9 张，超出丢弃（与相册多选上限一致）
    setPendingImages(prev => [...prev, ...withPreview].slice(0, 9));
  }, [makePreview]);

  /** 从相册 / 文件选择器选图 */
  const handlePickImages = useCallback(async () => {
    try {
      const imgs = await pickImages(9);
      await appendPendingImages(imgs);
    } catch (err) {
      console.error('[ChatPage] 选图失败:', err);
      alert('选图失败，请重试');
    }
  }, [appendPendingImages]);

  /** 拍照（仅 Android） */
  const handleTakePhoto = useCallback(async () => {
    try {
      const img = await takePhoto();
      if (img) await appendPendingImages([img]);
    } catch (err) {
      console.error('[ChatPage] 拍照失败:', err);
      alert('拍照失败，请重试');
    }
  }, [appendPendingImages]);

  /** 粘贴图片（桌面端 Ctrl+V） */
  const handlePasteImages = useCallback(async (files: File[]) => {
    try {
      const items = await Promise.all(files.map(f => fileToBase64(f)));
      await appendPendingImages(items.filter(it => it.base64));
    } catch (err) {
      console.error('[ChatPage] 粘贴图片失败:', err);
    }
  }, [fileToBase64, appendPendingImages]);

  const handleRemovePendingImage = useCallback((id: string) => {
    setPendingImages(prev => prev.filter(p => p.id !== id));
  }, []);

  /* === v3.6.3: 选择文件（图片走图片管线，文本读成正文） === */
  const handlePickFiles = useCallback(async () => {
    try {
      const files = await pickChatFiles();
      if (files.length === 0) return;

      const images: { base64: string; mimeType: string }[] = [];
      const texts: PendingChatFile[] = [];
      const videos: PendingChatVideo[] = [];
      const skipped: string[] = [];
      // 已有文件占用的额度也要算进去，避免连选两次突破总量上限
      let usedChars = pendingFiles.reduce((sum, f) => sum + f.text.length, 0);

      for (const file of files) {
        if (file.type.startsWith('image/')) {
          const img = await fileToBase64(file);
          if (img.base64) images.push(img);
          continue;
        }
        /* v6.3.0: 视频单独一条管线
         * 主人的要求：不做「这个模型能不能看视频」的筛选，选得上就正常发出去。
         * 这里只挡两件客观做不到的事：超过 64MB（内存装不下 base64）、读不出字节。
         */
        if (file.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|mkv)$/i.test(file.name)) {
          if (file.size > VIDEO_UPLOAD_MAX_BYTES) {
            skipped.push(`${file.name}（超过 ${Math.round(VIDEO_UPLOAD_MAX_BYTES / 1024 / 1024)}MB，聊天里放不下）`);
            continue;
          }
          // v7.0.0：抽 4 张关键帧。poster 仍是第一帧（列表胶囊用），
          // 发送时 4 帧全部当 image_url 发过去 —— 视频本体走 video_url 是不可靠的。
          const frames = await extractVideoFrames(file, 4);
          const poster = frames[0] ?? (await extractVideoPoster(file));
          videos.push({
            id: createId(),
            name: file.name,
            size: file.size,
            mimeType: file.type || 'video/mp4',
            file,
            poster: poster ?? undefined,
            frames: frames.length > 0 ? frames : undefined,
          });
          continue;
        }
        // PDF / Word / Excel：抽成文本再塞进正文（v3.6.4）
        if (docKindOf(file) !== null) {
          const doc = await readDocumentFile(file, CHAT_FILE_MAX_CHARS);
          if (doc === null) {
            skipped.push(`${file.name}（抽不出文字，可能是扫描版 PDF 或加密文档）`);
            continue;
          }
          if (usedChars + doc.text.length > CHAT_FILES_TOTAL_MAX_CHARS) {
            skipped.push(`${file.name}（超过合计 ${Math.round(CHAT_FILES_TOTAL_MAX_CHARS / 10000)} 万字上限）`);
            continue;
          }
          usedChars += doc.text.length;
          texts.push({ id: createId(), ...doc, file });
          continue;
        }
        if (!isTextLikeFile(file)) {
          skipped.push(`${file.name}（暂不支持这种格式）`);
          continue;
        }
        const parsed = await readTextFile(file, CHAT_FILE_MAX_CHARS);
        if (parsed === null) {
          skipped.push(`${file.name}（读不出文本，可能不是纯文本）`);
          continue;
        }
        if (usedChars + parsed.text.length > CHAT_FILES_TOTAL_MAX_CHARS) {
          skipped.push(`${file.name}（超过合计 ${Math.round(CHAT_FILES_TOTAL_MAX_CHARS / 10000)} 万字上限）`);
          continue;
        }
        usedChars += parsed.text.length;
        texts.push({ id: createId(), ...parsed, file });
      }

      if (images.length > 0) await appendPendingImages(images);
      if (texts.length > 0) setPendingFiles(prev => [...prev, ...texts]);
      if (videos.length > 0) setPendingVideos(prev => [...prev, ...videos].slice(0, 3));
      if (skipped.length > 0) {
        alert(`以下文件没有读入：\n${skipped.join('\n')}\n\n提示：PDF / Word / Excel 需要在原应用里先转成文本。`);
      }
    } catch (err) {
      console.error('[ChatPage] 选择文件失败:', err);
      alert('读取文件失败，请重试');
    }
  }, [appendPendingImages, fileToBase64, pendingFiles]);

  const handleRemovePendingFile = useCallback((id: string) => {
    setPendingFiles(prev => prev.filter(p => p.id !== id));
  }, []);

  const handleRemovePendingVideo = useCallback((id: string) => {
    setPendingVideos(prev => prev.filter(p => p.id !== id));
  }, []);

  // 首次挂载：从数据库异步加载对话历史（覆盖 localStorage 同步初始值）；
  // 并消费「怕了么 → 聊天」来料草稿（v3.3.0：新建对话 + 预填输入框，不自动发送）
  useEffect(() => {
    let mounted = true;
    const consumePendingDraft = (base: ChatSession[]): string | null => {
      const pending = (window as any).__yiyan_pending_chat_draft__ as { text?: string } | undefined;
      if (!pending || typeof pending.text !== 'string' || !pending.text.trim()) return null;
      delete (window as any).__yiyan_pending_chat_draft__;
      // 与「新建对话」同语义：复用已有空会话，否则新建一个
      const emptySession = base.find(s => (s.messageCount ?? s.messages.length) === 0);
      let targetId: string;
      if (emptySession) {
        sessionsRef.current = base;
        setSessions(base);
        setCurrentSessionId(emptySession.id);
        targetId = emptySession.id;
      } else {
        const newSession: ChatSession = {
          id: createId(),
          title: '新对话',
          messages: [],
          messageCount: 0,
          // v5.2.1：和「新建对话」同语义，工具带上一次显式选过的那组
          mcpEnabledTools: readLastMcpTools(),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        const next = [newSession, ...base];
        sessionsRef.current = next;
        setSessions(next);
        setCurrentSessionId(newSession.id);
        saveSessionDb(newSession).catch(() => {});
        targetId = newSession.id;
      }
      // v3.5.0: 预填内容优先于草稿恢复——先同步草稿/撤销栈基线，防「草稿切换 effect」把预填覆盖掉
      lastDraftSessionRef.current = targetId;
      historySessionRef.current = targetId;
      const pendingHist = getHistoryByKey(targetId);
      pendingHist.stack = [pending.text];
      pendingHist.index = 0;
      inputRefMirror.current = pending.text;
      setHistoryVersion(v => v + 1);
      setInput(pending.text);
      return targetId;
    };

    void (async () => {
      try {
        // 先读摘要（不含 messages），再只加载当前会话的正文
        const summaries = await loadChatSessionSummaries();
        if (!mounted) return;
        // v7.0.1：合并而不是替换 —— 进页面瞬间如果有「刚建还没落库」的会话，不能被抹掉
        const base = summaries.length > 0
          ? mergeSummarySnapshot(summaries, sessionsRef.current)
          : sessionsRef.current;
        sessionsRef.current = base;
        setSessions(base);

        const pendingTarget = consumePendingDraft(base);
        // v3.6.9：ChatPage 不读路由里的会话 id，从文件页/全文页「返回上一页」回来时
        // 若没有指定会话，接上上次打开的那个，别把用户丢回空白新对话。
        const savedSessionId = localStorage.getItem(LAST_CHAT_SESSION_KEY);
        const candidate = pendingTarget
          ?? (savedSessionId && base.some(item => item.id === savedSessionId) ? savedSessionId : null)
          ?? base[0]?.id
          ?? null;

        if (candidate) {
          const target = sessionsRef.current.find(s => s.id === candidate);
          if (target && target.messages.length === 0 && (target.messageCount ?? 0) > 0) {
            setSessionLoading(true);
            try {
              await loadSessionDetail(candidate);
            } finally {
              if (mounted) setSessionLoading(false);
            }
            if (!mounted) return;
          }
          setCurrentSessionId(prev => prev ?? candidate);
        }
      } catch {
        if (mounted) consumePendingDraft(sessionsRef.current);
      }
    })();

    return () => { mounted = false; };
  }, [getHistoryByKey, loadSessionDetail]);

  // 记住当前会话（刷新/返回时恢复）
  useEffect(() => {
    if (currentSessionId) {
      try { localStorage.setItem(LAST_CHAT_SESSION_KEY, currentSessionId); } catch { /* 隐私模式忽略 */ }
    }
  }, [currentSessionId]);

  // 监听窗口大小
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // === 分享/选中模式：进入/退出时清理选中状态 ===
  const handleEnterSelectMode = useCallback(() => {
    setSelectedMsgIds(new Set());
    setSelectMode(true);
  }, []);

  const handleExitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedMsgIds(new Set());
  }, []);

  // 切换某条消息的选中状态（仅 user/assistant，跳过 tool 消息）
  const handleToggleSelectMsg = useCallback((msgId: string) => {
    setSelectedMsgIds(prev => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      return next;
    });
  }, []);

  /** 用户点击危险操作确认卡片：resolve 对应的 resolver，让 agent loop 继续 */
  const resolveConfirm = useCallback((confirmId: string, approved: boolean) => {
    const resolver = confirmResolversRef.current.get(confirmId);
    if (resolver) { resolver(approved); return; }
    // v5.6.0：切页卸载后重新挂载 —— resolver 仍活在后台 loop 闭包里，走运行时点它。
    // 老实现只看本组件的 Map，回页点「确认」查的是空表 → 后台永久挂起。
    // v6.3.1：并行后要按会话找（同时可能有好几条流，都得能点）。
    getActiveChatStream(currentSessionId ?? undefined)?.confirm?.(confirmId, approved);
  }, [currentSessionId]);

  // 导出选中的消息为图片（DOM 截图逻辑见 chatExport.ts）
  const handleExportSelected = useCallback(async () => {
    if (selectedMsgIds.size === 0) {
      alert('请先选择要导出的消息');
      return;
    }
    const container = messagesContainerRef.current;
    if (!container) return;

    setIsExporting(true);
    try {
      // 性能优化（v2.4.3）：chatExport 静态引入了 html2canvas（体积较大），
      // 而它只在「导出为图片」时用到，改为点击时按需加载。
      const { exportMessagesToImage } = await import('./chatExport');
      await exportMessagesToImage(container, selectedMsgIds);
    } catch (err) {
      console.error('导出图片失败:', err);
      alert(`导出失败：${(err as Error).message}`);
    } finally {
      setIsExporting(false);
      // 导出后退出选中模式
      setSelectMode(false);
      setSelectedMsgIds(new Set());
    }
  }, [selectedMsgIds]);

  // 切换对话时，从 session 同步已启用的 MCP 工具到本地 state（对话级持久化）
  useEffect(() => {
    const s = sessions.find(s => s.id === currentSessionId);
    setMcpActiveTools(s?.mcpEnabledTools ?? []);
    // 同时同步 MCP 开关状态：有启用工具则视为开
    setMcpEnabled((s?.mcpEnabledTools?.length ?? 0) > 0);
    // v2.11.0: 思考模式同样对话级持久化（切走再切回不丢失）
    setThinkingEnabled(s?.thinkingEnabled ?? false);
    setThinkingEffort(s?.thinkingEffort ?? 'high');
    // v5.6.0：额度面板显示该会话上一次请求的用量（杀进程后也还在）
    setUsageInfo(currentSessionId ? getSessionUsage(currentSessionId) : null);
  }, [currentSessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  // isLoading 镜像同步（供滚动 effect 读取，不进入其依赖数组）
  useEffect(() => { isLoadingRef.current = isLoading; }, [isLoading]);

  /* === v5.6.0 滚动策略：按「用户意图」判定，不再只靠距离 ===
   * v3.8.1 的 stickToBottomRef 有三个洞，实际等于没生效：
   *   1. 监听器绑在 `[]` 上，而消息容器在 sessionLoading 翻转时会整体重建 DOM——
   *      监听器留在被销毁的旧节点上，从此 stick 恒为 true，每次更新都吸底（真凶）；
   *   2. scrollMessagesToBottom() 末尾无条件 stick=true，程序滚一次就自我续期；
   *   3. 阈值 80px 太松 + 不看手势：手指还按着、上滑一小段，都会被拽回去。
   * 现在：
   *   - 只有离底 <= 24px 才恢复吸附；
   *   - 任何用户手势（touch / wheel / 方向键）后 800ms 内禁止自动吸附（冷却）；
   *   - 程序滚动后 120ms 内产生的 scroll 事件不改写锁定状态（防自我续期）；
   *   - 发送 / 切会话 / 点「回到底部」才显式归底。
   */
  const userGestureAtRef = useRef(0);
  const programmaticAtRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  /** v6.5.0：最近一个「有意义的」滚动位置，用于「被归零」时的还原 */
  const lastGoodScrollTopRef = useRef(0);

  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el) return;
    const onScroll = () => {
      // v6.5.0 归零守卫：会话列表被摘要态整表替换 / 容器重挂载时，scrollTop 会被
      // 浏览器夹回 0，正在往上翻的人就被送到最顶端（还得一路划回来）。只要这次归零
      // 既不是手指手势、也不是程序滚动造成的，就还原到上一帧的位置。
      if (el.scrollTop > 8) {
        lastGoodScrollTopRef.current = el.scrollTop;
      } else if (
        lastGoodScrollTopRef.current > 40 &&
        Date.now() - userGestureAtRef.current > 200 &&
        Date.now() - programmaticAtRef.current > 200 &&
        el.scrollHeight > el.clientHeight + 8
      ) {
        el.scrollTop = lastGoodScrollTopRef.current;
        programmaticAtRef.current = Date.now();
        return;
      }
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      setBarScrolled(el.scrollTop > 6);
      setAtBottom(distance <= 24);
      // 程序滚动引发的 scroll 事件不能反过来「证明」用户在底部
      if (Date.now() - programmaticAtRef.current < 120) return;
      stickToBottomRef.current = distance <= 24;
    };
    const onTouchStart = () => { userGestureAtRef.current = Date.now(); };
    const onTouchMove = () => {
      userGestureAtRef.current = Date.now();
      // 手指把内容往下拨（scrollTop 变小）= 在看上面的历史，立即解锁
      if (el.scrollTop < lastScrollTopRef.current - 2) stickToBottomRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
    };
    const onWheel = (e: WheelEvent) => {
      userGestureAtRef.current = Date.now();
      if (e.deltaY < 0) stickToBottomRef.current = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) {
        userGestureAtRef.current = Date.now();
        stickToBottomRef.current = false;
      } else if (['ArrowDown', 'PageDown', 'End'].includes(e.key)) {
        userGestureAtRef.current = Date.now();
      }
    };
    // 挂载时不调 onScroll：此时容器还在顶部、内容可能还没铺开，
    // 距离底部很远会被误判成「用户翻上去了」，于是一进页面就锁死在不吸附。
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('keydown', onKeyDown);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('keydown', onKeyDown);
    };
    // 容器会在加载态切换 / 换会话时重建，必须跟着重新绑定（这正是旧的 `[]` 的坑）
  }, [sessionLoading, currentSessionId]);

  // 切换会话先归底：新会话从最新一条看起（不等 scroll 事件）
  useEffect(() => {
    stickToBottomRef.current = true;
    setAtBottom(true);
    userGestureAtRef.current = 0;
    lastGoodScrollTopRef.current = 0;   // v6.5.0：别拿上一条会话的位置来还原
    requestAnimationFrame(() => {
      const el = messagesContainerRef.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      programmaticAtRef.current = Date.now();
    });
  }, [currentSessionId]);

  // 进入页面 / 会话加载完成后多帧归底：markdown、图片、流式快照会让内容在首帧后继续长高。
  // 只有「仍然吸附 + 用户没有手势」时才滚，避免把正在往上翻的人拽回去。
  useEffect(() => {
    if (sessionLoading) return;
    let cancelled = false;
    const timers: number[] = [];
    const align = (delay: number) => {
      timers.push(window.setTimeout(() => {
        if (cancelled) return;
        if (!stickToBottomRef.current) return;
        if (Date.now() - userGestureAtRef.current < 800) return;
        const el = messagesContainerRef.current;
        if (!el) return;
        el.scrollTop = el.scrollHeight;
        programmaticAtRef.current = Date.now();
      }, delay));
    };
    [0, 50, 150, 300, 600].forEach(align);
    return () => {
      cancelled = true;
      timers.forEach(timer => window.clearTimeout(timer));
    };
  }, [sessionLoading, currentSessionId]);

  // 内容高度变化（图片/代码块加载）时继续跟随；ResizeObserver 比 MutationObserver 安静
  useEffect(() => {
    const el = messagesContainerRef.current;
    const target = el?.firstElementChild;
    if (!el || !target || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!stickToBottomRef.current) return;
      if (Date.now() - userGestureAtRef.current < 800) return;
      el.scrollTop = el.scrollHeight;
      programmaticAtRef.current = Date.now();
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [sessionLoading, currentSessionId]);

  const scrollMessagesToBottom = useCallback((smooth: boolean) => {
    const el = messagesContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      programmaticAtRef.current = Date.now();
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto' });
    }
  }, []);

  // 消息变化：仅当用户在底部 + 手势冷却期已过才吸附。流式用 'auto'（smooth 会和 chunk 打架）
  useEffect(() => {
    if (messages.length === 0) return;   // v6.5.0：空列表时别滚（那一刻容器高度只有欢迎页）
    if (!stickToBottomRef.current) return;
    if (Date.now() - userGestureAtRef.current < 800) return;
    scrollMessagesToBottom(!isLoadingRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  // textarea 自适应
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 120) + 'px';
  }, [input]);

  /* === 会话持久化调度器（性能修复）===
   * 旧实现里流式响应的每个 chunk 都会触发一次 saveSessionDb：整个会话 JSON
   * 序列化 → Capacitor bridge → SQLite 写入，且没有任何节流。对话越长单次
   * 写入越贵，请求在后台堆积，导致流式卡顿、内存膨胀乃至 WebView OOM 闪退。
   * v5.6.0 分三档（流式高频路径已经完全不写库，见 updateSessionMessages）：
   * - 'ui-only'：只刷界面 + 运行时快照（流式每 100ms 的追帧）；
   * - 'debounced'：写库合并为最多 1s 一次（保留给成批修改场景）；
   * - 'immediate'：立即落库（用户消息、tool 结果、错误、停止、结束定稿）。
   */
  const persistTimerRef = useRef<number | null>(null);
  const persistPendingRef = useRef(new Map<string, ChatSession>());

  const flushPendingSessionWrites = useCallback(() => {
    if (persistTimerRef.current !== null) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    if (persistPendingRef.current.size === 0) return;
    const writes = Array.from(persistPendingRef.current.values());
    persistPendingRef.current.clear();
    writes.forEach(s => saveSessionDb(s).catch(() => {}));
  }, []);

  const scheduleSessionWrite = useCallback((session: ChatSession) => {
    persistPendingRef.current.set(session.id, session); // 同会话后写覆盖前写
    if (persistTimerRef.current !== null) return;       // 已有定时器，等它统一 flush
    persistTimerRef.current = window.setTimeout(() => flushPendingSessionWrites(), 1000);
  }, [flushPendingSessionWrites]);

  const persistSessions = useCallback((next: ChatSession[]) => {
    const prevById = new Map(sessionsRef.current.map(s => [s.id, s]));
    sessionsRef.current = next;
    setSessions(next);
    // 只写真正变化的会话；未加载 messages 的摘要只写元信息，绝不覆盖整段 messages
    next.forEach(session => {
      if (prevById.get(session.id) === session) return;
      persistPendingRef.current.delete(session.id);
      const messagesLoaded = session.messages.length > 0 || (session.messageCount ?? 0) === 0;
      if (messagesLoaded) {
        saveSessionDb(session).catch(() => {});
      } else {
        updateChatSessionMeta(session.id, {
          title: session.title,
          model: session.model,
          mcpEnabledTools: session.mcpEnabledTools,
          mcpSearchResults: session.mcpSearchResults,
          thinkingEnabled: session.thinkingEnabled,
          thinkingEffort: session.thinkingEffort,
          updatedAt: session.updatedAt,
        }).catch(() => {});
      }
    });
  }, []);

  /**
   * 更新某会话的消息列表。
   * @param mode 写库模式：'debounced' 用于流式高频路径（最多 1s 合并一次）；
   *             默认 'immediate' 立即落库（低频路径）。
   */
  const updateSessionMessages = useCallback((sessionId: string, msgs: ChatMessage[], mode: 'debounced' | 'immediate' | 'ui-only' = 'immediate') => {
    const next = sessionsRef.current.map(s => s.id === sessionId
      ? { ...s, messages: msgs, messageCount: msgs.length, updatedAt: Date.now() }
      : s
    );
    sessionsRef.current = next;
    setSessions(next);
    // v5.6.0：把快照发布到运行时。页面卸载后 loop 仍然在跑，这里每 100ms 的更新
    // 都留在模块级——回页第一帧直接拿到「正在生成」的内容，而不是等流结束才刷新。
    publishChatRunMessages(sessionId, msgs);
    const updated = next.find(s => s.id === sessionId);
    if (!updated) return;
    if (mode === 'debounced') {
      scheduleSessionWrite(updated);
    } else if (mode === 'immediate') {
      persistPendingRef.current.delete(sessionId); // 立即写为准，丢弃挂起旧版本
      saveSessionDb(updated).catch(() => {});
    }
    // 'ui-only'：只更新界面与运行时快照，不写库。
    // 流式期间每 100ms 把整段会话 JSON.stringify + 原生桥写一次，是安卓 WebView
    // 上的主线程长任务；关键节点（每轮工具执行后 / 结束 / 出错）另有 immediate 落库。
  }, [scheduleSessionWrite]);

  /**
   * v3.8.1：删除「这一轮」对话 —— 从点中的 AI 消息往前找到本轮的用户提问，
   * 连同中间的 tool 结果一起删掉，方便回退重发。
   */
  const handleDeleteTurn = useCallback((msgId: string) => {
    if (isLoadingRef.current || !currentSessionId) return;
    const idx = messages.findIndex(m => m.id === msgId);
    if (idx < 0) return;
    let start = idx;
    while (start > 0 && messages[start].role !== 'user') start -= 1;
    if (messages[start]?.role !== 'user') start = idx; // 异常数据：只删这一条
    const prev = messages;
    const count = idx - start + 1;
    const next = messages.filter((_, i) => i < start || i > idx);
    updateSessionMessages(currentSessionId, next);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setTurnUndo({ sessionId: currentSessionId, prev, count });
    undoTimerRef.current = window.setTimeout(() => setTurnUndo(null), 5000);
  }, [messages, currentSessionId, updateSessionMessages]);

  const handleUndoTurnDelete = useCallback(() => {
    if (!turnUndo || !currentSessionId) return;
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    if (turnUndo.sessionId !== currentSessionId) {
      setTurnUndo(null);
      return;
    }
    // 删除后又发了新消息 / 又删了别的轮次时长度会变，拒绝恢复，避免覆盖新内容
    if (messages.length !== turnUndo.prev.length - turnUndo.count) {
      setTurnUndo(null);
      return;
    }
    updateSessionMessages(currentSessionId, turnUndo.prev);
    setTurnUndo(null);
  }, [turnUndo, currentSessionId, messages.length, updateSessionMessages]);

  // 切会话 / 卸载时清掉撤销条，避免把上一会话的 messages 恢复进来
  useEffect(() => {
    setTurnUndo(null);
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, [currentSessionId]);

  useEffect(() => () => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
  }, []);

  /* === MCP 工具激活：对话级持久化 ===
   * 把当前启用的工具列表同时写到 state（即时 UI 反馈）与 session.mcpEnabledTools（持久化）。
   * 这样切走再切回对话时，工具状态不丢失；handleSend 也直接从 session 读取。
   */
  const handleSetSessionMcpTools = useCallback((toolNames: string[]) => {
    setMcpActiveTools(toolNames);
    // v2.11.0: 按钮亮灭与工具数量自洽（面板里清空全部工具 → 按钮自动熄灭）
    setMcpEnabled(toolNames.length > 0);
    // v5.2.1: 记下这次的选择，新对话直接继承，不用重开
    rememberMcpTools(toolNames);
    if (!currentSessionId) return;
    persistSessions(sessions.map(s => s.id === currentSessionId
      ? { ...s, mcpEnabledTools: toolNames }
      : s
    ));
  }, [currentSessionId, sessions, persistSessions]);

  /* === v2.11.0: 思考模式对话级持久化（与 mcpEnabledTools 同机制）=== */
  const persistThinkingState = useCallback((patch: { thinkingEnabled?: boolean; thinkingEffort?: ThinkingEffort }) => {
    if (!currentSessionId) return;
    persistSessions(sessions.map(s => s.id === currentSessionId ? { ...s, ...patch } : s));
  }, [currentSessionId, sessions, persistSessions]);

  /* === 新建对话 === */
  const handleNewChat = useCallback(() => {
    const inheritTools = readLastMcpTools();
    const emptySession = sessions.find(s => (s.messageCount ?? s.messages.length) === 0);
    if (emptySession) {
      /* v7.0.1：复用空会话时**必须把它顶到最前面并刷新 updatedAt**。
       * 旧代码只改了思考开关/工具，没有动 updatedAt —— 于是这条会话还躺在列表原来的位置
       * （89 条对话时可能在第 40 行），用户点完「新建对话」什么都没变，
       * 观感就是「新建没生效，退出重进才看到」。 */
      const revived = {
        ...emptySession,
        thinkingEnabled,
        thinkingEffort,
        mcpEnabledTools: inheritTools,
        updatedAt: Date.now(),
      };
      persistSessions([revived, ...sessions.filter(s => s.id !== emptySession.id)]);
      // v3.5.0: 复用空会话 = 从空白开始，清掉它可能残留的旧草稿（否则切换 effect 会把它恢复回来）
      deleteChatDraft(emptySession.id);
      setCurrentSessionId(emptySession.id);
    } else {
      const newSession: ChatSession = {
        id: createId(),
        title: '新对话',
        messages: [],
        messageCount: 0,
        // v2.11.0: 新建对话继承当前思考模式
        // v5.2.1: 工具继承"上一次显式选过的那组"（原 v3.6.0 是从零开始）
        thinkingEnabled,
        thinkingEffort,
        mcpEnabledTools: inheritTools,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      persistSessions([newSession, ...sessions]);
      setCurrentSessionId(newSession.id);
    }
    // v7.0.1：把侧栏列表滚回顶部 —— 新会话就在第一行，不用用户自己去翻
    setHistoryTopSignal(v => v + 1);
    setInput('');
    setAttachedPromptIds([]);
    setMcpSelectedIds(new Set());
    if (isMobile) setSidebarOpen(false);
  }, [sessions, persistSessions, isMobile, thinkingEnabled, thinkingEffort]);

  const handleSelectSession = useCallback(async (id: string) => {
    const target = sessionsRef.current.find(s => s.id === id);
    // 摘要态：先按需加载这条会话的 messages，再切过去，避免闪一下空欢迎页
    if (target && target.messages.length === 0 && (target.messageCount ?? 0) > 0) {
      setSessionLoading(true);
      try {
        await loadSessionDetail(id);
      } finally {
        setSessionLoading(false);
      }
    }
    setCurrentSessionId(id);
    // 侧栏现在是抽屉（桌面/手机同一套），选完就收起
    setSidebarOpen(false);
  }, [loadSessionDetail]);

  const handleDeleteSession = useCallback((id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    // v3.5.0: 顺手清掉该会话的输入草稿（切走时的 flush 会因“会话已不存在”而跳过，不会写回）
    deleteChatDraft(id);
    // v3.5.3: 级联清理该会话的聊天图片（chat-images/<sessionId>/ 整目录）
    deleteChatImageDir(id).catch(() => {});
    // v6.3.0: 该会话的工作区记忆也一起清掉，别让作品映射表越来越脏
    clearCurrentWork(id);
    const next = sessions.filter(s => s.id !== id);
    persistSessions(next);
    deleteSessionDb(id).catch(() => {});
    if (currentSessionId === id) {
      const nextId = next[0]?.id ?? null;
      setCurrentSessionId(nextId);
      const target = nextId ? next.find(s => s.id === nextId) : null;
      if (target && target.messages.length === 0 && (target.messageCount ?? 0) > 0) {
        void loadSessionDetail(target.id);
      }
    }
  }, [sessions, currentSessionId, persistSessions, loadSessionDetail]);

  /* === 重命名 === */
  const handleStartRename = useCallback((id: string, currentTitle: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setRenamingId(id);
    setRenameValue(currentTitle);
  }, []);

  const handleRenameSubmit = useCallback((id: string) => {
    const title = renameValue.trim() || '未命名对话';
    persistSessions(sessions.map(s => s.id === id ? { ...s, title } : s));
    setRenamingId(null);
    setRenameValue('');
  }, [sessions, persistSessions, renameValue]);

  /* === 分叉 === */
  const handleForkSession = useCallback(async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    let source = sessionsRef.current.find(s => s.id === id);
    if (!source) return;
    // 摘要态分叉：先把源会话的 messages 取回来，否则会分叉出一份空对话
    if (source.messages.length === 0 && (source.messageCount ?? 0) > 0) {
      source = await loadSessionDetail(id) ?? source;
    }
    const forked: ChatSession = {
      id: createId(),
      title: `${source.title} (副本)`,
      messages: source.messages.map(m => ({ ...m, id: createId() })),
      messageCount: source.messages.length,
      model: source.model,
      mcpEnabledTools: source.mcpEnabledTools,
      mcpSearchResults: source.mcpSearchResults,
      // v2.11.0: 思考模式随对话一起复制
      thinkingEnabled: source.thinkingEnabled,
      thinkingEffort: source.thinkingEffort,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    persistSessions([forked, ...sessionsRef.current]);
    setCurrentSessionId(forked.id);
  }, [loadSessionDetail, persistSessions]);

  /* === 模型选择 === */
  const handleSelectModel = useCallback((model: string) => {
    if (!currentSessionId) return;
    persistSessions(sessions.map(s => s.id === currentSessionId
      ? { ...s, model: model || undefined }
      : s
    ));
    setModelPickerOpen(false);
  }, [currentSessionId, sessions, persistSessions]);

  /* === 余额查询 === */
  const BALANCE_STORAGE_KEY = 'yiyan_last_balance';

  const handleQueryBalance = useCallback(async () => {
    if (!providerAPIKey) {
      alert('请先在设置页面配置 AI API Key');
      return;
    }

    setBalanceInfo(prev => ({ ...prev, isQuerying: true }));

    try {
      const baseURL = providerBaseURL.replace(/\/$/, '');
      const balanceURL = `${baseURL}/user/balance`;

      const response = await fetch(balanceURL, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${providerAPIKey}`,
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`查询失败: ${response.status}`);
      }

      const data = await response.json();
      let balance: number;

      if (baseURL.includes('siliconflow.cn')) {
        balance = parseFloat(
          data?.data?.available_balance ||
          data?.available_balance ||
          data?.balance_infos?.[0]?.total_balance ||
          data?.balance ||
          0
        );
      } else {
        balance = parseFloat(
          data?.balance_infos?.[0]?.total_balance ||
          data?.data?.available_balance ||
          data?.available_balance ||
          data?.total_balance ||
          data?.balance ||
          0
        );
      }

      const savedLast = localStorage.getItem(BALANCE_STORAGE_KEY);
      const lastBalance = savedLast ? parseFloat(savedLast) : null;

      if (balanceInfo.currentBalance !== null) {
        localStorage.setItem(BALANCE_STORAGE_KEY, balanceInfo.currentBalance.toString());
      }

      setBalanceInfo({
        currentBalance: balance,
        lastBalance: balanceInfo.currentBalance,
        isQuerying: false,
      });
    } catch (error) {
      setBalanceInfo(prev => ({ ...prev, isQuerying: false }));
      alert(`余额查询失败: ${(error as Error).message}`);
    }
  }, [providerAPIKey, providerBaseURL, balanceInfo.currentBalance]);

  /* === MCP 搜索 === */
  const handleMcpSearch = useCallback(async () => {
    const db = await getDatabase();
    let results: Entry[] = [];

    if (mcpSearchQuery.trim()) {
      results = await db.searchEntries(mcpSearchQuery.trim());
    } else {
      results = await db.getAllEntries();
    }

    // 标签筛选
    if (mcpSearchTagFilter.trim()) {
      const allTags = await db.getAllTags();
      const tagNames = mcpSearchTagFilter.split(',').map(t => t.trim()).filter(Boolean);
      const tagIds = tagNames.map(name => allTags.find(t => t.name === name)?.id).filter(Boolean) as string[];
      if (tagIds.length > 0) {
        const taggedIds = new Set<string>();
        for (const tagId of tagIds) {
          const entries = await db.getEntriesByTagId(tagId);
          entries.forEach(e => taggedIds.add(e.id));
        }
        results = results.filter(e => taggedIds.has(e.id));
      }
    }

    // 组筛选
    if (mcpSearchGroupFilter.trim()) {
      const groups = await db.getAllGroups();
      const group = groups.find(g => g.name === mcpSearchGroupFilter.trim());
      if (group) {
        const groupEntries = await db.getEntriesByGroupId(group.id);
        const groupEntryIds = new Set(groupEntries.map(e => e.id));
        results = results.filter(e => groupEntryIds.has(e.id));
      }
    }

    setMcpSearchResults(results);
  }, [mcpSearchQuery, mcpSearchTagFilter, mcpSearchGroupFilter]);

  const handleMcpToggleSelect = useCallback((entryId: string) => {
    setMcpSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(entryId)) {
        next.delete(entryId);
      } else {
        next.add(entryId);
      }
      return next;
    });
  }, []);

  const handleMcpConfirmSelection = useCallback(() => {
    if (!currentSessionId || mcpSelectedIds.size === 0) {
      setMcpSearchOpen(false);
      return;
    }
    const selected: SearchSelectedResult[] = mcpSearchResults
      .filter(e => mcpSelectedIds.has(e.id))
      .map(e => ({ entryId: e.id, content: e.content, source: e.source }));

    persistSessions(sessions.map(s => s.id === currentSessionId
      ? { ...s, mcpSearchResults: selected }
      : s
    ));
    setMcpSearchOpen(false);
  }, [currentSessionId, mcpSearchResults, mcpSelectedIds, sessions, persistSessions]);

  /* === v5.6.0: 后台 run 订阅 —— 接上进度，而不是等结束 ===
   * 这是「切页后界面不知道在生成什么」的根因修复。老实现只订阅「流结束」：
   * 后台还在跑时界面停在离开那一帧，用户看不到任何思考/工具进度，最后才蹦出
   * 一句「已到工具调用上限」。
   * 现在：
   * - 挂载 / 切会话时先取模块级快照（getChatRunMessages）直接补进界面；
   * - 之后订阅 run 的每次内容更新（合帧后 ~100ms 一次），边跑边刷；
   * - 流在跑时同步 isLoading，让「思考过程」的展开态与停止按钮都对得上。
   */
  useEffect(() => {
    const applyRunSnapshot = (sid: string) => {
      const snap = getChatRunMessages(sid);
      if (!snap || snap.length === 0) return;
      const next = sessionsRef.current.map(s => s.id === sid
        ? { ...s, messages: snap, messageCount: snap.length }
        : s
      );
      sessionsRef.current = next;
      setSessions(next);
    };

    const sync = () => {
      // v6.3.1：所有在跑的会话都标上 —— 切过去时 isLoading 才立刻是对的
      for (const s of getActiveChatSessions()) setIsLoading(true, s.sessionId);
      // 回到页面时若还没选中会话，自动接上「最近启动」的那条 —— 否则提示无处可显示，
      // 用户也容易以为回复丢了（ChatPage 本来不读 URL 里的会话 id）。
      if (!currentSessionId) {
        const latest = getActiveChatStream();
        if (latest) {
          setCurrentSessionId(latest.sessionId);
          setExternalBusy(true);
          applyRunSnapshot(latest.sessionId);
          return;
        }
      }
      // 并行之后不能拿「最近那条」当自己的：要按当前会话来查
      const mine = currentSessionId ? getActiveChatStream(currentSessionId) : null;
      setExternalBusy(!!mine);
      if (mine) applyRunSnapshot(mine.sessionId);
    };
    sync();

    const offStream = subscribeChatStream((stream, sid) => {
      const mine = sid === currentSessionIdRef.current;

      if (stream) {
        setIsLoading(true, sid);
        if (mine) {
          setExternalBusy(true);
          applyRunSnapshot(sid);
        }
        return;
      }

      // 这条流结束了
      setIsLoading(false, sid);
      if (!mine) return;          // 别的会话跑完，不打扰当前界面
      setExternalBusy(false);
      // 自己发起的流不用重读（本地已有最终状态）
      if (streamingOwnRef.current.has(sid)) return;
      void (async () => {
        const summaries = await loadChatSessionSummaries();
        // v6.5.0：重建列表时必须把**已经加载好的 messages 带回来**。
        // summaryToChatSession 会把 messages 清空（摘要态，切过去才按需拉），整表替换
        // 就等于让当前会话瞬间变成 `messages: []` → 容器先渲染成欢迎页（矮矮一屏）→
        // scrollTop 被浏览器夹到 0 → 真实消息回来时人已经被送到最顶端了。
        // v7.0.1：并进 mergeSummarySnapshot，顺带保证「内存里有但库里还没有」的会话不被抹掉。
        const next = mergeSummarySnapshot(summaries, sessionsRef.current);
        sessionsRef.current = next;
        setSessions(next);
        const current = next.find(s => s.id === currentSessionIdRef.current);
        if (current && current.messages.length === 0 && current.messageCount && current.messageCount > 0) {
          await loadSessionDetail(current.id);
        }
      })();
    });

    // 内容增量：后台每帧都推过来，边跑边刷（只刷当前会话，别的会话等切过去再看快照）
    const offContent = subscribeChatRunMessages(({ sessionId: sid, messages: msgs }) => {
      if (sid !== currentSessionIdRef.current) return;
      const next = sessionsRef.current.map(s => s.id === sid
        ? { ...s, messages: msgs, messageCount: msgs.length }
        : s
      );
      sessionsRef.current = next;
      setSessions(next);
    });

    return () => { offStream(); offContent(); };
  }, [currentSessionId, setIsLoading]);

  /* === 停止生成 === */
  const handleStop = useCallback(() => {
    // v6.3.1：只停「当前这条会话」的流 —— 并行之后不能一停就把别人的也带走
    const targetSession = currentSessionIdRef.current ?? undefined;
    // 若正卡在危险操作确认上，先放行（当作取消），避免 loop 永久挂起
    const active = getActiveChatStream(targetSession);
    const pending = active?.pendingConfirmId?.();
    if (pending) active?.confirm?.(pending, false);
    // 只清掉当前会话挂着的确认器（Map 键是 confirmId，别人的还会被自己的 loop 解析）
    confirmResolversRef.current.forEach(resolve => resolve(false));
    confirmResolversRef.current.clear();
    // 本组件发起的流用本地 controller；回页接手别人的流时走运行时里的 abort
    const local = targetSession ? abortRefs.current.get(targetSession) : undefined;
    if (local) local.abort();
    else active?.abort();
  }, []);

  /* === 发送消息（流式）=== */
  const handleSend = useCallback(async () => {
    /* 2026-12-24：draw_image 后台化 —— 后台绘制任务完成后的回执，在会话空闲时由
     * effect 塞进 autoDrawTurnRef 并调一次 handleSend（自动轮次，只起一次）。
     * 自动轮次：不读输入框、不动草稿/附件/预备列表；回执本身作为本条 user 消息。 */
    const autoSession = autoDrawTurnRef.current;
    autoDrawTurnRef.current = null;
    const isAutoTurn = autoSession !== null && autoSession === currentSessionId;
    const text = isAutoTurn ? '' : input.trim();
    const hasImages = !isAutoTurn && pendingImages.length > 0;
    const hasVideos = !isAutoTurn && pendingVideos.length > 0;
    const hasFiles = !isAutoTurn && pendingFiles.length > 0;
    // v3.6.0: 挂载的提示词正文在发送时才展开（输入框里只有胶囊）
    const promptText = isAutoTurn ? '' : composePromptText(attachedPrompts);
    // v5.6.0：externalBusy 必须排在 isLoading 之前 —— 回页接手后台流时两个都为 true，
    // 先判 isLoading 会直接 return，用户点了发送却毫无反应（连提示都没有）。
    if (isLoading) return;
    if (externalBusy) {
      if (!isAutoTurn) alert('上一条回复还在后台生成，等它结束再发吧（会自动刷新）。');
      return;
    }
    if (!isAutoTurn && !text && !hasImages && !hasVideos && !hasFiles && !promptText) return;

    if (!effectiveAPIKey) {
      if (!isAutoTurn) alert('请先在设置页面配置 AI API Key');
      return;
    }

    // v4.3.0：新消息一发出，上一次删除的撤销条立即失效，避免恢复时覆盖新内容
    if (!isAutoTurn && undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
      setTurnUndo(null);
    }


    // v4.2.0: 文本文件块在「图片落盘」之后构建（要先落地拿 chat-files 路径，见下方）

    // v2.6.3: 记录本次是否有预备条目被消费（发送后据此决定是否清除，避免误清）
    const preparedIds: string[] = (window as any)['__yiyan_prepared_entry_ids__'] || [];
    consumedPreparedRef.current = !isAutoTurn && preparedIds.length > 0;

    // 确保 session 存在
    // v2.11.0 修复：无会话直接发送时的新建分支，后续更新必须基于「包含新会话」的数组。
    // 旧代码新建后仍用 sessions 旧快照做 map —— 会把刚创建的会话从 state 覆盖掉，
    // 导致首条消息不显示、messages/thinkingEnabled 等状态永远无法落库。
    let sessionId = currentSessionId ?? createId();
    let session = sessions.find(s => s.id === sessionId);
    let baseSessions = sessions;

    /* v6.3.0：把「当前作品」绑到这条对话上。
     * 必须在建系统提示与第一次 executeToolCall 之前 —— 否则这一轮读的还是
     * 上一条对话留下的作品（那正是主人说的「新建对话后 AI 知道我上个对话的工作区」）。
     */
    bindWorkSession(sessionId);

    // 摘要态直接发消息：先把历史 messages 取回来，避免只把新消息写进去
    if (session && session.messages.length === 0 && (session.messageCount ?? 0) > 0) {
      const loaded = await loadSessionDetail(sessionId);
      if (!loaded) {
        alert('这个对话的历史加载失败，请重试一次');
        return;
      }
      session = loaded;
      baseSessions = sessionsRef.current;
    }

    const titleSeed = isAutoTurn
      ? '后台绘制回执'
      : (text || pendingFiles[0]?.name || pendingVideos[0]?.name || attachedPrompts.map(p => p.title).join('+') || '媒体消息');

    if (!session) {
      session = {
        id: sessionId,
        title: generateTitle(titleSeed),
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      baseSessions = [session, ...sessions];
      persistSessions(baseSessions);
      setCurrentSessionId(sessionId);
      // v7.0.1：空态直接发消息也会新建会话 → 同样把侧栏列表滚回顶部
      setHistoryTopSignal(v => v + 1);
    }

    /* === v3.5.3: 图片落盘 + 读取给模型的 base64 ===
     * 先 setIsLoading 再落盘：压缩/写盘要 1~3 秒，期间按钮显示「停止」，
     * 用户不会以为卡死而重复点发送。
     * 落盘失败的单张跳过；全部失败则中止本次发送（文字也一起保留在输入框）。
     */
    setIsLoading(true, sessionId);

    /* === v4.2.0: 文本文件落地（原样副本进 chat-files/，AI 可用 copy_file 直接搬进作品） ===
     * 落地失败不拦发送：拿不到路径就退回「只有正文」的老行为，至少对话还能继续。
     */
    let fileBlock = '';
    if (pendingFiles.length > 0) {
      const blocks = await Promise.all(pendingFiles.map(async f => {
        let cachePath = f.cachePath;
        if (!cachePath && f.file) {
          const ref = await saveChatUpload(sessionId, f.file);
          if (ref) cachePath = ref.path;
        }
        return buildChatFileBlock({
          name: f.name,
          text: f.text,
          truncated: f.truncated,
          cachePath,
        });
      }));
      fileBlock = blocks.join('\n\n');
    }

    const sentImages: ChatImage[] = [];
    const imageParts: ApiContentPart[] = [];
    /** 图片在 chat-files 里的副本路径（告诉 AI，方便它 copy_file 进作品） */
    const imageCopies: string[] = [];
    if (hasImages) {
      try {
        for (const p of pendingImages) {
          const ref = await saveChatImage(sessionId, { base64: p.base64, mimeType: p.mimeType });
          sentImages.push(ref);
          // v4.2.0: 再存一份进上传缓存——会话删了、历史图不重发时，
          // AI 依然能把这张图 copy_file 进作品
          const baseName = ref.path.split('/').pop() || `img-${Date.now().toString(36)}.jpg`;
          const copy = await copyIntoUploads(sessionId, ref.path, baseName);
          if (copy) imageCopies.push(copy.path);
          const forModel = await readChatImageForModelCached(ref.path);
          if (forModel) {
            imageParts.push({
              type: 'image_url',
              image_url: { url: `data:${forModel.mimeType};base64,${forModel.base64}` },
            });
          }
        }
      } catch (err) {
        console.error('[ChatPage] 图片保存失败:', err);
      }
      if (sentImages.length === 0) {
        setIsLoading(false, sessionId);
        alert('图片处理失败，没有图片能发送。请重试一次。');
        return;
      }
      setPendingImages([]);
    }

    /* === v6.3.0: 视频（mp4 等） ===
     * 完整视频用 video_url 内联进请求体 —— 能不能看懂交给模型自己决定，
     * 应用不做任何「这个模型应该不行」的筛选（主人的原话）。
     * 超过内联上限时抽首帧当图片发，并明确告诉模型「只给了首帧」，
     * 完整文件仍在 chat-files/ 里，可用 copy_file 原样搬进作品。
     */
    const sentVideos: ChatVideo[] = [];
    const videoParts: ApiContentPart[] = [];
    const videoNotes: string[] = [];
    if (hasVideos) {
      for (const v of pendingVideos) {
        const file = v.file;
        if (!file) continue;
        const ref = await saveChatVideo(sessionId, file);
        if (!ref) {
          alert(`「${v.name}」超过 ${Math.round(VIDEO_UPLOAD_MAX_BYTES / 1024 / 1024)}MB 或读取失败，这一条没有发送`);
          continue;
        }
        const posterPath = v.poster ? (await saveChatVideoPoster(sessionId, v.poster)) ?? undefined : undefined;

        /* v7.0.0：先把 4 张关键帧当图片发（各通道都认 image_url），
         * video_url 只在体积够小的时候顺带带上 —— 它能不能被吃由模型自己决定，
         * 但「模型看不见视频」这件事不该再靠它撑着。 */
        const frames = v.frames && v.frames.length > 0 ? v.frames : (v.poster ? [v.poster] : []);
        for (const frame of frames) {
          videoParts.push({ type: 'image_url', image_url: { url: frame } });
        }

        let inlined = false;
        // 实测过「这条通道会丢视频」就不再白塞十几 MB 的 base64 进去了
        const videoAllowed = videoCapability(effectiveProviderId, effectiveModel) !== 'no';
        if (videoAllowed && file.size <= VIDEO_INLINE_MAX_BYTES) {
          try {
            const encoded = await fileToBase64(file);
            if (encoded.base64) {
              videoParts.push({
                type: 'video_url',
                video_url: { url: `data:${encoded.mimeType || v.mimeType || 'video/mp4'};base64,${encoded.base64}` },
              });
              inlined = true;
            }
          } catch (err) {
            console.warn('[ChatPage] 视频编码失败:', err);
          }
        }
        const mb = (file.size / 1024 / 1024).toFixed(1);
        const frameHint = frames.length >= 4
          ? '已按 4 张关键帧发送（约 8% / 34% / 60% / 86% 处）'
          : (frames.length > 0
            ? `已按 ${frames.length} 张关键帧发送`
            : '没能抽出关键帧（视频编码可能不受支持）');
        videoNotes.push(inlined
          ? `〔视频 ${v.name}（${mb}MB）${frameHint}，并附带完整视频块；完整副本 ${ref.path}，要放进作品就用 copy_file 原样复制〕`
          : `〔视频 ${v.name}（${mb}MB）${frameHint}；完整副本 ${ref.path}，要看真实视频请让用户确认后再 copy_file 进作品〕`);
        sentVideos.push({
          path: ref.path,
          name: v.name,
          size: file.size,
          mimeType: v.mimeType || file.type || 'video/mp4',
          posterPath,
          inlined,
        });
      }
      setPendingVideos([]);
      if (sentVideos.length === 0 && !hasImages && !text && !hasFiles && !promptText) {
        setIsLoading(false, sessionId);
        alert('视频没有一条能发送，请换个小一点的文件。');
        return;
      }
    }

    /** 本轮真正发给模型的媒体块（图片 + 视频 / 视频首帧） */
    const mediaParts: ApiContentPart[] = [...imageParts, ...videoParts];

    // 添加用户消息
    /* === 2026-12-24：后台绘制回执（只在确定会发出去时取，避免附件失败早退时白白丢回执） ===
     * - 自动轮次：回执本身就是本轮的 user 消息（systemNotice，界面显示轻卡片）
     * - 手动发送：把未送达回执插在用户消息之前，一起进历史（只追加，不回头改旧消息） */
    const pendingDrawJobs = takeDrawReceipts(sessionId);
    const drawReceiptText = pendingDrawJobs.length > 0 ? formatDrawReceiptMessage(pendingDrawJobs) : '';
    if (isAutoTurn && !drawReceiptText) {
      setIsLoading(false, sessionId);
      return;
    }

    // v3.6.0: 挂载的提示词按顺序拼在用户消息最前面（可见、可回看、重发不丢）
    // v3.6.3: 文本文件块排在提示词之后、正文之前
    // v4.2.0: 末尾附图片副本路径（AI 想「把这张图放进作品」时直接 copy_file）
    const imageHint = imageCopies.length > 0
      ? `〔图片本地副本：${imageCopies.join('、')} · 要把图放进作品就用 copy_file 原样复制，别用 write_image 重发 base64〕`
      : '';
    const videoHint = videoNotes.join('\n');
    const bodyText = [fileBlock, text, imageHint, videoHint].filter(part => part.length > 0).join('\n\n');
    const receiptMsg: ChatMessage | null = !isAutoTurn && drawReceiptText
      ? { id: createId(), role: 'user', content: drawReceiptText, timestamp: Date.now(), systemNotice: true }
      : null;
    const userMsg: ChatMessage = {
      id: createId(),
      role: 'user',
      content: isAutoTurn
        ? drawReceiptText
        : (promptText
          ? (bodyText ? `${promptText}\n\n${bodyText}` : promptText)
          : bodyText),
      timestamp: Date.now(),
      ...(isAutoTurn ? { systemNotice: true } : {}),
      ...(sentImages.length > 0 ? { images: sentImages } : {}),
      ...(sentVideos.length > 0 ? { videos: sentVideos } : {}),
    };

    const updatedMessages = [
      ...session.messages,
      ...(receiptMsg ? [receiptMsg] : []),
      userMsg,
    ];

    // 更新标题
    const newTitle = session.messages.length === 0 ? generateTitle(titleSeed) : session.title;
    const updatedSession: ChatSession = {
      ...session,
      title: newTitle,
      messages: updatedMessages,
      updatedAt: Date.now(),
    };
    persistSessions(baseSessions.map(s => s.id === sessionId ? updatedSession : s));
    // 自动轮次不要碰用户的输入框 / 提示词 / 附件（用户可能正打着草稿）
    if (!isAutoTurn) {
      setInput('');
      // v3.6.0: 胶囊随本次发送清空（正文已经进消息了）
      setAttachedPromptIds([]);
      // v3.6.3: 文件内容已经拼进消息，清空胶囊
      setPendingFiles([]);
    }

    // AI 占位消息
    const aiMsgId = createId();
    const aiPlaceholder: ChatMessage = {
      id: aiMsgId,
      role: 'assistant',
      content: '',
      reasoningContent: '',
      timestamp: Date.now(),
      isThinking: thinkingEnabled,
      thinkingEffort: thinkingEnabled ? thinkingEffort : undefined,
      model: currentModel,
    };

    let currentMsgs = [...updatedMessages, aiPlaceholder];
    updateSessionMessages(sessionId, currentMsgs);
    // v3.8.1：自己发消息时主动归底（哪怕之前翻上去看历史）
    stickToBottomRef.current = true;

    /* === 流式状态（提升到 try 外：异常处理需要读取最新值）=== */
    let loopDisplayMsgs = [...currentMsgs];   // UI 显示的消息序列（含初始 AI 占位）
    let streamTargetId = aiMsgId;             // 当前正在流式写入的消息 id（每轮更新）
    let uiFlushTimer: number | null = null;   // 流式 UI 合帧定时器
    let loopDetected = false;                 // v7.3.0：复述循环主动截断标记（catch 也要读）
    let fullContent = '';                     // 当前轮累计正文
    let fullReasoning = '';                   // 当前轮累计思维链
    let pendingConfirmId: string | null = null; // 正等用户点确认的那张卡片（回页后还能点）

    /** 把当前轮的累计内容并入显示序列（合帧器与 finally 定稿共用） */
    const applyStreamContent = () => {
      loopDisplayMsgs = loopDisplayMsgs.map(m =>
        m.id === streamTargetId ? { ...m, content: fullContent, reasoningContent: fullReasoning } : m
      );
    };

    try {
      // e.3: 构建系统提示 — 仅使用 chatSoul。
      // 隐私说明：不再无条件注入最近条目。笔记内容只在用户显式勾选
      // 「发送最近条目」时，通过下方 context 注入流程加入，避免误发隐私数据。
      let systemPrompt = settings.ai.chatSoul || '你是一个友好的AI助手。';

      // ⚠️ 注意：这里只许放「会话级稳定」的内容。
      // TRAE SOLO 有真前缀缓存（命中省 89%~96%），但按**字节前缀**匹配 ——
      // 任何插在前面的动态内容都会把后面几万 token 的历史全部作废。
      // 时间戳曾经就在这里且带时分，等于每分钟重建一次前缀；
      // v7.0.3 已把它挪到下面（system 最末尾、只精确到时段）。

      // 工具调用方式（静态说明，留在此处；「当前作品」是会变的内容，v7.3.0 挪到 system 最末尾）
      if (mcpEnabled) {
        systemPrompt += `\n\n## 工具调用方式\n- 同一轮可以发多个互不依赖的工具调用；只读工具和不同文件的写入会并行执行，同一个文件按调用顺序串行。\n- 读多个文件用 read_files；写多个文件用 write_files；改多个文件就在同一轮发多个 edit_file。\n- 只有后一个调用依赖前一个结果时，才分成两轮。`;
      }

      // v3.4.0: Soul 事实档案注入（结构化事实渲染；无事实时回退 legacy 文本——兼容期）
      const soulPortrait = renderSoulPortrait('chat');
      const soulDoc = soulPortrait || (settings.ai.soul || '').trim();
      if (soulDoc) {
        systemPrompt += `\n\n## 我的人格档案（Soul）\n以下是用户为自己维护的人格档案；把它当作你早已了解的背景，自然地结合运用，不要刻意提及或复述：\n${soulDoc}`;
      }
      // v6.5.0：Soul / 提示词库不再往系统提示里塞「能力说明」。
      // 理由：这些说明与工具自身的 description 完全重复（update_soul 的描述里就写了
      // 「不确定现状时先调用 list_soul_facts」），可选能力一开就每条对话都在付 token；
      // 而且说明存在的判据是「会话级工具快照」，会话继承出来的旧快照会让说明和真实
      // 工具列表对不上，模型于是反过来问「能不能加个 list_soul_facts」——纯自找麻烦。

      // v2.11.0: 长期记忆注入（仅当开关打开；全本地数据、用户可在设置页管理）
      if (settings.context.enableLongTermMemory) {
        const memorySection = getMemoryPromptSection();
        systemPrompt += `\n\n## 长期记忆\n以下是你此前记住的关于用户的信息（回答时自然运用，不必刻意提及）：\n${memorySection || '（暂无）'}\n\n如果在对话中发现值得长期记住的新信息（用户的偏好、习惯、重要事实等），可调用 save_ai_memory 保存；信息有变化时用 update_ai_memory 修正。不要记录无关紧要或一次性的内容。`;
      }

      // 注意：MCP 工具已改为通过 OpenAI 原生 tools 字段下发，不再注入提示词。
      // 用户启用的工具在下方 buildToolsPayload() 中转为结构化 schema 传给 API。

      // MCP 搜索结果注入（每条截断为摘要，防止长条目霸占上下文）
      if (session.mcpSearchResults && session.mcpSearchResults.length > 0) {
        const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
        const resultsText = session.mcpSearchResults.map((r, i) =>
          `[${i + 1}] (ID: ${r.entryId}) ${clip(r.content, 300)}${r.source ? ` [来源: ${r.source}]` : ''}`
        ).join('\n');
        systemPrompt += `\n\n## 用户选择的记忆库条目\n用户选择了以下条目作为对话上下文（每条为摘要）：\n${resultsText}\n`;
      }

      // === 修复 3：注入 pickerSelectedIds 作为对话上下文 ===
      // EntryPickerPanel 的「数据」和「待办」两种模式共用一个 selectedIds 集合，
      // 因此必须同时查询 entry 与 todo 两个数据库，否则待办会被静默丢弃。
      if (pickerSelectedIds.size > 0) {
        console.log('[ChatPage] pickerSelectedIds:', Array.from(pickerSelectedIds));
        try {
          const db = await getDatabase();
          const todoDb = await getTodoDatabase();
          const pickerEntries: Entry[] = [];
          const pickerTodos: Todo[] = [];
          const failedIds: string[] = [];
          for (const eid of pickerSelectedIds) {
            // 先查 entry 数据库
            try {
              const e = await db.getEntryById(eid);
              if (e) {
                pickerEntries.push(e);
                continue;
              }
            } catch (entryErr) {
              console.warn('[ChatPage] getEntryById failed for', eid, entryErr);
            }
            // 查不到再查 todo 数据库
            try {
              const t = await todoDb.getTodoById(eid);
              if (t) {
                pickerTodos.push(t);
                continue;
              }
            } catch (todoErr) {
              console.warn('[ChatPage] getTodoById failed for', eid, todoErr);
            }
            // 两个库都查不到
            failedIds.push(eid);
          }
          console.log('[ChatPage] loaded:', { entries: pickerEntries.length, todos: pickerTodos.length, failed: failedIds.length });
          if (pickerEntries.length > 0) {
            const pickerText = pickerEntries.map((e, i) => {
              const imgCount = e.attachments?.length ?? 0;
              return `[${i + 1}] (ID: ${e.id}) ${e.content}` +
                `${e.source ? ` [来源: ${e.source}]` : ''}` +
                `${e.supplement ? ` [补充: ${e.supplement}]` : ''}` +
                `${imgCount > 0 ? ` [图片: ${imgCount} 张]` : ''}`;
            }).join('\n');
            systemPrompt += `\n\n## 用户选择的数据上下文\n用户选择了以下数据卡片作为本次对话的参考：\n${pickerText}\n`;
            // v3.5.3: 卡片自带图片时，图片本身不随上下文发送（成本与隐私双重考虑），
            // 明确告知模型「别猜图里的内容」，需要时请用户发图。
            if (pickerEntries.some(e => (e.attachments?.length ?? 0) > 0)) {
              systemPrompt += `\n（标注了「图片: N 张」的卡片带有图片附件，但图片内容没有随本次上下文发送。不要猜测图里有什么；若回答确实需要看图，请直接请用户把图片发到对话里。）\n`;
            }
          }
          if (pickerTodos.length > 0) {
            const todoText = pickerTodos.map((t, i) => {
              const parts = [`[${i + 1}] (ID: ${t.id}) ${t.title}`];
              if (t.note) parts.push(`[备注: ${t.note}]`);
              if (t.startTime) parts.push(`[时间: ${new Date(t.startTime).toLocaleString('zh-CN')}]`);
              if (t.folderDate) parts.push(`[日期: ${t.folderDate}]`);
              if (t.status === 'done') parts.push(`[已完成]`);
              if (t.tags && t.tags.length > 0) parts.push(`[标签: ${t.tags.map(tg => '#' + tg.name).join(' ')}]`);
              return parts.join(' ');
            }).join('\n');
            systemPrompt += `\n\n## 用户选择的待办上下文\n用户选择了以下待办事项作为本次对话的参考：\n${todoText}\n`;
          }
          if (failedIds.length > 0 && pickerEntries.length === 0 && pickerTodos.length === 0) {
            // 所有数据都加载失败，至少告诉 AI 用户选了东西
            systemPrompt += `\n\n## 用户选择的数据上下文\n用户选择了 ${failedIds.length} 条数据（ID: ${failedIds.join(', ')}），但数据加载失败。请告知用户数据可能未正确加载。\n`;
          }
        } catch (err) {
          console.error('[ChatPage] 加载选中条目失败:', err);
          // 即使数据库查询失败，也告诉 AI 用户选了数据
          systemPrompt += `\n\n## 用户选择的数据上下文\n用户选择了 ${pickerSelectedIds.size} 条数据作为对话参考，但数据加载时发生错误。请告知用户数据可能未正确加载。\n`;
        }
      }

      /* v7.0.3：当前日期放在 system **最末尾**，并且只精确到「时段」。
       *
       * 两条都是为了前缀缓存：
       *   ① 去掉时分 —— 同一天内整段 system 字节完全一致（原来每分钟变一次，
       *      等于每分钟把「system + 全部历史」重算一遍，缓存收益归零）
       *   ② 挪到最后 —— 跨天/跨时段时，前面的 chatSoul、工具说明、Soul 档案、
       *      长期记忆仍然命中，只有这一小段要重算
       *
       * ⚠️ 以后往 systemPrompt 里加东西，一律加在这一行**之前**；
       * 加在后面等于把它变成「每次都变的前缀尾巴」，上面的命中全白搭。
       */
      /* v7.0.3：时间的锚点取**会话创建时间**，整段对话里恒定不变。
       *
       * 为什么不是「现在」：前缀缓存按字节匹配，system 里只要有一个字节变了，
       * 排在它后面的全部历史（可能几万 token）都要重算 —— 实测改头部回全价、
       * 改尾部只省 96%，差别就在这一个位置。
       * 现在改成「对话开始时记一次，之后永不更新」，于是每次请求的 system
       * 完全一致，缓存可以稳定命中，同时还能保留精确到分钟。
       *
       * 代价：隔天继续聊的会话，AI 说的时间是起点时间而不是实时时间 ——
       * 所以文案里明说「这是起点、不是实时时间」，让它别拿它当"现在"。
       *
       * ⚠️ 以后往 systemPrompt 里加东西，一律加在这一块**之前**；
       * 加在后面等于把它变成「每次都变的前缀尾巴」，前面的命中全白搭。
       */
      {
        // 回退链：会话创建时间 → 首条消息时间（老数据迁移场景）
        const anchorMs = Number(session.createdAt) > 0
          ? Number(session.createdAt)
          : (updatedMessages[0]?.timestamp ?? Date.now());
        const anchor = new Date(anchorMs);
        const hhmm = `${String(anchor.getHours()).padStart(2, '0')}:${String(anchor.getMinutes()).padStart(2, '0')}`;
        const weekCN = '日一二三四五六'[anchor.getDay()];
        systemPrompt += `\n\n## 对话时间\n本次对话开始于 ${localDateKey(anchor)} ${hhmm}（周${weekCN}，北京时间）。推算「今天／明天／后天」以这个时间为起点；它是对话开始时刻，不是实时时钟。`;
      }

      /* v7.3.0：「## 当前作品」挪到 system 最末尾。
       * 它会随工具切换作品（setCurrentWork）而变化 —— 放在中段等于每换一次作品，
       * 排在它后面的 Soul / 长期记忆 / 历史几万 token 前缀全部作废（缓存归零）。
       * 越易变的内容越靠后：静态 → 时间块（每会话恒定）→ 当前作品（最后）。
       * ⚠️ 以后往 system 加东西，一律加在时间块之前；只有「会变的状态」才追加在最末尾。 */
      if (mcpEnabled) {
        const currentWork = getCurrentWork(sessionId);
        systemPrompt += `\n\n## 当前作品\n${currentWork
          ? `当前作品是「${currentWork}」。作品工具（list_files / read_file / write_file / edit_file / render_music 等）省略 work 参数时默认操作它；要操作别的作品再显式传 work，传了之后当前作品会切换成它。`
          : '还没有当前作品。调用作品工具时需要在参数里传 work；也可以先用 list_works 看有哪些作品。'}`;
      }

      // === v5.6.0：不再压缩历史 tool 结果 ===
      // 老实现只留「最后一组」工具结果全文、更早的压成一行摘要，而且「谁算更早」
      // 每轮都在移动 —— 等于每次请求都在改写上下文前缀，prompt cache 全部失效，
      // 命中率反而更差（主人实测结论）。现在历史原样保留。

      /* === v5.6.0：到上限才做一次 AI 压缩（对标 AI IDE 的 auto-compact） ===
       * 平时一次都不压，保证前缀稳定、缓存能命中；只有估算超过 prompt 上限的 90%
       * 才让当前模型把「较早的对话」总结成摘要，之后请求只带「摘要 + 最近若干轮」。
       * 摘要写进会话（持久化），重进/换页都不用重算。
       */
      const contextBudgetForSend = getContextBudget(effectiveProviderId, effectiveModel);
      let compaction = session.compaction;
      if (compaction && !updatedMessages.some(m => m.id === compaction!.upToMsgId)) {
        compaction = undefined; // 用户把那段删了，摘要作废
      }
      // 触发判断按「实际会发出去的大小」算（摘要 + 分界之后的消息）。
      // 否则压过一次之后仍按全历史算，每轮都会重复压缩一次，白花 token。
      const compactBase = applyCompaction(updatedMessages, compaction);
      const approxSendTokens =
        compactBase.messages.reduce(
          (sum, m) => sum + estimateTokens((m.content || '') + (m.reasoningContent || '')),
          0,
        ) + estimateTokens(compactBase.summary || '');
      if (approxSendTokens > contextBudgetForSend.promptMax * 0.9) {
        // 抖动保护：3 分钟内连续第 4 次触发 → 说明上下文是被单个超大工具输出顶满的，
        // 再压也没用（压完立刻又满），照 Claude Code 的做法停下并直说。
        const nowMs = Date.now();
        if (nowMs - compactThrashRef.current.at < 180_000) compactThrashRef.current.count += 1;
        else compactThrashRef.current.count = 1;
        compactThrashRef.current.at = nowMs;
        const thrashing = compactThrashRef.current.count > 3;
        if (thrashing) {
          if (!compactThrashRef.current.warned) {
            compactThrashRef.current.warned = true;
            alert('上下文增长太快，压缩已经跟不上了：多半是某个工具一次读/写了太大的文件。\n建议：让它分段读、或新开一个对话继续。');
          }
        } else {
          setCompactingContext(true);
          try {
            // 压缩输入 = 旧摘要（如果有）+ 分界之后的消息。
            // 不能直接喂全历史：那种体量本身就会把摘要请求撑爆。
            const compactSource: ChatMessage[] = [
              ...(compactBase.summary
                ? [{
                    id: '__prev_summary__',
                    role: 'user' as const,
                    content: `【此前对话摘要】\n${compactBase.summary}`,
                    timestamp: 0,
                  }]
                : []),
              ...compactBase.messages,
            ];
            const result = await maybeCompact({
              messages: compactSource,
              modelValue: currentModel || `${effectiveProviderId}::${effectiveModel}`,
              budgetTokens: contextBudgetForSend.promptMax,
            });
            if (result) {
              compaction = { at: Date.now(), ...result };
              session = { ...session, compaction };
              baseSessions = baseSessions.map(s => (s.id === sessionId ? session! : s));
              persistSessions(baseSessions);
            }
          } catch (err) {
            // 压缩失败不拦发送：按原样继续，最多这一轮 token 贵一点
            console.warn('[ChatPage] 上下文压缩失败:', err);
          } finally {
            setCompactingContext(false);
          }
        }
      }

      // 构建 API 消息，保留 assistant 的 tool_calls 与 tool 消息的 tool_call_id，
      // 以便 agent loop 第二轮起模型能看到完整上下文。
      //
      // v7.3.0（前缀一致性）：
      //  · 历史图片重发：从 chat-images 原图重读成 image_url 块（进程内缓存保证逐字节一致），
      //    只有读不到才退回占位文本 → 前缀不再逐轮变化，TRAE 前缀缓存才能命中
      //  · assistant 回传 reasoning_content：思考过程是上下文的一部分，缺了既丢记忆又断前缀
      //  · view_image 的图随 tool 消息存档，连续 tool 消息之后合并回一条 user 多模态消息
      //    （与 agent loop 内的发送形态一致）
      const canSeeImages = supportsVision(effectiveProviderId, effectiveModel, settings.ai.visionModels);
      const apiHistory: ApiMessage[] = [];
      let pendingToolMedia: Array<{ dataUrl: string; label?: string }> = [];
      const flushToolMedia = (): void => {
        if (pendingToolMedia.length === 0) return;
        const media = pendingToolMedia;
        pendingToolMedia = [];
        if (canSeeImages) {
          const label = media.map(item => item.label).filter(Boolean).join('、');
          apiHistory.push({
            role: 'user',
            content: [
              { type: 'text', text: formatToolImageNote(label) },
              ...media.map(item => ({ type: 'image_url' as const, image_url: { url: item.dataUrl } })),
            ],
          });
        } else {
          apiHistory.push({ role: 'user', content: TOOL_IMAGE_UNSUPPORTED_NOTE });
        }
      };

      const buildApiMessage = async (m: ChatMessage): Promise<ApiMessage[]> => {
        if (m.role === 'user') {
          const isCurrentTurn = m.id === userMsg.id;
          if (isCurrentTurn) {
            return [{
              role: 'user',
              content: buildUserMessageContent({
                text: m.content,
                imageParts: mediaParts,
                // 本轮媒体全部读取失败时（mediaParts 为空）给出缺失占位
                historicalImageCount: mediaParts.length === 0 ? (m.images?.length ?? 0) : 0,
                historicalVideoCount: mediaParts.length === 0 ? (m.videos?.length ?? 0) : 0,
              }),
            }];
          }
          // 历史消息：图片重读后重发（保持前缀一致）；读不到才计入缺失占位
          const imageParts: ApiContentPart[] = [];
          let missingImages = 0;
          for (const img of m.images ?? []) {
            const loaded = await readChatImageForModelCached(img.path);
            if (loaded) {
              imageParts.push({
                type: 'image_url',
                image_url: { url: `data:${loaded.mimeType};base64,${loaded.base64}` },
              });
            } else {
              missingImages += 1;
            }
          }
          return [{
            role: 'user',
            content: buildUserMessageContent({
              text: m.content,
              imageParts,
              historicalImageCount: missingImages,
              historicalVideoCount: m.videos?.length ?? 0,
            }),
          }];
        }
        if (m.role === 'assistant') {
          // v7.0.2：客户端自己生成的提示（报错 / 降级说明）不发给模型 ——
          // 模型没说过这些话，塞回去只会让它以为「我上一条回的是这个」。
          if (m.localOnly) return [];
          // 丢弃「无内容、无思考、无 tool_calls」的空 assistant（agent loop 命中上限时
          // 会残留一个空占位消息），避免污染上下文 / 触发部分网关的校验错误。
          const reasoning = m.reasoningContent?.trim() ? m.reasoningContent : '';
          if (!m.content?.trim() && !reasoning && (!m.toolCalls || m.toolCalls.length === 0)) {
            return [];
          }
          const msg: ApiMessage = {
            role: 'assistant',
            content: m.content || '',
          };
          if (reasoning) msg.reasoning_content = reasoning;
          if (m.toolCalls && m.toolCalls.length > 0) {
            msg.tool_calls = m.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.function.name, arguments: tc.function.arguments },
            }));
          }
          return [msg];
        }
        if (m.role === 'tool') {
          if (m.toolMedia && m.toolMedia.length > 0) {
            pendingToolMedia.push(...m.toolMedia);
          }
          return [{ role: 'tool', tool_call_id: m.toolCallId || '', content: m.content }];
        }
        return [];
      };

      // 保 tool_calls / tool 配对的智能截断：直接 slice 会把 assistant(tool_calls)
      // 与其 tool 结果切开 → 服务端 400 "role 'tool' must be a response to a preceding
      // message with 'tool_calls'"（且孤儿永久留档 → 后续每条都报错）。
      /* v5.6.0：不再按字符数硬砍。
       * 压缩只在「到上限」时由 AI 做一次（见上方 maybeCompact），平时前缀原样发送——
       * 前缀稳定才可能命中 prompt cache，按条数/字符砍等于主动制造缓存未命中。
       */
      const { messages: historyForContext, summary: compactedSummary } = applyCompaction(updatedMessages, compaction);
      for (const m of historyForContext) {
        if (m.role !== 'tool') flushToolMedia();
        apiHistory.push(...(await buildApiMessage(m)));
      }
      flushToolMedia();
      const systemPromptForApi = compactedSummary
        ? `${systemPrompt}\n\n## 更早的对话摘要（已压缩，用于延续上下文；与最近消息冲突时以最近消息为准）\n${compactedSummary}`
        : systemPrompt;
      const apiMessages: ApiMessage[] = [
        { role: 'system', content: systemPromptForApi },
        ...truncateApiMessagesSafely(apiHistory, 0),
      ];

      // 工具 schema（替代旧的提示词注入）
      // v2.11.0: 长期记忆工具跟随设置开关自动启用（不走 MCP 组勾选）
      const memoryTools = settings.context.enableLongTermMemory ? MEMORY_TOOLS : [];
      const enabledTools = [
        ...(mcpEnabled ? (session.mcpEnabledTools ?? mcpActiveTools) : []),
        ...memoryTools,
      ];
      const toolsPayload = buildToolsPayload(enabledTools);
      // v3.6.6：不再靠提示词「训话」。本轮允许调用的工具就是这份白名单，
      // 模型若仍吐出未启用的工具调用，在执行层直接拒绝（见下方 allowedToolNames）。
      const allowedToolNames = new Set(enabledTools);

      // === Agent loop ===
      // 每次 streamChatCompletion 返回 finish_reason='tool_calls' 时，
      // 执行工具→追加 tool 消息→新建 AI 占位→再次请求，循环直到模型不再调用工具。
      const abortCtrl = new AbortController();
      abortRefs.current.set(sessionId, abortCtrl);
      streamingOwnRef.current.add(sessionId);
      setActiveChatStream({
        sessionId,
        startedAt: Date.now(),
        abort: () => abortCtrl.abort(),
        // v5.6.0：让页面重挂载后仍能左右这条 run（思考展开态 / 确认卡片 / 停止）
        activeMessageId: () => streamTargetId,
        pendingConfirmId: () => pendingConfirmId,
        confirm: (confirmId, approved) => {
          const resolver = confirmResolversRef.current.get(confirmId);
          if (resolver) resolver(approved);
        },
      });

      let loopMessages = [...apiMessages];       // 传给 API 的消息序列（循环中追加）
      let currentAiMsgId = aiMsgId;

      /* === 流式合帧器（性能修复）===
       * 旧实现对每个 SSE chunk 立即 setState + 落库。现在 chunk 只累积字符串，
       * UI 更新最多 ~100ms 合并一次（渲染频率恒定，不随 chunk 频率暴涨）。
       * 每轮流式结束/异常时 flush 定稿；落库交给轮次边界与 finally（见 updateSessionMessages）。
       * （applyStreamContent 已提到 try 外 —— finally 定稿也要用它）
       */
      const flushStreamUi = () => {
        if (uiFlushTimer !== null) { clearTimeout(uiFlushTimer); uiFlushTimer = null; }
        applyStreamContent();
        // v5.6.0：流式高频路径只刷界面 + 运行时快照，不写库。
        // 整段会话 JSON.stringify + 原生桥写一次就是一次主线程长任务，
        // 每 100ms 一次会把 WebView 拖到「看起来冻住」。落库交给轮次边界与 finally。
        updateSessionMessages(sessionId, loopDisplayMsgs, 'ui-only');
      };
      const scheduleStreamUi = () => {
        if (uiFlushTimer !== null) return;
        uiFlushTimer = window.setTimeout(() => {
          uiFlushTimer = null;
          applyStreamContent();
          updateSessionMessages(sessionId, loopDisplayMsgs, 'ui-only');
        }, 100);
      };

      // 循环轮数上限 / 工具调用总预算（读取设置页配置，含越界兜底）
      // v5.6.0：可调范围翻倍（轮 1~60、调用 1~200），默认值不变（12 / 20）——
      // 想放宽由用户在设置里自己填，这里只负责不把合法值夹掉。
      // v7.0.3：0 = 不限制（按 Infinity 处理）。设成无限后唯一的刹车是用户手动停止，
      // 所以预算判断一律用 `Infinity` 语义，不要写成 `0 <= 0` 那种会立刻触发的形态。
      const rawIter = Number(settings.ai.toolOptions?.maxIterations);
      const rawCalls = Number(settings.ai.toolOptions?.maxToolCalls);
      const MAX_ITERATIONS =
        Number.isFinite(rawIter) && rawIter >= 0
          ? (rawIter === 0 ? Number.POSITIVE_INFINITY : Math.min(60, Math.floor(rawIter)))
          : 12;
      const MAX_TOOL_CALLS =
        Number.isFinite(rawCalls) && rawCalls >= 0
          ? (rawCalls === 0 ? Number.POSITIVE_INFINITY : Math.min(200, Math.floor(rawCalls)))
          : 20;
      let iteration = 0;
      let toolCallBudget = MAX_TOOL_CALLS;
      let hitLimit = false;

      /* === v7.3.0：截断策略 ===
       * 主人的口径：**只有明确陷入循环（如一直复述一些词）才算良性截断**，
       * 其他停止一律视为恶性打断（要自动续写）。
       * - 良性截断：checkRepetitionLoop 发现复述 → abort 并提示
       * - 恶性打断：finishReason === 'length'（撞输出上限）/ 'interrupted'（流异常断开）
       *   / 只思考没正文就停 → 自动续写，最多 MAX_CONTINUATIONS 次
       */
      let lastLoopCheckAt = 0;
      const checkRepetitionLoop = (): void => {
        if (loopDetected) return;
        const now = Date.now();
        if (now - lastLoopCheckAt < 400) return;
        lastLoopCheckAt = now;
        if (detectRepetition(fullReasoning) || detectRepetition(fullContent)) {
          loopDetected = true;
          console.warn('[ChatPage] 检测到模型陷入复述循环，主动停止（良性截断）');
          abortCtrl.abort();
        }
      };
      let continuationCount = 0;
      const MAX_CONTINUATIONS = 2;
      const makeContinuationPlaceholder = (): ChatMessage => ({
        id: createId(),
        role: 'assistant',
        content: '',
        reasoningContent: '',
        timestamp: Date.now(),
        isThinking: thinkingEnabled,
        thinkingEffort: thinkingEnabled ? thinkingEffort : undefined,
        model: effectiveModel,
      });

      // 危险操作确认：把确认卡片插入对话，阻塞等待用户点击「确认 / 取消」。
      // 未确认前不执行、不返回，agent loop 停在这一行。
      const requestConfirm = (toolName: string, args: Record<string, unknown>): Promise<boolean> => {
        return new Promise<boolean>(resolve => {
          const confirmId = createId();
          pendingConfirmId = confirmId;
          const summary = describeToolAction(toolName, args);
          const preview = describeToolPreview(toolName, args);
          const confirmMsg: ChatMessage = {
            id: createId(),
            role: 'assistant',
            content: '',
            timestamp: Date.now(),
            confirmRequest: { id: confirmId, toolName, summary, preview, status: 'pending' },
          };
          confirmResolversRef.current.set(confirmId, (approved: boolean) => {
            confirmResolversRef.current.delete(confirmId);
            if (pendingConfirmId === confirmId) pendingConfirmId = null;
            loopDisplayMsgs = loopDisplayMsgs.map(m =>
              m.id === confirmMsg.id && m.confirmRequest
                ? { ...m, confirmRequest: { ...m.confirmRequest, status: approved ? 'approved' : 'rejected' } }
                : m
            );
            updateSessionMessages(sessionId, loopDisplayMsgs);
            resolve(approved);
          });
          loopDisplayMsgs = [...loopDisplayMsgs, confirmMsg];
          updateSessionMessages(sessionId, loopDisplayMsgs);
        });
      };

      /* === 媒体降级（v7.0.0）===
       * 主人的诉求：别再「看常数」替模型判罪。
       *
       * 现在的方式是**先实测再降级**：
       *  1. 原样发（图 + 视频）
       *  2. 报「参数类错误」且一个字都没吐 → 去掉 video_url 重发（image_url 是标准字段，
       *     video_url 不是；TRAE 的 SOLO 通道实测会静默丢弃它）
       *  3. 还不行 → 去掉图片，纯文字重发，并把结论记进探测表
       * 走通的那一级会记住，下一轮/下一条消息直接从那一级开始，不再白试。
       */
      let mediaRungRank = 0;
      let mediaSkipNoticeShown = false;

      const sendWithMediaFallback = async (
        toolCallAcc: Map<number, ResolvedToolCall>,
      ): Promise<{ finishReason: string | null }> => {
        const hasVideoPart = mediaParts.some(part => part.type === 'video_url');
        const hasImagePart = mediaParts.some(part => part.type === 'image_url');

        const rungs: Array<{ stripVideo: boolean; stripImage: boolean }> = [
          { stripVideo: false, stripImage: false },
        ];
        if (hasVideoPart) rungs.push({ stripVideo: true, stripImage: false });
        if (hasImagePart) rungs.push({ stripVideo: true, stripImage: true });

        /* 已有实测结论就直接从那一级开始 —— 这才叫「记住了」，
         * 不然每条消息都要先错一次再降级。 */
        let startRank = mediaRungRank;
        if (startRank === 0 && (hasVideoPart || hasImagePart)) {
          const imageBad = hasImagePart && imageCapability(effectiveProviderId, effectiveModel, settings.ai.visionModels) === 'no';
          const videoBad = hasVideoPart && videoCapability(effectiveProviderId, effectiveModel) === 'no';
          if (imageBad) startRank = rungs.length - 1;
          else if (videoBad) startRank = 1;
        }
        if (startRank > 0 && !mediaSkipNoticeShown) {
          mediaSkipNoticeShown = true;
          const notice: ChatMessage = {
            id: createId(),
            role: 'assistant',
            localOnly: true,
            content: `⚠️ 按上次实测，这条通道不吃${startRank >= rungs.length - 1 && hasImagePart ? '图片' : '视频'}，这条直接按${startRank >= rungs.length - 1 && hasImagePart ? '纯文字' : '图片和文字'}发。要它真的看图，换个支持视觉的模型重发。`,
            timestamp: Date.now(),
          };
          const at = loopDisplayMsgs.findIndex(m => m.id === streamTargetId);
          loopDisplayMsgs = at >= 0
            ? [...loopDisplayMsgs.slice(0, at), notice, ...loopDisplayMsgs.slice(at)]
            : [...loopDisplayMsgs, notice];
          updateSessionMessages(sessionId, loopDisplayMsgs, 'immediate');
        }

        let lastError: unknown = null;
        for (let i = startRank; i < rungs.length; i++) {
          const rung = rungs[i]!;
          const messages = rung.stripVideo || rung.stripImage
            ? stripMediaParts(loopMessages, { image: rung.stripImage, video: rung.stripVideo })
            : loopMessages;
          let emittedThisAttempt = false;

          try {
            const result = await streamChatCompletion(
              effectiveBaseURL,
              effectiveAPIKey,
              effectiveModel,
              messages,
              thinkingEnabled,
              thinkingEnabled ? thinkingEffort : null,
              toolsPayload,
              {
                onReasoning: (chunk) => {
                  emittedThisAttempt = true;
                  fullReasoning += chunk;
                  scheduleStreamUi();
                  checkRepetitionLoop();
                },
                onContent: (chunk) => {
                  emittedThisAttempt = true;
                  fullContent += chunk;
                  scheduleStreamUi();
                  checkRepetitionLoop();
                },
                onToolCall: (deltas) => {
                  emittedThisAttempt = true;
                  accumulateToolCallDeltas(toolCallAcc, deltas);
                },
                // v5.6.0：额度面板 —— 服务端给的用量最准，拿到就记到本会话
                onUsage: (usage) => {
                  const recorded = recordSessionUsage(sessionId, usage);
                  if (recorded) setUsageInfo(recorded);
                },
              },
              abortCtrl.signal,
              // TRAE 多账号时用设置页手动指定的账号，其它提供商忽略
              effectiveProvider?.activeCredentialUid,
            );

            // 实测通过 → 记结论（记住哪一级能跑，下次直接从这一级开始）
            if (!rung.stripImage && hasImagePart) {
              recordProbe(effectiveProviderId, effectiveModel, { image: true });
            }
            if (!rung.stripVideo && hasVideoPart) {
              recordProbe(effectiveProviderId, effectiveModel, { video: true });
            }
            if (i > 0) {
              const lost: string[] = [];
              if (rung.stripVideo && hasVideoPart) { recordProbe(effectiveProviderId, effectiveModel, { video: false }); lost.push('视频'); }
              if (rung.stripImage && hasImagePart) { recordProbe(effectiveProviderId, effectiveModel, { image: false }); lost.push('图片'); }
              mediaRungRank = i;
              // 诚实说明这次降级：不编原因，就说什么被丢了、怎么重发的
              const keptLabel = rung.stripImage ? '纯文字' : '图片和文字';
              const notice: ChatMessage = {
                id: createId(),
                role: 'assistant',
                localOnly: true,
                content: `⚠️ 这条通道没接收${lost.join('和')}，已改为「${keptLabel}」重发一次。结论已记住，之后直接按这种方式发。`,
                timestamp: Date.now(),
              };
              const at = loopDisplayMsgs.findIndex(m => m.id === streamTargetId);
              loopDisplayMsgs = at >= 0
                ? [...loopDisplayMsgs.slice(0, at), notice, ...loopDisplayMsgs.slice(at)]
                : [...loopDisplayMsgs, notice];
              updateSessionMessages(sessionId, loopDisplayMsgs, 'immediate');
            }
            return result;
          } catch (err) {
            if ((err as Error)?.name === 'AbortError') throw err;
            lastError = err;
            const message = err instanceof Error ? err.message : String(err);
            // 只有「参数类错误 + 一个字都没吐 + 还有下一级」才降级；
            // 吐过再重试会把内容重复一遍（与 trae 的通道自愈同一条纪律）
            const canDegrade = i < rungs.length - 1
              && !emittedThisAttempt
              && looksLikeParamRejection(message);
            if (!canDegrade) throw err;
            console.warn('[ChatPage] 媒体被拒，降级重发：', message, '→', rungs[i + 1]);
          }
        }
        throw lastError instanceof Error ? lastError : new Error('请求失败（未知原因）');
      };

      /* === 2026-12-24：后台绘制回执 → 搭下一轮的车 ===
       * 只在「轮次边界」调用：此刻没有在途请求，把已完成的后台 draw 结果按
       * 普通文本消息追加到 loopMessages 末尾（角色 user，带 systemNotice 标记
       * 供界面渲染成回执卡片）。纯追加，不改前面任何一条消息，前缀缓存不受影响。 */
      const flushDrawReceiptsToLoop = (): void => {
        const receipts = takeDrawReceipts(sessionId);
        if (receipts.length === 0) return;
        const receiptText = formatDrawReceiptMessage(receipts);
        const noticeMsg: ChatMessage = {
          id: createId(),
          role: 'user',
          content: receiptText,
          timestamp: Date.now(),
          systemNotice: true,
        };
        loopDisplayMsgs = [...loopDisplayMsgs, noticeMsg];
        loopMessages = [...loopMessages, { role: 'user', content: receiptText }];
        updateSessionMessages(sessionId, loopDisplayMsgs);
      };

      while (iteration < MAX_ITERATIONS) {
        iteration++;

        fullContent = '';
        fullReasoning = '';
        streamTargetId = currentAiMsgId;
        const toolCallAcc = new Map<number, ResolvedToolCall>();

        const { finishReason } = await sendWithMediaFallback(toolCallAcc);

        // 本轮流式内容定稿（把合帧中未落地的增量先写进消息，再处理工具/结束）
        flushStreamUi();

        // 检测是否触发了工具调用
        const resolvedToolCalls = Array.from(toolCallAcc.values()).filter(
          tc => tc.id && tc.function.name,
        );
        const hasToolCalls = finishReason === 'tool_calls' || resolvedToolCalls.length > 0;

        if (!hasToolCalls) {
          /* v7.3.0：恶性打断 → 自动续写（见上方截断策略）。
           * 正常情况 finishReason='stop' 且给了正文 → 直接结束。 */
          const truncated = finishReason === 'length' || finishReason === 'interrupted';
          const thinkingOnly = !fullContent.trim() && fullReasoning.trim().length > 0 && !truncated;
          if (truncated || thinkingOnly) {
            if (continuationCount < MAX_CONTINUATIONS) {
              continuationCount += 1;
              const hint = truncated
                ? '（系统提示）上一条回复因输出长度上限被截断。请直接从断点继续写，不要重复已经写过的内容。'
                : '（系统提示）你刚才只进行了思考但还没有给出正文回复。请直接给出最终回复，不要重新开始思考。';
              loopMessages = [
                ...loopMessages,
                {
                  role: 'assistant' as const,
                  content: fullContent || '',
                  ...(fullReasoning ? { reasoning_content: fullReasoning } : {}),
                },
                { role: 'user' as const, content: hint },
              ];
              const hintMsg: ChatMessage = {
                id: createId(),
                role: 'user',
                content: hint,
                timestamp: Date.now(),
              };
              const nextAiMsg = makeContinuationPlaceholder();
              loopDisplayMsgs = [...loopDisplayMsgs, hintMsg, nextAiMsg];
              updateSessionMessages(sessionId, loopDisplayMsgs);
              currentAiMsgId = nextAiMsg.id;
              continue;
            }
            const stopNotice: ChatMessage = {
              id: createId(),
              role: 'assistant',
              localOnly: true,
              content: truncated
                ? '⚠️ 输出连续因长度上限被截断，已自动续写多次仍未写完，先停在这里等主人指示（可输入「继续」）。'
                : '⚠️ 模型连续只思考没给正文，已停止自动重试。',
              timestamp: Date.now(),
            };
            loopDisplayMsgs = [...loopDisplayMsgs, stopNotice];
            updateSessionMessages(sessionId, loopDisplayMsgs);
          }
          // 模型说完了，没有要调用工具 → agent loop 结束
          break;
        }

        // 执行所有 tool_calls：只读并行 / 不同文件写并行 / 同资源串行
        const toolCallResults: NonNullable<ChatMessage['toolCallResults']> = [];
        const apiToolMessages: Array<{ role: 'tool'; tool_call_id: string; content: string }> = [];
        /** view_image 的图片附件（v4.2.5）：不塞进 tool content，单独走一条 user 消息 */
        const toolMedia: Array<{ kind: 'image'; dataUrl: string; label?: string }> = [];

        type ToolJob = {
          index: number;
          tc: ResolvedToolCall;
          args: Record<string, unknown>;
          run: boolean;
          result: ToolResult;
        };
        const jobs: ToolJob[] = [];
        /** 本轮最后一个显式 work：并行执行完成顺序可能乱，最后以「模型写的顺序」为准 */
        let lastExplicitWork = '';

        for (let i = 0; i < resolvedToolCalls.length; i++) {
          const tc = resolvedToolCalls[i];

          // v3.6.6：白名单校验 —— 未在本轮启用列表里的工具一律不执行。
          // 防的是「网关把历史调用重放回来」或「模型凭空编个工具名」，
          // 比在 system prompt 里训话可靠得多。
          if (!allowedToolNames.has(tc.function.name)) {
            jobs.push({
              index: i,
              tc,
              args: {},
              run: false,
              result: {
                success: false,
                error: `工具「${tc.function.name}」本轮未启用（未在 MCP 面板勾选），调用失败、未执行任何操作`,
              },
            });
            continue;
          }

          // 全局工具调用预算：耗尽后不再执行，但仍返回占位结果以保持配对完整
          if (toolCallBudget <= 0) {
            hitLimit = true;
            jobs.push({
              index: i,
              tc,
              args: {},
              run: false,
              result: { success: false, error: '已达到本次对话的工具调用次数上限，该操作未执行' },
            });
            continue;
          }
          toolCallBudget--;

          let args = parseToolArguments(tc.function.arguments);

          // 危险操作（删除类）：先请求用户确认，用户点「确认」才执行
          if (DANGEROUS_TOOLS.has(tc.function.name)) {
            const approved = await requestConfirm(tc.function.name, args);
            if (!approved) {
              jobs.push({
                index: i,
                tc,
                args,
                run: false,
                result: { success: false, error: '用户取消了该操作，未执行' },
              });
              continue;
            }
          }

          // 确认后再固化当前作品：被取消的调用不应该改工作区
          const workParam = WORK_PARAM_BY_TOOL[tc.function.name];
          const explicitWork = workParam && typeof args[workParam] === 'string'
            ? String(args[workParam]).trim()
            : '';
          args = applyWorkContextToArgs(tc.function.name, args, sessionId);
          if (explicitWork) lastExplicitWork = explicitWork;
          jobs.push({ index: i, tc, args, run: true, result: { success: false, error: '工具未执行' } });
        }

        // 资源链：同 key 的调用按发起顺序串行；不同 key 并行。
        // 例：read a.js + read b.js 并行；write a.js 与 edit a.js 串行；
        //     两个 write b.js 也串行，不会出现后写覆盖先写但顺序反了。
        const resourceChains = new Map<string, Promise<void>>();
        const runJob = async (job: ToolJob): Promise<void> => {
          if (!job.run) return;
          const keys = toolResourceKeys(job.tc.function.name, job.args, job.index, sessionId);
          const previous = keys
            .map(key => resourceChains.get(key))
            .filter((promise): promise is Promise<void> => Boolean(promise));

          let release!: () => void;
          const gate = new Promise<void>(resolve => { release = resolve; });
          for (const key of keys) resourceChains.set(key, gate);

          await Promise.all(previous);
          try {
            job.result = await executeToolCall(job.tc.function.name, job.args, sessionId);
          } catch (err) {
            job.result = {
              success: false,
              error: err instanceof Error ? err.message : '工具执行失败',
            };
          } finally {
            release();
          }
        };
        await Promise.all(jobs.map(runJob));
        if (lastExplicitWork) setCurrentWork(lastExplicitWork, sessionId);

        const toolMediaByCallId = new Map<string, Array<{ dataUrl: string; label?: string }>>();
        for (const job of jobs) {
          const result = job.result;
          if (result.media && result.media.length > 0) {
            toolMedia.push(...result.media);
            toolMediaByCallId.set(
              job.tc.id,
              result.media.map(item => ({ dataUrl: item.dataUrl, label: item.label })),
            );
          }
          apiToolMessages.push(formatToolResultMessage(result, job.tc.id));
          toolCallResults.push({
            name: job.tc.function.name,
            success: result.success,
            summary: formatToolResultForUI(result, job.tc.function.name),
          });
        }

        // 把 toolCalls + toolCallResults 写到当前 AI 消息上
        loopDisplayMsgs = loopDisplayMsgs.map(m =>
          m.id === currentAiMsgId
            ? { ...m, toolCalls: resolvedToolCalls, toolCallResults }
            : m
        );

        // 追加 UI 展示用的 tool 消息（v7.3.0：view_image 的图随 tool 消息存档，
        // 下一轮重建上下文时合并回一条 user 多模态消息，前缀才不会断）
        for (let i = 0; i < resolvedToolCalls.length; i++) {
          const tc = resolvedToolCalls[i];
          const mediaForCall = toolMediaByCallId.get(tc.id);
          const toolMsg: ChatMessage = {
            id: createId(),
            role: 'tool',
            content: apiToolMessages[i].content,
            toolCallId: tc.id,
            toolName: tc.function.name,
            timestamp: Date.now(),
            ...(mediaForCall && canSeeImages ? { toolMedia: mediaForCall } : {}),
          };
          loopDisplayMsgs = [...loopDisplayMsgs, toolMsg];
        }
        updateSessionMessages(sessionId, loopDisplayMsgs);

        // 更新传给 API 的消息序列：追加 assistant(tool_calls) + 多条 tool 消息
        loopMessages = [
          ...loopMessages,
          {
            role: 'assistant',
            content: fullContent || '',
            ...(fullReasoning ? { reasoning_content: fullReasoning } : {}),
            tool_calls: resolvedToolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.function.name, arguments: tc.function.arguments },
            })),
          },
          ...apiToolMessages,
        ];

        // v4.2.5：view_image 的图不进 tool 消息（tool content 只能是字符串，
        // 塞 base64 会把上下文撑爆），改成紧随其后的一条 user 多模态消息。
        // v7.3.0：与重建路径（buildApiMessage 处 flushToolMedia）共用同一文案/结构。
        if (toolMedia.length > 0) {
          if (canSeeImages) {
            const label = toolMedia.map(item => item.label).filter(Boolean).join('、');
            loopMessages.push({
              role: 'user',
              content: [
                { type: 'text', text: formatToolImageNote(label) },
                ...toolMedia.map(item => ({ type: 'image_url' as const, image_url: { url: item.dataUrl } })),
              ],
            });
          } else {
            loopMessages.push({
              role: 'user',
              content: TOOL_IMAGE_UNSUPPORTED_NOTE,
            });
          }
        }

        // 工具预算耗尽：结束循环，让用户决定是否继续
        if (toolCallBudget <= 0) {
          hitLimit = true;
          break;
        }

        // 后台绘制若已完成，回执跟本轮工具结果一起带给下一轮请求（纯尾追加）
        flushDrawReceiptsToLoop();

        // 新建一个 AI 占位消息，用于下一轮流式续写
        const nextAiMsg: ChatMessage = {
          id: createId(),
          role: 'assistant',
          content: '',
          reasoningContent: '',
          timestamp: Date.now(),
          isThinking: thinkingEnabled,
          thinkingEffort: thinkingEnabled ? thinkingEffort : undefined,
          model: effectiveModel,
        };
        loopDisplayMsgs = [...loopDisplayMsgs, nextAiMsg];
        updateSessionMessages(sessionId, loopDisplayMsgs);
        currentAiMsgId = nextAiMsg.id;
      }

      if (iteration >= MAX_ITERATIONS) {
        hitLimit = true;
      }

      // 同步外层引用
      currentMsgs = loopDisplayMsgs;

      if (hitLimit) {
        const limitMsg: ChatMessage = {
          id: createId(),
          role: 'assistant',
          // v7.0.2：同样是客户端提示，不进上下文
          localOnly: true,
          content: '_(已达到工具调用次数上限，请继续提问以让 AI 继续)_',
          timestamp: Date.now(),
        };
        currentMsgs = [...currentMsgs, limitMsg];
        updateSessionMessages(sessionId, currentMsgs);
      }
    } catch (error) {
      // 取消未落地的流式合帧：把已流出的内容并入消息（随后统一落库）
      if (uiFlushTimer !== null) { clearTimeout(uiFlushTimer); uiFlushTimer = null; }
      loopDisplayMsgs = loopDisplayMsgs.map(m =>
        m.id === streamTargetId
          ? { ...m, content: fullContent || m.content, reasoningContent: fullReasoning || m.reasoningContent }
          : m
      );
      if ((error as Error).name === 'AbortError') {
        if (loopDetected) {
          // v7.3.0：良性截断 —— 模型陷入复述循环被主动停掉，保留已输出内容并明说原因
          loopDisplayMsgs = loopDisplayMsgs.map(m =>
            m.id === streamTargetId
              ? { ...m, content: m.content || '(已停止)' }
              : m
          );
          const loopNotice: ChatMessage = {
            id: createId(),
            role: 'assistant',
            localOnly: true,
            content: '🛑 检测到模型陷入复述循环（同一段内容反复出现），已自动停止（良性截断）。',
            timestamp: Date.now(),
          };
          loopDisplayMsgs = [...loopDisplayMsgs, loopNotice];
          updateSessionMessages(sessionId, loopDisplayMsgs, 'immediate');
        } else {
          loopDisplayMsgs = loopDisplayMsgs.map(m =>
            m.id === streamTargetId
              ? { ...m, content: m.content || '(已停止)' }
              : m
          );
          updateSessionMessages(sessionId, loopDisplayMsgs, 'immediate');
        }
      } else {
        // v7.0.0：不再替上游编原因。
        // 旧代码拿 `/400/` 判断「模型不吃图」，可 TRAE 的 4001（param is invalid，
        // 真因可能是模型 id / 通道 / 思考档位）也含「400」——于是任何 4001 都被
        // 贴成「这个模型不接受图片输入」，纯属诬告。媒体是否被收，现在由
        // sendWithMediaFallback 真的试出来；这里只如实转达最后的报错。
        const rawError = (error as Error).message;
        const errMsg: ChatMessage = {
          id: streamTargetId,
          role: 'assistant',
          localOnly: true,
          content: `⚠️ ${rawError}`,
          timestamp: Date.now(),
        };
        loopDisplayMsgs = loopDisplayMsgs.map(m => m.id === streamTargetId ? errMsg : m);
        updateSessionMessages(sessionId, loopDisplayMsgs, 'immediate');
      }
      currentMsgs = loopDisplayMsgs;
    } finally {
      // 停止/结束时：清理未落地的合帧 + 把挂起的写库全部落盘（定稿）
      if (uiFlushTimer !== null) { clearTimeout(uiFlushTimer); uiFlushTimer = null; }
      applyStreamContent();
      flushPendingSessionWrites();
      // v5.6.0：流式期间走 'ui-only' 不落库，这里统一写一次定稿
      const finalSession = sessionsRef.current.find(s => s.id === sessionId);
      if (finalSession) saveSessionDb(finalSession).catch(() => {});
      setIsLoading(false, sessionId);
      abortRefs.current.delete(sessionId);
      setActiveChatStream(null, sessionId);
      // ⚠️ 必须在 setActiveChatStream 之后才摘标记：监听器是**同步**触发的，
      // 先摘就会被判成「别人的流」→ 去重载会话列表 → 界面闪一下 + 滚动被打回顶部。
      streamingOwnRef.current.delete(sessionId);
      // === 修复 3：发送后清除预备状态（按钮状态结束）===
      // 自动回执轮次不是用户主动发送，别动用户正在挑的预备条目
      if (!isAutoTurn) {
        setPickerSelectedIds(new Set());
        setPickerInitialEntryId(undefined);
      }
      // v2.6.3: 仅当本次确实消费过预备列表时才清除（此前无条件清除会误清未使用的预备）
      if (consumedPreparedRef.current) {
        delete (window as any)['__yiyan_prepared_entry_ids__'];
        consumedPreparedRef.current = false;
      }
      // 注意：MCP 工具激活改为对话级持久化（session.mcpEnabledTools），
      // 不再在每次发送后清空，让用户在一次对话内可以连续多次调用工具。
    }
  }, [input, isLoading, settings, currentSessionId, sessions, persistSessions, updateSessionMessages, thinkingEnabled, thinkingEffort, mcpEnabled, mcpActiveTools, currentModel, pickerSelectedIds, pendingImages, pendingFiles, externalBusy]);

  handleSendRef.current = handleSend;

  /* === 2026-12-24：后台绘制完成 → 会话空闲时自动起一轮（只起一次） ===
   * - 会话正忙（流式/工具循环）：不触发，loop 会在轮次边界自己把回执带上；
   * - 会话空闲且该会话所有后台绘制都已结束：把已完成但未送达的回执挂给
   *   handleSend（自动轮次），由它作为尾部 user 消息发给模型；多张图合并成一次触发；
   * - 不在当前会话 / 不在聊天页：先不动，等切回该会话或回到聊天页时再判断。 */
  useEffect(() => {
    if (!currentSessionId || isLoading || externalBusy || sessionLoading) return;
    if (autoDrawTurnRef.current) return;
    // 摘要态还没加载 messages 先不动，等加载完（sessionLoading 翻转 / 切会话）再来判断
    const sess = sessionsRef.current.find(s => s.id === currentSessionId);
    if (!sess) return;
    if (sess.messages.length === 0 && (sess.messageCount ?? 0) > 0) return;
    if (hasActiveDrawJobs(currentSessionId)) return;
    if (!hasUndeliveredDrawReceipts(currentSessionId)) return;
    autoDrawTurnRef.current = currentSessionId;
    void handleSendRef.current?.();
  }, [drawJobsVersion, currentSessionId, isLoading, externalBusy, sessionLoading]);

  /* === 输入框撤销 / 重做（模拟 Ctrl+Z / Ctrl+Y，供手机端点击）===
   * 浏览器原生撤销栈在受控 textarea 下会被 React 重渲染打断，
   * 这里自己维护快照栈：记录「上一次 input 变化前的值」。
   * v3.5.0：栈按会话隔离（Map 键=会话 id），切换会话各自保留、互不污染。 */

  // 每次 input 变化时压栈（超过 60 步丢弃最旧）。
  // ⚠️ 本 effect 必须声明在下方「草稿切换 effect」之前：
  //    会话切换那一轮由本 effect 先“吞掉”变化并同步键，草稿 effect 再重建全套基线。
  useEffect(() => {
    const key = currentSessionId ?? '__none__';
    if (historySessionRef.current !== key) {
      historySessionRef.current = key;
      return;
    }
    const h = getHistoryByKey(key);
    const prevSnapshot = inputRefMirror.current;
    if (prevSnapshot === input) return;
    // 若上一次操作是撤销/重做（index 不在末尾），先截断分叉
    if (h.index < h.stack.length - 1) {
      h.stack = h.stack.slice(0, h.index + 1);
    }
    h.stack.push(input);
    if (h.stack.length > 60) h.stack.shift();
    h.index = h.stack.length - 1;
    inputRefMirror.current = input;
    setHistoryVersion(v => v + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, currentSessionId]);

  const applyHistoryValue = useCallback((value: string) => {
    setInput(value);
    inputRefMirror.current = value;
    setHistoryVersion(v => v + 1);
    // 光标移到末尾
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta) ta.setSelectionRange(value.length, value.length);
    });
  }, []);

  // 当前会话的撤销栈（render 期间读取；由 historyVersion / 会话切换触发刷新）
  const activeHistory = inputHistoryMapRef.current.get(currentSessionId ?? '__none__');
  const canUndo = !!activeHistory && activeHistory.index > 0;
  const canRedo = !!activeHistory && activeHistory.index < activeHistory.stack.length - 1;

  const handleUndo = useCallback(() => {
    const h = inputHistoryMapRef.current.get(currentSessionId ?? '__none__');
    if (!h || h.index <= 0) return;
    h.index -= 1;
    applyHistoryValue(h.stack[h.index]);
  }, [currentSessionId, applyHistoryValue]);

  const handleRedo = useCallback(() => {
    const h = inputHistoryMapRef.current.get(currentSessionId ?? '__none__');
    if (!h || h.index >= h.stack.length - 1) return;
    h.index += 1;
    applyHistoryValue(h.stack[h.index]);
  }, [currentSessionId, applyHistoryValue]);
  void historyVersion; // 仅用于触发按钮可用态刷新

  /* === v3.5.0: 输入框草稿 —— 按会话隔离（切换保留、退出不丢）===
   * 切换会话：旧会话立即落盘 → 新会话恢复草稿 → 重建该会话撤销栈基线。
   * （必须放在压栈 effect 之后：压栈 effect 先把切换轮吞掉，这里再统一处理。） */
  useEffect(() => {
    if (lastDraftSessionRef.current === currentSessionId) return;
    const prevId = lastDraftSessionRef.current;
    const prevKey = prevId ?? '__none__';
    lastDraftSessionRef.current = currentSessionId;
    // 离开旧会话：立即落盘当前输入（仅当会话仍存在；已删除会话不写孤儿草稿）
    if (!prevId || sessionsRef.current.some(s => s.id === prevId)) {
      saveChatDraft(prevKey, input);
    }
    // 进入新会话：恢复草稿。
    // 撤销栈：该会话的旧栈仍保留在 Map 里（指针值 == 草稿时原样续用，
    // 切走再切回可继续撤销）；否则（首次进入/栈不存在）以草稿为基线重建。
    // ⚠️ 无论如何都要刷新 mirror，否则恢复动作本身会被压栈、污染撤销历史。
    const drafts = loadChatDrafts();
    const draft = currentSessionId ? (drafts[currentSessionId] ?? '') : (drafts.__none__ ?? '');
    const h = getHistoryByKey(currentSessionId ?? '__none__');
    if (h.stack[h.index] !== draft) {
      h.stack = [draft];
      h.index = 0;
    }
    inputRefMirror.current = draft;
    historySessionRef.current = currentSessionId ?? '__none__';
    setHistoryVersion(v => v + 1);
    setInput(draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSessionId]);

  // 输入变化 → 500ms 防抖落盘（会话切换/页面卸载时另有立即 flush）
  useEffect(() => {
    const key = currentSessionId ?? '__none__';
    const timer = window.setTimeout(() => saveChatDraft(key, input), 500);
    return () => window.clearTimeout(timer);
  }, [input, currentSessionId]);

  // input 最新值镜像（供卸载兜底 flush 读取）
  useEffect(() => {
    inputLiveRef.current = input;
  }, [input]);

  // 退出聊天页（组件卸载）：把最新输入兜底落盘，防抖窗口内退出不丢
  useEffect(() => {
    return () => {
      const prevId = lastDraftSessionRef.current;
      if (prevId && !sessionsRef.current.some(s => s.id === prevId)) return;
      saveChatDraft(prevId ?? '__none__', inputLiveRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleClearMessages = useCallback(() => {
    if (!currentSession) return;
    if (!confirm('确定清空当前对话？')) return;
    const cleared = { ...currentSession, messages: [], title: '新对话', mcpSearchResults: [] };
    persistSessions(sessions.map(s => s.id === currentSession.id ? cleared : s));
    setMcpSelectedIds(new Set());
    // v5.6.0：清空对话也要清掉额度，否则会显示上一段历史留下的占用
    clearSessionUsage(currentSession.id);
    setUsageInfo(null);
  }, [currentSession, sessions, persistSessions]);

  // 取消重命名
  const handleCancelRename = useCallback(() => {
    setRenamingId(null);
    setRenameValue('');
  }, []);

  // 打开 MCP 搜索结果面板（回看已选上下文）
  const handleOpenMcpResults = useCallback(() => {
    setMcpSearchOpen(true);
    setMcpSelectedIds(new Set(currentSession?.mcpSearchResults?.map(r => r.entryId) ?? []));
  }, [currentSession]);

  // MCP 按钮：点击始终展开 / 切换 MCP 选择面板（v2.11.0）
  // 不再"亮着时点击=一键清空所有工具"（极易误触丢配置）；
  // "全部关闭"操作由面板底部的「清空已启用工具」按钮承载。
  const handleToggleMcp = useCallback(() => {
    setMcpPickerOpen(prev => !prev);
  }, []);

  /* === v3.6.0: 提示词挂载 === */
  const handleTogglePromptPicker = useCallback(() => {
    setPromptPickerOpen(prev => !prev);
  }, []);
  const handleClosePromptPicker = useCallback(() => setPromptPickerOpen(false), []);

  /** 点一条：已挂 → 移除；未挂 → 挂上（同一条不重复挂） */
  const handlePickPrompt = useCallback((id: string) => {
    if (attachedPromptIds.includes(id)) {
      setAttachedPromptIds(prev => prev.filter(x => x !== id));
      return;
    }
    // 只在挂载时记一次使用（用于「最近用过的排前面」），不刷 updatedAt
    touchPromptUse(id);
    setAttachedPromptIds(prev => [...prev, id]);
  }, [attachedPromptIds]);

  const handleDetachPrompt = useCallback((id: string) => {
    setAttachedPromptIds(prev => prev.filter(x => x !== id));
  }, []);

  // 稳定的面板开合回调（供 memo 化子组件使用，避免每次渲染产生新引用）
  const handleOpenSidebar = useCallback(() => setSidebarOpen(true), []);
  const handleCloseSidebar = useCallback(() => setSidebarOpen(false), []);
  const handleToggleModelPicker = useCallback(() => setModelPickerOpen(prev => !prev), []);
  const handleCloseMcpPicker = useCallback(() => setMcpPickerOpen(false), []);
  const handleCloseModelSheet = useCallback(() => setModelPickerOpen(false), []);

  /* === 顶条 ⋯ 菜单：把原来散在头部按钮里的入口收进来 === */
  const handleToggleOpsMenu = useCallback(() => setOpsMenuOpen(prev => !prev), []);
  const handleCloseOpsMenu = useCallback(() => setOpsMenuOpen(false), []);
  const handleOpsSessionList = useCallback(() => {
    setOpsMenuOpen(false);
    setSidebarOpen(true);
  }, []);
  const handleOpsNewChat = useCallback(() => {
    setOpsMenuOpen(false);
    handleNewChat();
  }, [handleNewChat]);
  const handleOpsModel = useCallback(() => {
    setOpsMenuOpen(false);
    setModelPickerOpen(true);
  }, []);
  const handleOpsPrompt = useCallback(() => {
    setOpsMenuOpen(false);
    setPromptPickerOpen(true);
  }, []);
  const handleOpsExport = useCallback(() => {
    setOpsMenuOpen(false);
    handleEnterSelectMode();
  }, [handleEnterSelectMode]);
  const handleOpsClear = useCallback(() => {
    setOpsMenuOpen(false);
    handleClearMessages();
  }, [handleClearMessages]);

  // 切换思考模式开关（v2.11.0: 对话级持久化）
  const handleToggleThinking = useCallback(() => {
    const next = !thinkingEnabled;
    setThinkingEnabled(next);
    persistThinkingState({ thinkingEnabled: next });
  }, [thinkingEnabled, persistThinkingState]);

  // 切换思考强度（v2.11.0: 对话级持久化）
  const handleToggleEffort = useCallback(() => {
    const next = thinkingEffort === 'high' ? 'max' : 'high';
    setThinkingEffort(next);
    persistThinkingState({ thinkingEffort: next });
  }, [thinkingEffort, persistThinkingState]);

  return (
    <div className={`chat-page ${isMobile ? 'mobile' : ''} ${sidebarOpen ? 'sidebar-open' : ''}`}>
      {/* === 左侧栏 === */}
      <ChatSidebar
        sessions={sessions}
        currentSessionId={currentSessionId}
        sidebarOpen={sidebarOpen}
        historyTopSignal={historyTopSignal}
        isMobile={isMobile}
        modelOptions={modelOptions}
        renamingId={renamingId}
        renameValue={renameValue}
        onRenameValueChange={setRenameValue}
        onSelectSession={handleSelectSession}
        onDeleteSession={handleDeleteSession}
        onStartRename={handleStartRename}
        onRenameSubmit={handleRenameSubmit}
        onCancelRename={handleCancelRename}
        onForkSession={handleForkSession}
        onNewChat={handleNewChat}
        onCloseSidebar={handleCloseSidebar}
      />

      {sidebarOpen && (
        <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} />
      )}

      {/* === 右侧对话区 === */}
      <main className="chat-main">
        {/* === 顶条 46px：左返回 / 中标题 / 右 ⋯ === */}
        <header className={`chat5-bar ${barScrolled ? 'is-scrolled' : ''}`}>
          {selectMode ? (
            <>
              <button className="chat5-icon-btn" onClick={handleExitSelectMode} aria-label="退出选择">
                <IconClose size={16} strokeWidth={2} />
              </button>
              <span className="chat5-bar-title">已选 {selectedMsgIds.size} 条</span>
              <button
                className="chat5-export-btn"
                onClick={handleExportSelected}
                disabled={selectedMsgIds.size === 0 || isExporting}
              >
                {isExporting ? '导出中…' : '导出图片'}
              </button>
            </>
          ) : (
            <>
              <button className="chat5-icon-btn" onClick={handleReturnBack} aria-label="返回">
                <IconBack size={18} />
              </button>
              <h1 className="chat5-bar-title">{currentSession?.title || '新对话'}</h1>
              <div className="chat5-bar-right">
                {/* 模型：一步可换。之前藏在 ⋯ 里，换一次要点两下 */}
                <button
                  className="chat5-model-pill"
                  onClick={() => setModelPickerOpen(true)}
                  title={currentModelLabel}
                >
                  {currentModelLabel}
                </button>
                {(currentSession?.mcpSearchResults?.length ?? 0) > 0 && (
                  <button className="chat5-mcp-chip" onClick={handleOpenMcpResults} title="查看已选上下文">
                    <IconTool size={13} />
                    <span>{currentSession?.mcpSearchResults?.length}</span>
                  </button>
                )}
                <button
                  className={`chat5-icon-btn ${opsMenuOpen ? 'on' : ''}`}
                  onClick={handleToggleOpsMenu}
                  aria-label="更多操作"
                  aria-expanded={opsMenuOpen}
                >
                  <IconMore size={18} />
                </button>

                {opsMenuOpen && (
                  <>
                    <div className="chat5-menu-scrim" onClick={handleCloseOpsMenu} />
                    <div className="s-menu chat5-menu" role="menu">
                      <button className="chat5-menu-row" role="menuitem" onClick={handleOpsSessionList}>
                        <span className="chat5-menu-ico"><IconMessage size={15} /></span>
                        <span className="chat5-menu-label">会话列表</span>
                      </button>
                      <button className="chat5-menu-row" role="menuitem" onClick={handleOpsNewChat}>
                        <span className="chat5-menu-ico"><IconPlus size={15} /></span>
                        <span className="chat5-menu-label">新对话</span>
                      </button>
                      <button className="chat5-menu-row" role="menuitem" onClick={handleOpsModel}>
                        <span className="chat5-menu-ico"><IconBrain size={15} /></span>
                        <span className="chat5-menu-label">模型</span>
                        <span className="chat5-menu-value">{currentModelLabel}</span>
                      </button>
                      {/* v5.6.0：上下文额度（直接显示占用百分比，点开看明细） */}
                      <button
                        className="chat5-menu-row"
                        role="menuitem"
                        onClick={() => { setOpsMenuOpen(false); setUsageOpen(true); }}
                      >
                        <span className="chat5-menu-ico"><IconDatabase size={15} /></span>
                        <span className="chat5-menu-label">上下文额度</span>
                        <span className={`chat5-menu-value ${contextPercent >= 80 ? 'warn' : ''}`}>{contextPercent}%</span>
                      </button>
                      <button className="chat5-menu-row" role="menuitem" onClick={handleOpsPrompt}>
                        <span className="chat5-menu-ico"><IconClipboard size={15} /></span>
                        <span className="chat5-menu-label">提示词库</span>
                      </button>
                      <button
                        className="chat5-menu-row"
                        role="menuitem"
                        onClick={handleOpsExport}
                        disabled={messages.length === 0}
                      >
                        <span className="chat5-menu-ico"><IconShare size={15} /></span>
                        <span className="chat5-menu-label">选择消息导出</span>
                      </button>
                      <button
                        className="chat5-menu-row danger"
                        role="menuitem"
                        onClick={handleOpsClear}
                        disabled={messages.length === 0}
                      >
                        <span className="chat5-menu-ico"><IconTrash size={14} /></span>
                        <span className="chat5-menu-label">清空对话</span>
                      </button>
                    </div>
                  </>
                )}

                {/* v5.6.0：上下文额度悬浮窗 */}
                {usageOpen && (
                  <>
                    <div className="chat5-menu-scrim" onClick={() => setUsageOpen(false)} />
                    <div className="chat5-usage-pop" role="dialog" aria-label="上下文额度">
                      <div className="usage-head">
                        <span className="usage-title">上下文额度</span>
                        <span className={`usage-pct ${contextPercent >= 80 ? 'warn' : ''}`}>{contextPercent}%</span>
                      </div>
                      <div className="usage-bar">
                        <span
                          className={contextPercent >= 80 ? 'warn' : ''}
                          style={{ width: `${Math.max(1, contextPercent)}%` }}
                        />
                      </div>
                      <div className="usage-sub">
                        {fmtTokens(contextUsedTokens)} / {fmtTokens(contextBudget.promptMax)} tokens
                        <span className="usage-dot">·</span>
                        窗口 {fmtTokens(contextBudget.window)}
                        {contextBudget.estimated && <span className="usage-tag">估算</span>}
                      </div>

                      <div className="usage-sec">
                        <div className="usage-sec-title">最近一次请求</div>
                        <div className="usage-row"><span>输入</span><b>{fmtTokens(usageInfo?.input)}</b></div>
                        <div className="usage-row">
                          <span>其中缓存命中</span>
                          <b>
                            {fmtTokens(usageInfo?.cacheHit)}
                            {usageInfo?.input && usageInfo?.cacheHit
                              ? <em>{Math.round((usageInfo.cacheHit / usageInfo.input) * 100)}%</em>
                              : null}
                          </b>
                        </div>
                        <div className="usage-row"><span>输出</span><b>{fmtTokens(usageInfo?.output)}</b></div>
                        <div className="usage-row"><span>其中思考</span><b>{fmtTokens(usageInfo?.reasoning)}</b></div>
                      </div>

                      <div className="usage-sec">
                        <div className="usage-sec-title">本会话累计</div>
                        <div className="usage-row"><span>请求轮次</span><b>{usageInfo?.turns ?? 0}</b></div>
                        <div className="usage-row"><span>输入合计</span><b>{fmtTokens(usageInfo?.accumulatedInput)}</b></div>
                        <div className="usage-row"><span>输出合计</span><b>{fmtTokens(usageInfo?.accumulatedOutput)}</b></div>
                      </div>

                      <div className="usage-note">
                        {effectiveProviderId === 'trae'
                          ? (
                            <>
                              {traeCredits !== null && (
                                <div className="usage-credit">TRAE 积分余额 {traeCredits.toFixed(2)}</div>
                              )}
                              TRAE 按积分倍率计费，不是货币；这里只统计 tokens。
                            </>
                          )
                          : '该通道没有公开单价，这里只统计 tokens，不折算金额。'}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </header>

        {/* 消息流 */}
        {sessionLoading ? (
          <div className="chat-session-loading">正在加载对话…</div>
        ) : (
          <ChatMessageList
            messages={messages}
            sessionId={currentSessionId}
            selectMode={selectMode}
            selectedMsgIds={selectedMsgIds}
            isLoading={isLoading}
            hasApiKey={!!providerAPIKey}
            containerRef={messagesContainerRef}
            endRef={messagesEndRef}
            onToggleSelect={handleToggleSelectMsg}
            onConfirmAction={resolveConfirm}
            onDeleteTurn={handleDeleteTurn}
            compaction={currentSession?.compaction ?? null}
            drawJobsVersion={drawJobsVersion}
          />
        )}

        {/* v5.6.0：正在做一次 AI 上下文压缩（到上限才会出现，一般几秒） */}
        {compactingContext && (
          <div className="chat-compacting">正在压缩较早的上下文…</div>
        )}

        {/* 翻上去看历史时，右下角给一个回底部小钮 */}
        {!atBottom && messages.length > 0 && (
          <button
            className="chat5-scroll-btn"
            onClick={() => {
              // 显式「我要回底部」：解除手势冷却并重新锁定吸附
              userGestureAtRef.current = 0;
              stickToBottomRef.current = true;
              scrollMessagesToBottom(true);
            }}
            aria-label="回到底部"
            title="回到底部"
          >
            <IconChevronDown size={16} />
          </button>
        )}

        {/* === MCP 搜索面板（半页，支持数据/待办切换）=== */}
        {mcpSearchOpen && (
          <EntryPickerPanel
            selectedIds={mcpSelectedIds}
            onSelectionChange={setMcpSelectedIds}
            onClose={() => setMcpSearchOpen(false)}
            initialMode={mcpPickerMode}
          />
        )}

        {/* 底部输入区 */}
        <ChatInputArea
          pickerSelectedCount={pickerSelectedIds.size}
          onOpenPicker={handleUploadClick}
          recentPickerEnabled={recentPickerEnabled}
          onToggleRecent={handleRecentPickerToggle}
          thinkingEnabled={thinkingEnabled}
          onToggleThinking={handleToggleThinking}
          thinkingEffort={thinkingEffort}
          onToggleEffort={handleToggleEffort}
          mcpEnabled={mcpEnabled}
          mcpPickerOpen={mcpPickerOpen}
          mcpActiveTools={mcpActiveTools}
          onToggleMcp={handleToggleMcp}
          onCloseMcpPicker={handleCloseMcpPicker}
          onSetMcpTools={handleSetSessionMcpTools}
          mcpSearchCount={currentSession?.mcpSearchResults?.length ?? 0}
          onOpenMcpResults={handleOpenMcpResults}
          mcpGroups={mcpGroups}
          promptPickerOpen={promptPickerOpen}
          onTogglePromptPicker={handleTogglePromptPicker}
          onClosePromptPicker={handleClosePromptPicker}
          onPickPrompt={handlePickPrompt}
          attachedPrompts={attachedPrompts}
          onDetachPrompt={handleDetachPrompt}
          input={input}
          onInputChange={setInput}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
          isLoading={isLoading}
          onSend={handleSend}
          onStop={handleStop}
          textareaRef={textareaRef}
          undo={turnUndo ? { onUndo: handleUndoTurnDelete } : null}
          pendingImages={pendingImages}
          showCameraButton={showCameraButton}
          onPickImages={handlePickImages}
          onTakePhoto={handleTakePhoto}
          onRemovePendingImage={handleRemovePendingImage}
          onPasteImages={handlePasteImages}
          pendingFiles={pendingFiles}
          onPickFiles={handlePickFiles}
          onRemovePendingFile={handleRemovePendingFile}
          pendingVideos={pendingVideos}
          onRemovePendingVideo={handleRemovePendingVideo}
        />
      </main>

      {/* === 模型抽屉（原头部的下拉，搬到底部升起的面板里）===
          v5.0.1：挂到 body。Chat 在带 transform 的 TabShell pane 里，
          面板留在原地会被底栏压住。 */}
      {modelPickerOpen && createPortal(
        <div className="chat5-sheet-wrap">
          <div className="chat5-scrim" onClick={handleCloseModelSheet} />
          <section className="s-sheet chat5-sheet" role="dialog" aria-label="选择模型">
            <span className="s-sheet-grip" />
            <div className="chat5-sheet-head">
              <div className="chat5-sheet-titles">
                <b>模型</b>
                <span>这个对话用哪个模型回答</span>
              </div>
              <button className="chat5-icon-btn" onClick={handleCloseModelSheet} aria-label="关闭">
                <IconClose size={14} />
              </button>
            </div>
            <div className="chat5-sheet-scroll">
              {missingSessionModel && (
                <button className="chat5-model-row on" onClick={() => handleSelectModel(currentModel)}>
                  <span className="chat5-model-name">{currentModel.split('::').pop()}</span>
                  <IconCheck size={13} />
                </button>
              )}
              {modelOptions.map((opt, i) => {
                const showGroup = !!opt.group && opt.group !== modelOptions[i - 1]?.group;
                return (
                  <Fragment key={opt.value || 'default'}>
                    {showGroup && <div className="chat5-sheet-label">{opt.group}</div>}
                    <button
                      className={`chat5-model-row ${currentModel === opt.value ? 'on' : ''}`}
                      onClick={() => handleSelectModel(opt.value)}
                    >
                      <span className="chat5-model-name">{opt.label}</span>
                      {currentModel === opt.value && <IconCheck size={13} />}
                    </button>
                  </Fragment>
                );
              })}
              <div className="chat5-sheet-sep" />
              <button
                className="chat5-model-row balance"
                onClick={handleQueryBalance}
                disabled={balanceInfo.isQuerying}
              >
                <span className="chat5-model-name">
                  {balanceInfo.isQuerying
                    ? '正在查询余额…'
                    : balanceInfo.currentBalance !== null
                      ? `余额 ${balanceInfo.currentBalance.toFixed(2)} 元`
                      : '查询余额'}
                </span>
                {balanceInfo.currentBalance !== null && balanceInfo.lastBalance !== null && (
                  <span className="chat5-balance-used">
                    上次到这次用了 {(balanceInfo.lastBalance - balanceInfo.currentBalance).toFixed(2)} 元
                  </span>
                )}
              </button>
            </div>
          </section>
        </div>,
        document.body
      )}

      {/* === 条目选择器面板 === */}
      {entryPickerOpen && (
        <EntryPickerPanel
          selectedIds={pickerSelectedIds}
          onSelectionChange={setPickerSelectedIds}
          onClose={() => setEntryPickerOpen(false)}
          initialEntryId={pickerInitialEntryId}
        />
      )}

      {/* === 导出中遮罩 === */}
      {isExporting && (
        <div className="chat-export-overlay">
          <div className="chat-export-loading glass">
            <span className="loading-spinner" />
            <span>正在生成图片…</span>
          </div>
        </div>
      )}
    </div>
  );
}
