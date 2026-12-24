/**
 * Chat 页消息列表 —— 一条「对话流」，不是气泡墙
 *
 * 结构决策：
 * - AI 消息不套气泡，100% 宽直接排在纸面上（20px 内边距，16px/1.78 正文）；
 * - 用户消息右对齐，78% 最大宽，珊瑚色薄底，右下角收紧；
 * - 日期分隔是居中的 11px 小字，不是横线；
 * - 复制 / 删除这一轮收在每条消息右下角，hover 或长按时才浮出来。
 *
 * 状态与业务逻辑由父组件 ChatPage 持有，本组件只负责展示。
 *
 * 性能说明：单条消息由 React.memo 隔离、Markdown 渲染结果按 content 缓存。
 * 流式期间父组件高频更新 messages 时，只有「正在写入的最后一条」消息重渲染，
 * 历史消息（引用未变）全部跳过 —— 修复长对话下流式卡顿的主因之一。
 */
import { memo, useMemo, useState, useEffect, useRef, Fragment } from 'react';
import type { RefObject } from 'react';
import { useNavigate } from 'react-router-dom';
import { renderMarkdown } from '@/utils/markdown';
import { readImageAsSrc } from '@/services/attachmentService';
import { ImageViewer } from '@/components/ImageViewer';
import { IconMessage, IconCheck, IconBrain, IconFile, IconChevronRight, IconChevronDown, IconClipboard } from '@/components/icons';
import { formatTime, splitChatFileBlocks, formatCharCount, hasBlockSegments } from '../chatUtils';
import { installChatSelectionGuard } from '../chatSelectionGuard';
import type { ChatMessage, ChatImage, ChatVideo } from '../chatTypes';
import { getDrawJob, type DrawJob } from '@/services/drawJobs';

interface ChatMessageListProps {
  messages: ChatMessage[];
  /** 当前会话 id（点文件卡片跳独立页时拼路由） */
  sessionId: string | null;
  selectMode: boolean;
  selectedMsgIds: Set<string>;
  isLoading: boolean;
  hasApiKey: boolean;
  containerRef: RefObject<HTMLDivElement>;
  endRef: RefObject<HTMLDivElement>;
  onToggleSelect: (msgId: string) => void;
  /** 危险操作确认：confirmId + 是否批准 */
  onConfirmAction?: (confirmId: string, approved: boolean) => void;
  /** v3.8.1：删除本轮对话（该 AI 消息 + 它对应的用户消息） */
  onDeleteTurn?: (msgId: string) => void;
  /** v5.6.0：上下文压缩记录 —— 在消息流顶部显示「较早的 N 条已压缩」 */
  compaction?: { summary: string; coveredCount: number } | null;
  /** 后台绘制任务版本号：drawJobs 有变化时刷新 draw_image 工具卡片状态 */
  drawJobsVersion?: number;
}

/** v4.3.0：长按 600ms 删除这一轮；松手即取消，删后由输入区给 5 秒撤销 */
const HOLD_DELETE_MS = 600;

/** 日期分组键（本地时区） */
function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 日期分隔文案：今天 / 昨天 / 11月27日 */
function dayLabel(ts: number): string {
  const now = new Date();
  const d = new Date(ts);
  if (dayKey(ts) === dayKey(now.getTime())) return '今天';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(ts) === dayKey(yesterday.getTime())) return '昨天';
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

function TurnDeleteButton({ onDelete }: { onDelete: () => void }) {
  const [holding, setHolding] = useState(false);
  const activeRef = useRef(false);
  const rafRef = useRef(0);
  const timerRef = useRef(0);
  const startRef = useRef(0);

  const stop = () => {
    activeRef.current = false;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (timerRef.current) clearTimeout(timerRef.current);
    rafRef.current = 0;
    timerRef.current = 0;
    setHolding(false);
  };

  const begin = (el: HTMLButtonElement) => {
    if (activeRef.current) return;
    activeRef.current = true;
    setHolding(true);
    startRef.current = performance.now();
    el.style.setProperty('--p', '0');
    const tick = () => {
      const p = Math.min(100, ((performance.now() - startRef.current) / HOLD_DELETE_MS) * 100);
      el.style.setProperty('--p', String(p));
      if (p < 100) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    timerRef.current = window.setTimeout(() => {
      stop();
      onDelete();
    }, HOLD_DELETE_MS);
  };

  return (
    <button
      type="button"
      className={`turn-delete-btn ${holding ? 'holding' : ''}`}
      title="按住 0.6 秒删除这一轮"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        // 键盘 / 读屏激活的 click detail 为 0：直接删，靠 5 秒撤销兜底
        if (e.detail === 0) onDelete();
      }}
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        begin(e.currentTarget);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
          e.preventDefault();
          e.stopPropagation();
          begin(e.currentTarget);
        }
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') stop();
      }}
    >
      {holding ? '松手取消' : '长按删除'}
    </button>
  );
}

/** v4.2.6：复制本条正文（剪贴板不可用时退化成临时 textarea） */
async function copyPlainText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

/** v4.2.6：思考行里的「复制」—— 点一下变「确认复制？」，再点才复制这条回复的正文 */
function TurnCopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'armed' | 'done'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const t = window.setTimeout(() => setState('idle'), state === 'done' ? 1500 : 3000);
    return () => window.clearTimeout(t);
  }, [state]);

  return (
    <button
      type="button"
      className={`turn-copy-btn ${state}`}
      title="复制这条回复的正文"
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (state === 'armed') {
          const ok = await copyPlainText(text);
          setState(ok ? 'done' : 'idle');
        } else if (state === 'idle') {
          setState('armed');
        }
      }}
    >
      {state === 'armed' ? '确认复制？' : state === 'done' ? '已复制' : '复制'}
    </button>
  );
}

/* === 消息内的图片网格（v3.5.3）=== */
/**
 * 读缩略图先顶上；打开大图后再补读原图并替换（点开不等待）。
 * 文件缺失（换设备恢复、手动清理）时显示「图片已丢失」占位，不渲染破图。
 */
function ChatImageGrid({ images }: { images: ChatImage[] }) {
  const [thumbs, setThumbs] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [fulls, setFulls] = useState<Record<number, string>>({});
  const [viewerStart, setViewerStart] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    (async () => {
      const list = await Promise.all(images.map(img => readImageAsSrc(img.thumbPath)));
      if (cancelled) return;
      setThumbs(list);
      setLoaded(true);
    })();
    return () => { cancelled = true; };
  }, [images]);

  // 观看期间后台补读原图（缩略图仅 400px，放大后糊）
  useEffect(() => {
    if (viewerStart === null) return;
    let cancelled = false;
    (async () => {
      for (let i = 0; i < images.length; i++) {
        const src = await readImageAsSrc(images[i].path);
        if (cancelled) return;
        if (src) setFulls(prev => ({ ...prev, [i]: src }));
      }
    })();
    return () => { cancelled = true; };
  }, [viewerStart, images]);

  const viewerImages = images.map((_, i) => fulls[i] || thumbs[i] || '');

  return (
    <>
      <div className={`chat-msg-images count-${Math.min(images.length, 3)}`}>
        {!loaded
          ? images.map((img, i) => <div key={img.path} className="chat-msg-image skeleton" />)
          : images.map((img, i) => (
            thumbs[i] ? (
              <img
                key={img.path}
                src={thumbs[i]}
                alt={`图片 ${i + 1}`}
                className="chat-msg-image"
                onClick={() => setViewerStart(i)}
                title="点击查看大图"
              />
            ) : (
              <div key={img.path} className="chat-msg-image missing" title="图片文件已不在本机">
                图片已丢失
              </div>
            )
          ))}
      </div>

      {viewerStart !== null && (
        <ImageViewer
          images={viewerImages}
          startIndex={viewerStart}
          onClose={() => setViewerStart(null)}
          resolveSaveSource={async (i) => {
            // v6.3.0：保存必须落「原图」。fulls 是后台异步补的，手快时还没到，
            // 这里兜底现读一次，绝不让 400px 的缩略图冒充原图存出去。
            const cached = fulls[i];
            if (cached) return cached;
            const img = images[i];
            if (!img) return null;
            const src = await readImageAsSrc(img.path);
            return src || null;
          }}
        />
      )}
    </>
  );
}

/* === 消息内的视频卡片（v6.3.0）=== */
/** 字节数转可读文案 */
function fmtBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 视频不内嵌播放器：聊天里塞 <video> 会让长对话变重，而且 Capacitor 的
 * 私有目录路径不能直接给 <video src>。这里给「首帧 + 文件名 + 发送状态」，
 * 想真看视频去文件与作品（视频副本就在 chat-files/ 里，可 copy_file）。
 */
function ChatVideoList({ videos }: { videos: ChatVideo[] }) {
  const [posters, setPosters] = useState<Record<number, string>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(videos.map(async (v, i) => {
        if (!v.posterPath) return [i, ''] as const;
        const src = await readImageAsSrc(v.posterPath);
        return [i, src] as const;
      }));
      if (cancelled) return;
      const next: Record<number, string> = {};
      for (const [i, src] of entries) if (src) next[i] = src;
      setPosters(next);
    })();
    return () => { cancelled = true; };
  }, [videos]);

  return (
    <div className="chat-msg-videos">
      {videos.map((v, i) => (
        <div className="chat-msg-video" key={`${v.path}-${i}`}>
          <span className="chat-msg-video-thumb">
            {posters[i]
              ? <img src={posters[i]} alt={v.name} />
              : <span className="chat-msg-video-glyph" aria-hidden="true">▶</span>}
          </span>
          <span className="chat-msg-video-main">
            <span className="chat-msg-video-name">{v.name}</span>
            <span className="chat-msg-video-sub">
              {fmtBytes(v.size)} · {v.inlined ? '整段已发给模型' : '仅首帧发给模型'}
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}

/* === 单条消息（React.memo 隔离：props 全稳定时跳过重渲染）=== */
interface ChatMessageItemProps {
  msg: ChatMessage;
  sessionId: string | null;
  selectMode: boolean;
  isSelected: boolean;
  /** 是否为「正在流式的最后一条消息」（控制思维链默认展开） */
  streamingActive: boolean;
  onToggleSelect: (msgId: string) => void;
  onConfirmAction?: (confirmId: string, approved: boolean) => void;
  onDeleteTurn?: (msgId: string) => void;
  drawJobsVersion?: number;
}

const ChatMessageItem = memo(function ChatMessageItem({
  msg,
  sessionId,
  selectMode,
  isSelected,
  streamingActive,
  onToggleSelect,
  onConfirmAction,
  onDeleteTurn,
  drawJobsVersion,
}: ChatMessageItemProps) {
  const confirm = msg.confirmRequest;
  const isSelectable = selectMode && msg.role !== 'tool' && !confirm && !msg.systemNotice;
  const navigate = useNavigate();

  /** 后台绘制任务状态（draw_image 现在是提交即返回，工具消息里只有 jobId） */
  const drawJob = useMemo<DrawJob | null>(() => {
    if (msg.role !== 'tool' || msg.toolName !== 'draw_image') return null;
    try {
      const parsed = JSON.parse(msg.content) as { success?: boolean; data?: Record<string, unknown> };
      const jobId = typeof parsed?.data?.jobId === 'string' ? parsed.data.jobId : '';
      return jobId ? getDrawJob(jobId) ?? null : null;
    } catch {
      return null;
    }
  }, [msg.role, msg.toolName, msg.content, drawJobsVersion]);

  // v3.6.4：用户消息里的「文件块」单独抽出来做卡片，点开跳独立页看全文
  // v6.5.0：提示词块同样折叠成卡片（气泡里只留标题，点开原地展开）
  const segments = useMemo(
    () => (msg.role === 'user' && !confirm ? splitChatFileBlocks(msg.content) : []),
    [msg.role, msg.content, confirm],
  );
  const hasFileBlocks = hasBlockSegments(segments);

  // v3.6.5：文件类工具结果 → 可点卡片，点一下直接全屏打开（不用绕文件管理器）
  // v4.1.0：带上「写的是哪一页」，点开直接落在那一页，而不是永远回到目录页
  const toolFiles = useMemo<Array<{ work: string; page?: string; hint?: string }>>(() => {
    if (msg.role !== 'tool') return [];
    const name = msg.toolName ?? '';
    if (!['write_file', 'write_files', 'read_file', 'list_files', 'edit_file', 'copy_file', 'search_in_work', 'set_cover'].includes(name)) return [];
    try {
      const parsed = JSON.parse(msg.content) as { success?: boolean; data?: Record<string, unknown> };
      if (parsed?.success !== true) return [];
      const data = parsed.data ?? {};
      const out: Array<{ work: string; page?: string; hint?: string }> = [];

      const work = typeof data.name === 'string' ? data.name.trim() : '';
      const page = typeof data.path === 'string' ? data.path.trim() : '';
      if (work) {
        out.push({
          work,
          page: page || undefined,
          hint: name === 'write_file' ? '已写入 · 点击打开' : '点击打开',
        });
      }

      // edit_file：局部修改，卡片指向改的第一个文件
      if (name === 'edit_file' && work && Array.isArray(data.files)) {
        const first = (data.files as Array<{ path?: unknown; edits?: unknown }>)
          .map((item) => (typeof item?.path === 'string' ? item.path.trim() : ''))
          .find(Boolean);
        const edits = (data.files as Array<{ edits?: unknown }>)
          .reduce((sum, item) => sum + (typeof item?.edits === 'number' ? item.edits : 0), 0);
        if (first) out[0] = { work, page: first, hint: `已改 ${edits} 处 · 点击打开` };
      }

      // copy_file：复制进来的第一个文件
      if (name === 'copy_file' && work && Array.isArray(data.copied)) {
        const first = (data.copied as Array<{ path?: unknown }>)
          .map((item) => (typeof item?.path === 'string' ? item.path.trim() : ''))
          .find(Boolean);
        if (first) out[0] = { work, page: first, hint: `已复制 ${data.copied.length} 个 · 点击打开` };
      }

      // write_files：一次写一批，卡片指向其中第一个页面（没有页面就指第一个文件）
      if (name === 'write_files' && work && Array.isArray(data.files)) {
        const paths = (data.files as Array<{ path?: unknown }>)
          .map((item) => (typeof item?.path === 'string' ? item.path.trim() : ''))
          .filter(Boolean);
        if (paths.length > 0) {
          const firstPage = paths.find((item) => /\.html?$/i.test(item)) ?? paths[0];
          out[0] = { work, page: firstPage, hint: `已写入 ${paths.length} 个文件 · 点击打开` };
        }
      }

      // list_files：只有作品名，打开入口页
      if (name === 'list_files' && typeof data.work === 'string' && data.work.trim()) {
        out.push({ work: data.work.trim(), hint: '点击打开' });
      }

      const seen = new Set<string>();
      return out.filter((item) => {
        const key = `${item.work}|${item.page ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 12);
    } catch {
      return [];
    }
  }, [msg.role, msg.toolName, msg.content]);

  // Markdown 渲染结果按 content 缓存：非流式消息的 content 不变 → 不重复解析
  const html = useMemo(
    () => (confirm ? '' : renderMarkdown(msg.role === 'assistant' ? (msg.content || '…') : msg.content)),
    [confirm, msg.role, msg.content],
  );

  const canAct = msg.role === 'assistant' && !confirm && !streamingActive && !selectMode;

  return (
    <div
      className={`chat-message chat5-msg ${msg.role} ${selectMode ? 'select-mode' : ''} ${isSelected ? 'selected' : ''} ${confirm ? 'confirm-msg' : ''} ${msg.systemNotice ? 'system-notice' : ''}`}
      data-msg-id={msg.id}
      onClick={isSelectable ? () => onToggleSelect(msg.id) : undefined}
    >
      {/* 选中模式下显示圆圈 checkbox */}
      {isSelectable && (
        <div className={`msg-select-checkbox ${isSelected ? 'checked' : ''}`}>
          {isSelected && <IconCheck />}
        </div>
      )}

      <div className="message-body">
        {/* v4.3.0：assistant 的时间提到正文上方，默认可见；用户/工具消息仍留在底部 */}
        {msg.role === 'assistant' && !confirm && (
          <span className="message-time message-time-top">{formatTime(msg.timestamp)}</span>
        )}

        {/* 思维链内容（可折叠） */}
        {msg.reasoningContent && (
          <details className="reasoning-block" open={streamingActive}>
            <summary className="reasoning-summary">
              <IconBrain />
              <span>思考过程</span>
              {msg.thinkingEffort && <span className="reasoning-effort">{msg.thinkingEffort}</span>}
            </summary>
            <div className="reasoning-content">{msg.reasoningContent}</div>
          </details>
        )}

        {/* 危险操作确认卡片（删除类工具） */}
        {confirm ? (
          <div className={`confirm-card ${confirm.status}`}>
            <div className="confirm-card-head">⚠️ 需要你确认</div>
            <div className="confirm-card-summary">{confirm.summary}</div>
            {confirm.preview && (
              <details className="confirm-card-preview">
                <summary className="confirm-card-preview-summary">查看更新预览</summary>
                <pre className="confirm-card-preview-text">{confirm.preview}</pre>
              </details>
            )}
            <div className="confirm-card-tool">工具：{confirm.toolName}</div>
            {confirm.status === 'pending' ? (
              <div className="confirm-card-actions">
                <button
                  className="confirm-btn cancel"
                  onClick={(e) => { e.stopPropagation(); onConfirmAction?.(confirm.id, false); }}
                >
                  取消
                </button>
                <button
                  className="confirm-btn approve"
                  onClick={(e) => { e.stopPropagation(); onConfirmAction?.(confirm.id, true); }}
                >
                  确认执行
                </button>
              </div>
            ) : (
              <div className="confirm-card-status">
                {confirm.status === 'approved' ? '✅ 已确认执行' : '🚫 已取消'}
              </div>
            )}
          </div>
        ) : msg.role === 'tool' ? (
          /* tool 消息：文件类结果给可点卡片；原始 JSON 仍折叠在下面 */
          <>
            {drawJob && (() => {
              const jobWork = drawJob.result?.name || drawJob.work;
              const jobPath = drawJob.result?.path || drawJob.path;
              if (drawJob.status === 'done' && drawJob.result) {
                return (
                  <div className="tool-file-list">
                    <button
                      type="button"
                      className="chat-file-card"
                      onClick={() => navigate(
                        `/files/${encodeURIComponent(jobWork)}?page=${encodeURIComponent(jobPath)}`,
                        { replace: true, state: { yiyanBackTo: '/chat' } },
                      )}
                    >
                      <span className="chat-file-card-icon"><IconFile size={16} /></span>
                      <span className="chat-file-card-main">
                        <span className="chat-file-card-name">{jobWork}</span>
                        <span className="chat-file-card-meta">
                          {jobPath} · 已生成{drawJob.result.cached ? '（缓存）' : ''} · 点击打开
                        </span>
                      </span>
                      <IconChevronRight size={14} />
                    </button>
                  </div>
                );
              }
              const statusText = drawJob.status === 'error'
                ? `绘制失败：${drawJob.error || '未知错误'}`
                : drawJob.status === 'running'
                  ? `后台绘制中…（不阻塞对话，可先做别的）· ${jobPath}`
                  : `排队等待绘制… · ${jobPath}`;
              return (
                <div className="tool-file-list">
                  <div className={`chat-file-card draw-job-card ${drawJob.status}`}>
                    <span className="chat-file-card-icon"><IconMessage size={16} /></span>
                    <span className="chat-file-card-main">
                      <span className="chat-file-card-name">{jobWork}</span>
                      <span className="chat-file-card-meta">{statusText}</span>
                    </span>
                  </div>
                </div>
              );
            })()}
            {toolFiles.length > 0 && (
              <div className="tool-file-list">
                {toolFiles.map(target => (
                  <button
                    key={`${target.work}|${target.page ?? ''}`}
                    type="button"
                    className="chat-file-card"
                    onClick={() => {
                      const query = target.page ? `?page=${encodeURIComponent(target.page)}` : '';
                      // v6.0.1：作品是全屏详情，用 replace 打开（不占一条历史），
                      // 返回时按 yiyanBackTo 显式回 chat —— 不再靠 history.back()。
                      navigate(
                        `/files/${encodeURIComponent(target.work)}${query}`,
                        { replace: true, state: { yiyanBackTo: '/chat' } },
                      );
                    }}
                  >
                    <span className="chat-file-card-icon"><IconFile size={16} /></span>
                    <span className="chat-file-card-main">
                      <span className="chat-file-card-name">{target.work}</span>
                      <span className="chat-file-card-meta">{target.page ?? target.hint ?? '点击打开'}</span>
                    </span>
                    <IconChevronRight size={14} />
                  </button>
                ))}
              </div>
            )}
            <details className="tool-json-fold">
              <summary className="tool-json-fold-summary">查看工具返回详情</summary>
              <div className="message-content markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
            </details>
          </>
        ) : msg.systemNotice ? (
          /* 后台任务回执（role 仍是 user 发给模型）：界面上渲染成轻卡片，不是用户气泡 */
          <div className="chat-receipt-card">
            <div className="chat-receipt-card-head">后台任务回执</div>
            <div className="message-content markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
          </div>
        ) : hasFileBlocks ? (
          /* 文件 / 提示词卡片：气泡里只显示标题与字数（v6.5.0 提示词也折叠进来，
             否则挂一条长提示词就是一堵墙，翻页要翻半天，AI 也分不清谁说的话） */
          <div className="message-content chat-file-segments">
            {segments.map((seg, i) => seg.type === 'file' ? (
              <button
                key={`f${i}`}
                type="button"
                className="chat-file-card"
                onClick={() => navigate(`/chat-file/${sessionId ?? ''}/${msg.id}/${seg.index}`)}
              >
                <span className="chat-file-card-icon"><IconFile size={16} /></span>
                <span className="chat-file-card-main">
                  <span className="chat-file-card-name">{seg.block.name}</span>
                  <span className="chat-file-card-meta">
                    {formatCharCount(seg.block.chars ?? seg.block.body.length)}
                    {seg.block.lines ? ` · ${seg.block.lines} 行` : ''} · 点击查看全文
                  </span>
                </span>
                <IconChevronRight size={14} />
              </button>
            ) : seg.type === 'prompt' ? (
              <details key={`p${i}`} className="chat-prompt-card">
                <summary className="chat-prompt-card-head">
                  <span className="chat-file-card-icon"><IconClipboard size={16} /></span>
                  <span className="chat-file-card-main">
                    <span className="chat-file-card-name">{seg.block.name}</span>
                    <span className="chat-file-card-meta">
                      提示词 · {formatCharCount(seg.block.body.length)} · 点击展开
                    </span>
                  </span>
                  <span className="chat-prompt-card-chevron"><IconChevronDown size={14} /></span>
                </summary>
                <div
                  className="chat-prompt-card-body markdown-body"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.block.body) }}
                />
              </details>
            ) : (
              <div key={`t${i}`} className="markdown-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(seg.text) }} />
            ))}
          </div>
        ) : (msg.content || (!msg.images || msg.images.length === 0) && (!msg.videos || msg.videos.length === 0)) ? (
          <div className="message-content markdown-body" dangerouslySetInnerHTML={{ __html: html }} />
        ) : null}

        {/* 用户消息随附的图片（v3.5.3） */}
        {msg.role === 'user' && msg.images && msg.images.length > 0 && (
          <ChatImageGrid images={msg.images} />
        )}

        {/* 用户消息随附的视频（v6.3.0） */}
        {msg.role === 'user' && msg.videos && msg.videos.length > 0 && (
          <ChatVideoList videos={msg.videos} />
        )}

        {msg.isThinking && !msg.reasoningContent && (
          <span className="message-tag">
            深度思考 · {msg.thinkingEffort}
          </span>
        )}

        {msg.toolCallResults && msg.toolCallResults.length > 0 && (
          <div className="tool-calls">
            {msg.toolCallResults.map((tc, i) => (
              <div key={i} className={`tool-call-badge ${tc.success ? 'success' : 'error'}`}>
                🔧 {tc.name} {tc.success ? '✅' : '❌'}
              </div>
            ))}
          </div>
        )}

        {msg.model && msg.role === 'assistant' && !confirm && (
          <span className="message-model-tag">{msg.model}</span>
        )}
        {(msg.role !== 'assistant' || confirm) && (
          <span className="message-time">{formatTime(msg.timestamp)}</span>
        )}
      </div>

      {/* 每条消息右下角的一行小动作：平时透明，hover / 长按才浮出来 */}
      {canAct && (msg.content || msg.reasoningContent) && (
        <div className="chat5-actions">
          {msg.content && <TurnCopyButton text={msg.content} />}
          {onDeleteTurn && <TurnDeleteButton onDelete={() => onDeleteTurn(msg.id)} />}
        </div>
      )}
    </div>
  );
});

export function ChatMessageList({
  messages,
  sessionId,
  selectMode,
  selectedMsgIds,
  isLoading,
  hasApiKey,
  containerRef,
  endRef,
  onToggleSelect,
  onConfirmAction,
  onDeleteTurn,
  compaction,
  drawJobsVersion,
}: ChatMessageListProps) {
  // v4.2.6：选区守卫 —— 安卓拖手柄时锚点会被吸到容器边界，导致「复制整轮」。
  // 根因修复在 CSS（容器不再是可选根），这里兜底回滚异常选区。
  const navigate = useNavigate();

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    return installChatSelectionGuard(el);
  }, [containerRef]);

  return (
    <div className={`chat-messages ${selectMode ? 'selecting' : ''}`} ref={containerRef}>
      {/* v5.6.0：较早的对话已被压成摘要（到上限才会出现），点开可核对摘要内容 */}
      {compaction && messages.length > 0 && (
        <details className="chat-compaction">
          <summary>
            较早的 {compaction.coveredCount} 条对话已压缩为摘要 · 点击查看
          </summary>
          <div className="chat-compaction-body">{compaction.summary}</div>
        </details>
      )}
      {messages.length === 0 ? (
        <div className="chat-welcome">
          <span className="welcome-icon"><IconMessage /></span>
          <h2 className="welcome-title">从一句话开始</h2>
          <p className="welcome-hint">
            {hasApiKey ? '想到什么就打什么，AI 会接着往下聊' : '还没有配 Key，先去设置里填一个，这里才有人接话'}
          </p>
          {!hasApiKey && (
            <button
              type="button"
              className="welcome-cta"
              onClick={() => navigate('/settings?tab=ai')}
            >
              去设置
            </button>
          )}
        </div>
      ) : (
        messages.map((msg, idx) => {
          const prev = messages[idx - 1];
          const showDay = !prev || dayKey(prev.timestamp) !== dayKey(msg.timestamp);
          return (
            <Fragment key={msg.id}>
              {showDay && (
                <div className="chat5-day">
                  <span>{dayLabel(msg.timestamp)}</span>
                </div>
              )}
              <ChatMessageItem
                msg={msg}
                sessionId={sessionId}
                selectMode={selectMode}
                isSelected={selectedMsgIds.has(msg.id)}
                streamingActive={isLoading && idx === messages.length - 1}
                onToggleSelect={onToggleSelect}
                onConfirmAction={onConfirmAction}
                onDeleteTurn={onDeleteTurn}
                drawJobsVersion={drawJobsVersion}
              />
            </Fragment>
          );
        })
      )}

      {isLoading && messages.length > 0 && messages[messages.length - 1]?.role === 'user' && (
        <div className="chat-message chat5-msg assistant">
          <div className="message-body">
            <div className="message-content loading-dots">
              <span className="dot" /><span className="dot" /><span className="dot" />
            </div>
          </div>
        </div>
      )}

      <div ref={endRef} />
    </div>
  );
}
