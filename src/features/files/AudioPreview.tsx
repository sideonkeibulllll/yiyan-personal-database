/**
 * 音频预览（v5.9.0）
 *
 * 之前这里只有一个裸 `<audio controls>`，而且地址走的是原生 file:// 转换，
 * 真机上直接 SRC_NOT_SUPPORTED —— 45MB 的 wav 连个播放按钮都点不动。
 *
 * 这一版改三件事：
 * 1. 统一走 Blob：一次读字节、一次建 URL，三个平台行为一致。
 *    超过 128MB 才退回原生流式地址（那种大小不适合整份搬进 JS）。
 * 2. 波形直接读 PCM 包络，不解码成 AudioBuffer（解一份 45MB 的 wav 要再占 100MB+）。
 * 3. 作品里通常不止一首（render_music 每渲一次落一个 wav），所以带一个曲目列表。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatFileSize } from '@/services/workLibrary';
import {
  decodePeaks,
  fetchWavPeaks,
  formatClock,
  isWavPath,
  loadMediaBlob,
  MEDIA_BYTE_LIMIT,
  releaseMediaUrl,
  resolveNativeMediaUrl,
  wavPeaks,
  type MediaPeaks,
} from '@/services/mediaPreview';
import { workAssetUrl } from '@/services/workAssetUrl';

/** 小文件才整份解码取波形：解码内存 ≈ 秒数 × 采样率 × 声道 × 4 字节 */
const DECODE_PEAK_LIMIT = 12 * 1024 * 1024;
const BUCKETS = 220;

type Stage = 'loading' | 'reading' | 'decoding' | 'ready' | 'error';

interface Track {
  path: string;
  size: number;
}

interface AudioPreviewProps {
  work: string;
  path: string;
  size: number;
  /** 作品里所有音频，用于曲目列表与上一首/下一首 */
  tracks: Track[];
  /** 切到另一首（走作品内统一的切页逻辑，会记住阅读位置） */
  onSwitch: (path: string) => void;
}

const RATES = [0.75, 1, 1.25, 1.5, 2];

function drawWave(
  canvas: HTMLCanvasElement,
  peaks: MediaPeaks,
  progress: number,
): void {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const css = getComputedStyle(canvas);
  const played = css.getPropertyValue('--color-accent-primary').trim() || '#ff7a55';
  const rest = css.getPropertyValue('--color-text-disabled').trim() || '#4c4957';

  const mid = height / 2;
  const slot = width / peaks.min.length;
  const barWidth = Math.max(1, slot * 0.62);
  const cut = Math.round(progress * peaks.min.length);

  for (let i = 0; i < peaks.min.length; i++) {
    const top = mid - Math.min(1, peaks.max[i]) * mid * 0.88;
    const bottom = mid - Math.max(-1, peaks.min[i]) * mid * 0.88;
    ctx.fillStyle = i < cut ? played : rest;
    ctx.fillRect(i * slot, top, barWidth, Math.max(1.5, bottom - top));
  }
}

const PlayIcon = () => (
  <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
    <path d="M8 5.4v13.2L19 12z" fill="currentColor" />
  </svg>
);

const PauseIcon = () => (
  <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true">
    <rect x="7" y="5" width="3.6" height="14" rx="1.3" fill="currentColor" />
    <rect x="13.4" y="5" width="3.6" height="14" rx="1.3" fill="currentColor" />
  </svg>
);

const PrevIcon = () => (
  <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
    <rect x="5.4" y="6" width="2.2" height="12" rx="1.1" fill="currentColor" />
    <path d="M19 6.6v10.8L9.2 12z" fill="currentColor" />
  </svg>
);

const NextIcon = () => (
  <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
    <rect x="16.4" y="6" width="2.2" height="12" rx="1.1" fill="currentColor" />
    <path d="M5 6.6v10.8L14.8 12z" fill="currentColor" />
  </svg>
);

export function AudioPreview({ work, path, size, tracks, onSwitch }: AudioPreviewProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /** 最近两首的 Blob 地址留着：切回去不必再读一次 45MB */
  const cacheRef = useRef(new Map<string, { url: string; peaks: MediaPeaks | null }>());

  const [src, setSrc] = useState('');
  const [stage, setStage] = useState<Stage>('loading');
  const [error, setError] = useState('');
  const [peaks, setPeaks] = useState<MediaPeaks | null>(null);
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rate, setRate] = useState(1);
  const [looping, setLooping] = useState(false);

  const index = tracks.findIndex(item => item.path === path);
  const prevTrack = index > 0 ? tracks[index - 1] : null;
  const nextTrack = index >= 0 && index < tracks.length - 1 ? tracks[index + 1] : null;

  /* ---------- 加载 ---------- */

  useEffect(() => {
    let cancelled = false;
    setSrc('');
    setPeaks(null);
    setError('');
    setStage('loading');
    setCurrent(0);
    setDuration(0);
    setPlaying(false);

    const key = `${work}\u0000${path}`;
    const cached = cacheRef.current.get(key);
    if (cached) {
      setSrc(cached.url);
      setPeaks(cached.peaks);
      setStage('ready');
      return;
    }

    void (async () => {
      /*
       * 原生文件服务优先（v5.9.0）。
       * WebView 自己按需读盘、按需 seek，40MB 的 wav 在 JS 这边是零字节。
       * 波形单独用 Range 分块取，内存峰值恒定在一块 1MB 以内。
       */
      const assetUrl = workAssetUrl(work, path);
      if (assetUrl) {
        setSrc(assetUrl);
        setStage('ready');
        void (async () => {
          let nextPeaks: MediaPeaks | null = null;
          if (isWavPath(path)) {
            nextPeaks = await fetchWavPeaks(assetUrl, BUCKETS);
          } else if (size > 0 && size <= DECODE_PEAK_LIMIT) {
            nextPeaks = await decodePeaks(assetUrl, BUCKETS);
          }
          if (!cancelled && nextPeaks) setPeaks(nextPeaks);
        })();
        return;
      }

      // 超大文件：没有文件服务时只能交给原生流式地址（没有波形，但能播能拖）
      if (size > MEDIA_BYTE_LIMIT) {
        const native = await resolveNativeMediaUrl(work, path);
        if (cancelled) return;
        if (native) {
          setSrc(native);
          setStage('ready');
          return;
        }
        setError(
          `这个文件有 ${formatFileSize(size)}，超过直接预览的上限。`
          + '可以用「操作 → 导出作品包」在电脑上打开，或者先让 AI 渲染一个短一点的版本。',
        );
        setStage('error');
        return;
      }

      let result: Awaited<ReturnType<typeof loadMediaBlob>> = null;
      try {
        setStage('reading');
        result = await loadMediaBlob(work, path, next => {
          if (!cancelled) setStage(next);
        });
      } catch (err) {
        if (cancelled) return;
        setError(`读取失败：${err instanceof Error ? err.message : '未知错误'}`);
        setStage('error');
        return;
      }

      if (cancelled) {
        if (result) releaseMediaUrl(result.url);
        return;
      }
      if (!result) {
        setError('读不到这个文件，可能已经被删掉了。');
        setStage('error');
        return;
      }

      // 波形：wav 直接读 PCM，其余格式在小文件上整份解码
      let nextPeaks: MediaPeaks | null = null;
      if (isWavPath(path)) {
        nextPeaks = wavPeaks(result.bytes, BUCKETS);
      } else if (result.size <= DECODE_PEAK_LIMIT) {
        nextPeaks = await decodePeaks(result.url, BUCKETS);
      }
      if (cancelled) {
        releaseMediaUrl(result.url);
        return;
      }

      const cache = cacheRef.current;
      cache.set(key, { url: result.url, peaks: nextPeaks });
      while (cache.size > 2) {
        const oldest = cache.keys().next().value;
        if (oldest == null) break;
        const entry = cache.get(oldest);
        if (entry) releaseMediaUrl(entry.url);
        cache.delete(oldest);
      }

      setPeaks(nextPeaks);
      setSrc(result.url);
      setStage('ready');
    })();

    return () => { cancelled = true; };
  }, [work, path, size]);

  // 卸载时把缓存里的地址一起释放
  const cache = cacheRef.current;
  useEffect(() => () => {
    for (const entry of cache.values()) releaseMediaUrl(entry.url);
    cache.clear();
  }, [cache]);

  /* ---------- 波形重绘 ---------- */

  // 流式地址下 audio.duration 可能先返回 NaN / Infinity：等波形算完再用它兜底
  useEffect(() => {
    if (!peaks || !peaks.duration) return;
    if (Number.isFinite(duration) && duration > 0) return;
    setDuration(peaks.duration);
  }, [peaks, duration]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !peaks) return;
    drawWave(canvas, peaks, duration > 0 ? Math.min(1, current / duration) : 0);
  }, [peaks, current, duration]);

  // 窗口尺寸变化（转屏 / 分屏）后按新宽度重画
  useEffect(() => {
    if (!peaks) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const redraw = () => drawWave(canvas, peaks, duration > 0 ? Math.min(1, current / duration) : 0);
    window.addEventListener('resize', redraw);
    return () => window.removeEventListener('resize', redraw);
  }, [peaks, current, duration]);

  /* ---------- 控制 ---------- */

  const toggle = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {
        setError('这个音频内核放不出来，可能编码不是常见的 PCM 或 AAC。');
      });
    } else {
      el.pause();
    }
  }, []);

  const seek = useCallback((ratio: number) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const target = Math.min(1, Math.max(0, ratio)) * el.duration;
    el.currentTime = target;
    setCurrent(target);
  }, []);

  const onWavePointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    seek((e.clientX - rect.left) / rect.width);
  };

  const cycleRate = () => {
    const at = RATES.indexOf(rate);
    const next = RATES[(at + 1) % RATES.length];
    setRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const toggleLoop = () => {
    setLooping(value => {
      if (audioRef.current) audioRef.current.loop = !value;
      return !value;
    });
  };

  const handleError = () => {
    const el = audioRef.current;
    if (!el || !el.currentSrc) return;
    const code = el.error?.code ?? 0;
    setStage('error');
    setPlaying(false);
    setError(
      code === 1 ? '加载被中断了，点一下播放再试。'
        : code === 2 ? '读取文件时出错了。'
          : code === 3 ? '这个文件的音频编码解不开（可能是非常规的 PCM 或压缩格式）。'
            : code === 4 ? '这个内核不支持这种音频编码。'
              : '这个音频打不开。',
    );
  };

  const progress = duration > 0 ? Math.min(1, current / duration) : 0;

  return (
    <div className="file-view-body file-audio">
      <div className="file-audio-card">
        <div className="file-audio-head">
          <div className="file-audio-title" title={path}>{path}</div>
          <div className="file-audio-sub">
            {formatFileSize(size)}
            {' · '}
            {(path.split('.').pop() || '').toUpperCase()}
            {duration > 0 ? ` · ${formatClock(duration)}` : ''}
            {peaks && !peaks.exact ? '' : ''}
          </div>
        </div>

        {stage === 'error' && (
          <div className="file-audio-error">{error}</div>
        )}

        {(stage === 'loading' || stage === 'reading' || stage === 'decoding') && (
          <div className="file-audio-loading">
            <i />
            <span>
              {stage === 'reading' ? '正在读取文件…' : stage === 'decoding' ? '正在转成可播放的格式…' : '正在加载…'}
            </span>
            {size > 8 * 1024 * 1024 && (
              <em>{formatFileSize(size)} 的文件第一次打开会等一会儿</em>
            )}
          </div>
        )}

        {stage === 'ready' && (
          <>
            {peaks ? (
              <canvas
                ref={canvasRef}
                className="file-audio-wave"
                onPointerDown={onWavePointer}
                aria-label="波形，点击跳转"
              />
            ) : (
              <div className="file-audio-flat">
                <i style={{ width: `${progress * 100}%` }} />
              </div>
            )}

            <div className="file-audio-clock">
              <span>{formatClock(current)}</span>
              <span>{formatClock(duration)}</span>
            </div>

            <div className="file-audio-controls">
              <button
                type="button"
                className="file-audio-side"
                onClick={() => prevTrack && onSwitch(prevTrack.path)}
                disabled={!prevTrack}
                title="上一首"
              >
                <PrevIcon />
              </button>

              <button type="button" className="file-audio-play" onClick={toggle} title={playing ? '暂停' : '播放'}>
                {playing ? <PauseIcon /> : <PlayIcon />}
              </button>

              <button
                type="button"
                className="file-audio-side"
                onClick={() => nextTrack && onSwitch(nextTrack.path)}
                disabled={!nextTrack}
                title="下一首"
              >
                <NextIcon />
              </button>

              <div className="file-audio-spacer" />

              <button
                type="button"
                className={`file-audio-chip ${rate !== 1 ? 'on' : ''}`}
                onClick={cycleRate}
                title="播放速度"
              >
                {rate}×
              </button>
              <button
                type="button"
                className={`file-audio-chip ${looping ? 'on' : ''}`}
                onClick={toggleLoop}
                title="单曲循环"
              >
                ↻
              </button>
            </div>
          </>
        )}

        <audio
          ref={audioRef}
          src={src || undefined}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={e => setCurrent(e.currentTarget.currentTime)}
          onLoadedMetadata={e => {
            const value = e.currentTarget.duration;
            if (Number.isFinite(value) && value > 0) setDuration(value);
            else if (peaks?.duration) setDuration(peaks.duration);
          }}
          onError={handleError}
        />

        {tracks.length > 1 && (
          <div className="file-audio-tracks">
            <div className="file-audio-tracks-head">作品里的音频 · {tracks.length}</div>
            {tracks.map(track => (
              <button
                key={track.path}
                type="button"
                className={`file-audio-track ${track.path === path ? 'active' : ''}`}
                onClick={() => { if (track.path !== path) onSwitch(track.path); }}
              >
                <span className="file-audio-track-name">{track.path}</span>
                <span className="file-audio-track-meta">{formatFileSize(track.size)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
