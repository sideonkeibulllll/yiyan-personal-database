// 音乐渲染站：接收乐谱 JSON，输出 WAV
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderScore, buildExampleScore, RENDER_LIMITS, TEMPLATES, INSTRUMENTS, SAMPLE_INFO } from './src/engine.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8000);
const MAX_BODY = 4 * 1024 * 1024;

const VAULT_URL = (process.env.VAULT_URL || '').replace(/\/+$/, '');
const VAULT_TOKEN = process.env.VAULT_TOKEN || '';
const vault = {
  configured: Boolean(VAULT_URL && VAULT_TOKEN),
  ok: false,
  latencyMs: 0,
  body: '',
  error: '',
  checkedAt: 0,
};

async function checkVault() {
  if (!vault.configured) {
    vault.error = 'not configured';
    return vault;
  }
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${VAULT_URL}/probe.txt`, {
      headers: { 'x-vault-token': VAULT_TOKEN },
      signal: controller.signal,
    });
    const text = await res.text();
    vault.ok = res.ok;
    vault.body = text.trim().slice(0, 40);
    vault.error = res.ok ? '' : `HTTP ${res.status}`;
  } catch (err) {
    vault.ok = false;
    vault.error = err && err.name === 'AbortError' ? 'timeout' : String((err && err.message) || err);
  } finally {
    clearTimeout(timer);
    vault.latencyMs = Date.now() - started;
    vault.checkedAt = Date.now();
  }
  return vault;
}

void checkVault();

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Render-Token',
  'Access-Control-Expose-Headers': 'Content-Disposition, X-Render-Seconds, X-Audio-Seconds, X-Audio-Format, X-Peak-Db, X-Clipping',
};

const RENDER_TOKEN = process.env.RENDER_TOKEN || '';

/** 站点公开访问，接口层用 token 鉴权；未配置 token 时不锁定，避免把自己关在门外 */
function authorized(req, url) {
  if (!RENDER_TOKEN) return true;
  const header = req.headers['x-render-token'];
  if (typeof header === 'string' && header === RENDER_TOKEN) return true;
  return url.searchParams.get('token') === RENDER_TOKEN;
}

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  res.writeHead(status, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大，乐谱不能超过 4MB'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeName(title) {
  const base = String(title || 'score')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .trim()
    .slice(0, 60);
  return base || 'score';
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/health')) {
    json(res, 200, {
      ok: true,
      service: 'music-render-station',
      version: '2.6.0',
      formats: ['wav', 'mp3'],
      bitrates: [96, 128, 192],
      sample_rate: RENDER_LIMITS.sampleRate,
      max_seconds: RENDER_LIMITS.maxSeconds,
      instruments: INSTRUMENTS,
      samples: SAMPLE_INFO,
      vault,
    });
    return;
  }

  // 页面本身公开，所有 /api 接口需要 token
  if (url.pathname.startsWith('/api/') && !authorized(req, url)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/vault/check') {
    await checkVault();
    json(res, 200, vault);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/templates') {
    json(
      res,
      200,
      TEMPLATES.map(t => ({ id: t.id, name: t.name, desc: t.desc })),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/template') {
    const id = url.searchParams.get('id');
    const found = TEMPLATES.find(t => t.id === id);
    if (!found) {
      json(res, 404, { error: '模板不存在' });
      return;
    }
    json(res, 200, found.score);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/example') {
    json(res, 200, buildExampleScore());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/render') {
    try {
      const raw = await readBody(req);
      let score;
      try {
        score = JSON.parse(raw || '{}');
      } catch {
        throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 });
      }
      const started = Date.now();
      const result = renderScore(score);

      // v2.6.0：format=mp3 直接回压缩流（96/128/192k）。
      // 未装编码依赖或编码失败时静默退回 WAV，客户端会自己压。
      const wantsMp3 = (url.searchParams.get('format') || '').toLowerCase() === 'mp3';
      let payload = result.wav;
      let type = 'audio/wav';
      let ext = 'wav';
      let peakDb;
      let clipping;
      if (wantsMp3) {
        try {
          const { wavToMp3 } = await import('./src/mp3.js');
          const encoded = await wavToMp3(result.wav, url.searchParams.get('kbps'));
          if (encoded) {
            payload = encoded.bytes;
            type = 'audio/mpeg';
            ext = 'mp3';
            peakDb = encoded.peakDb;
            clipping = encoded.clipping;
          }
        } catch {
          /* 依赖缺失 → 保持 WAV */
        }
      }

      const elapsed = ((Date.now() - started) / 1000).toFixed(2);
      const headers = {
        ...CORS,
        'Content-Type': type,
        'Content-Length': payload.length,
        'Content-Disposition': `attachment; filename="${encodeURIComponent(safeName(score.title))}.${ext}"`,
        'X-Audio-Format': ext,
        'X-Render-Seconds': elapsed,
        'X-Audio-Seconds': result.duration.toFixed(2),
        'Cache-Control': 'no-store',
      };
      if (peakDb !== undefined) {
        headers['X-Peak-Db'] = String(peakDb);
        headers['X-Clipping'] = String(clipping);
      }
      res.writeHead(200, headers);
      res.end(payload);
      return;
    } catch (err) {
      const status = err && err.status ? err.status : 400;
      json(res, status, { error: err && err.message ? err.message : '渲染失败' });
      return;
    }
  }

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    try {
      const html = await readFile(join(ROOT, 'public', 'index.html'));
      res.writeHead(200, {
        ...CORS,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Cache-Control': 'no-cache',
      });
      res.end(html);
    } catch {
      res.writeHead(500, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('页面缺失');
    }
    return;
  }

  json(res, 404, { error: '接口不存在' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`music-render-station listening on 0.0.0.0:${PORT}`);
});

server.keepAliveTimeout = 65000;
