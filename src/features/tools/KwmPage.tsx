/**
 * KWM 转换器（v7.2.0）
 *
 * 波点音乐下载的 `.kwm` 是 0x400 字节头 + 32 字节循环异或的加密音频。
 * 本页做完整闭环：多选 / 拖入 → 解密 → 输出 FLAC（原样无损）或 MP3（128/192/320）
 * → 自动保存 / 完成后唤起分享 → 历史记录可再次保存、分享、删除。
 *
 * 全程本地：不联网、不上传。算法与容器细节见 services/kwmDecrypt.ts。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PageHeader } from '@/components/ui/PageHeader';
import { IconClose, IconDownload, IconShare, IconTrash } from '@/components/icons';
import { pickFilesFromDevice } from '@/services/attachmentService';
import {
  KwmError,
  decryptKwmBlob,
  parseKwmHeader,
  sniffAudioFormat,
} from '@/services/kwmDecrypt';
import {
  buildOutputName,
  formatBytes,
  mimeOfFormat,
  parseTrackName,
  readFlacTags,
  transcodeToMp3,
  tagMp3,
  type KwmMp3Bitrate,
  type KwmOutputFormat,
} from '@/services/kwmConvert';
import {
  addKwmHistory,
  clearKwmHistory,
  deleteKwmHistory,
  getKwmHistoryBlob,
  listKwmHistory,
  type KwmHistoryItem,
} from '@/services/kwmHistory';
import {
  canShareFile,
  downloadBlobInBrowser,
  isAndroidNative,
  saveConvertedAudio,
  shareConvertedAudio,
} from '@/services/kwmFile';
import {
  BODIAN_MUSIC_DIR,
  deleteBodianSourceFile,
  getShizukuStatus,
  importBodianKwmFile,
  isShizukuPlatform,
  listBodianKwmFiles,
  requestShizukuPermission,
  shizukuErrorMessage,
  type BodianKwmFile,
  type ShizukuStatus,
} from '@/services/shizukuKwm';
import './KwmPage.css';

// ==================== 偏好 ====================

interface KwmPrefs {
  format: KwmOutputFormat;
  bitrate: KwmMp3Bitrate;
  autoSave: boolean;
  autoShare: boolean;
  /** 保存成功后删除波点目录里的源 .kwm（仅 Shizuku 导入的文件） */
  deleteSource: boolean;
}

const PREFS_KEY = 'yiyan_kwm_prefs_v1';
const DEFAULT_PREFS: KwmPrefs = {
  format: 'flac',
  bitrate: 192,
  autoSave: true,
  autoShare: true,
  deleteSource: true,
};

function loadPrefs(): KwmPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<KwmPrefs>;
    return {
      format: parsed.format === 'mp3' ? 'mp3' : 'flac',
      bitrate: parsed.bitrate === 128 || parsed.bitrate === 192 || parsed.bitrate === 320 ? parsed.bitrate : 192,
      autoSave: parsed.autoSave !== false,
      autoShare: parsed.autoShare !== false,
      deleteSource: parsed.deleteSource !== false,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

// ==================== 队列模型 ====================

type JobStatus = 'pending' | 'decrypting' | 'encoding' | 'saving' | 'done' | 'error';

interface Job {
  id: string;
  file: File;
  name: string;
  size: number;
  status: JobStatus;
  /** 0..100 */
  progress: number;
  /** 附加状态文案（进度阶段 / 保存落点） */
  detail?: string;
  /** 失败原因（已翻译成人话） */
  error?: string;
  outName?: string;
  outSize?: number;
  outFormat?: KwmOutputFormat;
  bitrate?: KwmMp3Bitrate;
  /** 完成后对应历史记录 id；手动再次保存/分享都从历史取 Blob，队列里不压大块内存 */
  historyId?: string;
  /** 历史写入失败时的内存兜底（正常情况下不用，只保手动保存/分享仍可用） */
  fallbackBlob?: Blob;
  saved?: boolean;
  /** 来源：bodian = 经 Shizuku 从波点目录导入（保存成功后可删源 .kwm） */
  source?: 'bodian';
  /** 源 .kwm 是否已删除 */
  sourceDeleted?: boolean;
}

/** 把异常翻译成用户能看懂的一句话 */
function humanizeError(err: unknown): string {
  if (err instanceof KwmError) {
    switch (err.code) {
      case 'TOO_SMALL':
      case 'BAD_MAGIC':
        return '不是 KWM 文件（波点/酷我加密格式）';
      case 'BAD_HEADER':
      case 'NO_AUDIO':
      case 'BAD_OUTPUT':
        return '文件可能损坏或密钥对不上，换一个再试';
      case 'ABORTED':
        return '已取消';
      default:
        return err.message;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/decode|Unable to decode|EncodingError/i.test(msg)) return '音频解码失败（浏览器不支持这种编码）';
  return msg || '转换失败';
}

function timeText(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

let jobSeq = 0;
function nextJobId(): string {
  jobSeq += 1;
  return `kwm_${Date.now().toString(36)}_${jobSeq}_${Math.random().toString(36).slice(2, 6)}`;
}

// ==================== 页面 ====================

export function KwmPage() {
  const navigate = useNavigate();
  const [prefs, setPrefs] = useState<KwmPrefs>(loadPrefs);
  const [jobs, setJobs] = useState<Job[]>([]);
  const jobsRef = useRef<Job[]>([]);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [history, setHistory] = useState<KwmHistoryItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [toast, setToast] = useState('');
  const toastTimer = useRef<number | null>(null);
  const mountedRef = useRef(true);

  // ===== Shizuku（v7.6.0）：从波点目录导入 =====
  const [shStatus, setShStatus] = useState<ShizukuStatus>({
    supported: false,
    installed: false,
    running: false,
    authorized: false,
  });
  const [shChecking, setShChecking] = useState(true);
  const [shRequesting, setShRequesting] = useState(false);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerFiles, setPickerFiles] = useState<BodianKwmFile[]>([]);
  const [pickerError, setPickerError] = useState('');
  const [selectedNames, setSelectedNames] = useState<Set<string>>(() => new Set());
  const [importing, setImporting] = useState(false);
  const [importDone, setImportDone] = useState(0);
  const [importTotal, setImportTotal] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  /** 提交队列改动（state 与 ref 同步，队列处理逻辑读 ref 拿最新值） */
  const commitJobs = useCallback((updater: (prev: Job[]) => Job[]) => {
    const next = updater(jobsRef.current);
    jobsRef.current = next;
    if (mountedRef.current) setJobs(next);
  }, []);

  const patchJob = useCallback((id: string, patch: Partial<Job>) => {
    commitJobs(prev => prev.map(j => (j.id === id ? { ...j, ...patch } : j)));
  }, [commitJobs]);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2600);
  }, []);

  // 持久化偏好
  useEffect(() => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch { /* 忽略 */ }
  }, [prefs]);

  // 历史
  const refreshHistory = useCallback(async () => {
    const list = await listKwmHistory();
    if (mountedRef.current) setHistory(list);
  }, []);

  useEffect(() => {
    void refreshHistory();
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, [refreshHistory]);

  // Shizuku 状态：进页查一次，从 Shizuku / 设置返回本页时再查一次
  const refreshShizukuStatus = useCallback(async () => {
    if (!isShizukuPlatform()) {
      if (mountedRef.current) setShChecking(false);
      return;
    }
    try {
      const st = await getShizukuStatus();
      if (mountedRef.current) setShStatus(st);
    } finally {
      if (mountedRef.current) setShChecking(false);
    }
  }, []);

  useEffect(() => {
    if (!isShizukuPlatform()) {
      setShChecking(false);
      return;
    }
    void refreshShizukuStatus();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshShizukuStatus();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshShizukuStatus]);

  // ==================== 选择文件 ====================

  /** 把一批 File 加进队列；source='bodian' 表示来自 Shizuku 波点目录 */
  const addFiles = useCallback(async (files: File[], source?: Job['source']) => {
    if (files.length === 0) return;
    const fresh: Job[] = [];
    const known = new Set(jobsRef.current.map(j => `${j.name}|${j.size}|${j.file.lastModified}`));

    for (const file of files) {
      const key = `${file.name}|${file.size}|${file.lastModified}`;
      if (known.has(key)) continue;
      known.add(key);

      const base: Job = {
        id: nextJobId(),
        file,
        name: file.name,
        size: file.size,
        status: 'pending',
        progress: 0,
        source,
      };

      // 入场先验头部：当场告诉用户「不是 KWM / 已经是普通音频 / 文件太小」，不等到点了转换才报错
      try {
        if (file.size < 0x404) throw new KwmError('TOO_SMALL', 'too small');
        const head = new Uint8Array(await file.slice(0, 0x400).arrayBuffer());
        parseKwmHeader(head);
        fresh.push(base);
      } catch (err) {
        // 是不是普通音频？（拖错了文件时给更准确的提示）
        let plain: string | null = null;
        try {
          const sniff = sniffAudioFormat(new Uint8Array(await file.slice(0, 4096).arrayBuffer()));
          if (sniff) plain = sniff.toUpperCase();
        } catch { /* 忽略 */ }
        fresh.push({
          ...base,
          status: 'error',
          error: plain
            ? `这已经是普通 ${plain} 音频，不需要转换`
            : humanizeError(err),
        });
      }
    }

    if (fresh.length === 0) {
      showToast('这些文件已经在列表里了');
      return;
    }
    commitJobs(prev => [...prev, ...fresh]);
  }, [commitJobs, showToast]);

  const pickFiles = useCallback(async () => {
    // 不传 accept：安卓文件选择器对未知扩展名的 MIME 过滤不可靠，靠魔数校验兜底
    const files = await pickFilesFromDevice({ multiple: true });
    await addFiles(files);
  }, [addFiles]);

  // ==================== 从波点目录导入（Shizuku） ====================

  const loadPickerFiles = useCallback(async () => {
    if (mountedRef.current) {
      setPickerLoading(true);
      setPickerError('');
    }
    try {
      const files = await listBodianKwmFiles();
      if (!mountedRef.current) return;
      setPickerFiles(files);
      // 列表刷新后只保留还存在的选中项
      setSelectedNames(prev => {
        const names = new Set(files.map(f => f.name));
        const next = new Set<string>();
        prev.forEach(n => { if (names.has(n)) next.add(n); });
        return next;
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setPickerFiles([]);
      setSelectedNames(new Set());
      setPickerError(shizukuErrorMessage(err));
    } finally {
      if (mountedRef.current) setPickerLoading(false);
    }
  }, []);

  const openPicker = useCallback(async () => {
    if (mountedRef.current) {
      setPickerOpen(true);
      setPickerFiles([]);
      setSelectedNames(new Set());
      setPickerError('');
    }
    await loadPickerFiles();
  }, [loadPickerFiles]);

  const handleShizukuClick = useCallback(async () => {
    if (shChecking || shRequesting) return;
    // 点之前先查一次：Shizuku 可能刚被启动 / 刚被授权
    const latest = await getShizukuStatus();
    if (!mountedRef.current) return;
    setShStatus(latest);
    if (!latest.supported || !latest.installed || !latest.running) {
      showToast(
        !latest.supported
          ? '当前系统不支持 Shizuku（需要 Android 7.0+）'
          : !latest.installed
            ? '未安装 Shizuku'
            : 'Shizuku 服务未运行，请先启动 Shizuku',
      );
      return;
    }
    if (!latest.authorized) {
      setShRequesting(true);
      try {
        const granted = await requestShizukuPermission();
        if (!mountedRef.current) return;
        if (!granted) {
          showToast('未获得 Shizuku 授权');
          void refreshShizukuStatus();
          return;
        }
        const after = await getShizukuStatus();
        if (!mountedRef.current) return;
        setShStatus(after);
        if (!after.authorized) {
          showToast('授权尚未生效，请再试一次');
          return;
        }
      } catch (err) {
        if (mountedRef.current) showToast(shizukuErrorMessage(err));
        void refreshShizukuStatus();
        return;
      } finally {
        if (mountedRef.current) setShRequesting(false);
      }
    }
    await openPicker();
  }, [openPicker, refreshShizukuStatus, shChecking, shRequesting, showToast]);

  const toggleSelected = useCallback((name: string, checked: boolean) => {
    setSelectedNames(prev => {
      const next = new Set(prev);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  }, []);

  const confirmImport = useCallback(async () => {
    if (importing) return;
    const picked = pickerFiles.filter(f => selectedNames.has(f.name));
    if (picked.length === 0) {
      showToast('先勾选要导入的 .kwm 文件');
      return;
    }
    setImporting(true);
    setImportTotal(picked.length);
    setImportDone(0);
    const files: File[] = [];
    let firstError = '';
    for (let i = 0; i < picked.length; i += 1) {
      try {
        const file = await importBodianKwmFile(picked[i]);
        files.push(file);
      } catch (err) {
        if (!firstError) firstError = shizukuErrorMessage(err);
      }
      if (mountedRef.current) setImportDone(i + 1);
    }
    if (files.length > 0) await addFiles(files, 'bodian');
    if (!mountedRef.current) return;
    setImporting(false);
    setImportDone(0);
    setImportTotal(0);
    if (files.length > 0) {
      setPickerOpen(false);
      const failed = picked.length - files.length;
      showToast(failed > 0 ? `已导入 ${files.length} 个，${failed} 个失败：${firstError}` : `已导入 ${files.length} 个，加入转换队列`);
    } else {
      showToast(`导入失败：${firstError || '未知错误'}`);
    }
  }, [addFiles, importing, pickerFiles, selectedNames, showToast]);

  // ==================== 单个任务处理 ====================

  /** 删除波点目录里的源 .kwm（只允许固定目录内的纯文件名，由原生校验） */
  const tryDeleteSource = useCallback(async (job: Job): Promise<{ deleted: boolean; error?: string }> => {
    if (job.source !== 'bodian' || job.sourceDeleted) return { deleted: false };
    try {
      await deleteBodianSourceFile(job.name);
      return { deleted: true };
    } catch (err) {
      return { deleted: false, error: shizukuErrorMessage(err) };
    }
  }, []);

  const processJob = useCallback(async (jobId: string, pref: KwmPrefs, singleFile: boolean) => {
    const job = jobsRef.current.find(j => j.id === jobId);
    if (!job || job.status !== 'pending') return;

    try {
      // ① 解密
      patchJob(jobId, { status: 'decrypting', progress: 0, error: undefined, detail: undefined });
      const decrypted = await decryptKwmBlob(job.file, {
        onProgress: ratio => patchJob(jobId, { progress: Math.round(ratio * 100) }),
      });

      const sniffed = decrypted.sniffedFormat;
      const track = parseTrackName(job.name);
      let title = track.title;
      let artist = track.artist;

      // ② 决定输出
      let outBlob: Blob;
      let outFormat: KwmOutputFormat;
      let outExt: string;
      let outBitrate: KwmMp3Bitrate | undefined;
      let note = '';

      if (sniffed === 'mp3') {
        // 源本身就是 MP3：直出，不重编码（重编码只会更糊）
        outBlob = decrypted.blob;
        outFormat = 'mp3';
        outExt = 'mp3';
        note = '源为 MP3，已原样直出';
      } else if (pref.format === 'mp3') {
        patchJob(jobId, { status: 'encoding', progress: 0, detail: '解码音频…' });
        const bytes = await transcodeToMp3(decrypted.blob, pref.bitrate, {
          onProgress: ratio => patchJob(jobId, { progress: Math.round(ratio * 100) }),
        });
        if (sniffed === 'flac') {
          const tags = await readFlacTags(decrypted.blob);
          if (tags?.title) title = tags.title;
          if (tags?.artist) artist = tags.artist;
        }
        outBlob = tagMp3(bytes, { title, artist });
        outFormat = 'mp3';
        outExt = 'mp3';
        outBitrate = pref.bitrate;
      } else if (sniffed === 'flac') {
        // 无损直出：解出来就是成品 FLAC，不动一个字节
        outBlob = decrypted.blob;
        outFormat = 'flac';
        outExt = 'flac';
        note = '无损原样直出';
      } else {
        // 其它容器（ogg/wav…）：偏好 FLAC 时无法无损变 FLAC，原样保留真实格式
        outExt = sniffed || decrypted.declaredFormat || 'bin';
        outBlob = new Blob([decrypted.blob], { type: mimeOfFormat(outExt) });
        outFormat = outExt === 'mp3' ? 'mp3' : 'flac';
        note = `源为 ${outExt.toUpperCase()}，已原样直出`;
      }

      if (!outExt) outExt = 'bin';
      const outName = buildOutputName(job.name, outExt);
      const historyId = nextJobId();

      // ③ 写历史（失败不影响主流程）
      const historyOk = await addKwmHistory({
        id: historyId,
        sourceName: job.name,
        outName,
        format: outFormat,
        bitrate: outBitrate,
        size: outBlob.size,
        createdAt: Date.now(),
        title,
        artist,
      }, outBlob);
      if (historyOk) void refreshHistory();

      // ④ 自动保存（保存成功后才删除波点目录的源 .kwm：结果没落盘前绝不动源文件）
      let savedOk = false;
      let detail = note;
      let sourceDeleted = job.sourceDeleted === true;
      if (pref.autoSave) {
        patchJob(jobId, { status: 'saving', progress: 100, detail: '正在保存…' });
        const saved = await saveConvertedAudio(outBlob, outName);
        savedOk = saved.ok;
        if (saved.ok) {
          detail = `已保存到 ${saved.where}`;
          if (job.source === 'bodian' && pref.deleteSource && !sourceDeleted) {
            const del = await tryDeleteSource(job);
            if (del.deleted) {
              sourceDeleted = true;
              detail = `${detail} · 已删除源 .kwm`;
            } else if (del.error) {
              detail = `${detail} · 源文件删除失败：${del.error}`;
            }
          }
        } else {
          detail = `已转换，但保存失败：${saved.where}`;
        }
      }

      // ⑤ 单个文件完成 → 自动唤起分享（安卓原生才有系统分享面板）
      if (singleFile && pref.autoShare && isAndroidNative()) {
        const share = await shareConvertedAudio(outBlob, outName);
        if (share.ok) {
          detail = `${detail ? `${detail} · ` : ''}已唤起分享`;
        }
      }

      patchJob(jobId, {
        status: 'done',
        progress: 100,
        outName,
        outSize: outBlob.size,
        outFormat,
        bitrate: outBitrate,
        historyId: historyOk ? historyId : undefined,
        fallbackBlob: historyOk ? undefined : outBlob,
        saved: savedOk,
        sourceDeleted,
        detail,
      });
    } catch (err) {
      patchJob(jobId, { status: 'error', error: humanizeError(err), detail: undefined });
    }
  }, [patchJob, refreshHistory, tryDeleteSource]);

  const runQueue = useCallback(async () => {
    if (runningRef.current) return;
    const pending = jobsRef.current.filter(j => j.status === 'pending');
    if (pending.length === 0) {
      showToast('没有待转换的文件，先添加几个吧');
      return;
    }
    runningRef.current = true;
    setRunning(true);
    const singleFile = pending.length === 1;
    try {
      for (const p of pending) {
        if (!mountedRef.current) break;
        await processJob(p.id, prefs, singleFile);
      }
    } finally {
      runningRef.current = false;
      if (mountedRef.current) setRunning(false);
    }
  }, [prefs, processJob, showToast]);

  const retryJob = useCallback((id: string) => {
    patchJob(id, { status: 'pending', progress: 0, error: undefined, detail: undefined });
  }, [patchJob]);

  const removeJob = useCallback((id: string) => {
    commitJobs(prev => prev.filter(j => j.id !== id));
  }, [commitJobs]);

  const clearFinished = useCallback(() => {
    commitJobs(prev => prev.filter(j => j.status === 'pending' || j.status === 'decrypting' || j.status === 'encoding' || j.status === 'saving'));
  }, [commitJobs]);

  // ==================== 任务 / 历史的保存与分享 ====================

  /** 取产物 Blob：优先用内存里的（刚转换完）；历史里的走 IndexedDB */
  const resolveBlob = useCallback(async (job: Job): Promise<Blob | null> => {
    if (job.historyId) {
      const b = await getKwmHistoryBlob(job.historyId);
      if (b) return b;
    }
    return job.fallbackBlob ?? null;
  }, []);

  const saveJob = useCallback(async (job: Job) => {
    try {
      const blob = await resolveBlob(job);
      if (!blob || !job.outName) {
        showToast('找不到转换结果，请重新转换一次');
        return;
      }
      const res = await saveConvertedAudio(blob, job.outName);
      if (res.ok) {
        let detail = `已保存到 ${res.where}`;
        let sourceDeleted = job.sourceDeleted === true;
        if (job.source === 'bodian' && prefs.deleteSource && !sourceDeleted) {
          const del = await tryDeleteSource(job);
          if (del.deleted) {
            sourceDeleted = true;
            detail = `${detail} · 已删除源 .kwm`;
          } else if (del.error) {
            detail = `${detail} · 源文件删除失败：${del.error}`;
          }
        }
        patchJob(job.id, { saved: true, detail, sourceDeleted });
        showToast(detail);
      } else {
        showToast(`保存失败：${res.where}`);
      }
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : '未知错误'}`);
    }
  }, [patchJob, prefs.deleteSource, resolveBlob, showToast, tryDeleteSource]);

  const shareJob = useCallback(async (job: Job) => {
    const blob = await resolveBlob(job);
    if (!blob || !job.outName) {
      showToast('找不到转换结果，请重新转换一次');
      return;
    }
    if (!canShareFile()) {
      // 网页环境不支持分享文件：直接下载兜底
      downloadBlobInBrowser(blob, job.outName);
      showToast('当前环境不支持直接分享，已改为下载');
      return;
    }
    const res = await shareConvertedAudio(blob, job.outName);
    if (!res.ok) showToast(res.message || '分享失败');
  }, [resolveBlob, showToast]);

  const saveHistoryItem = useCallback(async (item: KwmHistoryItem) => {
    const blob = await item.getBlob();
    if (!blob) {
      showToast('历史文件已不存在');
      return;
    }
    const res = await saveConvertedAudio(blob, item.outName);
    showToast(res.ok ? `已保存到 ${res.where}` : `保存失败：${res.where}`);
  }, [showToast]);

  const shareHistoryItem = useCallback(async (item: KwmHistoryItem) => {
    const blob = await item.getBlob();
    if (!blob) {
      showToast('历史文件已不存在');
      return;
    }
    if (!canShareFile()) {
      downloadBlobInBrowser(blob, item.outName);
      showToast('当前环境不支持直接分享，已改为下载');
      return;
    }
    const res = await shareConvertedAudio(blob, item.outName);
    if (!res.ok) showToast(res.message || '分享失败');
  }, [showToast]);

  const removeHistoryItem = useCallback(async (item: KwmHistoryItem) => {
    await deleteKwmHistory(item.id);
    void refreshHistory();
  }, [refreshHistory]);

  const clearHistory = useCallback(async () => {
    if (!window.confirm('清空全部转换历史？（不会删除已保存到设备的音频文件）')) return;
    await clearKwmHistory();
    void refreshHistory();
  }, [refreshHistory]);

  // ==================== 渲染 ====================

  const pendingCount = jobs.filter(j => j.status === 'pending').length;
  const busyCount = jobs.filter(j => j.status === 'decrypting' || j.status === 'encoding' || j.status === 'saving').length;
  const finishedCount = jobs.filter(j => j.status === 'done' || j.status === 'error').length;

  // Shizuku 入口状态：未安装 / 服务未运行 → 按钮置灰（原文件选择器始终保留兜底）
  const shUsable = shStatus.supported && shStatus.installed && shStatus.running;
  const shButtonDisabled = shChecking || shRequesting || !shUsable;
  let shButtonLabel = '从波点目录导入';
  let shHint = '';
  if (shChecking) {
    shHint = '正在检查 Shizuku 环境…';
  } else if (!shStatus.supported) {
    shHint = '当前环境不支持 Shizuku（需要 Android 7.0+）；可继续用上方「点击选择 .kwm 文件」';
  } else if (!shStatus.installed) {
    shHint = '未安装 Shizuku，按钮已置灰；可继续用上方「点击选择 .kwm 文件」';
  } else if (!shStatus.running) {
    shHint = 'Shizuku 服务未运行，启动 Shizuku 后回到本页即可使用；仍可点上方选择文件';
  } else if (!shStatus.authorized) {
    shButtonLabel = '授权 Shizuku 并导入';
    shHint = '首次使用需要在 Shizuku 弹窗中允许本应用，授权后才能在 Shizuku 里单独开关';
  } else if (shRequesting) {
    shButtonLabel = '等待授权…';
    shHint = '请在 Shizuku 弹窗中允许本应用';
  } else {
    shHint = '直接读取波点音乐下载目录里的 .kwm，无需先手动移出';
  }

  const allPickerSelected = pickerFiles.length > 0 && pickerFiles.every(f => selectedNames.has(f.name));

  const statusText = (job: Job): string => {
    switch (job.status) {
      case 'pending': return '等待转换';
      case 'decrypting': return `解密中 ${job.progress}%`;
      case 'encoding': return `${job.detail || '转码中'} ${job.progress}%`;
      case 'saving': return job.detail || '正在保存…';
      case 'done': return job.detail || '已完成';
      case 'error': return job.error || '转换失败';
      default: return '';
    }
  };

  return (
    <div className="kwm-page">
      <PageHeader
        title="KWM 转换器"
        subtitle="波点音乐 .kwm → FLAC / MP3 · 全程本地"
        showBack
        onBack={() => navigate('/settings?tab=tools')}
        sticky
      />

      <div className="kwm-scroll">
        {/* 说明 + 格式选择 */}
        <section className="kwm-card kwm-hero">
          <p className="kwm-hero-text">
            把波点音乐下载的 <b>.kwm</b> 加密文件还原成可播放的音频。加密只是固定字节异或，
            整个过程在这台设备上完成，<b>不上传任何文件</b>。
          </p>

          <div className="kwm-format-block">
            <span className="kwm-label">输出格式</span>
            <div className="kwm-seg" role="radiogroup" aria-label="输出格式">
              <button
                type="button"
                role="radio"
                aria-checked={prefs.format === 'flac'}
                className={`kwm-seg-btn${prefs.format === 'flac' ? ' is-active' : ''}`}
                onClick={() => setPrefs(p => ({ ...p, format: 'flac' }))}
              >
                FLAC 无损
              </button>
              {([128, 192, 320] as KwmMp3Bitrate[]).map(br => (
                <button
                  key={br}
                  type="button"
                  role="radio"
                  aria-checked={prefs.format === 'mp3' && prefs.bitrate === br}
                  className={`kwm-seg-btn${prefs.format === 'mp3' && prefs.bitrate === br ? ' is-active' : ''}`}
                  onClick={() => setPrefs(p => ({ ...p, format: 'mp3', bitrate: br }))}
                >
                  MP3 {br}k
                </button>
              ))}
            </div>
            <span className="kwm-hint">
              {prefs.format === 'flac'
                ? '原样直出，秒出且不损失音质；源本身是 MP3 时会自动直出 MP3。'
                : '体积更小、到处能放；源本身是 MP3 时不会二次压缩。'}
            </span>
          </div>

          <div className="kwm-options">
            <label className="kwm-check">
              <input
                type="checkbox"
                checked={prefs.autoSave}
                onChange={e => setPrefs(p => ({ ...p, autoSave: e.target.checked }))}
              />
              <span>完成后自动保存（{isAndroidNative() ? 'Documents/YiyanKwm/' : '浏览器下载目录'}）</span>
            </label>
            {isAndroidNative() && (
              <label className="kwm-check">
                <input
                  type="checkbox"
                  checked={prefs.autoShare}
                  onChange={e => setPrefs(p => ({ ...p, autoShare: e.target.checked }))}
                />
                <span>只转单个文件时，完成后直接唤起系统分享</span>
              </label>
            )}
            {isAndroidNative() && (
              <label className="kwm-check">
                <input
                  type="checkbox"
                  checked={prefs.deleteSource}
                  onChange={e => setPrefs(p => ({ ...p, deleteSource: e.target.checked }))}
                />
                <span>保存成功后删除波点目录里的源 .kwm（仅「从波点目录导入」有效，删除后不可恢复）</span>
              </label>
            )}
          </div>
        </section>

        {/* 选择区 */}
        <button
          type="button"
          className={`kwm-drop${dragOver ? ' is-over' : ''}`}
          onClick={() => { void pickFiles(); }}
          onDragEnter={e => { e.preventDefault(); setDragOver(true); }}
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={e => { e.preventDefault(); setDragOver(false); }}
          onDrop={e => {
            e.preventDefault();
            setDragOver(false);
            const dropped = Array.from(e.dataTransfer?.files ?? []);
            void addFiles(dropped);
          }}
        >
          <span className="kwm-drop-title">点击选择 .kwm 文件</span>
          <span className="kwm-drop-hint">支持一次多选 · 电脑上也可以直接拖进来</span>
        </button>

        {/* Shizuku 直读波点目录（仅安卓；不可用时置灰，原选择器兜底） */}
        {isAndroidNative() && (
          <div className="kwm-shizuku">
            <button
              type="button"
              className="kwm-shizuku-btn"
              disabled={shButtonDisabled}
              onClick={() => { void handleShizukuClick(); }}
            >
              {shButtonLabel}
            </button>
            <span className="kwm-shizuku-hint">{shHint}</span>
          </div>
        )}

        {/* 队列 */}
        {jobs.length > 0 && (
          <section className="kwm-card">
            <div className="kwm-card-head">
              <div className="kwm-card-title">
                转换队列
                <span className="kwm-count">
                  {pendingCount > 0 ? `${pendingCount} 个待转换` : busyCount > 0 ? '转换中…' : `共 ${jobs.length} 个`}
                </span>
              </div>
              <div className="kwm-card-actions">
                {finishedCount > 0 && !running && (
                  <button type="button" className="kwm-btn ghost" onClick={clearFinished}>清除已结束</button>
                )}
                <button
                  type="button"
                  className="kwm-btn primary"
                  onClick={() => { void runQueue(); }}
                  disabled={running || pendingCount === 0}
                >
                  {running ? '转换中…' : `开始转换${pendingCount > 0 ? ` (${pendingCount})` : ''}`}
                </button>
              </div>
            </div>

            <ul className="kwm-list">
              {jobs.map(job => (
                <li key={job.id} className={`kwm-job is-${job.status}`}>
                  <div className="kwm-job-main">
                    <div className="kwm-job-top">
                      <span className="kwm-job-name" title={job.name}>{job.name}</span>
                      <span className="kwm-job-size">{formatBytes(job.size)}</span>
                    </div>
                    <div className="kwm-job-status">{statusText(job)}</div>
                    {(job.status === 'decrypting' || job.status === 'encoding' || job.status === 'saving') && (
                      <div className="kwm-progress" aria-hidden>
                        <div className="kwm-progress-bar" style={{ width: `${Math.max(2, Math.min(100, job.progress))}%` }} />
                      </div>
                    )}
                    {job.status === 'done' && job.outName && (
                      <div className="kwm-job-result">
                        {job.outName} · {formatBytes(job.outSize ?? 0)}
                        {job.outFormat === 'mp3' && job.bitrate ? ` · ${job.bitrate}k` : ''}
                        {job.outFormat === 'flac' ? ' · 无损' : ''}
                      </div>
                    )}
                  </div>
                  <div className="kwm-job-actions">
                    {job.status === 'done' && (
                      <>
                        <button type="button" className="kwm-icon-btn" title="保存 / 下载" aria-label="保存" onClick={() => { void saveJob(job); }}>
                          <IconDownload size={16} />
                        </button>
                        <button type="button" className="kwm-icon-btn" title="分享" aria-label="分享" onClick={() => { void shareJob(job); }}>
                          <IconShare size={16} />
                        </button>
                      </>
                    )}
                    {job.status === 'error' && (
                      <button type="button" className="kwm-text-btn" onClick={() => retryJob(job.id)}>重试</button>
                    )}
                    {job.status !== 'decrypting' && job.status !== 'encoding' && job.status !== 'saving' && (
                      <button type="button" className="kwm-icon-btn" title="移除" aria-label="移除" onClick={() => removeJob(job.id)}>
                        <IconClose size={16} />
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 历史 */}
        <section className="kwm-card">
          <div className="kwm-card-head">
            <div className="kwm-card-title">
              转换历史
              <span className="kwm-count">{history.length > 0 ? `${history.length} 条` : ''}</span>
            </div>
            {history.length > 0 && (
              <div className="kwm-card-actions">
                <button type="button" className="kwm-btn ghost" onClick={() => { void clearHistory(); }}>
                  <IconTrash size={14} /> 清空
                </button>
              </div>
            )}
          </div>

          {history.length === 0 ? (
            <div className="kwm-empty">还没有转换记录。转好的文件会记在这里，关掉页面也不会丢，随时可以再保存或分享。</div>
          ) : (
            <ul className="kwm-list">
              {history.map(item => (
                <li key={item.id} className="kwm-history-item">
                  <div className="kwm-job-main">
                    <div className="kwm-job-top">
                      <span className="kwm-job-name" title={item.outName}>{item.outName}</span>
                      <span className={`kwm-badge ${item.format === 'flac' ? 'is-flac' : 'is-mp3'}`}>
                        {item.format === 'flac' ? 'FLAC' : `MP3${item.bitrate ? ` ${item.bitrate}k` : ''}`}
                      </span>
                    </div>
                    <div className="kwm-history-meta">
                      {(item.artist ? `${item.artist} · ` : '') + formatBytes(item.size) + ' · ' + timeText(item.createdAt)}
                    </div>
                  </div>
                  <div className="kwm-job-actions">
                    <button type="button" className="kwm-icon-btn" title="保存 / 下载" aria-label="保存" onClick={() => { void saveHistoryItem(item); }}>
                      <IconDownload size={16} />
                    </button>
                    <button type="button" className="kwm-icon-btn" title="分享" aria-label="分享" onClick={() => { void shareHistoryItem(item); }}>
                      <IconShare size={16} />
                    </button>
                    <button type="button" className="kwm-icon-btn" title="删除" aria-label="删除" onClick={() => { void removeHistoryItem(item); }}>
                      <IconTrash size={16} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <p className="kwm-foot">
          保存位置：{isAndroidNative() ? '本机 Documents/YiyanKwm/' : '浏览器下载目录'}。
          历史保留最近 20 条、总量不超过 400MB，超出会从最旧的开始自动清理。原始 .kwm 文件不会被改动。
        </p>
      </div>

      {/* 波点目录选择弹层（Shizuku） */}
      {pickerOpen && (
        <div className="kwm-modal-mask" role="dialog" aria-modal="true" aria-label="从波点音乐目录导入">
          <div className="kwm-modal">
            <div className="kwm-modal-head">
              <div className="kwm-modal-headtext">
                <div className="kwm-modal-title">波点音乐下载目录</div>
                <div className="kwm-modal-path" title={BODIAN_MUSIC_DIR}>{BODIAN_MUSIC_DIR}</div>
              </div>
              <button
                type="button"
                className="kwm-icon-btn"
                aria-label="关闭"
                disabled={importing}
                onClick={() => setPickerOpen(false)}
              >
                <IconClose size={18} />
              </button>
            </div>

            <div className="kwm-modal-tools">
              <span className="kwm-count">
                {pickerLoading
                  ? '读取中…'
                  : pickerFiles.length > 0
                    ? `共 ${pickerFiles.length} 个 .kwm · 已选 ${selectedNames.size}`
                    : ''}
              </span>
              {pickerFiles.length > 0 && !pickerLoading && (
                <div className="kwm-card-actions">
                  <button
                    type="button"
                    className="kwm-text-btn"
                    disabled={importing}
                    onClick={() => setSelectedNames(allPickerSelected ? new Set() : new Set(pickerFiles.map(f => f.name)))}
                  >
                    {allPickerSelected ? '清空' : '全选'}
                  </button>
                  <button
                    type="button"
                    className="kwm-text-btn"
                    disabled={importing}
                    onClick={() => { void loadPickerFiles(); }}
                  >
                    刷新
                  </button>
                </div>
              )}
            </div>

            <div className="kwm-modal-body">
              {pickerLoading ? (
                <div className="kwm-empty">正在读取波点音乐目录…</div>
              ) : pickerError ? (
                <div className="kwm-modal-error">
                  <div className="kwm-modal-error-text">{pickerError}</div>
                  <button type="button" className="kwm-btn ghost" onClick={() => { void loadPickerFiles(); }}>
                    重试
                  </button>
                </div>
              ) : pickerFiles.length === 0 ? (
                <div className="kwm-empty">目录里没有 .kwm 文件。先在波点音乐里下载歌曲，再回来点刷新。</div>
              ) : (
                <ul className="kwm-pick-list">
                  {pickerFiles.map(f => (
                    <li key={f.name}>
                      <label className="kwm-pick-item">
                        <input
                          type="checkbox"
                          checked={selectedNames.has(f.name)}
                          disabled={importing}
                          onChange={e => toggleSelected(f.name, e.target.checked)}
                        />
                        <span className="kwm-pick-main">
                          <span className="kwm-pick-name" title={f.name}>{f.name}</span>
                          <span className="kwm-pick-meta">
                            {formatBytes(f.size)} · {timeText(f.mtime * 1000)}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="kwm-modal-foot">
              <button
                type="button"
                className="kwm-btn ghost"
                disabled={importing}
                onClick={() => setPickerOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="kwm-btn primary"
                disabled={importing || pickerLoading || selectedNames.size === 0}
                onClick={() => { void confirmImport(); }}
              >
                {importing
                  ? `读取中 ${importDone}/${importTotal}…`
                  : `导入${selectedNames.size > 0 ? ` ${selectedNames.size} 个` : ''}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="kwm-toast" role="status">{toast}</div>}
    </div>
  );
}
