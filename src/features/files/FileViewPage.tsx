/**
 * 作品详情页（v3.8.0）
 *
 * 一个作品 = 一个文件夹：文件条切换文件，入口 html 用沙箱 iframe 预览（存储垫片托管 localStorage）。
 * - 预览：只对入口 html（index.html），垫片按「作品名」分库（替代 MT 管理器预览）；
 * - 编辑：逐文本文件编辑保存（覆盖前自动存版本快照）；
 * - 历史版本 / 应用数据：当前文件的快照回滚、作品的存储数据清空/导出；
 * - 新建/导入/删除文件、重命名/复制/删除作品；
 * - 打开即记 lastOpenedAt（管理器默认区按最近使用排序）。
 *
 * 封面不在这页折腾：作品列表封面只认入口 html 的 `<meta name="cover" content="...">`，
 * 图由 AI 的 draw_image 画好放作品里。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { Capacitor } from '@capacitor/core';
import {
  deleteWork,
  deleteWorkFile,
  duplicateWork,
  entryNameFor,
  formatFileSize,
  isHtmlPath,
  isImagePath,
  listWorkFiles,
  listWorks,
  migrateLegacyFlatFiles,
  pickEntry,
  readWorkBinary,
  readWorkManifest,
  readWorkText,
  renameWork,
  setWorkCover,
  writeWorkBinary,
  writeWorkText,
  writeWorkAppDataSnapshot,
  type WorkFile,
  type WorkManifest,
} from '@/services/workLibrary';
import { WORK_NOTE_FILES } from '@/utils/workNotes';
import { renderMarkdown } from '@/utils/markdown';
import { listRecentPages, rememberPage } from '@/services/workRecent';
import { buildWorkCatalog } from '@/services/workCatalog';
import {
  clampLimit,
  DEFAULT_DAILY_LIMIT,
  MAX_DAILY_LIMIT,
  readWorkAiGrant,
  resetWorkAiUsage,
  runWorkAi,
  updateWorkAiGrant,
  type WorkAiGrant,
} from '@/services/workAi';
import type { WorkAiBridgeConfig } from '@/utils/workAiBridge';
import {
  appDataStats,
  clearAppData,
  deleteVersion,
  getAppData,
  listVersions,
  saveAppData,
  touchFileOpened,
  VERSION_KEEP,
  type FileVersion,
} from '@/services/fileAssets';
import { buildWorkPreview, parseNavTarget } from '@/utils/workPreview';
import { postNotification } from '@/services/notifyService';
import { resolveWorkResourceDataUrl, resourceBaseDirOf } from '@/utils/workResourceShim';
import { exportWorkToDevice } from '@/services/workBundle';
import { bytesToBase64 } from '@/services/traeImage';
import { mediaKindOf, mimeOfPath } from '@/services/mediaPreview';
import { workAssetAvailable, workAssetPath, workAssetUrl } from '@/services/workAssetUrl';
import { AudioPreview } from './AudioPreview';
import { VideoPreview } from './VideoPreview';
import { IconBack, IconCopy, IconCheck, IconEdit, IconTrash, IconRename, IconPlus } from '@/components/icons';
import './Files.css';

type Mode = 'preview' | 'source';
type Panel = null | 'pages' | 'actions' | 'ai' | 'versions' | 'appdata' | 'newfile' | 'cover' | 'assets';

/** 这些扩展名可以当文本读；其余的（pdf/zip…）不要走 readWorkText 整份解码 */
const TEXT_PREVIEW_RE = /\.(md|markdown|txt|json|csv|ts|tsx|js|jsx|mjs|css|scss|less|xml|yml|yaml|html?|svg|log|ini|toml)$/i;

function isTextPreviewPath(path: string): boolean {
  return TEXT_PREVIEW_RE.test(path);
}

interface PendingAiAsk {
  id: string;
  req: { kind: string; prompt: string; system?: string; thinking?: boolean; search?: boolean };
}

const ISLAND_POS_KEY = 'yiyan_island_pos_v1';

interface IslandPos {
  left: number;
  top: number;
}

/**
 * 读上次拖到的位置（相对作品页左上角的 CSS 像素）。
 * ⚠️ 这里绝对不能用 window.innerWidth/innerHeight 换算：
 * 部分 Android WebView 的 innerHeight 和 getBoundingClientRect / clientY
 * 不在同一坐标系（实测差近一倍），会导致球只能在中线以下活动、跟手只有半速。
 * 统一用页面容器的矩形做参照，两者同源就一定对得上。
 */
function loadIslandPos(): IslandPos | null {
  try {
    const raw = localStorage.getItem(ISLAND_POS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { left?: number; top?: number };
    if (typeof parsed.left !== 'number' || typeof parsed.top !== 'number') return null;
    if (!Number.isFinite(parsed.left) || !Number.isFinite(parsed.top)) return null;
    return { left: parsed.left, top: parsed.top };
  } catch {
    return null;
  }
}

function saveIslandPos(pos: IslandPos): void {
  try {
    localStorage.setItem(ISLAND_POS_KEY, JSON.stringify(pos));
  } catch {
    /* 存不了无所谓 */
  }
}

const REASON_LABEL: Record<FileVersion['reason'], string> = {
  save: '手动保存',
  ai: 'AI 写入',
  system: '系统',
};

export function FileViewPage() {
  const { name: rawName } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const work = useMemo(() => decodeURIComponent(rawName ?? ''), [rawName]);
  /**
   * 原生文件服务是否可用（v5.9.0）。
   *
   * true  → iframe 直接吃 `https://localhost/__work__/...`，相对路径 / 站内跳转 /
   *         CSS url() / fetch 全部交给浏览器，内容不进 JS 堆；
   * false → Web，仍然走原来的 srcdoc + 内联。
   */
  const assetMode = workAssetAvailable();

  // v4.1.0：chat 里的「已写入」卡片会带 ?page=相对路径，点开直接落在那页
  const requestedPage = useMemo(() => {
    const search = location.search || '';
    const match = /[?&]page=([^&]*)/.exec(search);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return '';
    }
  }, [location.search]);
  /** 同一次导航只消费一次 ?page，之后手动切页不会再被拽回去 */
  const consumedNavRef = useRef('');
  // v3.8.1：从设置页「文件与作品」内嵌管理器进来的，返回时直接落到该面板
  // （replace 掉详情页，避免多退一页退到设置首页）。
  const backTo = (location.state as { yiyanBackTo?: string } | null)?.yiyanBackTo;
  /**
   * 「退出」的真正逻辑每次渲染都刷新到这个 ref 里（要读 currentPath / entry / 页数），
   * 但 handleBack 本身保持稳定引用 —— 否则 Android 返回键的监听会被反复注册/注销。
   *
   * 分层语义（v4.2.2）：
   * - 多页作品、当前不在入口页 → 先回入口页（目录页），**不离开作品**
   *   （用户常常只是想翻别的页，不该被丢回管理器重新点一遍）
   * - 已经在入口页 / 单页作品 / 非 html → 才真正退出到 backTo 或文件管理器
   */
  const backImplRef = useRef<() => void>(() => {});
  const handleBack = useCallback(() => backImplRef.current(), []);

  const [files, setFiles] = useState<WorkFile[]>([]);
  /** 路径 → 字节数：给预览层先判大小，避免 40MB 音频先读成 base64 再判 */
  const knownSizesRef = useRef<Record<string, number>>({});
  const [entry, setEntry] = useState<string | null>(null);
  const [manifest, setManifest] = useState<WorkManifest | null>(null);
  const [currentPath, setCurrentPath] = useState<string>('');
  const [text, setText] = useState('');
  /** 非文本/二进制文件（pdf、zip…）不按源码打开，避免整份解码卡死 */
  const [binaryNotice, setBinaryNotice] = useState('');
  const [imageData, setImageData] = useState<string | null>(null);
  /** 图片解码失败（AVIF / ICO 在旧内核上会这样），不要只留一个裂图 */
  const [imageFailed, setImageFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [missing, setMissing] = useState(false);
  /** 缺失原因：gone=作品真没了；unreadable=列表里有它但文件列不出来（旧式散落单文件 / IO 抖动） */
  const [missingReason, setMissingReason] = useState<'gone' | 'unreadable'>('gone');
  const [mode, setMode] = useState<Mode>('preview');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [copied, setCopied] = useState(false);
  const [dirtyHint, setDirtyHint] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [newFileName, setNewFileName] = useState('');

  const [previewData, setPreviewData] = useState<Record<string, string>>({});
  // 文档和它的来源页绑在一起：只有 ready 的才拿去渲染 iframe。
  // （iframe 先挂载再改 srcDoc，部分内核不会重新加载文档，会白屏）
  const [previewDoc, setPreviewDoc] = useState<{ path: string; html: string } | null>(null);
  /** 预览资源自检（v4.2.5）：包里根本找不到的引用 / 太大没预载的引用 */
  const [assetReport, setAssetReport] = useState<{ missing: string[]; skipped: string[] } | null>(null);
  const [previewToken, setPreviewToken] = useState(0);
  /** iframe 首帧是否已画出（v4.2.4：暗色主题下避免白闪，见 Files.css .file-view-frame） */
  const [frameReady, setFrameReady] = useState(false);
  const [showAllFiles, setShowAllFiles] = useState(false);
  /** v5.6.1：作品笔记（guide/README/memory）默认收起，别跟页面混在一起 */
  const [notesOpen, setNotesOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  /* 隐藏「页面控件」：返回胶囊 / 资源角标 / 底部信息条。
   * ⚠️ v6.5.0：悬浮球**不再跟着隐藏** —— 它是这个页面唯一可靠的出入口，
   * 一起藏掉就等于把「操作」「退出」也锁死了。真正的开关挪进了
   * 悬浮球 → ··· → 操作面板里（「隐藏控件 / 显示控件」）。 */
  const [chromeHidden, setChromeHidden] = useState(() => {
    try {
      return localStorage.getItem('yiyan_file_chrome_hidden_v1') === '1';
    } catch {
      return false;
    }
  });
  const toggleChrome = useCallback(() => {
    setChromeHidden(prev => {
      const next = !prev;
      try {
        localStorage.setItem('yiyan_file_chrome_hidden_v1', next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  /* v4.2.2：Android 返回键要读「当前是否在编辑/面板打开」，但不想每次状态变都重注册监听 → ref 镜像 */
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const panelRef = useRef<Panel>(panel);
  panelRef.current = panel;

  /* v4.2.2：接管 Android 返回键 —— 编辑态先退出编辑、抽屉开着先关抽屉，否则直接退出作品。
   * 不接管的话 WebView 会走 history.back()，去向就由历史栈决定（「退退退」的来源之一）。 */
  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android') return;
    let remove: (() => Promise<void>) | null = null;
    let disposed = false;
    void (async () => {
      try {
        const { App } = await import('@capacitor/app');
        const handle = await App.addListener('backButton', () => {
          if (editingRef.current) { setEditing(false); return; }
          if (panelRef.current) { setPanel(null); return; }
          handleBack();
        });
        if (disposed) { void handle.remove(); return; }
        remove = () => handle.remove();
      } catch {
        /* 插件不可用（web）就交给浏览器默认返回 */
      }
    })();
    return () => {
      disposed = true;
      void remove?.();
    };
  }, [handleBack]);
  const [aiGrant, setAiGrant] = useState<WorkAiGrant>(() => readWorkAiGrant(work));
  const [aiBusy, setAiBusy] = useState(false);
  const [aiPendingAsk, setAiPendingAsk] = useState<PendingAiAsk | null>(null);
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [appStat, setAppStat] = useState<{ keys: number; bytes: number }>({ keys: 0, bytes: 0 });
  /** 设为封面面板的缩略图（按需加载，最多 24 张） */
  const [coverThumbs, setCoverThumbs] = useState<Record<string, string>>({});

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  /** 作品发通知的节流时间戳（v6.4.0）：防止作品在循环里把通知栏刷爆 */
  const lastNotifyAtRef = useRef(0);
  /**
   * iframe 当前**实际**加载的地址（v5.9.0）。
   * 站内点 `<a href>` 是浏览器自己导航的，React 并不知道；
   * 消息桥收到上报时同步这个值，下次切页才不会把同一页再加载一遍。
   */
  const lastNavigatedRef = useRef('');
  /**
   * 下一次「当前页上报」是否由宿主自己发起的切页（v6.0.1）。
   *
   * 真 URL 下站内点 `<a href>` 是浏览器自己导航的，React 只从上报里得知新页面；
   * 而侧栏选页 / 返回上一页是宿主主动改 iframe.src。两者的区别必须记住，
   * 否则会在返回时把目标页又压进返回栈，形成 A↔B 来回。
   */
  const pendingSelfNavRef = useRef('');
  /**
   * 作品内的前进栈（v4.2.3 / v6.0.1 起两种预览模式共用）。
   *
   * 只记**作品内路径**，不碰浏览器历史：
   * - srcdoc 模式：切页时在 switchFile 里压栈；
   * - 真 URL 模式：站内 `<a href>` 由浏览器导航，靠宿主脚本上报的当前页差量压栈。
   *
   * 为什么不直接 `iframe.contentWindow.history.back()`：iframe 与 App 共用同一条
   * 会话历史（实测 iframe 内 history.back() 退的是顶层页面，history.length 也是顶层的），
   * 退一页可能落在 iframe 自己的条目上——表现为「第一次点返回没反应」，
   * 残留条目还会在文件库继续吃掉后续的返回点击。
   */
  const navStackRef = useRef<string[]>([]);
  useEffect(() => { navStackRef.current = []; }, [work]);
  /** 切页后要滚到的锚点（链接写成 page.html#sec2 时用）；iframe 载入后发一次就清空 */
  const pendingScrollRef = useRef('');
  // 桥注入时的初始配置：只跟「日额度/联网开关」有关，不跟已用次数走。
  // 否则每调一次 AI 就重建一次 iframe，作品里的状态全丢。
  const aiCfgRef = useRef<WorkAiBridgeConfig>({ remaining: DEFAULT_DAILY_LIMIT, allowSearch: false });
  aiCfgRef.current = { remaining: aiGrant.dailyLimit, allowSearch: aiGrant.allowSearch };
  const appDataRef = useRef<Record<string, string>>({});
  const saveTimerRef = useRef<number | null>(null);
  /** v6.1.0：flush 时读「当前作品名」，rename 之后也能落到新作品上 */
  const workRef = useRef(work);
  workRef.current = work;

  /**
   * 立即落盘作品应用数据（v6.1.0）。
   *
   * 以前卸载时只 clearTimeout，最后 400ms 内的 localStorage 改动直接丢；
   * 现在卸载 / 切后台 / pagehide 都先 flush 再清定时器。
   * 只在真的有 pending 保存时写，避免每次退出都白写一份快照。
   */
  const flushAppData = useCallback(() => {
    const hadPending = saveTimerRef.current !== null;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!hadPending) return;
    const name = workRef.current;
    if (!name) return;
    void saveAppData(name, appDataRef.current);
    void writeWorkAppDataSnapshot(name, appDataRef.current);
  }, []);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  // 可拖动的悬浮球：收起是一颗球，点开横向展开成 退出 / 操作 / 选页
  const [islandPos, setIslandPos] = useState<IslandPos | null>(() => loadIslandPos());
  const [islandDim, setIslandDim] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [hostWidth, setHostWidth] = useState(0);
  const islandRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setIslandDim(true), 3200);
    return () => window.clearTimeout(timer);
  }, []);

  // 容器的真实宽度：决定展开方向（球在右半边就向左长，在左半边就向右长）
  useEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    const measure = () => setHostWidth(el.getBoundingClientRect().width);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // 恢复上次位置后按当前容器尺寸校正一次，换机型/换方向也不会把球留在屏幕外
  useEffect(() => {
    if (!islandPos) return;
    const host = pageRef.current;
    const el = islandRef.current;
    if (!host || !el) return;
    const box = host.getBoundingClientRect();
    const width = el.offsetWidth || 40;
    const height = el.offsetHeight || 40;
    const left = Math.min(Math.max(islandPos.left, 8), Math.max(8, box.width - width - 8));
    const top = Math.min(Math.max(islandPos.top, 8), Math.max(8, box.height - height - 8));
    if (Math.abs(left - islandPos.left) > 1 || Math.abs(top - islandPos.top) > 1) {
      setIslandPos({ left, top });
    }
    // 只在挂载时做一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flash = useCallback((msg: string) => {
    setDirtyHint(msg);
    window.setTimeout(() => setDirtyHint(''), 1800);
  }, []);

  const loadFile = useCallback(async (path: string) => {
    setImageFailed(false);
    // 音视频由预览组件自己取址（Blob / 原生流式），这里只把上一份文本、图片清掉
    const kind = mediaKindOf(path);
    if (kind === 'audio' || kind === 'video') {
      setImageData(null);
      setText('');
      setDraft('');
      setBinaryNotice('');
      return;
    }
    if (isImagePath(path)) {
      // 原生：直接给 URL，解码、缓存、离屏回收全归 WebView，JS 不碰 base64
      const assetUrl = workAssetUrl(work, path);
      if (assetUrl) {
        setImageData(assetUrl);
      } else {
        const b64 = await readWorkBinary(work, path);
        setImageData(b64 ? `data:${mimeOfPath(path)};base64,${b64}` : null);
      }
      setText('');
      setDraft('');
      setBinaryNotice('');
      return;
    }
    setImageData(null);
    if (!isTextPreviewPath(path)) {
      // PDF / 压缩包 / 字体这类不能当 UTF-8 文本读：整份 atob 只会把主线程顶住
      const size = knownSizesRef.current[path] ?? 0;
      setText('');
      setDraft('');
      setBinaryNotice(
        size > 0
          ? `这是二进制文件（${formatFileSize(size)}），不按源码打开，避免整份解码卡死。`
          : '这是二进制文件，不按源码打开，避免整份解码卡死。',
      );
      return;
    }
    const file = await readWorkText(work, path);
    setText(file?.text ?? '');
    setDraft(file?.text ?? '');
    setBinaryNotice('');
  }, [work]);

  const load = useCallback(async () => {
    await migrateLegacyFlatFiles();
    const list = await listWorkFiles(work);
    if (list.length === 0) {
      // ⚠️ 「目录读不到」≠「作品不存在」：
      // listWorkFiles 里 readdir 抛错会被吞成空数组，而 listWorks 还认得这个名字
      // （典型是 works/ 下旧式散落的单文件，readdir 对文件路径必然失败）。
      // 以前这里直接判「不存在」，用户会以为作品被删了。
      const known = (await listWorks()).some(item => item.name === work);
      setMissingReason(known ? 'unreadable' : 'gone');
      setMissing(true);
      setLoaded(true);
      return;
    }
    // 作品包导入的作品带 mod.json，入口以清单为准（指向生成的目录页）
    const manifestDoc = await readWorkManifest(work);
    const entryPath = pickEntry(list.map(f => f.path), manifestDoc?.entry);
    knownSizesRef.current = Object.fromEntries(list.map(f => [f.path, f.size]));
    setFiles(list);
    setEntry(entryPath);
    setManifest(manifestDoc);
    // chat 卡片带了具体页面就落过去；同一次导航只认一次，手动切页不会被拽回
    const navKey = `${location.key}|${requestedPage}`;
    const jumpTo = requestedPage
      && consumedNavRef.current !== navKey
      && list.some(item => item.path === requestedPage)
      ? requestedPage
      : '';
    if (jumpTo) consumedNavRef.current = navKey;
    const path = jumpTo || entryPath || list[0].path;
    setCurrentPath(path);
    await loadFile(path);
    const data = await getAppData(work);
    setPreviewData(data);
    appDataRef.current = data;
    // 落一份到作品目录：下次打开时 native 会把这份 JSON 内联进宿主脚本，
    // 保证作品首帧读 localStorage 就有值（v5.9.0）
    if (assetMode) void writeWorkAppDataSnapshot(work, data);
    setMissing(false);
    setMissingReason('gone');
    setLoaded(true);
    void touchFileOpened(work);
  }, [assetMode, work, loadFile, requestedPage, location.key]);

  useEffect(() => { void load(); }, [load]);

  // 文件列表变化（新建/导入/删除）时同步大小表；预览层用它先判大小
  useEffect(() => {
    knownSizesRef.current = Object.fromEntries(files.map(f => [f.path, f.size]));
  }, [files]);

  // v4.2.0: 打开「设为封面」时才读缩略图（图片多的作品不必每次进页面都解码）
  useEffect(() => {
    if (panel !== 'cover') return;
    let cancelled = false;
    void (async () => {
      const images = files.filter(file => isImagePath(file.path)).slice(0, 24);
      const out: Record<string, string> = {};
      for (const image of images) {
        const b64 = await readWorkBinary(work, image.path);
        if (b64) {
          out[image.path] = `data:${mimeOfPath(image.path)};base64,${b64}`;
        }
      }
      if (!cancelled) setCoverThumbs(out);
    })();
    return () => { cancelled = true; };
  }, [panel, files, work]);

  const entryHtml = entry !== null && isHtmlPath(entry);
  // v3.9.0：任意 html 页都能预览 —— 作品包里的页面要能互相点开
  const canPreview = isHtmlPath(currentPath);
  /** md / txt 走阅读视图；html 仍走 iframe */
  const canDocPreview = /\.(md|markdown|txt)$/i.test(currentPath);
  const isMarkdownDoc = /\.(md|markdown)$/i.test(currentPath);
  /** 音视频走各自的预览组件（v5.9.0），取址与波形由组件自己负责 */
  const mediaKind = mediaKindOf(currentPath);
  /** 作品里的音频清单：播放器的「上一首 / 下一首」和曲目列表靠它 */
  const audioTracks = useMemo(
    () => files
      .filter(item => mediaKindOf(item.path) === 'audio')
      .map(item => ({ path: item.path, size: item.size })),
    [files],
  );
  /** 当前这页是不是打包器生成的目录页 —— 只有它才回显「继续上次」 */
  const isCatalogPage = manifest?.generatedEntry === true && manifest.entry === currentPath;

  // 预览文档：当前页的相对资源懒内联 + 存储垫片 + 包内链接拦截
  useEffect(() => {
    let cancelled = false;
    // 原生文件服务下不需要拼 srcdoc：浏览器自己去 /__work__/ 取
    if (assetMode || !canPreview || !loaded || missing) {
      setPreviewDoc(null);
      return;
    }
    void (async () => {
      const report = await buildWorkPreview(work, currentPath, previewData, {
        recent: isCatalogPage ? listRecentPages(work) : [],
        ai: aiCfgRef.current,
        knownSizes: knownSizesRef.current,
      });
      if (cancelled) return;
      setPreviewDoc({ path: currentPath, html: report?.html ?? '' });
      setAssetReport(report ? { missing: report.missing, skipped: report.skipped } : null);
    })();
    return () => { cancelled = true; };
  }, [assetMode, work, currentPath, previewData, previewToken, canPreview, loaded, missing, isCatalogPage]);

  /** 只有当前页的文档已经就绪，才允许渲染 iframe */
  const previewReady = previewDoc !== null && previewDoc.path === currentPath && previewDoc.html !== '';

  /* v4.2.4：每次换页/重建 iframe 都从透明开始，等首帧画完再淡入。
   * 兜底：万一 onLoad 没触发（超大文档/内核怪癖），700ms 后强制显示，别把人锁在黑屏外面。 */
  useEffect(() => { setFrameReady(false); }, [currentPath, previewToken]);
  useEffect(() => {
    if (!previewReady || frameReady) return;
    const timer = window.setTimeout(() => setFrameReady(true), 700);
    return () => window.clearTimeout(timer);
  }, [previewReady, frameReady, currentPath, previewToken]);

  // iframe 消息桥：应用数据回写 + 运行时资源按需加载（v4.2.5 / v5.9.0 加当前页上报）
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;

      // 宿主脚本上报当前页：真 URL 下站内跳转是浏览器自己做的，这里只做记录
      if (data.__yiyanPage && typeof data.__yiyanPage === 'object') {
        const page = data.__yiyanPage as { path?: unknown };
        const rel = typeof page.path === 'string' ? page.path : '';
        if (!rel) return;
        if (rel === currentPath) {
          // 宿主自己切页的回执：消费掉标记，别留到下一次站内跳转
          if (pendingSelfNavRef.current === rel) pendingSelfNavRef.current = '';
          return;
        }
        if (pendingSelfNavRef.current === rel) {
          pendingSelfNavRef.current = '';
        } else {
          // 浏览器自己完成的站内跳转（点链接 / 页内 location）：把上一页压进返回栈
          pendingSelfNavRef.current = '';
          const stack = navStackRef.current;
          if (stack[stack.length - 1] !== currentPath) stack.push(currentPath);
          if (stack.length > 20) stack.shift();
        }
        // 把「实际地址」同步掉，否则下次切页 React 会把同一页再加载一遍
        lastNavigatedRef.current = workAssetPath(work, rel);
        setCurrentPath(rel);
        void loadFile(rel);
        return;
      }

      // 垫片发现相对路径资源（多半是 JS 拼出来的图）→ 读文件回 data URL。
      // 真 URL 下浏览器自己解析相对路径，这条桥只在 Web 上还需要。
      if (!assetMode && data.__yiyanRes && typeof data.__yiyanRes === 'object') {
        const req = data.__yiyanRes as { id?: unknown; ref?: unknown };
        const id = typeof req.id === 'string' ? req.id : '';
        const ref = typeof req.ref === 'string' ? req.ref : '';
        if (!id || !ref) return;
        const baseDir = resourceBaseDirOf(currentPath);
        void resolveWorkResourceDataUrl(work, baseDir, ref, knownSizesRef.current).then(dataUrl => {
          const target = iframeRef.current?.contentWindow;
          if (!target) return;
          target.postMessage({ __yiyanResResult: { id, ref, dataUrl: dataUrl ?? undefined } }, '*');
        });
        return;
      }
      if (data.__yiyanAppData && typeof data.__yiyanAppData === 'object') {
        const next = data.__yiyanAppData as Record<string, string>;
        appDataRef.current = next;
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => { flushAppData(); }, 400);
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [work, currentPath, assetMode, loadFile, flushAppData]);

  // v6.1.0：切页（currentPath 变化）不能清 pending —— 否则刚要保存的 localStorage
  // 会跟着旧 effect 一起丢；但卸载 / 切后台 / pagehide 必须立刻 flush。
  useEffect(() => {
    const onHidden = () => { if (document.visibilityState === 'hidden') flushAppData(); };
    const onPageHide = () => flushAppData();
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onPageHide);
      flushAppData();
    };
  }, [flushAppData]);

  // iframe 消息桥：包内链接跳转（目录页点卡片 → 切到那一页继续预览）
  useEffect(() => {
    // 真 URL 下点 <a href> 是浏览器自己导航的，不需要再拦一遍（拦了反而会重复加载）
    if (assetMode) return;
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data.__yiyanNav !== 'string') return;
      const baseDir = currentPath.includes('/') ? currentPath.slice(0, currentPath.lastIndexOf('/')) : '';
      const target = parseNavTarget(baseDir, data.__yiyanNav);
      if (!target) return;
      if (!files.some(item => item.path === target.path)) {
        flash(`包里没有「${target.path}」`);
        return;
      }
      if (target.path !== entry) rememberPage(work, target.path);
      setEditing(false);
      // v4.2.2：链接带 #锚点（目录页 → 章节）时，切完页再让新页面自己滚过去
      pendingScrollRef.current = target.hash || '';
      setCurrentPath(target.path);
      void loadFile(target.path);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [assetMode, currentPath, files, loadFile, flash, entry, work]);

  // ===== 作品内 AI：请求 → 宿主调用 → 原路回传 =====
  const executeAi = useCallback(async (id: string, req: PendingAiAsk['req']) => {
    const reply = (payload: Record<string, unknown>) => {
      iframeRef.current?.contentWindow?.postMessage({ __yiyanAIResult: { id, ...payload } }, '*');
    };
    setAiBusy(true);
    try {
      const result = await runWorkAi({
        work,
        prompt: req.prompt,
        system: req.system,
        thinking: req.thinking,
        search: req.search,
        json: req.kind === 'json',
      });
      // 成功或失败都刷新一下额度显示
      setAiGrant(readWorkAiGrant(work));
      reply({
        ok: result.ok,
        text: result.text,
        data: result.data,
        error: result.error,
        code: result.code,
        remaining: result.remaining,
      });
    } catch (err) {
      reply({ ok: false, code: 'failed', error: err instanceof Error ? err.message : String(err), remaining: 0 });
    } finally {
      setAiBusy(false);
    }
  }, [work]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;

      // v6.4.0：作品里的 `yiyanNotify(...)` —— 走 iframe 内部通道，不开任何网络端口。
      // 只认当前这个 iframe 的消息源（上面已校验 ev.source），别的页面发不进来。
      const notifyReq = (ev.data as { __yiyanNotify?: { id?: string; title?: string; body?: string } } | null)?.__yiyanNotify;
      if (notifyReq && typeof notifyReq.id === 'string') {
        const id = notifyReq.id;
        void (async () => {
          // 简单节流：同一作品 1.5 秒内只放一条，防止循环里刷屏把通知栏糊死
          const now = Date.now();
          if (now - lastNotifyAtRef.current < 1500) {
            win.postMessage({ __yiyanNotifyResult: { id, ok: false, code: 'throttled', error: '发得太快了，歇一下喵' } }, '*');
            return;
          }
          lastNotifyAtRef.current = now;
          const result = await postNotification(notifyReq.title ?? '', notifyReq.body ?? '');
          win.postMessage({
            __yiyanNotifyResult: { id, ok: result.ok, error: result.ok ? '' : result.message },
          }, '*');
        })();
        return;
      }

      const data = ev.data as { __yiyanAI?: PendingAiAsk['req'] & { id: string } } | null;
      const req = data?.__yiyanAI;
      if (!req || typeof req.id !== 'string') return;
      // 没授权就先弹确认卡，用户点了允许才真正调用
      if (!readWorkAiGrant(work).enabled) {
        setAiPendingAsk({ id: req.id, req });
        return;
      }
      void executeAi(req.id, req);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [work, executeAi]);

  const handleAllowAi = async () => {
    const pending = aiPendingAsk;
    setAiPendingAsk(null);
    setAiGrant(updateWorkAiGrant(work, { enabled: true }));
    if (pending) await executeAi(pending.id, pending.req);
  };

  const handleDenyAi = () => {
    const pending = aiPendingAsk;
    setAiPendingAsk(null);
    if (!pending) return;
    iframeRef.current?.contentWindow?.postMessage({
      __yiyanAIResult: {
        id: pending.id,
        ok: false,
        code: 'unauthorized',
        error: '用户没有授权这个作品使用 AI',
        remaining: 0,
      },
    }, '*');
  };

  const save = async () => {
    try {
      await writeWorkText(work, currentPath, draft, { reason: 'save' });
      setText(draft);
      setEditing(false);
      // 预览文档不依赖 text，保存后必须显式重建，否则看到的还是旧内容
      setPreviewToken(token => token + 1);
      flash('已保存（旧版本已存快照）');
    } catch {
      window.alert('保存失败，请重试');
    }
  };

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };

  /** 复制某条资源路径（资源自检面板用，v4.2.5） */
  const handleCopyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      flash(`已复制路径：${path}`);
    } catch {
      flash(path);
    }
  };

  const handleRenameWork = async () => {
    const next = renameValue.trim();
    if (!next || next === work) { setRenaming(false); return; }
    try {
      const saved = await renameWork(work, next);
      setRenaming(false);
      navigate(`/files/${encodeURIComponent(saved)}`, { replace: true, state: backTo ? { yiyanBackTo: backTo } : undefined });
    } catch {
      window.alert('改名失败，请重试');
    }
  };

  const handleDuplicate = async () => {
    try {
      const copy = await duplicateWork(work);
      // v4.2.2：replace 掉自己 —— 否则「复制一份 → 退出」要连退两次（作品→作品→列表）
      navigate(`/files/${encodeURIComponent(copy)}`, {
        replace: true,
        state: backTo ? { yiyanBackTo: backTo } : undefined,
      });
    } catch {
      window.alert('复制失败，请重试');
    }
  };

  /** 导出成 .mod.zip（v4.2.5）：和「导入作品包」对称，作品终于有出口了 */
  const handleExportBundle = async () => {
    try {
      const result = await exportWorkToDevice(work);
      if (!result.ok) {
        window.alert(result.error || '导出失败');
        return;
      }
      flash(`已导出 ${result.files ?? 0} 个文件 → ${result.where ?? ''}`);
    } catch {
      window.alert('导出失败，请重试');
    }
  };

  const handleDeleteWork = async () => {
    if (!window.confirm(`确定删除作品「${work}」吗？全部文件、快照与应用数据都会没。`)) return;
    try {
      await deleteWork(work);
      // v4.2.2：删完直接按「退出」的语义走（回列表 / 回 chat），不再额外 push 一条列表
      handleBack();
    } catch {
      window.alert('删除失败，请重试');
    }
  };

  const handleNewFile = async () => {
    const path = newFileName.trim();
    if (!path) return;
    try {
      const saved = await writeWorkText(work, path, '', { reason: 'system' });
      setPanel(null);
      setNewFileName('');
      await load();
      setCurrentPath(saved.split('/').slice(1).join('/') || path);
      flash(`已创建 ${path}`);
    } catch {
      window.alert('创建失败，请重试');
    }
  };

  const handleImportFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    let ok = 0;
    for (const file of Array.from(list)) {
      try {
        const path = file.name.replace(/[\\/]/g, '-').trim();
        // 只有认得出是文本的才按文本写；图片、音视频、PDF 一律按二进制存
        // （以前这里是"非图片就走文本"，导入 wav 会被读成一串替换字符）
        if (isTextPreviewPath(path)) {
          await writeWorkText(work, path, await file.text(), { reason: 'system' });
        } else {
          const buf = new Uint8Array(await file.arrayBuffer());
          await writeWorkBinary(work, path, bytesToBase64(buf));
        }
        ok += 1;
      } catch {
        /* skip */
      }
    }
    await load();
    flash(ok > 0 ? `已导入 ${ok} 个文件` : '没有导入任何文件');
  };

  /* === v4.2.0: 设为封面（写 mod.json，html 一个字节都不动） === */
  const handleSetCover = async (path: string | null) => {
    try {
      await setWorkCover(work, path);
      setManifest(await readWorkManifest(work));
      flash(path ? `封面已设为「${path}」` : '封面已取消');
      setPanel(null);
    } catch {
      window.alert('设置封面失败，请重试');
    }
  };

  const handleDeleteFile = async () => {
    if (!window.confirm(`删除「${currentPath}」？`)) return;
    try {
      await deleteWorkFile(work, currentPath);
      await load();
      flash('已删除');
    } catch {
      window.alert('删除失败，请重试');
    }
  };

  const openVersions = async () => {
    setPanel('versions');
    setVersions(await listVersions(`${work}/${currentPath}`));
  };

  /** 扫描作品里所有 html，生成 / 更新目录页 + mod.json */
  const handleBuildCatalog = async () => {
    try {
      const result = await buildWorkCatalog(work);
      if (!result.ok) {
        window.alert(result.message);
        return;
      }
      await load();
      flash(result.message);
    } catch {
      window.alert('生成目录页失败，请重试');
    }
  };

  const handleToggleAi = (enabled: boolean) => {
    setAiGrant(updateWorkAiGrant(work, { enabled }));
  };

  const handleAiLimitChange = (value: string) => {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return;
    setAiGrant(updateWorkAiGrant(work, { dailyLimit: clampLimit(num) }));
  };

  const handleToggleAiSearch = (allowSearch: boolean) => {
    setAiGrant(updateWorkAiGrant(work, { allowSearch }));
  };

  const handleResetAiUsage = () => {
    setAiGrant(resetWorkAiUsage(work));
    flash('今日 AI 用量已清零');
  };

  const openAppData = async () => {
    setPanel('appdata');
    setAppStat(await appDataStats(work));
  };

  const handleRollback = async (v: FileVersion) => {
    if (!window.confirm(`回滚到 ${new Date(v.ts).toLocaleString()} 的版本？当前内容会先存为快照。`)) return;
    try {
      await writeWorkText(work, currentPath, v.text, { reason: 'save' });
      setPanel(null);
      await load();
      flash('已回滚');
    } catch {
      window.alert('回滚失败，请重试');
    }
  };

  const handleDeleteVersion = async (v: FileVersion) => {
    if (v.id == null) return;
    if (!window.confirm(`删除 ${new Date(v.ts).toLocaleString()} 这份快照？`)) return;
    await deleteVersion(v.id);
    setVersions(await listVersions(`${work}/${currentPath}`));
  };

  const handleClearAppData = async () => {
    if (!window.confirm(`清空「${work}」的全部应用数据？作品里记的内容会全没。`)) return;
    await clearAppData(work);
    appDataRef.current = {};
    if (assetMode) void writeWorkAppDataSnapshot(work, {});
    setPreviewData({});
    setPreviewToken(t => t + 1);
    setAppStat({ keys: 0, bytes: 0 });
    flash('应用数据已清空');
  };

  const handleExportAppData = async () => {
    const data = await getAppData(work);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${work.replace(/\.[^.]+$/, '')}-数据.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  /**
   * 切到作品内某一页。
   * @param fromBack true = 由「退出/返回」触发，不要再往栈里压（否则会 A↔B 死循环）
   */
  const switchFile = async (path: string, opts: { fromBack?: boolean } = {}) => {
    if (path === currentPath) return;
    if (!opts.fromBack) {
      const stack = navStackRef.current;
      if (stack[stack.length - 1] !== currentPath) stack.push(currentPath);
      if (stack.length > 20) stack.shift();
    }
    if (path !== entry) rememberPage(work, path);
    setEditing(false);

    if (assetMode) {
      // 真 URL：直接让 iframe 导航。不重建 iframe —— 重建会把作品自己的状态（搜索、滚动）清掉。
      const el = iframeRef.current;
      const target = workAssetPath(work, path);
      if (el && lastNavigatedRef.current !== target) {
        // 这次导航是宿主发起的：回来上报时不要再压栈
        pendingSelfNavRef.current = path;
        lastNavigatedRef.current = target;
        el.src = target;
      }
      setCurrentPath(path);
      await loadFile(path);
      return;
    }

    setCurrentPath(path);
    await loadFile(path);
  };

  /** 作品内所有 html 页面 —— 悬浮球的「选页」侧栏靠它，不用退回目录页重选 */
  const htmlPages = useMemo(() => {
    const list = files.filter(item => isHtmlPath(item.path));
    // 入口永远排第一，页码才有意义
    const index = list.findIndex(item => item.path === entry);
    if (index > 0) {
      const [head] = list.splice(index, 1);
      list.unshift(head);
    }
    return list;
  }, [files, entry]);
  const pageIndex = useMemo(
    () => htmlPages.findIndex(item => item.path === currentPath),
    [htmlPages, currentPath],
  );

  /* v5.6.1：作品笔记单独成组（guide.md / README.md / memory.md）。
   * 它们是给 AI 和主人看的说明，既不是页面也不是资源，混在「全部文件」里只会碍眼。
   * 卡片上的文件数仍是真实值，这里只是展示分层。
   */
  const noteFiles = useMemo(
    () => files.filter(item => WORK_NOTE_FILES.some(name => name.toLowerCase() === item.path.toLowerCase())),
    [files],
  );
  const contentFiles = useMemo(
    () => files.filter(item => !noteFiles.some(note => note.path === item.path)),
    [files, noteFiles],
  );
  // 正在看的本来就是笔记时强制展开，免得「打开了却找不到那一行」
  const notesExpanded = notesOpen || noteFiles.some(item => item.path === currentPath);

  /* v4.2.2：每次渲染刷新「退出」的实现 —— 多页作品先回目录页，在目录页再退才离开作品 */
  /* v4.2.3：退出 = 作品内逐层后退（目录→一→二→三 退到二），栈空了才离开作品 */
  /* v6.0.1：真 URL 也走这条栈 —— 不再让 iframe 碰浏览器会话历史 */
  backImplRef.current = () => {
    setEditing(false);
    setPanel(null);

    const stack = navStackRef.current;
    const prev = stack.pop();
    if (prev && prev !== currentPath) {
      void switchFile(prev, { fromBack: true });
      return;
    }
    // 栈空但不在入口页（深链 ?page=xxx 直接进来的）→ 兜底回入口，再退一次才离开
    if (htmlPages.length > 1 && entry && currentPath !== entry && isHtmlPath(currentPath)) {
      void switchFile(entry, { fromBack: true });
      return;
    }
    // 退出作品：显式 replace 到来源页。
    // 不用 navigate(-1)：作品 iframe 的导航会和 App 的 SPA 历史共用同一条会话历史，
    // 退一页可能退在 iframe 的条目上（看起来没反应），残留条目还会继续吃掉
    // 文件库里的返回点击 —— 这就是「退 4 次才出去」的来源。
    navigate(backTo || '/files', { replace: true });
  };

  /**
   * iframe 首帧回调（v5.9.0）。
   * 真 URL 与 srcdoc 共用：淡入、补发 AI 额度、处理待滚动的锚点。
   */
  const handleFrameLoad = () => {
    // 等首帧真的画出来再淡入（直接 set 会在白底那一帧就显示）
    requestAnimationFrame(() => setFrameReady(true));
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    // 额度是运行时才知道的，iframe 加载完补一次（宿主脚本会缓存下来给 yiyanAI.quota 用）
    win.postMessage({ __yiyanAiCfg: aiCfgRef.current }, '*');
    const hash = pendingScrollRef.current;
    if (!hash) return;
    pendingScrollRef.current = '';
    win.postMessage({ __yiyanScrollTo: hash }, '*');
  };

  // ===== 悬浮球拖动（拖完记住位置，点按钮不误触） =====
  // 不能在 pointerdown 就 setPointerCapture：捕获后 click 会落到容器上，按钮永远点不动。
  // 也不用「增量累加」算位置：直接按「手指 - 抓取偏移」换算绝对坐标，
  // 只要 clientX 和容器矩形同坐标系，跟手就是 1:1，不会被缩放放大或缩小。
  const onIslandDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (expanded) return;
    const el = islandRef.current;
    const host = pageRef.current;
    if (!el || !host) return;
    const rect = el.getBoundingClientRect();
    const grabX = e.clientX - rect.left;
    const grabY = e.clientY - rect.top;
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    setIslandDim(false);

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 6) return;
      moved = true;
      const box = host.getBoundingClientRect();
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const left = Math.min(
        Math.max(ev.clientX - box.left - grabX, 8),
        Math.max(8, box.width - width - 8),
      );
      const top = Math.min(
        Math.max(ev.clientY - box.top - grabY, 8),
        Math.max(8, box.height - height - 8),
      );
      setIslandPos({ left, top });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (!moved) return;
      // 拖动结束浏览器还会补一个 click，先吞掉，免得一拖就跳页
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 120);
      saveIslandPos({ left: el.offsetLeft, top: el.offsetTop });
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return (
    <div className="file-view-page" ref={pageRef}>
      {/* 悬浮球：收起是一颗球，点开向左长成 退出 / 操作 / 选页 三个圆钮。
          ⚠️ 不受 chromeHidden 影响：藏了它就没有回去的路了 */}
      {!editing && (
        <>
          {expanded && <div className="island-scrim" onClick={() => setExpanded(false)} />}
          <div
            ref={islandRef}
            className={`file-island ${expanded ? `expanded ${islandPos && islandPos.left > hostWidth / 2 ? 'expand-left' : 'expand-right'}` : ''} ${(islandDim || chromeHidden) && !expanded ? 'dim' : ''}`}
            style={islandPos
              ? { left: islandPos.left, top: islandPos.top, right: 'auto', bottom: 'auto' }
              : undefined}
            onPointerDown={onIslandDown}
            onClickCapture={e => {
              if (suppressClickRef.current) {
                e.stopPropagation();
                e.preventDefault();
              }
            }}
          >
            {expanded ? (
              <>
                <button
                  type="button"
                  className="island-orb"
                  onClick={() => { setExpanded(false); handleBack(); }}
                  title="退出作品"
                >
                  <IconBack size={17} />
                </button>
                <button
                  type="button"
                  className="island-orb"
                  onClick={() => { setExpanded(false); setPanel('actions'); }}
                  title="作品操作"
                >
                  <span className="orb-glyph">···</span>
                </button>
                {htmlPages.length > 1 && (
                  <button
                    type="button"
                    className="island-orb"
                    onClick={() => { setExpanded(false); setPanel('pages'); }}
                    title={`选择页面（${pageIndex >= 0 ? pageIndex + 1 : 1}/${htmlPages.length}）`}
                  >
                    <span className="orb-glyph list">≡</span>
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                className="island-orb main"
                onClick={() => { setExpanded(true); setIslandDim(false); }}
                title={`${work || '作品'}${pageIndex >= 0 ? ` · 第 ${pageIndex + 1}/${htmlPages.length} 页` : ''}`}
              >
                <span className="orb-glyph">···</span>
              </button>
            )}
          </div>
        </>
      )}

      {/* 顶部悬浮返回：一颗胶囊压在最上面，不铺整条黑带 */}
      {!editing && !chromeHidden && (
        <button type="button" className="fv-back" onClick={handleBack} title="返回">
          <IconBack size={17} />
          <span>返回</span>
        </button>
      )}

      {/* 资源自检角标（v4.2.5）：引用了但包里没有的文件，直接在页面上认账 */}
      {!editing && !chromeHidden && canPreview && assetReport && assetReport.missing.length > 0 && (
        <button
          type="button"
          className="asset-badge"
          onClick={() => setPanel('assets')}
          title="html 里引用了、但作品文件夹里找不到的文件"
        >
          {assetReport.missing.length} 个资源缺失
        </button>
      )}

      {/* 编辑态：底部一条保存栏，不跟悬浮球抢位置 */}
      {editing && (
        <div className="file-edit-bar">
          <button type="button" className="edit-bar-btn" onClick={() => { setDraft(text); setEditing(false); }}>取消</button>
          <span className="edit-bar-path">{currentPath}</span>
          <button type="button" className="edit-bar-btn primary" onClick={save}>保存</button>
        </div>
      )}

      {aiBusy && (
        <div className="work-ai-busy">
          <span className="work-ai-spinner" />
          <span>AI 正在思考…</span>
        </div>
      )}

      {dirtyHint && <div className="files-toast">{dirtyHint}</div>}

      {/* 底部极简信息条：文件是谁、多大，以及唯一的动作入口 */}
      {!editing && !chromeHidden && loaded && !missing && (
        <div className="fv-info">
          <div className="fv-info-text">
            <span className="fv-info-name">{currentPath}</span>
            <span className="fv-info-meta">
              {htmlPages.length > 1 && pageIndex >= 0 ? `第 ${pageIndex + 1}/${htmlPages.length} 页 · ` : ''}
              {formatFileSize(files.find(item => item.path === currentPath)?.size ?? 0)}
            </span>
          </div>
          <button type="button" className="fv-info-act" onClick={() => setPanel('actions')}>
            操作
          </button>
        </div>
      )}

      {/* ⚠️ v6.5.0：原来这里有一颗「隐藏控件 / 显示控件」小按钮。
          它和悬浮球的「操作」入口重复，还压在作品内容上 —— 已挪进操作面板。 */}

      <input
        ref={importInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={e => { void handleImportFiles(e.target.files); e.target.value = ''; }}
      />

      {/* 页面侧栏：从右边浮出来，盖在 html 上，不挤压内容 */}
      {panel === 'pages' && (
        <div className="files-side-mask" onClick={() => setPanel(null)}>
          <aside className="files-side" onClick={e => e.stopPropagation()}>
            <header className="side-head">
              <h3>页面</h3>
              <span className="side-count">{pageIndex >= 0 ? `${pageIndex + 1} / ${htmlPages.length}` : ''}</span>
              <button type="button" className="side-close" onClick={() => setPanel(null)} title="关闭">×</button>
            </header>
            <div className="side-tools">
              <button
                type="button"
                className="sheet-toggle"
                onClick={() => setShowAllFiles(value => !value)}
              >
                {showAllFiles ? `只看页面 ${htmlPages.length}` : `全部文件 ${files.length}`}
              </button>
            </div>
            <div className="side-list">
              {(showAllFiles ? contentFiles : htmlPages).map(item => (
                <button
                  key={item.path}
                  type="button"
                  className={`sheet-row ${item.path === currentPath ? 'active' : ''}`}
                  onClick={() => { void switchFile(item.path); setPanel(null); }}
                >
                  <span className="sheet-row-name">{item.path}</span>
                  {item.path === entry && <span className="sheet-row-tag">入口</span>}
                  <span className="sheet-row-meta">{formatFileSize(item.size)}</span>
                </button>
              ))}
              {!showAllFiles && htmlPages.length === 0 && (
                <p className="files-empty-hint">这个作品里没有 html 页面。</p>
              )}

              {/* v5.6.1：作品笔记（guide / README / memory）折叠成一组，默认收起 */}
              {showAllFiles && noteFiles.length > 0 && (
                <>
                  <button
                    type="button"
                    className="side-group"
                    onClick={() => setNotesOpen(value => !value)}
                  >
                    <span className="side-group-name">作品笔记 {noteFiles.length}</span>
                    <span className={`side-group-arrow ${notesExpanded ? 'open' : ''}`}>▾</span>
                  </button>
                  {notesExpanded && noteFiles.map(item => (
                    <button
                      key={item.path}
                      type="button"
                      className={`sheet-row sheet-row-note ${item.path === currentPath ? 'active' : ''}`}
                      onClick={() => { void switchFile(item.path); setPanel(null); }}
                    >
                      <span className="sheet-row-name">{item.path}</span>
                      <span className="sheet-row-meta">{formatFileSize(item.size)}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* 操作抽屉：原本摊成两行的工具全收在这里 */}
      {panel === 'actions' && (
        <div className="files-sheet-mask" onClick={() => setPanel(null)}>
          <div className="files-sheet" onClick={e => e.stopPropagation()}>
            <div className="sheet-grabber" />
            <div className="sheet-head">
              <h3>{work}</h3>
              <span className="sheet-sub">
                {files.length} 个文件 · {formatFileSize(files.reduce((sum, item) => sum + item.size, 0))}
              </span>
            </div>
            <div className="sheet-grid">
              {(canPreview || canDocPreview) && (
                <button
                  type="button"
                  className="sheet-action"
                  onClick={() => { setMode(mode === 'preview' ? 'source' : 'preview'); setPanel(null); }}
                >
                  <span className="sheet-action-icon">{mode === 'preview' ? '</>' : '◉'}</span>
                  <span>{mode === 'preview' ? '源码' : '预览'}</span>
                </button>
              )}
              {!imageData && !mediaKind && (
                <button
                  type="button"
                  className="sheet-action"
                  onClick={() => { setEditing(true); setPanel(null); }}
                >
                  <IconEdit size={17} />
                  <span>编辑</span>
                </button>
              )}
              {!imageData && !mediaKind && (
                <button
                  type="button"
                  className="sheet-action"
                  onClick={() => { void copyAll(); setPanel(null); }}
                >
                  {copied ? <IconCheck size={17} /> : <IconCopy size={17} />}
                  <span>{copied ? '已复制' : '复制全文'}</span>
                </button>
              )}
              <button type="button" className="sheet-action" onClick={() => void openVersions()}>
                <span className="sheet-action-icon">⟲</span>
                <span>历史版本</span>
              </button>
              {canPreview && (
                <button type="button" className="sheet-action" onClick={() => void openAppData()}>
                  <span className="sheet-action-icon">{'{}'}</span>
                  <span>应用数据</span>
                </button>
              )}
              <button
                type="button"
                className="sheet-action"
                onClick={() => { setNewFileName('app.js'); setPanel('newfile'); }}
              >
                <IconPlus size={17} />
                <span>新建文件</span>
              </button>
              <button
                type="button"
                className="sheet-action"
                onClick={() => { setPanel(null); void handleBuildCatalog(); }}
              >
                <span className="sheet-action-icon">☰</span>
                <span>生成目录页</span>
              </button>
              <button
                type="button"
                className={`sheet-action ${manifest?.cover ? 'ai-on' : ''}`}
                onClick={() => setPanel('cover')}
              >
                <span className="sheet-action-icon">▣</span>
                <span>设为封面</span>
              </button>
              <button
                type="button"
                className={`sheet-action ${aiGrant.enabled ? 'ai-on' : ''}`}
                onClick={() => setPanel('ai')}
              >
                <span className="sheet-action-icon">✦</span>
                <span>AI 权限</span>
              </button>
              <button type="button" className="sheet-action" onClick={() => importInputRef.current?.click()}>
                <span className="sheet-action-icon">↧</span>
                <span>导入文件</span>
              </button>
              <button
                type="button"
                className="sheet-action"
                onClick={() => { setPanel(null); void handleExportBundle(); }}
              >
                <span className="sheet-action-icon">↥</span>
                <span>导出作品包</span>
              </button>
              <button
                type="button"
                className="sheet-action"
                onClick={() => { setRenameValue(work); setRenaming(true); setPanel(null); }}
              >
                <IconRename size={17} />
                <span>重命名</span>
              </button>
              <button
                type="button"
                className="sheet-action"
                onClick={() => { void handleDuplicate(); setPanel(null); }}
              >
                <span className="sheet-action-icon">⧉</span>
                <span>复制一份</span>
              </button>
              <button
                type="button"
                className="sheet-action"
                onClick={() => { setPanel(null); void handleDeleteFile(); }}
              >
                <span className="sheet-action-icon">−</span>
                <span>删除此文件</span>
              </button>
              <button
                type="button"
                className="sheet-action danger"
                onClick={() => { void handleDeleteWork(); setPanel(null); }}
              >
                <IconTrash size={17} />
                <span>删除作品</span>
              </button>
              {/* v6.5.0：控件开关挪到这里（原来右下角那颗独立小按钮）。
                  隐藏后只留悬浮球，回来点球 → ··· 就能再打开。 */}
              <button
                type="button"
                className="sheet-action"
                onClick={() => { toggleChrome(); setPanel(null); }}
              >
                <span className="sheet-action-icon">{chromeHidden ? '●' : '◌'}</span>
                <span>{chromeHidden ? '显示控件' : '隐藏控件'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 设为封面面板：只写 mod.json，不动 html（v4.2.0） */}
      {panel === 'cover' && (
        <div className="files-sheet-mask" onClick={() => setPanel(null)}>
          <div className="files-sheet" onClick={e => e.stopPropagation()}>
            <div className="sheet-grabber" />
            <div className="sheet-head">
              <h3>设为封面</h3>
              <span className="sheet-sub">
                {manifest?.cover ? `当前：${manifest.cover}` : '当前没有封面'}
              </span>
            </div>
            <div className="cover-grid">
              {files.filter(file => isImagePath(file.path)).map(image => (
                <button
                  key={image.path}
                  type="button"
                  className={`cover-cell ${manifest?.cover === image.path ? 'active' : ''}`}
                  onClick={() => void handleSetCover(image.path)}
                  title={image.path}
                >
                  {coverThumbs[image.path]
                    ? <img src={coverThumbs[image.path]} alt="" />
                    : <span className="cover-cell-ph">{(image.path.split('.').pop() || '?').toUpperCase()}</span>}
                  <span className="cover-cell-name">{image.path}</span>
                </button>
              ))}
              {files.filter(file => isImagePath(file.path)).length === 0 && (
                <p className="files-empty-hint">
                  作品里还没有图片。用「画图」画一张，或在聊天里让 AI 把图片 copy 进来。
                </p>
              )}
            </div>
            {manifest?.cover && (
              <div className="sheet-grid" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
                <button type="button" className="sheet-action danger" onClick={() => void handleSetCover(null)}>
                  <span className="sheet-action-icon">×</span>
                  <span>取消封面</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* AI 权限面板：开关 / 每日次数 / 联网授权 / 今日用量 */}
      {panel === 'ai' && (
        <div className="files-sheet-mask" onClick={() => setPanel(null)}>
          <div className="files-sheet" onClick={e => e.stopPropagation()}>
            <div className="sheet-grabber" />
            <div className="sheet-head">
              <h3>AI 权限</h3>
              <span className="sheet-sub">{work}</span>
            </div>
            <div className="ai-panel">
              <label className="ai-row">
                <span className="ai-row-label">允许这个作品使用 AI</span>
                <input
                  type="checkbox"
                  className="ai-switch"
                  checked={aiGrant.enabled}
                  onChange={e => handleToggleAi(e.target.checked)}
                />
              </label>
              <label className="ai-row">
                <span className="ai-row-label">
                  每天次数
                  <em className="ai-row-hint">默认 {DEFAULT_DAILY_LIMIT} 次，最多 {MAX_DAILY_LIMIT}</em>
                </span>
                <input
                  type="number"
                  className="ai-number"
                  min={1}
                  max={MAX_DAILY_LIMIT}
                  value={aiGrant.dailyLimit}
                  onChange={e => handleAiLimitChange(e.target.value)}
                />
              </label>
              <label className="ai-row">
                <span className="ai-row-label">
                  允许联网搜索
                  <em className="ai-row-hint">关着时作品就算请求 search 也会跳过</em>
                </span>
                <input
                  type="checkbox"
                  className="ai-switch"
                  checked={aiGrant.allowSearch}
                  onChange={e => handleToggleAiSearch(e.target.checked)}
                />
              </label>
              <p className="ai-usage">
                今日已用 {Math.min(aiGrant.used, aiGrant.dailyLimit)} / {aiGrant.dailyLimit} 次
                · 相同问题 5 分钟内复用结果
              </p>
              <div className="files-modal-actions">
                <button type="button" className="files-create-btn ghost" onClick={handleResetAiUsage}>清空今日用量</button>
                <button type="button" className="files-create-btn" onClick={() => setPanel(null)}>关闭</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {!loaded && <div className="files-empty">加载中…</div>}
      {loaded && missing && (
        <div className="files-empty">
          <p>
            {missingReason === 'gone'
              ? '这个作品不存在（可能已被删除）。'
              : '这个作品的文件读不出来（可能是旧版散落的单文件，或存储一时没响应）。'}
          </p>
          {missingReason === 'unreadable' && (
            <p className="files-empty-hint">回列表刷新一次再看；如果一直这样，作品可能需要在列表页重新导入。</p>
          )}
          <button type="button" className="files-create-btn" onClick={() => navigate(backTo || '/files', { replace: true })}>回作品列表</button>
        </div>
      )}

      {renaming && (
        <div className="files-modal-mask" onClick={() => setRenaming(false)}>
          <div className="files-modal" onClick={e => e.stopPropagation()}>
            <h3>重命名作品</h3>
            <input
              className="files-create-input"
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void handleRenameWork(); }}
              autoFocus
            />
            <div className="files-modal-actions">
              <button type="button" className="files-create-btn ghost" onClick={() => setRenaming(false)}>取消</button>
              <button type="button" className="files-create-btn" onClick={handleRenameWork}>保存</button>
            </div>
          </div>
        </div>
      )}

      {/* AI 授权确认：作品第一次请求时弹一次 */}
      {aiPendingAsk && (
        <div className="files-modal-mask" onClick={handleDenyAi}>
          <div className="files-modal" onClick={e => e.stopPropagation()}>
            <h3>「{work}」想使用 AI</h3>
            <p className="files-empty-hint">
              每天最多 {aiGrant.dailyLimit} 次，相同问题 5 分钟内复用结果。
              请求内容会发送给你在设置里配置的模型服务商。
            </p>
            <div className="files-modal-actions">
              <button type="button" className="files-create-btn ghost" onClick={handleDenyAi}>先不用</button>
              <button type="button" className="files-create-btn" onClick={() => void handleAllowAi()}>允许</button>
            </div>
          </div>
        </div>
      )}

      {/* 资源自检面板 */}
      {panel === 'assets' && (
        <div className="files-modal-mask" onClick={() => setPanel(null)}>
          <div className="files-modal wide" onClick={e => e.stopPropagation()}>
            <h3>资源自检 · {currentPath}</h3>
            {(!assetReport || (assetReport.missing.length === 0 && assetReport.skipped.length === 0)) && (
              <p className="files-empty-hint">这一页没有发现缺失的引用喵。</p>
            )}
            {assetReport && assetReport.missing.length > 0 && (
              <>
                <p className="files-empty-hint">
                  下面这些路径是「html 里写了、但作品文件夹里没有」，会显示成裂图。
                  把文件放进去，或者让 AI 用 check_work_assets 查同一份清单再改引用。
                </p>
                <div className="version-list">
                  {assetReport.missing.map(path => (
                    <div key={path} className="version-row">
                      <div className="version-info">
                        <span className="version-time">{path}</span>
                      </div>
                      <div className="version-acts">
                        <button
                          type="button"
                          className="files-chip"
                          onClick={() => { setPanel(null); void handleCopyPath(path); }}
                        >
                          复制路径
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
            {assetReport && assetReport.skipped.length > 0 && (
              <>
                <p className="files-empty-hint">
                  这些文件太大，没在打开时预载（预览时会按需加载，速度慢一点，但不会裂）：
                </p>
                <div className="version-list">
                  {assetReport.skipped.slice(0, 40).map(path => (
                    <div key={path} className="version-row">
                      <div className="version-info"><span className="version-time">{path}</span></div>
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="files-modal-actions">
              <button type="button" className="files-create-btn" onClick={() => setPanel(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {/* 新建文件 */}
      {panel === 'newfile' && (
        <div className="files-modal-mask" onClick={() => setPanel(null)}>
          <div className="files-modal" onClick={e => e.stopPropagation()}>
            <h3>新建文件</h3>
            <input
              className="files-create-input"
              value={newFileName}
              onChange={e => setNewFileName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void handleNewFile(); }}
              placeholder="相对路径，如 app.css 或 assets/a.png"
              autoFocus
            />
            <div className="files-modal-actions">
              <button type="button" className="files-create-btn ghost" onClick={() => setPanel(null)}>取消</button>
              <button type="button" className="files-create-btn" onClick={handleNewFile}>创建</button>
            </div>
          </div>
        </div>
      )}

      {/* 历史版本面板 */}
      {panel === 'versions' && (
        <div className="files-modal-mask" onClick={() => setPanel(null)}>
          <div className="files-modal wide" onClick={e => e.stopPropagation()}>
            <h3>历史版本 · {currentPath}（滚动保留最近 {VERSION_KEEP} 份）</h3>
            {versions.length === 0 && (
              <p className="files-empty-hint">还没有快照喵。以后每次保存或 AI 覆盖写之前，旧内容会自动存一份。</p>
            )}
            <div className="version-list">
              {versions.map(v => (
                <div key={v.id} className="version-row">
                  <div className="version-info">
                    <span className="version-time">{new Date(v.ts).toLocaleString()}</span>
                    <span className="version-meta">{formatFileSize(new Blob([v.text]).size)} · {REASON_LABEL[v.reason]}</span>
                  </div>
                  <div className="version-acts">
                    <button type="button" className="files-chip" onClick={() => void handleRollback(v)}>回滚</button>
                    <button type="button" className="files-chip danger" onClick={() => void handleDeleteVersion(v)}>删除</button>
                  </div>
                </div>
              ))}
            </div>
            <div className="files-modal-actions">
              <button type="button" className="files-create-btn" onClick={() => setPanel(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {/* 应用数据面板 */}
      {panel === 'appdata' && (
        <div className="files-modal-mask" onClick={() => setPanel(null)}>
          <div className="files-modal" onClick={e => e.stopPropagation()}>
            <h3>应用数据</h3>
            <p className="files-empty-hint">
              作品里的 localStorage 由存储垫片托管，按作品名分库保存。
              当前：{appStat.keys} 个键 · 约 {formatFileSize(appStat.bytes)}。
            </p>
            <div className="files-modal-actions">
              <button type="button" className="files-create-btn ghost" onClick={() => void handleExportAppData()}>导出 JSON</button>
              <button type="button" className="files-create-btn danger" onClick={() => void handleClearAppData()}>清空数据</button>
              <button type="button" className="files-create-btn" onClick={() => setPanel(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {loaded && !missing && editing && (
        <textarea
          className="file-view-editor"
          value={draft}
          onChange={e => setDraft(e.target.value)}
          spellCheck={false}
        />
      )}

      {loaded && !missing && !editing && imageData && (
        <div className="file-view-body file-view-image-wrap">
          <img
            className="file-view-image"
            src={imageData}
            alt={currentPath}
            onError={() => setImageFailed(true)}
          />
          {imageFailed && (
            <p className="file-view-image-hint">
              这个图片内核解不开（AVIF / ICO 这类格式要看系统 WebView 的版本）。
              文件本身没坏，可以「操作 → 导出作品包」在电脑上看。
            </p>
          )}
        </div>
      )}

      {loaded && !missing && !editing && mediaKind === 'audio' && (
        <AudioPreview
          work={work}
          path={currentPath}
          size={files.find(item => item.path === currentPath)?.size ?? 0}
          tracks={audioTracks}
          onSwitch={next => { void switchFile(next); }}
        />
      )}

      {loaded && !missing && !editing && mediaKind === 'video' && (
        <VideoPreview
          work={work}
          path={currentPath}
          size={files.find(item => item.path === currentPath)?.size ?? 0}
        />
      )}

      {loaded && !missing && !editing && !imageData && !mediaKind && binaryNotice && (
        <div className="file-view-body">
          <div className="files-empty">
            <b>这个文件不能直接打开</b>
            <span>{binaryNotice}</span>
            <span className="files-empty-note">PDF / 压缩包这类文件暂不按源码打开；可以先用「操作 → 导出作品包」在电脑上查看。</span>
          </div>
        </div>
      )}

      {loaded && !missing && !editing && !imageData && !mediaKind && !binaryNotice && canDocPreview && mode === 'preview' && (
        <div className="file-view-body file-view-doc">
          {isMarkdownDoc ? (
            <div className="file-view-md" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
          ) : (
            <div className="file-view-plain">{text}</div>
          )}
        </div>
      )}

      {loaded && !missing && !editing && !imageData && !mediaKind && !binaryNotice && ((!canPreview && !canDocPreview) || mode === 'source') && (
        <div className="file-view-body"><pre>{text}</pre></div>
      )}

      {loaded && !missing && !editing && canPreview && mode === 'preview' && (assetMode || previewReady) && (
        <iframe
          // 真 URL 下只在换作品时重建：站内跳转靠 iframe 自己导航，
          // 用 currentPath 当 key 会把用户刚点开的那一页又重建一次（搜索和滚动全丢）
          key={assetMode ? `asset-${work}` : `${currentPath}-${previewToken}`}
          ref={el => {
            iframeRef.current = el;
            if (!el || !assetMode) return;
            // src 不交给 React 管：站内导航后 React 里记的还是旧地址，
            // 让它 diff 会把页面「纠正」回去再加载一遍。
            // 判据用元素自己的 src 属性而不是 lastNavigatedRef：切到源码 / 编辑态时
            // iframe 会被卸载，回来时是新元素——此时必须重新给地址，否则一片空白。
            const target = workAssetPath(work, currentPath);
            if (!el.hasAttribute('src')) {
              lastNavigatedRef.current = target;
              el.src = target;
            }
          }}
          className={`file-view-frame ${frameReady ? 'ready' : ''}`}
          title={work}
          sandbox="allow-scripts allow-forms allow-popups allow-modals"
          srcDoc={assetMode ? undefined : previewDoc?.html ?? ''}
          onLoad={handleFrameLoad}
        />
      )}
    </div>
  );
}
