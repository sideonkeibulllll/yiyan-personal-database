/**
 * 视频预览（v5.9.0）
 *
 * 和音频共用同一套取址策略：小文件读字节建 Blob（三端行为一致），
 * 超过 128MB 交给原生流式地址 —— 视频动辄几百 MB，不适合整份搬进 JS 堆。
 *
 * 不放自定义控件：视频的原生控制条已经包含缓冲、全屏、画中画，
 * 自己重画一遍只会丢掉这些能力。
 */
import { useEffect, useState } from 'react';
import { formatFileSize } from '@/services/workLibrary';
import {
  loadMediaBlob,
  MEDIA_BYTE_LIMIT,
  releaseMediaUrl,
  resolveNativeMediaUrl,
} from '@/services/mediaPreview';
import { workAssetUrl } from '@/services/workAssetUrl';

interface VideoPreviewProps {
  work: string;
  path: string;
  size: number;
}

type Stage = 'loading' | 'ready' | 'error';

export function VideoPreview({ work, path, size }: VideoPreviewProps) {
  const [src, setSrc] = useState('');
  const [stage, setStage] = useState<Stage>('loading');
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    let blobUrl = '';
    setSrc('');
    setError('');
    setStage('loading');

    void (async () => {
      // 原生文件服务优先：边下边播、支持 Range seek，JS 不碰字节
      const assetUrl = workAssetUrl(work, path);
      if (assetUrl) {
        setSrc(assetUrl);
        setStage('ready');
        return;
      }

      // 大文件走原生流式地址：不进 JS 堆，也能边下边播
      if (size > MEDIA_BYTE_LIMIT) {
        const native = await resolveNativeMediaUrl(work, path);
        if (cancelled) return;
        if (native) {
          setSrc(native);
          setStage('ready');
          return;
        }
        setError(
          `这个视频有 ${formatFileSize(size)}，超过直接预览的上限。`
          + '可以用「操作 → 导出作品包」在电脑上打开。',
        );
        setStage('error');
        return;
      }

      try {
        const result = await loadMediaBlob(work, path);
        if (cancelled) {
          if (result) releaseMediaUrl(result.url);
          return;
        }
        if (!result) {
          setError('读不到这个文件，可能已经被删掉了。');
          setStage('error');
          return;
        }
        blobUrl = result.url;
        setSrc(result.url);
        setStage('ready');
      } catch (err) {
        if (cancelled) return;
        setError(`读取失败：${err instanceof Error ? err.message : '未知错误'}`);
        setStage('error');
      }
    })();

    return () => {
      cancelled = true;
      if (blobUrl) releaseMediaUrl(blobUrl);
    };
  }, [work, path, size]);

  return (
    <div className="file-view-body file-video">
      <div className="file-video-card">
        <div className="file-video-head">
          <span className="file-video-name" title={path}>{path}</span>
          <span className="file-video-meta">
            {formatFileSize(size)} · {(path.split('.').pop() || '').toUpperCase()}
          </span>
        </div>

        {stage === 'loading' && (
          <div className="file-video-loading">
            <i />
            <span>{size > 16 * 1024 * 1024 ? `正在读取 ${formatFileSize(size)}…` : '正在加载视频…'}</span>
          </div>
        )}

        {stage === 'error' && <div className="file-video-error">{error}</div>}

        {stage === 'ready' && src && (
          <video
            className="file-video-player"
            src={src}
            controls
            playsInline
            preload="metadata"
            onError={() => {
              setStage('error');
              setError('这个视频的编码放不出来（常见是 H.265 或 AVI/MKV 容器）。');
            }}
          />
        )}
      </div>
    </div>
  );
}
