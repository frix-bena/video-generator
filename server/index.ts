import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { getEnv, getProviderHealth } from './config/env.ts';
import { createApiV2Router } from './routes/apiV2.ts';

const env = getEnv();
const app = express();

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static /outputs with explicit HTTP Range support for smooth HTML5 video scrubbing
app.use('/outputs', (req, res, next) => {
  const safePath = path.normalize(decodeURIComponent(req.path)).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.resolve(env.outputDir, safePath.replace(/^[/\\]+/, ''));

  if (!fullPath.startsWith(env.outputDir) || !fs.existsSync(fullPath)) {
    next();
    return;
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    next();
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.srt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
  };
  const contentType = mimeMap[ext] || 'application/octet-stream';
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=3600');

  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = match[2] ? Math.min(stat.size - 1, parseInt(match[2], 10)) : stat.size - 1;
      if (start >= stat.size || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(fullPath, { start, end }).pipe(res);
      return;
    }
  }

  res.setHeader('Content-Length', String(stat.size));
  fs.createReadStream(fullPath).pipe(res);
});

// Mount complete unrestricted v2 REST API
app.use('/api/v2', createApiV2Router());

// Convenience root health check
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    appName: env.appName,
    apiBase: '/api/v2',
    timestamp: new Date().toISOString(),
  });
});

// Serve built production frontend when dist/ exists
const distDir = path.resolve(process.cwd(), 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/outputs/')) {
      next();
      return;
    }
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.listen(env.port, () => {
  const health = getProviderHealth();
  console.log(`[${health.appName}] Server online at http://localhost:${env.port}`);
  console.log(`[${health.appName}] API v2 Base: http://localhost:${env.port}/api/v2`);
  console.log(`[${health.appName}] Outputs Dir: ${env.outputDir} (Range streaming enabled)`);
  console.log(
    `[${health.appName}] NVIDIA NIM Configured: ${health.nvidia.configured} (${health.nvidia.keyPreview})`
  );
  console.log(
    `[${health.appName}] Engines: ffmpeg=${health.engines.ffmpeg.available} | ffprobe=${health.engines.ffprobe.available} | tts=${health.engines.ttsBackend}`
  );
});
