/**
 * 待办日常页面
 * 日期选择器 + 当天待办列表 + 倒计时显示
 */
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useTodoStore } from '@/stores/todoStore';
import { useTodoTagStore } from '@/stores/todoTagStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { getTodoDatabase } from '@/services/todoDatabase';
import { applySortOrder, setSortOrder, extractIds, clearSortOrder } from '@/utils/todoSortOrder';
import { parseAutoWeekdays, WEEKDAY_LABELS } from '@/utils/todoWeekdays';
import type { Todo, TodoTemplate } from '@/types';
import './TodoPage.css';

/** 暖色调色板（8 种交替分配，与待办管理器一致） */
const WARM_PALETTE = [
  '#f76707', // 鲜橙
  '#f59f00', // 琥珀金
  '#fa5252', // 珊瑚红
  '#e67700', // 暗琥珀
  '#d6336c', // 暖玫瑰
  '#f08c00', // 金橙
  '#c04509', // 深铜
  '#e8590c', // 焦橙
];

/** 格式化日期为 YYYY-MM-DD */
function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 构建日期选择器选项：
 * - 固定包含「今天」
 * - 额外包含所有「有未完成待办」的日期
 * - 最近 2 天命名为「昨天」/「前天」；未来 2 天命名为「明天」/「后天」
 * - 按日期升序排序（过去的在前，今天居中，未来在后）
 */
function buildDateOptions(pendingFolderDates: string[]): { date: Date; label: string; folderDate: string }[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayFolder = formatDate(today);

  const allFolderDates = new Set<string>([todayFolder, ...pendingFolderDates]);

  const options: { date: Date; label: string; folderDate: string }[] = [];
  for (const folderDate of allFolderDates) {
    const parts = folderDate.split('-').map(Number);
    if (parts.length !== 3 || parts.some(isNaN)) continue;
    const [y, m, d] = parts;
    const date = new Date(y, m - 1, d);
    date.setHours(0, 0, 0, 0);
    const diffDays = Math.round((date.getTime() - today.getTime()) / 86400000);
    let label: string;
    if (diffDays === 0) label = '今天';
    else if (diffDays === 1) label = '明天';
    else if (diffDays === 2) label = '后天';
    else if (diffDays === -1) label = '昨天';
    else if (diffDays === -2) label = '前天';
    else label = `${date.getMonth() + 1}/${date.getDate()}`;
    options.push({ date, label, folderDate });
  }
  options.sort((a, b) => a.date.getTime() - b.date.getTime());
  return options;
}

/** 格式化倒计时 */
function formatCountdown(ms: number): string {
  if (ms <= 0) return '已结束';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) return `${days}天${hours}时${minutes}分`;
  if (hours > 0) return `${hours}时${minutes}分`;
  if (minutes > 0) return `${minutes}分${seconds}秒`;
  return `${seconds}秒`;
}

/** 格式化时间显示 */
function formatTime(ts?: number): string {
  if (!ts) return '--:--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 起止时间：没设时间就说"不设时间"，不要显示两根横杠装作有时间 */
function formatTimeRange(start?: number, end?: number): string {
  if (start && end) return `${formatTime(start)} – ${formatTime(end)}`;
  if (end) return `到 ${formatTime(end)}`;
  if (start) return `${formatTime(start)} 起`;
  return '不设时间';
}

/** 待办日期栏目缓存键（v2.6.0：避免每次进页面全量查询） */
const PENDING_DATES_CACHE_KEY = 'yiyan_todo_pending_dates_v1';

/** v3.5.0: 「上次查看的日期」记录键（「选择」按钮跳转的日期，新的顶掉旧的） */
const LAST_PICKED_DATE_KEY = 'yiyan_todo_last_picked_date_v1';

/** 日期卡的 label（与 buildDateOptions 的规则一致） */
function dateChipLabel(folderDate: string): string {
  const parts = folderDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return folderDate;
  const [y, m, d] = parts;
  const date = new Date(y, m - 1, d);
  date.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((date.getTime() - today.getTime()) / 86400000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '明天';
  if (diffDays === 2) return '后天';
  if (diffDays === -1) return '昨天';
  if (diffDays === -2) return '前天';
  return `${m}/${d}`;
}

/** 日期卡上的"日"数字 */
function dateChipDay(folderDate: string): string {
  const parts = folderDate.split('-').map(Number);
  return parts.length === 3 ? String(parts[2]) : '';
}

export function TodoPage() {
  const navigate = useNavigate();
  const [selectedDate, setSelectedDate] = useState(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return formatDate(today);
  });
  const [now, setNow] = useState(Date.now());
  // 日期条平时收成一个胶囊，点开才展开
  const [dateBarOpen, setDateBarOpen] = useState(false);
  // 管理动作收进右上角菜单，功能一个不少
  const [moreOpen, setMoreOpen] = useState(false);
  const [lastCreatedId, setLastCreatedId] = useState<string | null>(null);
  const [showAddInfo, setShowAddInfo] = useState(false);
  // 所有「未完成待办」对应的 folderDate 列表：用于动态生成日期选项
  // v2.6.0：初始值优先读 localStorage 缓存，进页面秒出；随后由 effect 校验刷新
  const [pendingFolderDates, setPendingFolderDates] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(PENDING_DATES_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return Array.isArray(parsed) ? parsed as string[] : [];
    } catch {
      return [];
    }
  });

  const todos = useTodoStore(state => state.dateTodos);
  const loadTodosByDate = useTodoStore(state => state.loadTodosByDate);
  const addTodo = useTodoStore(state => state.addTodo);
  const toggleDone = useTodoStore(state => state.toggleDone);
  const deleteTodo = useTodoStore(state => state.deleteTodo);
  const isLoading = useTodoStore(state => state.isLoading);
  const refreshAllTodos = useTodoStore(state => state.refreshAllTodos);
  const settings = useSettingsStore(state => state.settings);
  const loadTodoTags = useTodoTagStore(state => state.loadTags);

  // 排序模式（长按拖拽调整顺序）
  const [sortMode, setSortMode] = useState(false);
  // 排序后的本地顺序（排序模式拖拽时实时更新）
  const [sortOrder, setSortOrderState] = useState<string[]>([]);
  const dragStateRef = useRef<{ id: string; startY: number; fromIndex: number; toIndex: number } | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  // v3.5.0: 「应用模板」弹层（入口仅在「今天」视图显示）
  const [showApplyTemplate, setShowApplyTemplate] = useState(false);
  const [applyTemplates, setApplyTemplates] = useState<TodoTemplate[]>([]);

  // v3.5.0: 日期「选择」弹窗 + 「上次查看」槽（记录选择器跳转的日期，新的顶掉旧的）
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [pickerValue, setPickerValue] = useState<string>(selectedDate);
  const [lastPicked, setLastPicked] = useState<string | null>(() => {
    try { return localStorage.getItem(LAST_PICKED_DATE_KEY) || null; } catch { return null; }
  });

  const dateOptions = useMemo(() => buildDateOptions(pendingFolderDates), [pendingFolderDates]);
  /** 「上次查看」槽仅在记录日期不在动态日期列表时显示（避免与常规日期卡重复） */
  const lastPickedVisible = !!lastPicked && !dateOptions.some(o => o.folderDate === lastPicked);
  /** 选择弹窗的快捷项（以今天为基准：-3天 / -1天 / 今天 / +1天 / +3天） */
  const quickDateOptions = useMemo(() => {
    const t = new Date();
    t.setHours(0, 0, 0, 0);
    const mk = (offset: number, label: string) => {
      const d = new Date(t);
      d.setDate(d.getDate() + offset);
      return { folderDate: formatDate(d), label };
    };
    return [mk(-3, '-3天'), mk(-1, '-1天'), mk(0, '今天'), mk(1, '+1天'), mk(3, '+3天')];
  }, []);
  /** 今天的文件夹日期键（本地时区） */
  const todayFolder = useMemo(() => {
    const t = new Date();
    t.setHours(0, 0, 0, 0);
    return formatDate(t);
  }, []);
  const isTodayView = selectedDate === todayFolder;
  const timerRef = useRef<ReturnType<typeof setInterval>>();

  // 加载当前选中日期的待办
  useEffect(() => {
    loadTodosByDate(selectedDate);
    loadTodoTags();
  }, [selectedDate, loadTodosByDate, loadTodoTags]);

  // 加载所有未完成待办的 folderDate，用于动态生成日期选项
  // v2.6.0 优化：
  // - 走 SELECT DISTINCT 的选择性查询，只返回日期字符串（不拉整行数据）
  // - 先读 localStorage 缓存秒出 UI，再后台校验刷新
  // - 缓存由 App 启动 / 每日备份时校验，待办增删改时主动失效
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const db = await getTodoDatabase();
        const dates = await db.getPendingFolderDates();
        if (cancelled) return;
        setPendingFolderDates(dates);
        // 写入缓存（供下次进页面秒出）
        try { localStorage.setItem(PENDING_DATES_CACHE_KEY, JSON.stringify(dates)); } catch { /* 忽略 */ }
      } catch (err) {
        console.error('[TodoPage] load pending dates failed:', err);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedDate, todos]);

  // 每秒更新倒计时
  useEffect(() => {
    timerRef.current = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  // 排序：未完成在上，已完成沉底；同组优先按手动排序，其次按时间
  const sortedTodos = useMemo(() => {
    const base = [...todos].sort((a, b) => {
      if (a.status === 'done' && b.status !== 'done') return 1;
      if (a.status !== 'done' && b.status === 'done') return -1;
      return (a.startTime || 0) - (b.startTime || 0);
    });
    // 排序模式下用本地实时顺序（拖拽时实时反映）
    if (sortMode && sortOrder.length > 0) {
      const idx = new Map<string, number>();
      sortOrder.forEach((id, i) => idx.set(id, i));
      return [...base].sort((a, b) => {
        const ia = idx.has(a.id) ? idx.get(a.id)! : Number.MAX_SAFE_INTEGER;
        const ib = idx.has(b.id) ? idx.get(b.id)! : Number.MAX_SAFE_INTEGER;
        return ia - ib;
      });
    }
    // 非排序模式：应用 localStorage 中已保存的手动顺序
    return applySortOrder(selectedDate, base);
  }, [todos, selectedDate, sortMode, sortOrder]);

  // 进入排序模式时初始化本地顺序（仅依赖 sortMode，避免与 sortedTodos 形成循环覆盖）
  const initSortOrderOnEnter = useCallback(() => {
    const base = [...todos].sort((a, b) => {
      if (a.status === 'done' && b.status !== 'done') return 1;
      if (a.status !== 'done' && b.status === 'done') return -1;
      return (a.startTime || 0) - (b.startTime || 0);
    });
    setSortOrderState(extractIds(applySortOrder(selectedDate, base)));
  }, [todos, selectedDate]);

  // 拖拽：pointer 事件（移动端/桌面统一）
  // 关键：move/up 挂到 window，避免指针移出把手元素后丢失事件
  const dragListenersRef = useRef<{ move?: (e: PointerEvent) => void; up?: (e: PointerEvent) => void }>({});

  const detachDragListeners = useCallback(() => {
    const l = dragListenersRef.current;
    if (l.move) window.removeEventListener('pointermove', l.move);
    if (l.up) { window.removeEventListener('pointerup', l.up); window.removeEventListener('pointercancel', l.up); }
    dragListenersRef.current = {};
    // 解锁页面滚动
    document.body.classList.remove('todo-dragging');
  }, []);

  const handleDragStart = useCallback((e: React.PointerEvent, id: string, index: number, itemEl: HTMLElement | null) => {
    if (!sortMode) return;
    e.preventDefault();
    e.stopPropagation();

    // 用真实卡片高度换算目标索引（比硬编码稳）
    const rect = itemEl?.getBoundingClientRect();
    const step = rect ? rect.height + 8 : 76;
    const startY = e.clientY;
    const total = sortedTodos.length;

    dragStateRef.current = { id, startY, fromIndex: index, toIndex: index };
    setDraggingId(id);
    // 锁定页面滚动：防止拖拽手势同时带动页面上下滑动
    document.body.classList.add('todo-dragging');

    const onMove = (ev: PointerEvent) => {
      const st = dragStateRef.current;
      if (!st) return;
      ev.preventDefault();
      const delta = Math.round((ev.clientY - st.startY) / step);
      const target = Math.max(0, Math.min(total - 1, st.fromIndex + delta));
      if (target !== st.toIndex) {
        st.toIndex = target;
        setSortOrderState(prev => {
          const list = [...prev];
          const from = list.indexOf(st.id);
          if (from === -1) return prev;
          list.splice(from, 1);
          list.splice(target, 0, st.id);
          return list;
        });
      }
    };

    const onUp = () => {
      dragStateRef.current = null;
      setDraggingId(null);
      detachDragListeners();
      // 落位后持久化
      setSortOrderState(prev => { setSortOrder(selectedDate, prev); return prev; });
    };

    dragListenersRef.current = { move: onMove, up: onUp };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [sortMode, sortedTodos.length, selectedDate, detachDragListeners]);

  // 卸载时清理监听
  useEffect(() => () => detachDragListeners(), [detachDragListeners]);

  // 下拉添加新待办
  const [isPulling, setIsPulling] = useState(false);
  const [pullDistance, setPullDistance] = useState(0);
  const touchStartY = useRef(0);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    // 排序模式下禁用下拉新建（避免与拖拽手势冲突）
    if (sortMode) return;
    if (window.scrollY === 0) {
      touchStartY.current = e.touches[0].clientY;
      setIsPulling(true);
    }
  }, [sortMode]);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (sortMode || !isPulling) return;
    const diff = e.touches[0].clientY - touchStartY.current;
    if (diff > 0) {
      setPullDistance(Math.min(diff, 80));
    }
  }, [sortMode, isPulling]);

  const handleTouchEnd = useCallback(() => {
    // 始终重置下拉状态，排序模式下只是不执行跳转
    if (!sortMode && pullDistance >= 80) {
      navigate('/todo/new');
    }
    setIsPulling(false);
    setPullDistance(0);
  }, [sortMode, pullDistance, navigate]);

  // 从模板导入
  const handleImportTemplate = useCallback(() => {
    navigate('/todo/templates');
  }, [navigate]);

  // v3.5.0: 日期「选择」弹窗确定 → 跳转 + 记录「上次查看」（新的顶掉旧的）
  const handlePickConfirm = useCallback(() => {
    if (!pickerValue) return;
    setSelectedDate(pickerValue);
    setLastPicked(pickerValue);
    try { localStorage.setItem(LAST_PICKED_DATE_KEY, pickerValue); } catch { /* 忽略 */ }
    setDatePickerOpen(false);
  }, [pickerValue]);

  // v3.5.0: 「应用模板」——打开弹层前拉取模板列表
  const handleOpenApplyTemplate = useCallback(async () => {
    try {
      const db = await getTodoDatabase();
      setApplyTemplates(await db.getAllTemplates());
    } catch (e) {
      console.error('[TodoPage] 加载模板失败:', e);
      setApplyTemplates([]);
    }
    setShowApplyTemplate(true);
  }, []);

  // v3.5.0: 应用所选模板到当前选中日期（今天视图入口）
  const handleApplyTemplate = useCallback(async (templateId: string) => {
    try {
      const db = await getTodoDatabase();
      await db.importTemplateToDate(templateId, selectedDate);
      setShowApplyTemplate(false);
      await loadTodosByDate(selectedDate);
      refreshAllTodos().catch(() => {});
    } catch (e) {
      console.error('[TodoPage] 应用模板失败:', e);
      alert(`应用模板失败：${(e as Error).message}`);
    }
  }, [selectedDate, loadTodosByDate, refreshAllTodos]);

  // 倒计时条
  const activeTodos = sortedTodos.filter(t => t.status === 'pending' && t.endTime && t.endTime > now);
  const countdownTodos = activeTodos
    .filter(t => (t.endTime! - now) < 60 * 60 * 1000) // < 60 分钟
    .slice(0, 3);

  // 当前选中日的真实日期，用来做页头那张"脸"
  const selDate = dateOptions.find(d => d.folderDate === selectedDate)?.date ?? new Date();
  const selLabel = dateOptions.find(d => d.folderDate === selectedDate)?.label || '今天';
  const totalCount = sortedTodos.length;
  const doneCount = sortedTodos.filter(t => t.status === 'done').length;
  const donePct = totalCount > 0 ? (doneCount / totalCount) * 100 : 0;

  return (
    <div
      className="todo-page"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      <main className="page-content">
        {/* ══ 页头：今天是一张脸，不是一排选择器 ══ */}
        <header className="todo-mast">
          <div className="mast-date">
            <span className="mast-num">{selDate.getDate()}</span>
            <span className="mast-sub">
              <span className="mast-ym">
                {selDate.getMonth() + 1} 月 · 周{'日一二三四五六'[selDate.getDay()]}
                {selLabel !== '今天' && selLabel !== '明天' && selLabel !== '昨天' ? ` · ${selLabel}` : ''}
              </span>
              <span className="mast-count">
                {totalCount > 0 ? `${doneCount} / ${totalCount} 完成` : '空着的一天'}
              </span>
            </span>
          </div>

          <div className="mast-more-wrap">
            <button
              type="button"
              className={`mast-more${moreOpen ? ' on' : ''}`}
              onClick={() => setMoreOpen(v => !v)}
              aria-label="更多操作"
              aria-expanded={moreOpen}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="3" cy="8" r="1.35" /><circle cx="8" cy="8" r="1.35" /><circle cx="13" cy="8" r="1.35" />
              </svg>
            </button>

            {/* 菜单从按钮下沿长出来，不是从屏幕底部飘上来 */}
            {moreOpen && (
              <>
                <div className="mast-scrim" onClick={() => setMoreOpen(false)} />
                <div className="mast-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      if (sortMode) {
                        setSortMode(false);
                        setSortOrder(selectedDate, sortOrder);
                      } else if (sortedTodos.length > 1) {
                        initSortOrderOnEnter();
                        setSortMode(true);
                      } else {
                        clearSortOrder(selectedDate);
                      }
                    }}
                  >
                    {sortMode ? '完成排序' : '调整顺序'}
                  </button>
                  {isTodayView && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => { setMoreOpen(false); void handleOpenApplyTemplate(); }}
                      disabled={sortMode}
                    >
                      应用模板
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setMoreOpen(false); handleImportTemplate(); }}
                    disabled={sortMode}
                  >
                    从模板导入
                  </button>
                </div>
              </>
            )}
          </div>

          {/* 完成度：页头底部一条头发丝，不是进度条组件 */}
          <span className="mast-bar" aria-hidden="true">
            <i style={{ width: `${donePct}%` }} />
          </span>
        </header>

        {/* 排序模式提示条 */}
        {sortMode && (
          <div className="sort-mode-bar glass">
            <span>按住左侧把手上下拖动调整顺序</span>
            <button
              className="sort-mode-done"
              onClick={() => {
                setSortMode(false);
                setSortOrder(selectedDate, sortOrder);
              }}
            >
              完成
            </button>
          </div>
        )}

        {/* 待办列表 */}
        <div
          className={`todo-list ${sortMode ? 'sort-mode' : ''}`}
          style={{ transform: `translateY(${pullDistance}px)` }}
        >
          {isLoading ? (
            <div className="todo-loading">加载中...</div>
          ) : sortedTodos.length > 0 ? (
            sortedTodos.map((todo, index) => (
              <TodoItem
                key={todo.id}
                todo={todo}
                index={index}
                now={now}
                sortMode={sortMode}
                isDragging={draggingId === todo.id}
                onToggleDone={() => toggleDone(todo.id)}
                onDelete={() => deleteTodo(todo.id)}
                onEdit={() => navigate(`/todo/${todo.id}/edit`)}
                onDragStart={(e) => handleDragStart(e, todo.id, index, e.currentTarget.closest('.todo-item') as HTMLElement | null)}
              />
            ))
          ) : (
            <div className="todo-empty">
              <p>今天还没有待办</p>
              <p className="todo-empty-hint">下拉添加新待办</p>
            </div>
          )}
        </div>
      </main>

      {/* ══ 底部：左边选哪天，右边新建。都在拇指能摸到的地方 ══ */}
      <div className="tdock">
        <button
          type="button"
          className="tdock-date"
          onClick={() => setDateBarOpen(true)}
          disabled={sortMode}
        >
          <span className="tdock-date-num">{selDate.getDate()}</span>
          <span className="tdock-date-label">{selLabel}</span>
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M2.5 7.5 6 4l3.5 3.5" />
          </svg>
        </button>

        <button
          type="button"
          className="tdock-add"
          onClick={() => navigate('/todo/new')}
          disabled={sortMode}
          aria-label="新建待办"
        >
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
            <path d="M10 4.5v11M4.5 10h11" />
          </svg>
        </button>
      </div>

      {/* ══ 选日期：从底部抽上来的一张，不再占着页面顶端 ══
          v5.0.1：挂到 body 上。TabShell 的 pane 带 transform，
          抽屉留在 pane 里会被底栏压住 —— 用户看到的就是日期条被导航遮了一半。 */}
      {dateBarOpen && createPortal(
        <>
          <div className="dsheet-scrim" onClick={() => setDateBarOpen(false)} />
          <div className="dsheet">
            <span className="dsheet-grip" aria-hidden="true" />
            <div className="dsheet-head">
              <span className="dsheet-title">选一天</span>
              <button
                type="button"
                className="dsheet-cal"
                onClick={() => {
                  setDateBarOpen(false);
                  setPickerValue(selectedDate);
                  setDatePickerOpen(true);
                }}
              >
                打开日历
              </button>
            </div>
            <div className="dsheet-strip">
              {lastPickedVisible && lastPicked && (
                <button
                  type="button"
                  className={`dchip${selectedDate === lastPicked ? ' on' : ''}`}
                  onClick={() => { setSelectedDate(lastPicked); setDateBarOpen(false); }}
                >
                  <span className="dchip-label">{dateChipLabel(lastPicked)}</span>
                  <span className="dchip-num">{dateChipDay(lastPicked)}</span>
                </button>
              )}
              {dateOptions.map(d => (
                <button
                  key={d.folderDate}
                  type="button"
                  className={`dchip${selectedDate === d.folderDate ? ' on' : ''}`}
                  onClick={() => { setSelectedDate(d.folderDate); setDateBarOpen(false); }}
                >
                  <span className="dchip-label">{d.label}</span>
                  <span className="dchip-num">{d.date.getDate()}</span>
                </button>
              ))}
            </div>
          </div>
        </>,
        document.body
      )}

      {/* 更多菜单：调整顺序 / 应用模板 / 从模板导入，一个都没少 */}
      {moreOpen && (
        <>
          <div className="more-scrim" onClick={() => setMoreOpen(false)} />
          <div className="more-menu">
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                if (sortMode) {
                  setSortMode(false);
                  setSortOrder(selectedDate, sortOrder);
                } else if (sortedTodos.length > 1) {
                  initSortOrderOnEnter();
                  setSortMode(true);
                } else {
                  clearSortOrder(selectedDate);
                }
              }}
            >
              {sortMode ? '完成排序' : '调整顺序'}
            </button>
            {isTodayView && (
              <button
                type="button"
                onClick={() => { setMoreOpen(false); void handleOpenApplyTemplate(); }}
                disabled={sortMode}
              >
                应用模板
              </button>
            )}
            <button
              type="button"
              onClick={() => { setMoreOpen(false); handleImportTemplate(); }}
              disabled={sortMode}
            >
              从模板导入
            </button>
          </div>
        </>
      )}

      {/* 底部倒计时条 */}
      {settings.todo.showCountdown && countdownTodos.length > 0 && (
        <div className="countdown-bar glass">
          {countdownTodos.map(todo => (
            <div key={todo.id} className="countdown-item">
              <span className="countdown-title">{todo.title}</span>
              <span className="countdown-time">{formatCountdown(todo.endTime! - now)}</span>
            </div>
          ))}
        </div>
      )}

      {/* v3.5.0: 日期「选择」弹窗 —— 快捷日期 / 自定义日期 → 跳转 */}
      {datePickerOpen && createPortal(
        <div className="todo-datepick-overlay" onClick={() => setDatePickerOpen(false)}>
          <div className="todo-datepick-dialog glass" onClick={e => e.stopPropagation()}>
            <div className="todo-datepick-header">
              <h3>选择日期</h3>
              <button className="todo-datepick-close" onClick={() => setDatePickerOpen(false)} aria-label="关闭">×</button>
            </div>
            <div className="todo-datepick-quicks">
              {quickDateOptions.map(q => (
                <button
                  key={q.folderDate}
                  type="button"
                  className={`todo-datepick-quick ${pickerValue === q.folderDate ? 'on' : ''}`}
                  onClick={() => setPickerValue(q.folderDate)}
                >
                  {q.label}
                </button>
              ))}
            </div>
            <label className="todo-datepick-custom">
              <span>自定义日期</span>
              <input
                type="date"
                value={pickerValue}
                onChange={e => setPickerValue(e.target.value)}
              />
            </label>
            <div className="todo-datepick-actions">
              <button onClick={() => setDatePickerOpen(false)}>取消</button>
              <button className="primary" onClick={handlePickConfirm} disabled={!pickerValue}>确定</button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* v3.5.0: 「应用模板」弹层 —— 选择模板一键落到当前日期 */}
      {showApplyTemplate && createPortal(
        <div className="todo-tpl-overlay" onClick={() => setShowApplyTemplate(false)}>
          <div className="todo-tpl-dialog glass" onClick={e => e.stopPropagation()}>
            <div className="todo-tpl-dialog-header">
              <h3>应用模板到「{isTodayView ? '今天' : selectedDate}」</h3>
              <button className="todo-tpl-close" onClick={() => setShowApplyTemplate(false)} aria-label="关闭">×</button>
            </div>
            {applyTemplates.length === 0 ? (
              <div className="todo-tpl-empty">
                <p>还没有模板</p>
                <button
                  className="todo-tpl-go"
                  onClick={() => { setShowApplyTemplate(false); navigate('/todo/templates'); }}
                >
                  去创建模板
                </button>
              </div>
            ) : (
              <div className="todo-tpl-list">
                {applyTemplates.map(tpl => (
                  <button
                    key={tpl.id}
                    className="todo-tpl-item"
                    onClick={() => void handleApplyTemplate(tpl.id)}
                  >
                    <span className="todo-tpl-name">{tpl.name}</span>
                    {tpl.autoWeekdays && (
                      <span className="todo-tpl-days">
                        {parseAutoWeekdays(tpl.autoWeekdays).map(d => WEEKDAY_LABELS[d]).join('、')}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/** 单个待办项 */
interface TodoItemProps {
  todo: Todo;
  index: number;
  now: number;
  sortMode?: boolean;
  isDragging?: boolean;
  onToggleDone: () => void;
  onDelete: () => void;
  onEdit: () => void;
  onDragStart?: (e: React.PointerEvent) => void;
}

function TodoItem({
  todo, index, now, sortMode, isDragging,
  onToggleDone, onDelete, onEdit, onDragStart,
}: TodoItemProps) {
  const allTags = useTodoTagStore(state => state.tags);
  const [showMenu, setShowMenu] = useState(false);
  // 菜单 fixed 定位（相对视口）：右对齐到卡片右侧
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null);
  const itemRef = useRef<HTMLDivElement>(null);
  const [swipeOffset, setSwipeOffset] = useState(0);
  const touchStartX = useRef(0);
  const touchStartY = useRef(0);
  const mouseStartX = useRef(0);
  const mouseStartY = useRef(0);
  const isSwiping = useRef(false);
  const isMouseDown = useRef(false);

  // 触摸事件（排序模式下禁用左右滑动，避免与拖拽冲突）
  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    if (sortMode) return;
    touchStartX.current = e.touches[0].clientX;
    touchStartY.current = e.touches[0].clientY;
    isSwiping.current = false;
  }, [sortMode]);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (sortMode) return;
    const dx = e.touches[0].clientX - touchStartX.current;
    const dy = e.touches[0].clientY - touchStartY.current;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) {
      isSwiping.current = true;
      setSwipeOffset(Math.max(-80, Math.min(80, dx)));
    }
  }, [sortMode]);

  const handleTouchEnd = useCallback(() => {
    if (swipeOffset <= -80) {
      onToggleDone();
    } else if (swipeOffset >= 80) {
      onDelete();
    }
    setSwipeOffset(0);
    isSwiping.current = false;
  }, [swipeOffset, onToggleDone, onDelete]);

  // 鼠标拖拽事件（桌面端滑动支持）
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    // 仅左键
    if (e.button !== 0) return;
    mouseStartX.current = e.clientX;
    mouseStartY.current = e.clientY;
    isMouseDown.current = true;
    isSwiping.current = false;
  }, []);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    if (!isMouseDown.current) return;
    const dx = e.clientX - mouseStartX.current;
    const dy = e.clientY - mouseStartY.current;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) {
      isSwiping.current = true;
      setSwipeOffset(Math.max(-80, Math.min(80, dx)));
    }
  }, []);

  const handleMouseUp = useCallback(() => {
    if (!isMouseDown.current) return;
    if (swipeOffset <= -80) {
      onToggleDone();
    } else if (swipeOffset >= 80) {
      onDelete();
    }
    setSwipeOffset(0);
    isMouseDown.current = false;
    // 延迟重置 isSwiping，防止 click 事件立即触发
    setTimeout(() => { isSwiping.current = false; }, 100);
  }, [swipeOffset, onToggleDone, onDelete]);

  const handleMouseLeave = useCallback(() => {
    if (isMouseDown.current && isSwiping.current) {
      // 拖拽中离开元素，仍按当前偏移触发动作
      if (swipeOffset <= -80) {
        onToggleDone();
      } else if (swipeOffset >= 80) {
        onDelete();
      }
    }
    if (isMouseDown.current) {
      setSwipeOffset(0);
      isMouseDown.current = false;
      setTimeout(() => { isSwiping.current = false; }, 100);
    }
  }, [swipeOffset, onToggleDone, onDelete]);

  // 倒计时显示
  const countdown = todo.endTime && todo.endTime > now ? todo.endTime - now : 0;
  const showCountdown = todo.status === 'pending' && countdown > 0;

  const isDone = todo.status === 'done';

  // 获取卡片颜色：取最后一个标签的颜色，无标签则轮换暖色调色板
  const cardColor = useMemo(() => {
    if (todo.tagIds && todo.tagIds.length > 0) {
      const lastTagId = todo.tagIds[todo.tagIds.length - 1];
      const tag = allTags.find(t => t.id === lastTagId);
      if (tag?.color) return tag.color;
    }
    return WARM_PALETTE[index % WARM_PALETTE.length];
  }, [todo.tagIds, allTags, index]);

  // 复制内容
  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(todo.title);
      setShowMenu(false);
    } catch {}
  }, [todo.title]);

  // 添加到录入主页面（pin 到首页待办卡片顶部，不填输入框）
  const handleAddToInput = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    // 传完整 todo 信息：主页根据 startTime 有无 pin 到对应 slot（timed/untimed）
    window.dispatchEvent(new CustomEvent('yiyan-add-to-input', {
      detail: {
        todoId: todo.id,
        title: todo.title,
        startTime: todo.startTime,
        endTime: todo.endTime,
      },
    }));
    setShowMenu(false);
  }, [todo.id, todo.title, todo.startTime, todo.endTime]);

  // 点击菜单外区域时关闭菜单
  // Portal 模式下菜单在 body 下，不会被卡片 overflow 裁剪
  useEffect(() => {
    if (!showMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      // 点击在菜单 portal 内：不处理（菜单内部已 stopPropagation）
      if ((target as HTMLElement).closest('.todo-quick-menu.portal')) return;
      // 点击在当前卡片内：不处理（卡片自己有 onClick 切换）
      if (itemRef.current?.contains(target)) return;
      setShowMenu(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showMenu]);

  // 卡片点击：切换菜单，并计算菜单的 fixed 定位（右对齐到卡片右侧）
  const handleCardClick = useCallback(() => {
    if (sortMode) return; // 排序模式下点击不弹菜单
    if (isSwiping.current) return;
    if (!showMenu) {
      if (itemRef.current) {
        const rect = itemRef.current.getBoundingClientRect();
        // 菜单右上角对齐卡片右上角附近，向左下展开
        setMenuPos({ top: rect.top + 12, right: window.innerWidth - rect.right + 12 });
      }
    }
    setShowMenu(prev => !prev);
  }, [showMenu, sortMode]);

  return (
    <div
      ref={itemRef}
      className={`todo-item ${isDone ? 'done' : ''} ${todo.isToday ? 'is-today' : ''} ${sortMode ? 'sort-mode' : ''} ${isDragging ? 'dragging' : ''}`}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseLeave}
      onClick={handleCardClick}
      onContextMenu={e => e.preventDefault()}
      style={(() => {
        // 颜色不再铺满整张卡，只作为左侧一道 2px 的记号
        const isOngoing = todo.startTime && todo.endTime && todo.status === 'pending' && now >= todo.startTime && now < todo.endTime;
        const vars: Record<string, string | undefined> = {
          transform: sortMode ? undefined : `translateX(${swipeOffset}px)`,
          '--todo-color': cardColor,
        };
        if (isOngoing) {
          vars['--todo-pct'] = `${((todo.endTime! - now) / (todo.endTime! - todo.startTime!)) * 100}%`;
        }
        return vars as React.CSSProperties;
      })()}
    >
      {/* 一次点击就能划掉：不用长按，也不用滑 */}
      <button
        type="button"
        className="todo-tick"
        onClick={e => { e.stopPropagation(); onToggleDone(); }}
        aria-label={isDone ? '标记未完成' : '标记完成'}
        aria-pressed={isDone}
      >
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.4 8.4 6.5 11.5 12.6 4.6" />
        </svg>
      </button>

      {/* 排序模式：左侧拖拽把手 */}
      {sortMode && (
        <div
          className="todo-drag-handle"
          onPointerDown={onDragStart}
          onClick={e => e.stopPropagation()}
        >
          <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor" opacity="0.55">
            <circle cx="4" cy="4" r="1.4" /><circle cx="10" cy="4" r="1.4" />
            <circle cx="4" cy="9" r="1.4" /><circle cx="10" cy="9" r="1.4" />
            <circle cx="4" cy="14" r="1.4" /><circle cx="10" cy="14" r="1.4" />
          </svg>
        </div>
      )}

      <div className="todo-item-main">
        <div className="todo-item-header">
          <span className="todo-item-title">{todo.title}</span>
          {showCountdown && countdown < 60 * 60 * 1000 && (
            <span className="todo-countdown">{formatCountdown(countdown)}</span>
          )}
          {showCountdown && countdown >= 60 * 60 * 1000 && (
            <span className="todo-time-display">{formatTime(todo.endTime)}</span>
          )}
        </div>
        <div className="todo-item-meta">
          <span className="todo-time">{formatTimeRange(todo.startTime, todo.endTime)}</span>
          {todo.isToday && <span className="todo-today-badge">今日</span>}
        </div>
        {todo.note && <div className="todo-item-note">{todo.note}</div>}
      </div>

      {/* 滑动背景（仅触屏滑动时可见） */}
      <div className="todo-swipe-left">
        <span>{isDone ? '重新激活' : '完成'}</span>
      </div>
      <div className="todo-swipe-right">
        <span>删除</span>
      </div>

      {/* 点击菜单：用 Portal 渲染到 body，避免被卡片 overflow:hidden 裁剪 */}
      {showMenu && menuPos && createPortal(
        <div
          className="todo-quick-menu portal"
          style={{ top: `${menuPos.top}px`, right: `${menuPos.right}px` }}
          onClick={e => e.stopPropagation()}
        >
          <button onClick={handleCopy}>复制</button>
          <button onClick={handleAddToInput}>添加到录入</button>
          <button onClick={onToggleDone}>{isDone ? '重新激活' : '标记完成'}</button>
          <button onClick={onEdit}>编辑</button>
          <button onClick={() => { onDelete(); setShowMenu(false); }}>删除</button>
          <button onClick={() => setShowMenu(false)}>关闭</button>
        </div>,
        document.body
      )}
    </div>
  );
}
