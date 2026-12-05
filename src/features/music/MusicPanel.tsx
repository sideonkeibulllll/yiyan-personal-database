/**
 * 音乐渲染面板
 * 乐谱 JSON → 本地合成 WAV（Worker 中完成），可试听与下载
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { buildExampleScore } from '@/services/musicEngine';
import type { MusicScore } from '@/services/musicEngine';
import { renderScoreAsync } from '@/services/musicRenderClient';
import {
  loadMusicRenderConfig,
  saveMusicRenderConfig,
  testMusicStation,
} from '@/services/musicRenderService';
import './MusicPanel.css';

interface RenderInfo {
  elapsed: number;
  duration: number;
  size: number;
}

function formatSize(bytes: number): string {
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function drawWave(canvas: HTMLCanvasElement, buffer: AudioBuffer): void {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 640;
  const height = 110;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const data = buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / width));
  const mid = height / 2;
  const accent =
    getComputedStyle(canvas).getPropertyValue('--color-accent-primary').trim() || '#f76707';

  ctx.strokeStyle = accent;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < width; x++) {
    let min = 1;
    let max = -1;
    const start = x * step;
    for (let i = 0; i < step; i += 4) {
      const v = data[start + i] || 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    ctx.moveTo(x + 0.5, mid - max * (height * 0.44));
    ctx.lineTo(x + 0.5, mid - min * (height * 0.44));
  }
  ctx.stroke();

  ctx.strokeStyle = 'rgba(128, 128, 128, 0.25)';
  ctx.beginPath();
  ctx.moveTo(0, mid + 0.5);
  ctx.lineTo(width, mid + 0.5);
  ctx.stroke();
}

export function MusicPanel() {
  const [text, setText] = useState(() => JSON.stringify(buildExampleScore(), null, 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState<RenderInfo | null>(null);
  const [audioUrl, setAudioUrl] = useState('');
  const [fileName, setFileName] = useState('score.wav');
  const [stationUrl, setStationUrl] = useState(() => loadMusicRenderConfig().url);
  const [stationToken, setStationToken] = useState(() => loadMusicRenderConfig().token);
  const [autoRender, setAutoRender] = useState(() => loadMusicRenderConfig().auto);
  const [stationState, setStationState] = useState('');
  const [testing, setTesting] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const urlRef = useRef('');

  useEffect(() => {
    return () => {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    };
  }, []);

  const handleRender = useCallback(async () => {
    if (busy) return;
    setError('');

    let score: MusicScore;
    try {
      score = JSON.parse(text) as MusicScore;
    } catch (e) {
      setError(`JSON 解析失败：${e instanceof Error ? e.message : '格式错误'}`);
      return;
    }

    setBusy(true);
    setInfo(null);
    try {
      const { audio, elapsed } = await renderScoreAsync(score);
      const wavBytes = new Uint8Array(audio.wav);
      const blob = new Blob([wavBytes], { type: 'audio/wav' });
      const title = typeof score.title === 'string' && score.title ? score.title : 'score';
      const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'score';

      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      setAudioUrl(url);
      setFileName(`${safe}.wav`);
      setInfo({ elapsed, duration: audio.duration, size: blob.size });

      // 绘制波形
      try {
        const actx = new AudioContext();
        const decoded = await actx.decodeAudioData(await blob.arrayBuffer());
        if (canvasRef.current) drawWave(canvasRef.current, decoded);
        await actx.close();
      } catch {
        // 波形绘制失败不影响主流程
      }
    } catch (e) {
      setError(`渲染失败：${e instanceof Error ? e.message : '未知错误'}`);
    } finally {
      setBusy(false);
    }
  }, [busy, text]);

  const handleFormat = () => {
    try {
      setText(JSON.stringify(JSON.parse(text), null, 2));
      setError('');
    } catch (e) {
      setError(`JSON 解析失败：${e instanceof Error ? e.message : '格式错误'}`);
    }
  };

  const handleExample = () => {
    setText(JSON.stringify(buildExampleScore(), null, 2));
    setError('');
  };

  const handleSaveStation = () => {
    saveMusicRenderConfig({ url: stationUrl.trim(), token: stationToken.trim(), auto: autoRender });
    setStationState('已保存，写入 score.json 后会自动渲染');
  };

  const handleTestStation = async () => {
    setTesting(true);
    setStationState('测试中…');
    const result = await testMusicStation({
      url: stationUrl.trim(),
      token: stationToken.trim(),
      auto: autoRender,
    });
    setStationState(
      result.ok
        ? `已连通 · v${result.version ?? '?'} · ${result.latencyMs ?? 0}ms`
        : `连接失败：${result.error ?? '未知错误'}`,
    );
    setTesting(false);
  };

  return (
    <div className="music-panel">
      <div className="music-panel-head">
        <div>
          <h2>音乐渲染</h2>
          <p>把乐谱 JSON 合成成 WAV。全程在本机完成，不上传、不联网。</p>
        </div>
        <span className={`music-badge${busy ? ' is-busy' : ''}`}>{busy ? '渲染中' : '本地合成'}</span>
      </div>

      <section className="music-card">
        <div className="music-card-head">
          <span className="music-card-title">云端渲染站</span>
          <span className="music-hint">作品里写入 score.json 后自动渲染成 render.wav</span>
        </div>
        <div className="music-cloud">
          <label className="music-field">
            <span>地址</span>
            <input
              value={stationUrl}
              onChange={e => setStationUrl(e.target.value)}
              placeholder="https://yf-music.traesite.cn"
              spellCheck={false}
            />
          </label>
          <label className="music-field">
            <span>令牌</span>
            <input
              type="password"
              value={stationToken}
              onChange={e => setStationToken(e.target.value)}
              placeholder="X-Render-Token"
              spellCheck={false}
            />
          </label>
          <label className="music-check">
            <input type="checkbox" checked={autoRender} onChange={e => setAutoRender(e.target.checked)} />
            <span>自动渲染</span>
          </label>
          <button className="music-btn" onClick={handleSaveStation}>保存</button>
          <button className="music-btn" onClick={() => void handleTestStation()} disabled={testing}>
            {testing ? '测试中…' : '测试连接'}
          </button>
        </div>
        {stationState && <div className="music-hint">{stationState}</div>}
      </section>

      <section className="music-card">
        <div className="music-card-head">
          <span className="music-card-title">乐谱</span>
          <span className="music-hint">start / dur 以拍为单位 · 单次上限 240 秒</span>
        </div>
        <textarea
          className="music-editor"
          spellCheck={false}
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void handleRender();
          }}
        />
        <div className="music-tools">
          <button className="music-btn primary" onClick={() => void handleRender()} disabled={busy}>
            {busy ? '渲染中…' : '渲染并试听'}
          </button>
          <button className="music-btn" onClick={handleFormat} disabled={busy}>格式化</button>
          <button className="music-btn" onClick={handleExample} disabled={busy}>载入示例</button>
        </div>
        {error && <div className="music-error">{error}</div>}
      </section>

      <section className="music-card">
        <div className="music-card-head">
          <span className="music-card-title">结果</span>
          {info && (
            <span className="music-hint">
              耗时 {info.elapsed.toFixed(2)}s · 时长 {info.duration.toFixed(1)}s · {formatSize(info.size)}
            </span>
          )}
        </div>

        {audioUrl ? (
          <>
            <canvas className="music-wave" ref={canvasRef} />
            <audio className="music-audio" src={audioUrl} controls />
            <div className="music-tools">
              <a className="music-btn primary" href={audioUrl} download={fileName}>
                下载 {fileName}
              </a>
            </div>
          </>
        ) : (
          <div className="music-empty">还没有渲染结果，点上面的「渲染并试听」。</div>
        )}
      </section>

      <div className="music-instruments">
        <span className="music-chip">piano</span>
        <span className="music-chip">strings</span>
        <span className="music-chip">pad</span>
        <span className="music-chip">bass</span>
        <span className="music-chip">drums</span>
      </div>
    </div>
  );
}
