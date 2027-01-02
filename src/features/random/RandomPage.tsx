/**
 * 随机浏览页面
 *
 * 结构：一叠牌。
 * 视口里只摊开一张主卡，主卡下沿露出下一两张卡的薄边；
 * 抽卡时主卡向上飞出，下一张从牌堆里顶上来。
 * 筛选从右上角一颗圆钮进入底部抽屉（EntryFilterPanel）。
 */
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useEntryStore } from '@/stores/entryStore';
import { useTagStore } from '@/stores/tagStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useTodoStore } from '@/stores/todoStore';
import { getDatabase } from '@/services/database';
import { weightedRandomSelect, filterEntries } from '@/services/random';
import { resolveTimeRange } from '@/utils/timeRangeFilter';
import { sanitizeEntryFilter } from '@/utils/entryFilterState';
import type { EntryFilterState } from '@/utils/entryFilterState';
import { QuickMenu } from './QuickMenu';
import { TagSelector } from '@/components/TagSelector';
import { EntryFilterPanel } from '@/components/EntryFilterPanel/EntryFilterPanel';
import { ImageViewer } from '@/components/ImageViewer';
import { readThumbAsSrc, readImageAsSrc } from '@/services/attachmentService';
import { hasLocalOriginal, addMissingOriginal } from '@/services/missingOriginals';
import type { Entry } from '@/types';
import './RandomPage.css';

/** 列表里的日期：同年只写「11月26日」，跨年才带年份 */
function formatFeedDate(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

/** 计算折叠文本：截取到第 limit 字所在行的行尾，避免半截行 */
function getCollapsedText(content: string, limit: number): string {
  const nl = content.indexOf('\n', limit);
  if (nl !== -1) return content.slice(0, nl);
  return content.slice(0, limit) + '…';
}

/** SVG icons (stroke-based, viewBox="0 0 24 24", strokeWidth="1.5") */
const FunnelIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 5h16l-6.4 7.6V19l-3.2 1.6v-8L4 5Z" />
  </svg>
);

const RefreshIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"/>
  </svg>
);

const PaperclipIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  </svg>
);

/** v2.12.0: 浏览卡片入口右箭头 */
const ChevronRightIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

/** v6.5.0: 卡片里最多铺几张附件小图，多的收进 +N */
const INLINE_ATT_MAX = 3;

export function RandomPage() {
  const navigate = useNavigate();
  const entries = useEntryStore(state => state.entries);
  const isFullyLoaded = useEntryStore(state => state.isFullyLoaded);
  const markAsUsed = useEntryStore(state => state.markAsUsed);
  const toggleStar = useEntryStore(state => state.toggleStar);
  const setEntryTags = useEntryStore(state => state.setEntryTags);
  const tags = useTagStore(state => state.tags);
  const settings = useSettingsStore(state => state.settings);
  const cardsPerPage = settings.random?.cardsPerPage ?? 7;
  // 一批 = 设置里的「每屏随机卡片数」。
  // ⚠️ v5 改成可扫列表时这里曾写成 Math.max(cardsPerPage * 5, 40)，
  // 结果 1~8 全被 40 的下限吞掉，设置形同虚设（设 5 也出 40 条）。
  const listSize = Math.max(1, cardsPerPage);
  const attachmentMode = settings.random?.attachmentDisplayMode ?? 'inline';
  const collapseLen = settings.random?.contentCollapseLength ?? 300;

  // 当前展示的一批条目
  const [currentEntries, setCurrentEntries] = useState<Entry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  // 已展开全文的卡片 id 集合（长文本折叠）
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  // 卡片堆叠定位锚点（刷新后复位）
  const cardsStackRef = useRef<HTMLDivElement>(null);
  // 上次抽取的 id 列表，用于避免连续两屏重复
  const lastIdsRef = useRef<Set<string>>(new Set());
  // 抽取序号：索引变化/连续点击时，旧的一批正文请求结果直接丢弃
  const pickSeqRef = useRef(0);

  // v2.12.0: 「直达卡片」——通知点击 / 外部跳转（?focus=<id>）时置顶并短暂高亮
  const [searchParams, setSearchParams] = useSearchParams();
  const focusId = searchParams.get('focus');
  const [focusHighlightId, setFocusHighlightId] = useState<string | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout>>();

  // a: 快照持久化 — 保存最近一次刷新的 entry id 列表到 localStorage
  const SNAPSHOT_KEY = '__yiyan_random_snapshot_ids__';
  const SNAPSHOT_ENTRIES_KEY = '__yiyan_random_snapshot_entries__';

  // 从快照恢复（按当前「每屏随机卡片数」截断：改了设置，旧批次不该再整批顶回来）
  const restoreSnapshot = useCallback((): Entry[] | null => {
    try {
      const idsJson = localStorage.getItem(SNAPSHOT_KEY);
      const entriesJson = localStorage.getItem(SNAPSHOT_ENTRIES_KEY);
      if (idsJson && entriesJson) {
        const savedEntries: Entry[] = JSON.parse(entriesJson);
        if (Array.isArray(savedEntries) && savedEntries.length > 0) {
          const kept = savedEntries.slice(0, listSize);
          lastIdsRef.current = new Set(kept.map(e => e.id));
          return kept;
        }
      }
    } catch { /* ignore */ }
    return null;
  }, [listSize]);

  // 保存快照
  const saveSnapshot = useCallback((entriesToSave: Entry[]) => {
    try {
      const ids = entriesToSave.map(e => e.id);
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(ids));
      localStorage.setItem(SNAPSHOT_ENTRIES_KEY, JSON.stringify(entriesToSave));
    } catch { /* ignore */ }
  }, []);

  // 每条 entry 的缩略图 src 数组（与 entry.attachments 顺序一致）
  const [thumbSrcsByEntry, setThumbSrcsByEntry] = useState<Record<string, string[]>>({});
  // 图片查看器状态
  const [viewerState, setViewerState] = useState<{ images: string[]; startIndex: number; entryId: string } | null>(null);

  const [showMenu, setShowMenu] = useState(false);
  const [menuEntry, setMenuEntry] = useState<Entry | null>(null);
  // v2.6.3: 轻提示（如「已加入预备」），由 QuickMenu 通过 onToast 触发
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const showToastMessage = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMsg(null), 1800);
  }, []);
  const [showFilter, setShowFilter] = useState(false);
  const [showTagSelector, setShowTagSelector] = useState(false);
  const [tagSelectorEntry, setTagSelectorEntry] = useState<Entry | null>(null);
  // 快捷菜单的「就此内容谈话」直接跳转 /chat，不再内嵌 AI 面板

  // 每张卡片的长按计时器
  const longPressTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  /** 长按起点坐标 —— 用来判断手指是否在滑动（即用户其实想滚动列表） */
  const pressStartPosRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const [pressedId, setPressedId] = useState<string | null>(null);

  // 筛选条件（持久化：切到其他页面再回来不丢失，存 localStorage）
  const FILTER_STORAGE_KEY = 'yiyan_random_filter_v1';
  const loadPersistedFilter = (): EntryFilterState => {
    try {
      const raw = localStorage.getItem(FILTER_STORAGE_KEY);
      if (!raw) return sanitizeEntryFilter(null);
      return sanitizeEntryFilter(JSON.parse(raw));
    } catch {
      return sanitizeEntryFilter(null);
    }
  };
  const [filter, setFilter] = useState<EntryFilterState>(() => loadPersistedFilter());
  const persistFilter = useCallback((next: EntryFilterState) => {
    try {
      localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({ ...next, starred: next.starred ?? null }));
    } catch { /* 忽略存储失败 */ }
  }, []);

  // 从瘦索引抽一批 id，再按需取正文（只跨桥 7 条，而不是整个库）
  const getRandomEntries = useCallback(async (nextFilter?: EntryFilterState) => {
    const seq = ++pickSeqRef.current;
    const activeFilter = nextFilter ?? filter;
    const filtered = filterEntries(entries, {
      tagIds: activeFilter.tagIds.length > 0 ? activeFilter.tagIds : undefined,
      isStarred: activeFilter.starred,
      ...resolveTimeRange(activeFilter.timeRange),
    });

    if (filtered.length === 0) {
      setCurrentEntries([]);
      setIsLoading(false);
      return;
    }

    // 排除上一屏出现过的条目（如果过滤后仍足够多）
    const lastIds = lastIdsRef.current;
    let candidates = filtered;
    if (filtered.length > lastIds.size + listSize) {
      candidates = filtered.filter(e => !lastIds.has(e.id));
    }

    // 加权随机抽一批（最近少看的更容易被抽到）
    const picked: typeof filtered = [];
    const usedIds = new Set<string>();
    const pickCount = Math.min(listSize, candidates.length);

    for (let i = 0; i < pickCount; i++) {
      const remaining = candidates.filter(e => !usedIds.has(e.id));
      if (remaining.length === 0) break;
      const selected = weightedRandomSelect(remaining);
      if (!selected) break;
      picked.push(selected);
      usedIds.add(selected.id);
    }

    // 如果排除后不够，从全量里补
    if (picked.length < listSize && filtered.length > picked.length) {
      for (let i = picked.length; i < Math.min(listSize, filtered.length); i++) {
        const remaining = filtered.filter(e => !usedIds.has(e.id));
        if (remaining.length === 0) break;
        const selected = weightedRandomSelect(remaining);
        if (!selected) break;
        picked.push(selected);
        usedIds.add(selected.id);
      }
    }

    // 更新 lastIds（索引 id 即可）
    lastIdsRef.current = new Set(picked.map(e => e.id));

    // 按 id 取正文/附件，并按抽中顺序还原
    let result: Entry[] = [];
    if (picked.length > 0) {
      try {
        const db = await getDatabase();
        const fullEntries = await db.getEntriesByIds(picked.map(e => e.id));
        if (seq !== pickSeqRef.current) return;
        const byId = new Map(fullEntries.map(e => [e.id, e]));
        result = picked
          .map(e => byId.get(e.id))
          .filter((e): e is Entry => !!e);
      } catch (err) {
        console.error('[RandomPage] 加载卡片正文失败:', err);
        if (seq === pickSeqRef.current) {
          setCurrentEntries([]);
          setIsLoading(false);
        }
        return;
      }
    }

    setCurrentEntries(result);
    setExpandedIds(new Set());
    // 只有全量索引到位后才保存快照：否则会把「最近 50 条里抽的 7 条」当成正式批次
    if (isFullyLoaded) saveSnapshot(result);
    setIsLoading(false);
  }, [entries, filter, isFullyLoaded, listSize, saveSnapshot]);

  // 初始加载 — a: 优先从快照恢复，避免重新进入页面时内容变换
  useEffect(() => {
    if (entries.length > 0) {
      // 全量索引还没到时不恢复快照，等全量到达后再正式抽一批
      const restored = isFullyLoaded ? restoreSnapshot() : null;
      if (restored && restored.length > 0) {
        // 快照恢复成功，但仍需检查这些条目是否还存在
        const existingIds = new Set(entries.map(e => e.id));
        const stillValid = restored.filter(e => existingIds.has(e.id));
        if (stillValid.length === restored.length) {
          setCurrentEntries(restored);
          setIsLoading(false);
          return;
        }
      }
      // 快照不存在或有部分失效，重新抽取
      void getRandomEntries();
    } else {
      setIsLoading(false);
    }
  }, [entries, getRandomEntries, isFullyLoaded, restoreSnapshot]);

  // v2.12.0: ?focus=<id> 直达——把目标卡片置顶并短暂高亮（记忆来信通知的落点）
  // 执行顺序说明：本 effect 声明在「初始加载」之后，同一次提交中先恢复快照、再插入目标卡，
  // 函数式 setState 保证基于前一步结果。卡片已被删除时静默兜底为正常随机展示。
  // 刻意不做「每实例一次」拦截：hash 变化不重挂载组件，同一会话内多次点通知都必须生效；
  // 置顶（去重前插）/清理参数本身幂等，重复执行无副作用。
  useEffect(() => {
    let cancelled = false;
    if (!focusId) return;
    if (entries.length === 0) return; // 等数据就绪再消费
    const target = entries.find(e => e.id === focusId);
    // 无论是否找到都清除参数（replace，防刷新重复触发）
    setSearchParams({}, { replace: true });
    if (!target) return;

    void (async () => {
      const db = await getDatabase();
      const full = await db.getEntryById(focusId);
      if (cancelled || !full) return;
      setCurrentEntries(prev => {
        const rest = prev.filter(e => e.id !== full.id);
        return [full, ...rest];
      });
      setFocusHighlightId(full.id);
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      focusTimerRef.current = setTimeout(() => setFocusHighlightId(null), 2600);
      cardsStackRef.current?.scrollTo?.({ top: 0 });
    })();

    return () => { cancelled = true; };
  }, [focusId, entries, setSearchParams]);

  // 加载当前批次的缩略图
  useEffect(() => {
    let cancelled = false;
    const loadThumbs = async () => {
      const entriesWithAtts = currentEntries.filter(
        e => e.attachments && e.attachments.length > 0
      );
      if (entriesWithAtts.length === 0) {
        setThumbSrcsByEntry({});
        return;
      }
      const map: Record<string, string[]> = {};
      await Promise.all(entriesWithAtts.map(async (entry) => {
        const srcs = await Promise.all(
          (entry.attachments || []).map(a => readThumbAsSrc(a.thumbPath))
        );
        // ⚠️ 不 filter：索引必须和 entry.attachments 一一对应，否则点第 3 张会打开第 2 张
        if (!cancelled) map[entry.id] = srcs;
      }));
      if (!cancelled) setThumbSrcsByEntry(map);
    };
    loadThumbs();
    return () => { cancelled = true; };
  }, [currentEntries]);

  // 打开图片查看器
  const openViewer = useCallback((entryId: string, startIndex: number) => {
    const images = thumbSrcsByEntry[entryId] || [];
    if (images.length === 0) return;
    setViewerState({ images, startIndex, entryId });

    // 点开大图时，检查本地是否有原图；缺失的加入待拉取队列
    // 队列会在下次同步连接到任意有原图的设备时批量拉取（省电，不时刻保持连接）
    const entry = currentEntries.find(e => e.id === entryId);
    if (entry?.attachments) {
      // 不阻塞 UI，异步检查
      Promise.all(
        entry.attachments.map(async (att) => {
          const has = await hasLocalOriginal(att.filePath);
          if (!has) addMissingOriginal(att.id, att.filePath);
        })
      ).catch(() => { /* ignore */ });
    }
  }, [thumbSrcsByEntry, currentEntries]);

  /* v6.4.0：点开大图换原图（同卡片详情页）。
   * 以前查看器拿的是 thumbSrcs（长边 400），放大必糊、保存下来的也是缩略图。 */
  const [viewerFulls, setViewerFulls] = useState<string[]>([]);
  useEffect(() => {
    if (!viewerState) { setViewerFulls([]); return; }
    const atts = currentEntries.find(e => e.id === viewerState.entryId)?.attachments ?? [];
    if (atts.length === 0) return;
    let cancelled = false;
    void (async () => {
      const out: string[] = [];
      for (const att of atts) out.push(await readImageAsSrc(att.filePath));
      if (!cancelled) setViewerFulls(out);
    })();
    return () => { cancelled = true; };
  }, [viewerState, currentEntries]);

  const viewerImages = useMemo(
    () => (viewerState ? viewerState.images.map((s, i) => viewerFulls[i] || s) : []),
    [viewerState, viewerFulls],
  );

  // 阻止冒泡（避免触发卡片复制/长按）
  const stopPropagation = useCallback((e: React.SyntheticEvent) => {
    e.stopPropagation();
  }, []);

  // 复制内容
  const handleCopy = useCallback(async (entry: Entry) => {
    // === 修复 2：记录复制时间戳到全局 ===
    const COPY_KEY = '__yiyan_last_copy_at__';
    const copyMap: Record<string, number> = (window as any)[COPY_KEY] || {};
    copyMap[entry.id] = Date.now();
    (window as any)[COPY_KEY] = copyMap;

    try {
      await navigator.clipboard.writeText(entry.content);
      markAsUsed(entry.id);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = entry.content;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      markAsUsed(entry.id);
    }
  }, [markAsUsed]);

  const addTodo = useTodoStore(state => state.addTodo);

  // 转为待办
  const handleConvertToTodo = useCallback(async (e: Entry) => {
    const today = new Date();
    const folderDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    await addTodo({
      title: e.content.slice(0, 80) + (e.content.length > 80 ? '...' : ''),
      folderDate,
      isToday: true,
    });
  }, [addTodo]);

  /**
   * 手指在卡片上移动超过这么多像素，就判定为「用户其实在滚动」而不是长按。
   * 修复：以前卡片只绑了 touchStart / touchEnd —— 滚动时手指始终没离开卡片，
   * touchend 不触发，500ms 的计时器照常走完，于是「滚动」被误判成「长按」弹出悬浮菜单。
   */
  const LONG_PRESS_MOVE_TOLERANCE = 8;

  // 长按开始
  const handlePressStart = useCallback((entryId: string, clientX?: number, clientY?: number) => {
    setPressedId(entryId);
    if (typeof clientX === 'number' && typeof clientY === 'number') {
      pressStartPosRef.current.set(entryId, { x: clientX, y: clientY });
    }
    const timer = setTimeout(() => {
      const entry = currentEntries.find(e => e.id === entryId);
      if (entry) {
        // === 修复 2：记录长按菜单时间戳到全局 ===
        const MENU_KEY = '__yiyan_last_menu_at__';
        const menuMap: Record<string, number> = (window as any)[MENU_KEY] || {};
        menuMap[entryId] = Date.now();
        (window as any)[MENU_KEY] = menuMap;

        setMenuEntry(entry);
        setShowMenu(true);
      }
      setPressedId(null);
      pressStartPosRef.current.delete(entryId);
    }, 500);
    longPressTimersRef.current.set(entryId, timer);
  }, [currentEntries]);

  // 长按结束
  const handlePressEnd = useCallback((entryId: string) => {
    setPressedId(null);
    pressStartPosRef.current.delete(entryId);
    const timer = longPressTimersRef.current.get(entryId);
    if (timer) {
      clearTimeout(timer);
      longPressTimersRef.current.delete(entryId);
    }
  }, []);

  /** 手指移动：超过容差就取消长按（滚动优先于长按） */
  const handlePressMove = useCallback((entryId: string, clientX: number, clientY: number) => {
    const start = pressStartPosRef.current.get(entryId);
    if (!start) return;
    if (Math.hypot(clientX - start.x, clientY - start.y) > LONG_PRESS_MOVE_TOLERANCE) {
      handlePressEnd(entryId);
    }
  }, [handlePressEnd]);

  /**
   * 兜底：只要发生滚动，就立刻取消所有长按计时器。
   * touchmove 在滚动过程中可能被浏览器「吃掉」（passive listener / touch-action），
   * 所以在捕获阶段再监听一次 scroll，双保险。
   */
  useEffect(() => {
    const cancelAll = () => {
      if (longPressTimersRef.current.size === 0) return;
      longPressTimersRef.current.forEach(timer => clearTimeout(timer));
      longPressTimersRef.current.clear();
      pressStartPosRef.current.clear();
      setPressedId(null);
    };
    window.addEventListener('scroll', cancelAll, { capture: true, passive: true });
    return () => window.removeEventListener('scroll', cancelAll, true);
  }, []);

  // 切换星标
  const handleToggleStar = useCallback((entryId: string) => {
    const entry = currentEntries.find(e => e.id === entryId);
    if (!entry) return;
    toggleStar(entryId);
    // 更新本地状态
    setCurrentEntries(prev =>
      prev.map(e =>
        e.id === entryId ? { ...e, isStarred: !e.isStarred } : e
      )
    );
    if (menuEntry && menuEntry.id === entryId) {
      setMenuEntry({ ...menuEntry, isStarred: !menuEntry.isStarred });
    }
  }, [currentEntries, toggleStar, menuEntry]);

  // 切换长文本展开/收起
  const handleToggleExpand = useCallback((entryId: string) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }, []);

  // 下一屏（重新随机抽取，并回到顶部）
  const handleRefresh = useCallback(() => {
    setIsLoading(true);
    void getRandomEntries();
    // 内部锚点 + 页面级滚动双重复位，确保任何一层滚动了都能回到顶部
    cardsStackRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [getRandomEntries]);

  // 应用筛选并重新抽卡（不关面板 —— 供筛选面板内连续操作用：选标签/反选/时间即时生效）
  const applyFilter = useCallback((next: EntryFilterState) => {
    setFilter(next);
    persistFilter(next);
    lastIdsRef.current = new Set();
    setIsLoading(true);
    cardsStackRef.current?.scrollTo({ top: 0 });
    void getRandomEntries(next);
  }, [getRandomEntries, persistFilter]);

  // v3.5.0: 当前是否处于筛选状态（右上角筛选按钮标橙提示；v3.5.0 起不再显示上方标签块）
  const hasActiveFilter = filter.tagIds.length > 0 || filter.starred !== undefined || !!filter.timeRange.preset;

  // 清理长按计时器
  useEffect(() => {
    return () => {
      longPressTimersRef.current.forEach(timer => clearTimeout(timer));
      longPressTimersRef.current.clear();
    };
  }, []);

  // 清理抽卡计时器
  // 换了一批（刷新 / 筛选 / 直达）→ 列表回到顶部。
  // 只认 id 顺序：星标、编辑这类「同批内容变了」的更新不该让列表跳回去。
  const deckKey = currentEntries.map(e => e.id).join('|');
  useEffect(() => {
    cardsStackRef.current?.scrollTo?.({ top: 0 });
  }, [deckKey]);


  // 只有「还没有任何内容可展示」时才整页加载。
  // 换批 / 应用筛选时必须保留列表与筛选面板的挂载 —— 否则面板会被卸载重挂，
  // 表现出来就是「点一下标签就跳一下、筛选滚回顶部」，背后的牌堆也跟着闪。
  const isFirstLoading = isLoading && currentEntries.length === 0 && !showFilter;
  if (isFirstLoading) {
    return (
      <div className="rp-page">
        <div className="rp-loading">
          <div className="rp-spinner" />
        </div>
      </div>
    );
  }

  return (
    <div className="rp-page">
      {/* 页头：这批记忆的身份 + 唯一一颗筛选钮 */}
      <header className="rp-mast">
        <div className="rp-mast-id">
          <span className="rp-mast-eyebrow">随机抽取</span>
          <span className="rp-mast-sub">
            {hasActiveFilter
              ? `筛出 ${currentEntries.length} 条`
              : `${entries.length} 条记忆`}
          </span>
        </div>
        <button
          className={`rp-filter ${hasActiveFilter ? 'on' : ''}`}
          onClick={() => setShowFilter(true)}
          aria-label="筛选牌堆"
          title="筛选"
        >
          <FunnelIcon />
          {hasActiveFilter && <i className="rp-filter-mark" />}
        </button>
      </header>

      <main className="rp-stage">
        {currentEntries.length > 0 ? (
          <div
            className={`rp-list ui-stagger${isLoading ? ' is-refreshing' : ''}`}
            ref={cardsStackRef}
            aria-busy={isLoading}
          >
            {currentEntries.map((entry) => {
              const needsCollapse = collapseLen > 0 && entry.content.length > collapseLen;
              const isExpanded = expandedIds.has(entry.id);
              const isClamped = needsCollapse && !isExpanded;
              const thumbs = thumbSrcsByEntry[entry.id] || [];
              return (
                <div
                  key={entry.id}
                  className={[
                    'rp-card',
                    pressedId === entry.id ? 'is-pressed' : '',
                    focusHighlightId === entry.id ? 'is-focus' : '',
                    isClamped ? 'is-clamped' : '',
                    isExpanded ? 'is-expanded' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={() => navigate(`/entry/${entry.id}`)}
                  onMouseDown={(e) => handlePressStart(entry.id, e.clientX, e.clientY)}
                  onMouseUp={() => handlePressEnd(entry.id)}
                  onMouseLeave={() => handlePressEnd(entry.id)}
                  onTouchStart={(e) => handlePressStart(entry.id, e.touches[0]?.clientX, e.touches[0]?.clientY)}
                  onTouchMove={(e) => {
                    const t = e.touches[0];
                    if (t) handlePressMove(entry.id, t.clientX, t.clientY);
                  }}
                  onTouchEnd={() => handlePressEnd(entry.id)}
                  onTouchCancel={() => handlePressEnd(entry.id)}
                >
                  {/* 星标：只在真的是星标时留一颗小点，其余不占位 */}
                  {entry.isStarred && (
                    <div className="rp-card-mark">
                      <span className="rp-mark">
                        <i className="is-accent" />
                      </span>
                    </div>
                  )}

                  {/* 正文：最多 8 行，超出从底部淡出 */}
                  <div className="rp-card-body">
                    <div className="rp-text">
                      {isClamped ? getCollapsedText(entry.content, collapseLen) : entry.content}
                    </div>

                    {/* 图片附件展示 - inline 模式：横向小图条
                        v6.5.0：原来满宽 + max-height 320 的竖排，一张长截图就吃掉半屏，
                        「翻牌」变成了「看图」。改成 84px 方图横滑，卡片高度恒定，
                        超过 3 张末尾给 +N（点它从第一张被藏起来的开始看）。 */}
                    {attachmentMode === 'inline' && thumbs.length > 0 && (
                      <div
                        className="rp-attachments"
                        onClick={stopPropagation}
                        onMouseDown={stopPropagation}
                        onMouseUp={stopPropagation}
                        onTouchStart={stopPropagation}
                        onTouchEnd={stopPropagation}
                      >
                        {thumbs.slice(0, INLINE_ATT_MAX).map((src, idx) => (
                          <img
                            key={idx}
                            src={src}
                            alt={`附件 ${idx + 1}`}
                            className="rp-attachment"
                            loading="lazy"
                            onClick={() => openViewer(entry.id, idx)}
                          />
                        ))}
                        {thumbs.length > INLINE_ATT_MAX && (
                          <button
                            className="rp-attachment-more"
                            onClick={() => openViewer(entry.id, INLINE_ATT_MAX)}
                            aria-label={`还有 ${thumbs.length - INLINE_ATT_MAX} 张`}
                          >
                            +{thumbs.length - INLINE_ATT_MAX}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 卡脚：左边时间，中间标签/附件，右边浏览入口 */}
                  <div className="rp-card-foot">
                    <span className="rp-time">
                      {formatFeedDate(entry.createdAt)}
                    </span>

                    {entry.tags && entry.tags.length > 0 && (
                      <span className="rp-foot-tags">
                        {entry.tags.slice(0, 2).map(tag => (
                          <span key={tag.id} className="rp-foot-tag">#{tag.name}</span>
                        ))}
                        {entry.tags.length > 2 && (
                          <span className="rp-foot-tag rp-foot-tag--more">+{entry.tags.length - 2}</span>
                        )}
                      </span>
                    )}

                    {/* 图片附件展示 - badge 模式：仅显示附件数量徽标 */}
                    {attachmentMode === 'badge'
                      && entry.attachments
                      && entry.attachments.length > 0 && (
                      <span
                        className="rp-foot-badge"
                        onClick={(e) => {
                          e.stopPropagation();
                          openViewer(entry.id, 0);
                        }}
                        onTouchStart={(e) => e.stopPropagation()}
                      >
                        <PaperclipIcon /> ×{entry.attachments.length}
                      </span>
                    )}

                    {needsCollapse && (
                      <button
                        className="rp-expand"
                        onClick={(e) => { e.stopPropagation(); handleToggleExpand(entry.id); }}
                        onMouseDown={stopPropagation}
                        onMouseUp={stopPropagation}
                        onTouchStart={stopPropagation}
                        onTouchEnd={stopPropagation}
                      >
                        {isExpanded ? '收起' : '展开'}
                      </button>
                    )}

                    {/* 复制：列表里轻点卡片是「看」，复制要显式按一下 */}
                    <button
                      className="rp-copy"
                      onClick={(e) => { e.stopPropagation(); handleCopy(entry); }}
                      onMouseDown={stopPropagation}
                      onMouseUp={stopPropagation}
                      onTouchStart={stopPropagation}
                      onTouchEnd={stopPropagation}
                      title="复制内容"
                      aria-label="复制内容"
                    >
                      复制
                    </button>

                    {/* 直达卡片浏览页 */}
                    <button
                      className="rp-open"
                      onClick={(e) => {
                        e.stopPropagation();
                        navigate(`/entry/${entry.id}`);
                      }}
                      onMouseDown={stopPropagation}
                      onMouseUp={stopPropagation}
                      onTouchStart={stopPropagation}
                      onTouchEnd={stopPropagation}
                      title="浏览卡片"
                      aria-label="浏览卡片"
                    >
                      <ChevronRightIcon />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="s-empty">
            <b>抽屉里还没有牌</b>
            <span>
              {hasActiveFilter
                ? '当前筛选下没有可抽的记忆，放宽一点再看看。'
                : '写下第一条记忆，它就会出现在这叠牌里。'}
            </span>
            <div className="rp-empty-actions">
              {hasActiveFilter && (
                <button className="rp-ghost" onClick={() => setShowFilter(true)}>改筛选</button>
              )}
              <button className="rp-cta" onClick={() => navigate('/')}>去写一条</button>
            </div>
          </div>
        )}
      </main>

      {/* 拇指区：这一批有多少条，以及换一批 */}
      {currentEntries.length > 0 && (
        <div className="rp-dock">
          <span className="rp-dock-count">
            本批 {currentEntries.length} 条
          </span>
          <button className="rp-draw" onClick={handleRefresh} aria-label="换一批">
            <RefreshIcon />
            <span>换一批</span>
          </button>
        </div>
      )}

      {/* 快捷菜单 */}
      {showMenu && menuEntry && (
        <QuickMenu
          entry={menuEntry}
          onClose={() => setShowMenu(false)}
          onToggleStar={() => handleToggleStar(menuEntry.id)}
          onViewLinks={() => {
            setShowMenu(false);
            navigate(`/links/${menuEntry.id}`);
          }}
          onEditTags={() => {
            setShowMenu(false);
            setTagSelectorEntry(menuEntry);
            setShowTagSelector(true);
          }}
          onAIChat={(entryId) => {
            // b.6: QuickMenu 内部直接 navigate 到 /chat，这里不需要做任何事
            setShowMenu(false);
          }}
          onConvertToTodo={handleConvertToTodo}
          onEditInfo={(entry) => {
            setShowMenu(false);
            navigate(`/entry/${entry.id}/edit`);
          }}
          onToast={showToastMessage}
        />
      )}

      {/* 筛选面板（共享组件 EntryFilterPanel，v2.14.0） */}
      {showFilter && (
        <EntryFilterPanel
          value={filter}
          onChange={applyFilter}
          onClose={() => setShowFilter(false)}
        />
      )}

      {/* 标签选择器 — b.1: 与录入界面一致的样式和功能 */}
      {showTagSelector && tagSelectorEntry && (
        <div className="home-tag-overlay" onClick={() => setShowTagSelector(false)}>
          <div className="home-tag-panel glass" onClick={e => e.stopPropagation()}>
            <TagSelector
              selectedTagIds={tagSelectorEntry.tags?.map(t => t.id) || []}
              onSelectionChange={async (tagIds) => {
                // 保存标签变更到数据库
                try {
                  const db = await getDatabase();
                  // 逐一更新标签关联
                  const currentTags = tagSelectorEntry.tags?.map(t => t.id) || [];
                  const toAdd = tagIds.filter(id => !currentTags.includes(id));
                  const toRemove = currentTags.filter(id => !tagIds.includes(id));
                  for (const tagId of toAdd) {
                    await db.addTagToEntry(tagSelectorEntry.id, tagId);
                  }
                  for (const tagId of toRemove) {
                    await db.removeTagFromEntry(tagSelectorEntry.id, tagId);
                  }
                  // 更新本地状态
                  const updatedEntry = { ...tagSelectorEntry, tags: tagIds.map(id => tags.find(t => t.id === id)).filter(Boolean) as any };
                  setTagSelectorEntry(updatedEntry);
                  setEntryTags(updatedEntry.id, updatedEntry.tags || []);
                  setCurrentEntries(prev => prev.map(e => e.id === updatedEntry.id ? updatedEntry : e));
                } catch (err) {
                  console.error('保存标签失败:', err);
                }
                setShowTagSelector(false);
              }}
              onClose={() => setShowTagSelector(false)}
              entryId={tagSelectorEntry.id}
              entryContent={tagSelectorEntry.content}
            />
            <div className="home-tag-actions">
              <button
                className="home-tag-btn home-tag-cancel"
                onClick={() => setShowTagSelector(false)}
              >
                取消
              </button>
              <button
                className="home-tag-btn home-tag-confirm"
                onClick={() => setShowTagSelector(false)}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 图片查看器 */}
      {viewerState && (
        <ImageViewer
          images={viewerImages}
          startIndex={viewerState.startIndex}
          onClose={() => setViewerState(null)}
          resolveSaveSource={async i => viewerFulls[i] || null}
        />
      )}

      {/* 轻提示（v2.6.3） */}
      {toastMsg && (
        <div className="rp-toast">
          <span>{toastMsg}</span>
        </div>
      )}
    </div>
  );
}
