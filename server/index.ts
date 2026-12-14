import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { getEnv, getProviderHealth } from './config/env.ts';
import { createApiV2Router } from './routes/apiV2.ts';

const env = getEnv();

process.on('unhandledRejection', (reason, promise) => {
  console.error(`[${env.appName}] Unhandled Promise Rejection:`, reason, promise);
});

process.on('uncaughtException', (err) => {
  console.error(`[${env.appName}] Uncaught Exception (keeping process alive):`, err);
});

const app = express();

const corsOptions: cors.CorsOptions = {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Range'],
  credentials: true,
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('/{*splat}', cors(corsOptions));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static /outputs with explicit HTTP Range support for smooth HTML5 video scrubbing
app.use('/outputs', (req, res, next) => {
  let safePath: string;
  try {
    safePath = path.normalize(decodeURIComponent(req.path)).replace(/^(\.\.[/\\])+/, '');
  } catch {
    res.status(400).json({ error: 'Invalid output path encoding' });
    return;
  }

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

  const pipeStream = (stream: fs.ReadStream) => {
    stream.on('error', (streamErr) => {
      console.error(`[${env.appName}] Failed streaming output ${fullPath}:`, streamErr);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream media file', details: streamErr.message });
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  };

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
      pipeStream(fs.createReadStream(fullPath, { start, end }));
      return;
    }
  }

  res.setHeader('Content-Length', String(stat.size));
  pipeStream(fs.createReadStream(fullPath));
});

// Mount complete unrestricted v2 REST API
app.use('/api/v2', createApiV2Router());

// JSON 404 fallback for unmatched /api routes so clients never receive HTML or empty bodies
app.use('/api', (req, res) => {
  res.status(404).json({
    error: `API route not found: ${req.method} ${req.originalUrl}`,
    details: 'Verify the endpoint path under /api/v2.',
  });
});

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

// Final Express error-handling middleware: always return clean JSON instead of HTML or dropped sockets
app.use(
  (
    err: unknown,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    console.error(`[${env.appName}] Express error on ${req.method} ${req.originalUrl}:`, err);
    if (res.headersSent) {
      next(err);
      return;
    }

    const errObj = err as { status?: number; statusCode?: number; type?: string; code?: string; message?: string; stack?: string };
    let status = 500;
    if (typeof errObj?.status === 'number') status = errObj.status;
    else if (typeof errObj?.statusCode === 'number') status = errObj.statusCode;
    else if (errObj?.type === 'entity.too.large' || errObj?.code === 'LIMIT_FILE_SIZE') status = 413;
    else if (errObj?.type === 'entity.parse.failed') status = 400;

    const message = err instanceof Error ? err.message : String(err || 'Internal server error');
    const details =
      err instanceof Error && err.stack
        ? err.stack.split('\n').slice(0, 4).join(' | ')
        : message;

    res.status(status).json({ error: message, details });
  }
);

const server = app.listen(env.port, '0.0.0.0', () => {
  const health = getProviderHealth();
  console.log(`[${health.appName}] Server online at http://0.0.0.0:${env.port} (http://127.0.0.1:${env.port})`);
  console.log(`[${health.appName}] API v2 Base: http://127.0.0.1:${env.port}/api/v2`);
  console.log(`[${health.appName}] Outputs Dir: ${env.outputDir} (Range streaming enabled)`);
  console.log(
    `[${health.appName}] NVIDIA NIM Configured: ${health.nvidia.configured} (${health.nvidia.keyPreview})`
  );
  console.log(
    `[${health.appName}] Video Diffusion: active=[${
      health.videoDiffusion.activeEngines.join(', ') || 'none'
    }] | allowStaticFallback=${health.videoDiffusion.allowStaticFfmpegFallback}`
  );
  console.log(
    `[${health.appName}] Engines: ffmpeg=${health.engines.ffmpeg.available} | ffprobe=${health.engines.ffprobe.available} | tts=${health.engines.ttsBackend}`
  );
});

// Allow long 1080p/4K renders and SSE streams without premature HTTP socket termination
server.requestTimeout = 600_000;
server.headersTimeout = 605_000;
server.keepAliveTimeout = 65_000;
