import express, { type Request, type Response } from 'express';
import multer from 'multer';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  getEnv,
  getProviderHealthAsync,
  resetComfyProbeCache,
  saveRuntimeBackendsConfig,
} from '../config/env.ts';
import {
  type CameraMovement,
  type SpeedMode,
  type TransitionType,
  type VideoRestyleKey,
  TTS_SPEAKER_PROFILES,
  applyVideoRestyle,
  compositeMaskedInpaint,
  concatClipsSeamless,
  editImageWithFfmpeg,
  expandVideoOutpaint,
  extractLastFrame,
  extractVideoFrames,
  filePathToOutputUrl,
  generateProceduralSfx,
  generateTtsAudio,
  muxAudioOntoVideo,
  probeMedia,
  renderLipSyncAvatar,
  resolveMediaToLocalFile,
  stitchClipsWithXfade,
  upscaleMedia,
} from '../services/ffmpegStudio.ts';
import { loadChainCheckpoint, runVideoChain } from '../services/videoChainEngine.ts';
import {
  type ReferenceAttachment,
  analyzeReferencesWithSuperVL,
  chatWithCoDirector,
  generateKeyframeWithHfFallback,
  generateNvidiaImage,
  generateVideoSegmentFromKeyframe,
  planDirectorShots,
  sanitizePrompt,
} from '../services/nvidiaClient.ts';
import { type MediaAsset, type StudioJob, jobManager } from '../services/jobManager.ts';
import { type WorldActionKey, worldR2Engine } from '../services/worldR2Engine.ts';
import { VIBEMV_STYLES, generateVibeMusicVideo } from '../services/vibeMvEngine.ts';
import { generateCatalogAdsBatch, remakeReferenceAdVideo } from '../services/growthEngine.ts';
import {
  type CanvasEdge,
  type CanvasNode,
  type ProjectMemoryContext,
  executeCanvasGraph,
} from '../services/canvasRunner.ts';
import { IMAGE_TEMPLATES, VIDEO_TEMPLATES } from '../services/templateCatalog.ts';

function buildMulter() {
  const env = getEnv();
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(env.uploadsDir, { recursive: true });
      cb(null, env.uploadsDir);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
      cb(null, `up_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  });
  return multer({ storage, limits: { fileSize: 250 * 1024 * 1024 } });
}

function getUploadedFiles(req: Request): Express.Multer.File[] {
  const anyReq = req as Request & { files?: Express.Multer.File[] | Record<string, Express.Multer.File[]> };
  if (Array.isArray(anyReq.files)) return anyReq.files;
  if (anyReq.files && typeof anyReq.files === 'object') {
    return Object.values(anyReq.files).flat();
  }
  return [];
}

function findUploadedFile(req: Request, fieldNames: string[]): Express.Multer.File | undefined {
  const files = getUploadedFiles(req);
  for (const name of fieldNames) {
    const found = files.find((f) => f.fieldname === name);
    if (found) return found;
  }
  return undefined;
}

function parseBool(val: unknown, defaultVal: boolean): boolean {
  if (val === undefined || val === null || val === '') return defaultVal;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return !['false', '0', 'no'].includes(val.toLowerCase());
  return Boolean(val);
}

function parseJsonField<T>(val: unknown, fallback: T): T {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val !== 'string') return val as T;
  try {
    return JSON.parse(val) as T;
  } catch {
    return fallback;
  }
}

function shouldWait(req: Request): boolean {
  const asyncParam = req.query.async ?? req.body?.async;
  return !parseBool(asyncParam, false);
}

function formatErrorPayload(err: unknown): { error: string; details: string } {
  const message = err instanceof Error ? err.message : String(err || 'Internal server error');
  const details =
    err instanceof Error && err.stack
      ? err.stack.split('\n').slice(0, 4).join(' | ')
      : message;
  return { error: message, details };
}

function safeHandler(
  fn: (req: Request, res: Response) => Promise<void> | void
): express.RequestHandler {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err: unknown) {
      const payload = formatErrorPayload(err);
      console.error(`[API v2] Unhandled route error on ${req.method} ${req.originalUrl}:`, err);
      if (!res.headersSent) {
        res.status(500).json(payload);
      }
    }
  };
}

function parseAllowStaticFallback(body: Record<string, unknown>): boolean {
  const raw =
    body.allowStaticFallback ?? body.storyboardPreview ?? body.allowStaticFfmpegFallback;
  return parseBool(raw, getEnv().allowStaticFfmpegFallback);
}

function sendJobResponse(req: Request, res: Response, job: StudioJob): void {
  if (job.status === 'failed') {
    const errMsg = job.error || 'Studio render pipeline failed';
    const errorCode =
      typeof job.metadata?.errorCode === 'string' ? job.metadata.errorCode : undefined;
    const statusCode =
      errorCode === 'HF_ZEROGPU_QUOTA_EXCEEDED'
        ? 429
        : errorCode === 'NO_VIDEO_DIFFUSION_BACKEND'
        ? 503
        : 500;
    res.status(statusCode).json({
      ...job,
      jobId: job.id,
      error: errMsg,
      errorCode,
      details: errMsg,
    });
    return;
  }
  const statusCode = shouldWait(req) ? 200 : 202;
  res.status(statusCode).json({
    ...job,
    jobId: job.id,
  });
}

export function createApiV2Router(): express.Router {
  const router = express.Router();
  const upload = buildMulter();

  const post = (
    routePath: string,
    ...handlers: Array<express.RequestHandler | ((req: Request, res: Response) => Promise<void> | void)>
  ) => {
    const wrapped: express.RequestHandler[] = handlers.map((h) => {
      if (h.length >= 3) {
        return (req: Request, res: Response, next: express.NextFunction) => {
          try {
            const ret = (h as express.RequestHandler)(req, res, (err?: unknown) => {
              if (err) {
                const payload = formatErrorPayload(err);
                const status =
                  (err as { code?: string })?.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
                console.error(`[API v2] Middleware error on ${req.method} ${req.originalUrl}:`, err);
                if (!res.headersSent) {
                  res.status(status).json(payload);
                }
                return;
              }
              next();
            });
            if (ret && typeof (ret as unknown as Promise<unknown>).catch === 'function') {
              (ret as unknown as Promise<unknown>).catch((err: unknown) => {
                console.error(`[API v2] Async middleware error on ${req.method} ${req.originalUrl}:`, err);
                if (!res.headersSent) {
                  res.status(500).json(formatErrorPayload(err));
                }
              });
            }
          } catch (err: unknown) {
            console.error(`[API v2] Sync middleware error on ${req.method} ${req.originalUrl}:`, err);
            if (!res.headersSent) {
              res.status(500).json(formatErrorPayload(err));
            }
          }
        };
      }
      return safeHandler(h as (req: Request, res: Response) => Promise<void> | void);
    });
    router.post(routePath, ...wrapped);
  };

  // =========================================================================
  // HEALTH, PROVIDERS, TEMPLATES, SPEAKERS, UPLOAD, JOBS
  // =========================================================================
  router.get('/health', (_req: Request, res: Response) => {
    const env = getEnv();
    res.json({
      status: 'ok',
      appName: env.appName,
      unrestricted: true,
      watermarks: false,
      timestamp: new Date().toISOString(),
    });
  });

  router.get(
    '/providers',
    safeHandler(async (_req: Request, res: Response) => {
      res.json(await getProviderHealthAsync());
    })
  );

  router.get('/colab-notebook', (_req: Request, res: Response) => {
    const notebookPath = path.resolve(process.cwd(), 'colab', 'cinegen_comfyui_wan21.ipynb');
    if (!fs.existsSync(notebookPath)) {
      res.status(404).json({ error: 'Colab notebook not found at colab/cinegen_comfyui_wan21.ipynb' });
      return;
    }
    res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="cinegen_comfyui_wan21.ipynb"');
    res.sendFile(notebookPath);
  });

  post('/settings/backends', async (req: Request, res: Response) => {
    const body = (req.body || {}) as {
      comfyuiUrl?: unknown;
      modalVideoUrl?: unknown;
      hfToken?: unknown;
      falKey?: unknown;
      replicateToken?: unknown;
    };

    const { updatedKeys } = saveRuntimeBackendsConfig({
      comfyuiUrl: body.comfyuiUrl,
      modalVideoUrl: body.modalVideoUrl,
      hfToken: body.hfToken,
      falKey: body.falKey,
      replicateToken: body.replicateToken,
    });
    if (updatedKeys.includes('COMFYUI_URL')) {
      resetComfyProbeCache();
    }

    const refreshed = await getProviderHealthAsync();
    res.json({
      ...refreshed,
      ok: true,
      updatedKeys,
    });
  });

  router.get('/templates', (_req: Request, res: Response) => {
    res.json({
      videoTemplates: VIDEO_TEMPLATES,
      imageTemplates: IMAGE_TEMPLATES,
      vibeMvStyles: VIBEMV_STYLES,
    });
  });

  router.get('/audio/speakers', (_req: Request, res: Response) => {
    res.json({ speakers: TTS_SPEAKER_PROFILES });
  });

  router.get('/mv/styles', (_req: Request, res: Response) => {
    res.json({ styles: VIBEMV_STYLES });
  });

  post('/upload', upload.any(), (req: Request, res: Response) => {
    const files = getUploadedFiles(req);
    if (files.length === 0) {
      res.status(400).json({ error: 'No files uploaded' });
      return;
    }
    const uploaded = files.map((f) => ({
      fieldName: f.fieldname,
      originalName: f.originalname,
      mimeType: f.mimetype,
      size: f.size,
      filePath: f.path,
      url: filePathToOutputUrl(f.path),
    }));
    res.json({ files: uploaded, primary: uploaded[0] });
  });

  router.get('/jobs', (req: Request, res: Response) => {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    res.json({ jobs: jobManager.listJobs(limit) });
  });

  router.get('/jobs/:id', (req: Request, res: Response) => {
    const job = jobManager.getJob(String(req.params.id));
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    res.json(job);
  });

  router.get('/jobs/:id/stream', (req: Request, res: Response) => {
    jobManager.subscribeSse(String(req.params.id), res);
  });

  post('/jobs/:id/resume', async (req: Request, res: Response) => {
    const jobId = String(req.params.id);
    const job = jobManager.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Job not found: ${jobId}` });
      return;
    }
    if (job.status === 'running') {
      sendJobResponse(req, res, job);
      return;
    }

    const checkpoint = await loadChainCheckpoint(jobId);
    if (!checkpoint) {
      res.status(400).json({
        error: `No resumable film checkpoint found for job ${jobId} (expected outputs/films/${jobId}/checkpoint.json)`,
      });
      return;
    }

    const allowStaticFallback =
      req.body?.allowStaticFallback !== undefined
        ? parseAllowStaticFallback(req.body || {})
        : checkpoint.allowStaticFallback;

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const result = await runVideoChain(
          {
            jobId: job.id,
            mode: checkpoint.mode,
            prompt: checkpoint.prompt,
            requestedDuration: checkpoint.requestedDuration,
            aspectRatio: checkpoint.aspectRatio,
            resolution: checkpoint.resolution,
            speedMode: checkpoint.speedMode,
            camera: checkpoint.camera,
            motionStrength: checkpoint.motionStrength,
            multiShot: checkpoint.multiShot,
            nativeAudio: checkpoint.nativeAudio,
            vfx: checkpoint.vfx,
            restyle: checkpoint.restyle,
            styleNotes: checkpoint.styleNotes,
            visualAnchors: checkpoint.visualAnchors,
            projectMemory: checkpoint.projectMemory,
            model: checkpoint.model,
            imageModel: checkpoint.imageModel,
            initialImagePath: checkpoint.initialImagePath,
            initialImageUrl: checkpoint.initialImageUrl,
            allowStaticFallback,
            report,
          },
          checkpoint
        );

        return {
          outputUrl: result.url,
          thumbnailUrl: result.thumbnailUrl,
          renderBackend: result.renderBackend,
          assets: [
            {
              url: result.url,
              filePath: result.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              label: result.partial
                ? `${result.plan.title} (Partial ${result.completedDuration.toFixed(1)}s / ${result.requestedDuration}s)`
                : result.plan.title,
              aspectRatio: checkpoint.aspectRatio,
              resolution: checkpoint.resolution,
              duration: result.duration,
              width: result.width,
              height: result.height,
            },
          ],
          metadata: {
            plan: result.plan,
            aspectRatio: checkpoint.aspectRatio,
            resolution: checkpoint.resolution,
            durationSec: checkpoint.requestedDuration,
            requestedDuration: result.requestedDuration,
            completedDuration: result.completedDuration,
            nativeAudio: checkpoint.nativeAudio,
            speedMode: checkpoint.speedMode,
            hasAudio: result.hasAudio,
            audioCodec: result.audioCodec,
            spaceId: result.spaceId,
            filmDir: result.filmDir,
            clips: result.clips.map((c) => ({
              index: c.index,
              url: c.url,
              duration: c.duration,
              renderBackend: c.renderBackend,
              spaceId: c.spaceId,
            })),
            partial: result.partial,
            resumable: result.resumable,
            statusNote: result.statusNote,
            renderTimeSec: result.renderTimeSec,
            providerAttempts: result.providerAttempts,
            resumedAt: new Date().toISOString(),
          },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 1. TEXT-TO-VIDEO (Single-Shot, Multi-Shot, Chained Long-Form 1s-180s, Batch)
  // =========================================================================
  post('/video/text', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const prompt = String(body.prompt || '').trim();
    if (!prompt) {
      res.status(400).json({ error: 'prompt is required' });
      return;
    }

    const model = String(body.model || 'cinegen-v6');
    const aspectRatio = String(body.aspectRatio || '16:9');
    const speedMode: SpeedMode =
      String(body.speedMode ?? body.speed ?? 'turbo').toLowerCase() === 'quality'
        ? 'quality'
        : 'turbo';
    const resolution = String(body.resolution || (speedMode === 'turbo' ? '720p' : '1080p'));
    const durationSec = Math.max(1, Math.min(180, Number(body.durationSec ?? body.duration) || 5));
    const camera = (body.camera as CameraMovement) || 'slow-push-in';
    const multiShot = parseBool(body.multiShot, false);
    const nativeAudio = parseBool(body.nativeAudio ?? body.audio, true);
    const batchCount = Math.max(1, Number(body.batchCount ?? body.batch) || 1);
    const vfx = body.vfx ? String(body.vfx) : undefined;
    const styleNotes = body.styleNotes ? String(body.styleNotes) : undefined;
    const projectMemory = body.projectMemory ? String(body.projectMemory) : undefined;
    const imageModel = body.imageModel ? String(body.imageModel) : undefined;
    const webhookUrl = body.webhookUrl ? String(body.webhookUrl) : undefined;
    const allowStaticFallback = parseAllowStaticFallback(body);

    const storyboardFile = findUploadedFile(req, ['storyboard', 'storyboardImage']);
    const storyboardInput = storyboardFile?.path || (body.storyboardImage ? String(body.storyboardImage) : undefined);

    const job = jobManager.createJob({
      kind: 'video-text',
      title: `${model.toUpperCase()} • ${prompt.slice(0, 46)}`,
      prompt,
      model,
      webhookUrl,
      metadata: {
        aspectRatio,
        resolution,
        durationSec,
        requestedDuration: durationSec,
        speedMode,
        camera,
        multiShot,
        nativeAudio,
        batchCount,
        vfx,
      },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        let visualAnchors = '';
        if (storyboardInput) {
          report(6, 'Analyzing uploaded Storyboard grid with Nemotron Super VL...');
          const sbPath = await resolveMediaToLocalFile(storyboardInput, 'storyboard', 'png');
          const vl = await analyzeReferencesWithSuperVL({
            attachments: [{ role: 'storyboard', filePath: sbPath }],
            instruction: `Deconstruct this storyboard panel/grid into clear cinematic shot continuity cues for: ${prompt}`,
          });
          visualAnchors = vl.summary;
        }

        const assets: MediaAsset[] = [];
        let primaryUrl = '';
        let primaryThumb = '';
        let renderBackend = 'ltx-2-3';
        let lastResult: Awaited<ReturnType<typeof runVideoChain>> | null = null;

        for (let b = 0; b < batchCount; b++) {
          const takeStart = Math.round(5 + (b / batchCount) * 90);
          const takeSpan = Math.max(10, Math.round(90 / batchCount));
          const takePrompt = batchCount > 1 ? `${prompt} (Cinematic variation ${b + 1})` : prompt;

          const result = await runVideoChain({
            jobId: job.id,
            filmSubdir: b === 0 ? undefined : `take_${b + 1}`,
            mode: 'text',
            prompt: takePrompt,
            requestedDuration: durationSec,
            aspectRatio,
            resolution,
            speedMode,
            camera,
            multiShot,
            nativeAudio,
            vfx,
            styleNotes,
            visualAnchors,
            projectMemory,
            model,
            imageModel,
            allowStaticFallback,
            report,
            progressStart: takeStart,
            progressSpan: takeSpan,
          });

          lastResult = result;
          renderBackend = result.renderBackend;

          if (!primaryUrl) {
            primaryUrl = result.url;
            primaryThumb = result.thumbnailUrl;
          }

          assets.push({
            url: result.url,
            filePath: result.filePath,
            mimeType: 'video/mp4',
            type: 'video',
            label:
              batchCount > 1
                ? `Take ${b + 1}${result.partial ? ` (Partial ${result.completedDuration.toFixed(1)}s)` : ''}`
                : result.partial
                ? `${result.plan.title} (Partial ${result.completedDuration.toFixed(1)}s / ${durationSec}s)`
                : result.plan.title,
            aspectRatio,
            resolution,
            duration: result.duration,
            width: result.width,
            height: result.height,
          });
        }

        return {
          outputUrl: primaryUrl,
          thumbnailUrl: primaryThumb,
          renderBackend,
          assets,
          metadata: {
            plan: lastResult?.plan,
            aspectRatio,
            resolution,
            durationSec,
            requestedDuration: durationSec,
            completedDuration: lastResult?.completedDuration ?? durationSec,
            nativeAudio,
            speedMode,
            batchCount,
            hasAudio: lastResult?.hasAudio,
            audioCodec: lastResult?.audioCodec,
            spaceId: lastResult?.spaceId,
            filmDir: lastResult?.filmDir,
            clips: lastResult?.clips.map((c) => ({
              index: c.index,
              url: c.url,
              duration: c.duration,
              renderBackend: c.renderBackend,
              spaceId: c.spaceId,
            })),
            partial: lastResult?.partial ?? false,
            resumable: lastResult?.resumable ?? false,
            statusNote: lastResult?.statusNote,
            renderTimeSec: lastResult?.renderTimeSec,
            providerAttempts: lastResult?.providerAttempts,
          },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 2. IMAGE-TO-VIDEO (Chained Duration Enforcement 1s-180s + Resumable)
  // =========================================================================
  post('/video/image', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const imgFile = findUploadedFile(req, ['image', 'file', 'startImage']);
    const imageInput = imgFile?.path || (body.image ? String(body.image) : '');
    if (!imageInput) {
      res.status(400).json({ error: 'image file or URL/base64 is required' });
      return;
    }

    const prompt = String(body.prompt || 'Bring this frame to life with smooth cinematic motion');
    const model = String(body.model || 'cinegen-v6');
    const aspectRatio = String(body.aspectRatio || '16:9');
    const speedMode: SpeedMode =
      String(body.speedMode ?? body.speed ?? 'turbo').toLowerCase() === 'quality'
        ? 'quality'
        : 'turbo';
    const resolution = String(body.resolution || (speedMode === 'turbo' ? '720p' : '1080p'));
    const durationSec = Math.max(1, Math.min(180, Number(body.durationSec ?? body.duration) || 5));
    const camera = (body.camera as CameraMovement) || 'slow-push-in';
    const motionStrength = Math.max(0.1, Math.min(1.5, Number(body.motionStrength) || 0.7));
    const nativeAudio = parseBool(body.nativeAudio ?? body.audio, true);
    const vfx = body.vfx ? String(body.vfx) : undefined;
    const allowStaticFallback = parseAllowStaticFallback(body);

    const job = jobManager.createJob({
      kind: 'video-image',
      title: `I2V • ${prompt.slice(0, 44)}`,
      prompt,
      model,
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: {
        aspectRatio,
        resolution,
        durationSec,
        requestedDuration: durationSec,
        speedMode,
        camera,
        motionStrength,
        nativeAudio,
      },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(6, 'Loading source keyframe...');
        const localPath = await resolveMediaToLocalFile(imageInput, 'i2v_src', 'png');
        const localUrl = filePathToOutputUrl(localPath);

        const result = await runVideoChain({
          jobId: job.id,
          mode: 'image',
          prompt,
          requestedDuration: durationSec,
          aspectRatio,
          resolution,
          speedMode,
          camera,
          motionStrength,
          multiShot: false,
          nativeAudio,
          vfx,
          model,
          initialImagePath: localPath,
          initialImageUrl: localUrl,
          allowStaticFallback,
          report,
          progressStart: 10,
          progressSpan: 86,
        });

        return {
          outputUrl: result.url,
          thumbnailUrl: result.thumbnailUrl || localUrl,
          renderBackend: result.renderBackend,
          assets: [
            {
              url: result.url,
              filePath: result.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              label: result.partial
                ? `I2V (Partial ${result.completedDuration.toFixed(1)}s / ${durationSec}s)`
                : result.plan.title,
              aspectRatio,
              resolution,
              duration: result.duration,
              width: result.width,
              height: result.height,
            },
          ],
          metadata: {
            plan: result.plan,
            aspectRatio,
            resolution,
            durationSec,
            requestedDuration: durationSec,
            completedDuration: result.completedDuration,
            nativeAudio,
            speedMode,
            hasAudio: result.hasAudio,
            audioCodec: result.audioCodec,
            spaceId: result.spaceId,
            filmDir: result.filmDir,
            clips: result.clips.map((c) => ({
              index: c.index,
              url: c.url,
              duration: c.duration,
              renderBackend: c.renderBackend,
              spaceId: c.spaceId,
            })),
            partial: result.partial,
            resumable: result.resumable,
            statusNote: result.statusNote,
            renderTimeSec: result.renderTimeSec,
            providerAttempts: result.providerAttempts,
          },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 3. FIRST & LAST FRAME TO VIDEO
  // =========================================================================
  post('/video/first-last', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const firstFile = findUploadedFile(req, ['firstFrame', 'startFrame']);
    const lastFile = findUploadedFile(req, ['lastFrame', 'endFrame']);
    const firstInput = firstFile?.path || String(body.firstFrame || body.startFrame || '');
    const lastInput = lastFile?.path || String(body.lastFrame || body.endFrame || '');

    if (!firstInput || !lastInput) {
      res.status(400).json({ error: 'Both firstFrame and lastFrame are required' });
      return;
    }

    const prompt = String(body.prompt || 'Seamless cinematic transition from start frame to end frame');
    const aspectRatio = String(body.aspectRatio || '16:9');
    const resolution = String(body.resolution || '1080p');
    const durationSec = Math.max(2, Math.min(15, Number(body.durationSec ?? body.duration) || 6));
    const nativeAudio = parseBool(body.nativeAudio ?? body.audio, true);
    const allowStaticFallback = parseAllowStaticFallback(body);

    const job = jobManager.createJob({
      kind: 'video-first-last',
      title: `First-Last Bridge • ${prompt.slice(0, 38)}`,
      prompt,
      model: String(body.model || 'cinegen-v6'),
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(15, 'Resolving start and end keyframes...');
        const firstPath = await resolveMediaToLocalFile(firstInput, 'fl_first', 'png');
        const lastPath = await resolveMediaToLocalFile(lastInput, 'fl_last', 'png');

        report(32, 'Analyzing start & end frames with Super VL to synthesize midpoint bridge...');
        const vl = await analyzeReferencesWithSuperVL({
          attachments: [
            { role: 'environment', filePath: firstPath, label: 'Start Frame' },
            { role: 'environment', filePath: lastPath, label: 'End Frame' },
          ],
          instruction: `Describe the exact visual midpoint frame smoothly bridging the Start Frame into the End Frame. Direction: ${prompt}`,
        });

        const midImage = await generateKeyframeWithHfFallback({
          prompt: sanitizePrompt(
            `Cinematic transitional midpoint frame bridging smoothly: ${prompt}. ${vl.summary}`,
            740
          ),
          aspectRatio,
          resolution,
          prefix: 'fl_mid',
        });

        const segDur = Math.max(1.5, durationSec / 3);
        report(55, 'Synthesizing start, bridge, and end motion segments...');
        const c1 = await generateVideoSegmentFromKeyframe({
          prompt,
          keyframePath: firstPath,
          keyframeUrl: filePathToOutputUrl(firstPath),
          durationSec: segDur,
          aspectRatio,
          resolution,
          camera: 'slow-push-in',
          audioCue: nativeAudio ? prompt : undefined,
          outputPrefix: 'fl_c1',
          allowStaticFallback,
        });
        const c2 = await generateVideoSegmentFromKeyframe({
          prompt: midImage.sanitizedPrompt,
          keyframePath: midImage.filePath,
          keyframeUrl: midImage.url,
          durationSec: segDur,
          aspectRatio,
          resolution,
          camera: 'handheld-tracking',
          audioCue: nativeAudio ? prompt : undefined,
          outputPrefix: 'fl_c2',
          allowStaticFallback,
        });
        const c3 = await generateVideoSegmentFromKeyframe({
          prompt,
          keyframePath: lastPath,
          keyframeUrl: filePathToOutputUrl(lastPath),
          durationSec: segDur,
          aspectRatio,
          resolution,
          camera: 'pull-out',
          audioCue: nativeAudio ? prompt : undefined,
          outputPrefix: 'fl_c3',
          allowStaticFallback,
        });

        report(85, 'Bridging clips with smooth dissolve transitions...');
        const stitched = await stitchClipsWithXfade(
          [c1.filePath, c2.filePath, c3.filePath],
          ['dissolve', 'dissolve'],
          aspectRatio,
          resolution,
          'fl_master'
        );

        return {
          outputUrl: stitched.url,
          thumbnailUrl: filePathToOutputUrl(firstPath),
          renderBackend: c1.renderBackend,
          assets: [
            {
              url: stitched.url,
              filePath: stitched.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: stitched.duration,
              width: stitched.width,
              height: stitched.height,
            },
          ],
          metadata: { midpointUrl: midImage.url, bridgeSummary: vl.summary },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 4. REFERENCE-TO-VIDEO / FUSION (up to 10 ref images + up to 2 ref videos)
  // =========================================================================
  post('/video/fusion', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const prompt = String(body.prompt || '').trim();
    if (!prompt) {
      res.status(400).json({ error: 'prompt is required for Reference Fusion' });
      return;
    }

    const rawRefs = parseJsonField<
      Array<{ role?: string; label?: string; url?: string; data?: string; isVideo?: boolean }>
    >(body.references, []);
    const uploadedFiles = getUploadedFiles(req);

    const aspectRatio = String(body.aspectRatio || '16:9');
    const resolution = String(body.resolution || '1080p');
    const durationSec = Math.max(1, Math.min(15, Number(body.durationSec ?? body.duration) || 6));
    const camera = (body.camera as CameraMovement) || 'slow-push-in';
    const nativeAudio = parseBool(body.nativeAudio ?? body.audio, true);
    const model = String(body.model || 'cinegen-v6');
    const allowStaticFallback = parseAllowStaticFallback(body);

    const job = jobManager.createJob({
      kind: 'video-fusion',
      title: `Fusion • ${prompt.slice(0, 44)}`,
      prompt,
      model,
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(12, 'Resolving reference images (up to 10) and reference videos (up to 2)...');
        const attachments: ReferenceAttachment[] = [];

        for (const f of uploadedFiles) {
          const isVid = f.mimetype.startsWith('video/') || /\.(mp4|mov|webm|mkv)$/i.test(f.originalname);
          attachments.push({
            role: (isVid ? 'video' : 'character') as ReferenceAttachment['role'],
            filePath: f.path,
            isVideo: isVid,
            label: f.originalname,
          });
        }

        for (const r of rawRefs) {
          const src = r.url || r.data;
          if (!src) continue;
          const isVid = Boolean(r.isVideo) || r.role === 'video' || /\.mp4($|\?)/i.test(src);
          const local = await resolveMediaToLocalFile(src, 'fusion_ref', isVid ? 'mp4' : 'png');
          attachments.push({
            role: (r.role as ReferenceAttachment['role']) || (isVid ? 'video' : 'character'),
            filePath: local,
            isVideo: isVid,
            label: r.label,
          });
        }

        report(32, `Extracting visual anchors across ${attachments.length} references via Super VL...`);
        const vl = await analyzeReferencesWithSuperVL({
          attachments,
          instruction: `Fuse all attached character, outfit, product, prop, environment, and video references into strict visual continuity anchors for this scene: ${prompt}`,
        });

        report(52, 'Directing multi-shot fusion plan...');
        const plan = await planDirectorShots({
          prompt,
          durationSec,
          multiShot: parseBool(body.multiShot, true),
          camera,
          visualAnchors: vl.summary,
          modelPreset: model,
        });

        const shotPaths: string[] = [];
        let thumbUrl = '';
        let renderBackend = 'storyboard-preview';

        for (let i = 0; i < plan.shots.length; i++) {
          const shot = plan.shots[i];
          report(60 + Math.round((i / plan.shots.length) * 28), `Rendering fused shot ${i + 1}/${plan.shots.length}...`);
          const clip = await generateVideoSegmentFromKeyframe({
            prompt: sanitizePrompt(`${shot.keyframePrompt}. Anchors: ${vl.summary}`, 750),
            durationSec: shot.durationSec,
            aspectRatio,
            resolution,
            camera: shot.camera || camera,
            audioCue: nativeAudio ? shot.audioCue : undefined,
            outputPrefix: `fusion_s${i}`,
            allowStaticFallback,
          });
          shotPaths.push(clip.filePath);
          if (!thumbUrl) thumbUrl = clip.thumbnailUrl;
          renderBackend = clip.renderBackend;
        }

        const stitched = await stitchClipsWithXfade(
          shotPaths,
          plan.shots.slice(0, -1).map((s) => s.transitionToNext),
          aspectRatio,
          resolution,
          'fusion_master'
        );

        return {
          outputUrl: stitched.url,
          thumbnailUrl: thumbUrl,
          renderBackend,
          assets: [
            {
              url: stitched.url,
              filePath: stitched.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: stitched.duration,
              width: stitched.width,
              height: stitched.height,
            },
          ],
          metadata: {
            referenceCount: attachments.length,
            analyzedFrames: vl.analyzedFrames,
            visualAnchors: vl.summary,
          },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 5. MULTI-TRANSITION VIDEO (2 to 8 ordered keyframes/clips)
  // =========================================================================
  post('/video/transition', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const segments = parseJsonField<
      Array<{
        media?: string;
        prompt?: string;
        durationSec?: number;
        camera?: CameraMovement;
        transition?: TransitionType;
      }>
    >(body.segments, []);

    if (segments.length < 2 || segments.length > 8) {
      res.status(400).json({ error: 'segments must contain between 2 and 8 ordered keyframes/clips' });
      return;
    }

    const aspectRatio = String(body.aspectRatio || '16:9');
    const resolution = String(body.resolution || '1080p');
    const nativeAudio = parseBool(body.nativeAudio ?? body.audio, true);
    const allowStaticFallback = parseAllowStaticFallback(body);

    const job = jobManager.createJob({
      kind: 'video-transition',
      title: `Multi-Transition (${segments.length} segments)`,
      prompt: segments.map((s) => s.prompt || '').filter(Boolean).join(' -> '),
      model: String(body.model || 'cinegen-v6'),
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const clipPaths: string[] = [];
        const transitions: TransitionType[] = [];
        let thumbUrl = '';
        let renderBackend = 'storyboard-preview';

        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          report(10 + Math.round((i / segments.length) * 72), `Rendering transition segment ${i + 1}/${segments.length}...`);
          const segDur = Math.max(1, Math.min(10, Number(seg.durationSec) || 3));
          let kfPath: string | undefined;
          let kfUrl: string | undefined;

          if (seg.media) {
            const local = await resolveMediaToLocalFile(seg.media, `trans_m${i}`, 'png');
            if (/\.(mp4|mov|webm)$/i.test(local)) {
              clipPaths.push(local);
              if (i < segments.length - 1) transitions.push(seg.transition || 'dissolve');
              continue;
            }
            kfPath = local;
            kfUrl = filePathToOutputUrl(local);
          }

          const clip = await generateVideoSegmentFromKeyframe({
            prompt: seg.prompt || `Cinematic sequence segment ${i + 1}`,
            keyframePath: kfPath,
            keyframeUrl: kfUrl,
            durationSec: segDur,
            aspectRatio,
            resolution,
            camera: seg.camera || 'slow-push-in',
            audioCue: nativeAudio ? seg.prompt || 'cinematic transition pad' : undefined,
            outputPrefix: `trans_s${i}`,
            allowStaticFallback,
          });
          clipPaths.push(clip.filePath);
          if (!thumbUrl) thumbUrl = clip.thumbnailUrl;
          renderBackend = clip.renderBackend;
          if (i < segments.length - 1) transitions.push(seg.transition || 'dissolve');
        }

        report(88, 'Stitching multi-transition sequence via xfade...');
        const stitched = await stitchClipsWithXfade(
          clipPaths,
          transitions,
          aspectRatio,
          resolution,
          'transition_master'
        );

        return {
          outputUrl: stitched.url,
          thumbnailUrl: thumbUrl,
          renderBackend,
          assets: [
            {
              url: stitched.url,
              filePath: stitched.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: stitched.duration,
              width: stitched.width,
              height: stitched.height,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 6. ENDLESS VIDEO EXTENSION
  // =========================================================================
  post('/video/extend', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const videoInput = vidFile?.path || String(body.video || body.videoUrl || '');
    if (!videoInput) {
      res.status(400).json({ error: 'video file or URL is required' });
      return;
    }

    const prompt = String(body.prompt || 'Continue the action seamlessly with natural motion');
    const extendSec = Math.max(2, Math.min(15, Number(body.durationSec ?? body.extendSec) || 5));
    const camera = (body.camera as CameraMovement) || 'slow-push-in';
    const aspectRatio = String(body.aspectRatio || '16:9');
    const resolution = String(body.resolution || '1080p');
    const allowStaticFallback = parseAllowStaticFallback(body);

    const job = jobManager.createJob({
      kind: 'video-extend',
      title: `Extend +${extendSec}s • ${prompt.slice(0, 36)}`,
      prompt,
      model: String(body.model || 'cinegen-v6'),
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(15, 'Extracting final frame via ffmpeg (-sseof -0.1)...');
        const sourcePath = await resolveMediaToLocalFile(videoInput, 'extend_src', 'mp4');
        const info = await probeMedia(sourcePath);
        const lastFrame = await extractLastFrame(sourcePath);

        report(35, 'Analyzing final frame continuity with Super VL...');
        const vl = await analyzeReferencesWithSuperVL({
          attachments: [{ role: 'environment', filePath: lastFrame.filePath }],
          instruction: `Describe the exact visual state of this final frame so the next ${extendSec}s continues seamlessly. Continuation prompt: ${prompt}`,
        });

        report(58, 'Generating continuation segment...');
        const continuation = await generateVideoSegmentFromKeyframe({
          prompt: sanitizePrompt(`Seamless continuation: ${prompt}. Continuity: ${vl.summary}`, 740),
          durationSec: extendSec,
          aspectRatio,
          resolution,
          camera,
          audioCue: info.hasAudio ? prompt : undefined,
          outputPrefix: 'extend_seg',
          allowStaticFallback,
        });

        report(86, 'Concatenating original clip and continuation seamlessly...');
        const merged = await concatClipsSeamless(
          [sourcePath, continuation.filePath],
          aspectRatio,
          resolution,
          'extended_master'
        );

        return {
          outputUrl: merged.url,
          thumbnailUrl: lastFrame.url,
          renderBackend: continuation.renderBackend,
          assets: [
            {
              url: merged.url,
              filePath: merged.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: merged.duration,
              width: merged.width,
              height: merged.height,
            },
          ],
          metadata: { previousDuration: info.duration, extendedBy: extendSec, totalDuration: merged.duration },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 7. VIDEO EXPAND / OUTPAINT TO ANY ASPECT RATIO
  // =========================================================================
  post('/video/expand', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const videoInput = vidFile?.path || String(body.video || body.videoUrl || '');
    if (!videoInput) {
      res.status(400).json({ error: 'video file or URL is required' });
      return;
    }

    const aspectRatio = String(body.aspectRatio || '16:9');
    const resolution = String(body.resolution || '1080p');
    const prompt = String(body.prompt || 'Seamlessly outpaint matching surrounding environment and lighting');

    const job = jobManager.createJob({
      kind: 'video-expand',
      title: `Expand Outpaint -> ${aspectRatio}`,
      prompt,
      model: 'cinegen-v6',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(18, 'Sampling video frame for outpaint backdrop analysis...');
        const sourcePath = await resolveMediaToLocalFile(videoInput, 'expand_src', 'mp4');
        const frames = await extractVideoFrames(sourcePath, 1);

        const vl = await analyzeReferencesWithSuperVL({
          attachments: [{ role: 'environment', filePath: frames[0] }],
          instruction: `Describe the background environment, lighting, colors, and textures for wide outpaint extension: ${prompt}`,
        });

        report(52, 'Synthesizing matching wide outpaint backdrop...');
        const backdrop = await generateKeyframeWithHfFallback({
          prompt: sanitizePrompt(`Wide seamless environment outpaint backdrop matching scene: ${vl.summary}. ${prompt}`, 740),
          aspectRatio,
          resolution,
          prefix: 'expand_bg',
        });

        report(80, `Reframing video to ${aspectRatio} (${resolution})...`);
        const expanded = await expandVideoOutpaint(sourcePath, backdrop.filePath, aspectRatio, resolution);

        return {
          outputUrl: expanded.url,
          thumbnailUrl: backdrop.url,
          renderBackend: 'ffmpeg-outpaint',
          assets: [
            {
              url: expanded.url,
              filePath: expanded.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: expanded.duration,
              width: expanded.width,
              height: expanded.height,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 8. MODIFY VIDEO & SELECTIVE MASKING (INPAINT)
  // =========================================================================
  post('/video/modify', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const maskFile = findUploadedFile(req, ['mask', 'maskImage']);
    const videoInput = vidFile?.path || String(body.video || body.videoUrl || '');
    const maskInput = maskFile?.path || String(body.mask || body.maskDataUrl || '');
    const prompt = String(body.prompt || '').trim();

    if (!videoInput || !prompt) {
      res.status(400).json({ error: 'video and modification prompt are required' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'video-modify',
      title: `Mask Inpaint • ${prompt.slice(0, 40)}`,
      prompt,
      model: 'cinegen-v6',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(15, 'Extracting reference frame from video...');
        const sourcePath = await resolveMediaToLocalFile(videoInput, 'mod_src', 'mp4');
        const info = await probeMedia(sourcePath);
        const frames = await extractVideoFrames(sourcePath, 1);

        report(35, 'Analyzing scene lighting with Super VL...');
        const vl = await analyzeReferencesWithSuperVL({
          attachments: [{ role: 'environment', filePath: frames[0] }],
          instruction: `Describe the exact lighting, perspective, and color palette of this scene so the modified region ("${prompt}") blends naturally.`,
        });

        report(58, 'Generating inpaint replacement texture...');
        const aspect = info.height > info.width ? '9:16' : '16:9';
        const replacement = await generateKeyframeWithHfFallback({
          prompt: sanitizePrompt(`${prompt}. Matching scene lighting and camera lens: ${vl.summary}`, 740),
          aspectRatio: aspect,
          resolution: info.height >= 1080 ? '1080p' : info.height <= 544 ? '540p' : '720p',
          prefix: 'mod_rep',
        });

        if (maskInput) {
          report(82, 'Feather-compositing masked inpaint via alphamerge + overlay...');
          const maskPath = await resolveMediaToLocalFile(maskInput, 'mod_mask', 'png');
          const composited = await compositeMaskedInpaint({
            basePath: sourcePath,
            replacementPath: replacement.filePath,
            maskPath,
            isVideo: true,
            outputPrefix: 'video_inpaint',
          });
          return {
            outputUrl: composited.url,
            thumbnailUrl: replacement.url,
            renderBackend: 'ffmpeg-masked-inpaint',
            assets: [
              {
                url: composited.url,
                filePath: composited.filePath,
                mimeType: 'video/mp4',
                type: 'video',
                duration: composited.duration,
                width: composited.width,
                height: composited.height,
              },
            ],
          };
        }

        // Full-scene modification if no brush mask was drawn
        report(82, 'Rendering modified cinematic clip...');
        const clip = await generateVideoSegmentFromKeyframe({
          prompt: replacement.sanitizedPrompt,
          keyframePath: replacement.filePath,
          keyframeUrl: replacement.url,
          durationSec: Math.min(15, Math.max(2, info.duration)),
          aspectRatio: aspect,
          resolution: info.height >= 1080 ? '1080p' : '720p',
          camera: 'slow-push-in',
          outputPrefix: 'video_modified',
          allowStaticFallback: parseAllowStaticFallback(body),
        });

        return {
          outputUrl: clip.url,
          thumbnailUrl: replacement.url,
          renderBackend: clip.renderBackend,
          assets: [
            {
              url: clip.url,
              filePath: clip.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              duration: clip.duration,
              width: clip.width,
              height: clip.height,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 9. SUBJECT REPLACEMENT (SWAP)
  // =========================================================================
  post('/video/swap', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const subjFile = findUploadedFile(req, ['subject', 'subjectImage']);
    const maskFile = findUploadedFile(req, ['mask', 'maskImage']);

    const videoInput = vidFile?.path || String(body.video || body.videoUrl || '');
    const subjectInput = subjFile?.path || String(body.subject || body.subjectImage || '');
    const maskInput = maskFile?.path || String(body.mask || body.maskDataUrl || '');
    const prompt = String(body.prompt || 'Replace the primary subject seamlessly while preserving original background and lighting');

    if (!videoInput || !subjectInput) {
      res.status(400).json({ error: 'Both source video and replacement subject image are required' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'video-swap',
      title: `Subject Swap • ${prompt.slice(0, 38)}`,
      prompt,
      model: 'cinegen-v6',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(16, 'Extracting source video lighting and new subject identity...');
        const sourcePath = await resolveMediaToLocalFile(videoInput, 'swap_vid', 'mp4');
        const subjectPath = await resolveMediaToLocalFile(subjectInput, 'swap_subj', 'png');
        const info = await probeMedia(sourcePath);

        const vl = await analyzeReferencesWithSuperVL({
          attachments: [
            { role: 'video', filePath: sourcePath, isVideo: true, label: 'Original Scene' },
            { role: 'character', filePath: subjectPath, label: 'Replacement Subject' },
          ],
          instruction: `Describe how to place the Replacement Subject into the Original Scene while preserving exact background architecture, camera angle, and lighting. User note: ${prompt}`,
        });

        const aspect = info.height > info.width ? '9:16' : '16:9';
        report(52, 'Synthesizing lighting-matched swapped scene...');
        const swappedImg = await generateKeyframeWithHfFallback({
          prompt: sanitizePrompt(`${prompt}. ${vl.summary}`, 750),
          aspectRatio: aspect,
          resolution: info.height >= 1080 ? '1080p' : info.height <= 544 ? '540p' : '720p',
          prefix: 'swap_kf',
        });

        if (maskInput) {
          const maskPath = await resolveMediaToLocalFile(maskInput, 'swap_mask', 'png');
          const composited = await compositeMaskedInpaint({
            basePath: sourcePath,
            replacementPath: swappedImg.filePath,
            maskPath,
            isVideo: true,
            outputPrefix: 'subject_swap',
          });
          return {
            outputUrl: composited.url,
            thumbnailUrl: swappedImg.url,
            renderBackend: 'ffmpeg-subject-swap',
            assets: [
              {
                url: composited.url,
                filePath: composited.filePath,
                mimeType: 'video/mp4',
                type: 'video',
                duration: composited.duration,
                width: composited.width,
                height: composited.height,
              },
            ],
          };
        }

        const clip = await generateVideoSegmentFromKeyframe({
          prompt: swappedImg.sanitizedPrompt,
          keyframePath: swappedImg.filePath,
          keyframeUrl: swappedImg.url,
          durationSec: Math.min(15, Math.max(2, info.duration)),
          aspectRatio: aspect,
          resolution: info.height >= 1080 ? '1080p' : '720p',
          camera: 'handheld-tracking',
          outputPrefix: 'subject_swap',
          allowStaticFallback: parseAllowStaticFallback(body),
        });

        return {
          outputUrl: clip.url,
          thumbnailUrl: swappedImg.url,
          renderBackend: clip.renderBackend,
          assets: [
            {
              url: clip.url,
              filePath: clip.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              duration: clip.duration,
              width: clip.width,
              height: clip.height,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 10. MOTION CONTROL / MIMIC
  // =========================================================================
  post('/video/mimic', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const motionFile = findUploadedFile(req, ['motionVideo', 'referenceVideo', 'video']);
    const charFile = findUploadedFile(req, ['characterImage', 'image']);
    const motionInput = motionFile?.path || String(body.motionVideo || body.referenceVideo || '');
    const charInput = charFile?.path || String(body.characterImage || body.image || '');

    if (!motionInput || !charInput) {
      res.status(400).json({ error: 'Both motionVideo and characterImage are required' });
      return;
    }

    const prompt = String(body.prompt || 'Transfer choreography and body motion faithfully onto target character');
    const aspectRatio = String(body.aspectRatio || '9:16');
    const resolution = String(body.resolution || '720p');

    const job = jobManager.createJob({
      kind: 'video-mimic',
      title: `Motion Mimic • ${prompt.slice(0, 38)}`,
      prompt,
      model: 'wan2.2-animate',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(16, 'Sampling motion cadence frames from reference video...');
        const motionPath = await resolveMediaToLocalFile(motionInput, 'mimic_vid', 'mp4');
        const charPath = await resolveMediaToLocalFile(charInput, 'mimic_char', 'png');
        const info = await probeMedia(motionPath);

        report(38, 'Analyzing reference choreography & character anchors via Super VL...');
        const vl = await analyzeReferencesWithSuperVL({
          attachments: [
            { role: 'video', filePath: motionPath, isVideo: true, label: 'Reference Motion' },
            { role: 'character', filePath: charPath, label: 'Target Character' },
          ],
          instruction: `Analyze the exact body pose progression, dance/action energy, and camera rhythm of Reference Motion, and describe Target Character performing that motion. Extra direction: ${prompt}`,
        });

        const totalDur = Math.max(3, Math.min(15, Math.round(info.duration)));
        const beats = 2;
        const clips: string[] = [];
        let thumbUrl = filePathToOutputUrl(charPath);
        let renderBackend = 'storyboard-preview';
        const allowStaticFallback = parseAllowStaticFallback(body);

        for (let i = 0; i < beats; i++) {
          report(52 + i * 18, `Animating character motion phase ${i + 1}/${beats}...`);
          const clip = await generateVideoSegmentFromKeyframe({
            prompt: sanitizePrompt(
              `Action phase ${i + 1}: ${prompt}. Character performing choreography: ${vl.summary}`,
              740
            ),
            keyframePath: i === 0 ? charPath : undefined,
            keyframeUrl: i === 0 ? thumbUrl : undefined,
            durationSec: totalDur / beats,
            aspectRatio,
            resolution,
            camera: i === 0 ? 'handheld-tracking' : '360-orbit',
            motionStrength: 0.95,
            audioCue: info.hasAudio ? undefined : 'dance rhythm beat footsteps',
            outputPrefix: `mimic_p${i}`,
            allowStaticFallback,
          });
          clips.push(clip.filePath);
          renderBackend = clip.renderBackend;
        }

        report(88, 'Finalizing cadence-matched Motion Mimic output...');
        const stitched = await stitchClipsWithXfade(clips, ['dissolve'], aspectRatio, resolution, 'mimic_master');

        return {
          outputUrl: stitched.url,
          thumbnailUrl: thumbUrl,
          renderBackend,
          assets: [
            {
              url: stitched.url,
              filePath: stitched.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: stitched.duration,
              width: stitched.width,
              height: stitched.height,
            },
          ],
          metadata: { motionAnalysis: vl.summary },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 11. VIDEO RESTYLE (8 styles)
  // =========================================================================
  post('/video/restyle', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const videoInput = vidFile?.path || String(body.video || body.videoUrl || '');
    const style = (body.style as VideoRestyleKey) || '2d-anime';

    if (!videoInput) {
      res.status(400).json({ error: 'video file or URL is required' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'video-restyle',
      title: `Restyle -> ${style}`,
      prompt: `Restyle video into ${style}`,
      model: 'cinegen-v6',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: { style },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(25, `Applying ${style} artistic transfer pipeline...`);
        const sourcePath = await resolveMediaToLocalFile(videoInput, 'restyle_src', 'mp4');
        const restyled = await applyVideoRestyle(sourcePath, style, `restyle_${style}`);
        const previewFrames = await extractVideoFrames(restyled.filePath, 1);

        return {
          outputUrl: restyled.url,
          thumbnailUrl: previewFrames[0] ? filePathToOutputUrl(previewFrames[0]) : undefined,
          renderBackend: 'ffmpeg-video-restyle',
          assets: [
            {
              url: restyled.url,
              filePath: restyled.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              duration: restyled.duration,
              width: restyled.width,
              height: restyled.height,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 12. VIDEO UPSCALE (1080p & 4K Ultra HD)
  // =========================================================================
  post('/video/upscale', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const videoInput = vidFile?.path || String(body.video || body.videoUrl || '');
    if (!videoInput) {
      res.status(400).json({ error: 'video file or URL is required' });
      return;
    }

    const targetResolution: '1080p' | '4K' = String(body.resolution || '4K').toUpperCase() === '1080P' ? '1080p' : '4K';
    const sharpness = Number(body.sharpness ?? 0.8);
    const denoise = Number(body.denoise ?? 2.5);

    const job = jobManager.createJob({
      kind: 'video-upscale',
      title: `Upscale Video -> ${targetResolution}`,
      model: 'cinegen-upscale',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: { targetResolution, sharpness, denoise },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(20, `Upscaling video to ${targetResolution} (lanczos + hqdn3d + unsharp)...`);
        const sourcePath = await resolveMediaToLocalFile(videoInput, 'upscale_src', 'mp4');
        const up = await upscaleMedia({
          inputPath: sourcePath,
          targetResolution,
          isVideo: true,
          sharpness,
          denoise,
        });
        const frames = await extractVideoFrames(up.filePath, 1);

        return {
          outputUrl: up.url,
          thumbnailUrl: frames[0] ? filePathToOutputUrl(frames[0]) : undefined,
          renderBackend: 'ffmpeg-4k-upscale',
          assets: [
            {
              url: up.url,
              filePath: up.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              resolution: targetResolution,
              duration: up.duration,
              width: up.width,
              height: up.height,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 13. VIDEO TEMPLATES & COMMERCIAL MINI-APPS
  // =========================================================================
  post('/video/template', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const templateId = String(body.templateId || '');
    const template = VIDEO_TEMPLATES.find((t) => t.id === templateId);
    if (!template) {
      res.status(404).json({ error: `Template not found: ${templateId}` });
      return;
    }

    const photoFile = findUploadedFile(req, ['photo', 'image', 'file']);
    const photoInput = photoFile?.path || (body.photo || body.image ? String(body.photo || body.image) : undefined);
    const subjectNote = String(body.subject || body.prompt || 'charismatic lead subject').trim();
    const aspectRatio = String(body.aspectRatio || template.defaultAspectRatio);
    const resolution = String(body.resolution || '1080p');
    const durationSec = Math.max(2, Math.min(15, Number(body.durationSec) || template.defaultDurationSec));

    const job = jobManager.createJob({
      kind: 'video-template',
      title: `Template • ${template.name}`,
      prompt: subjectNote,
      model: 'cinegen-v6',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: { templateId: template.id, category: template.category },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        let subjectAnchor = subjectNote;
        if (photoInput) {
          report(22, 'Analyzing uploaded photo with Super VL for template transfer...');
          const photoPath = await resolveMediaToLocalFile(photoInput, 'tpl_photo', 'png');
          const vl = await analyzeReferencesWithSuperVL({
            attachments: [{ role: 'character', filePath: photoPath }],
            instruction: `Extract the exact person/product visual appearance from this photo so we can place them into the "${template.name}" video template.`,
          });
          subjectAnchor = `${subjectNote}. Visual subject: ${vl.summary}`;
        }

        const resolvedPrompt = sanitizePrompt(
          template.promptTemplate.replace('{{subject}}', subjectAnchor),
          740
        );

        report(55, `Rendering "${template.name}" (${aspectRatio}, ${resolution})...`);
        const clip = await generateVideoSegmentFromKeyframe({
          prompt: resolvedPrompt,
          durationSec,
          aspectRatio,
          resolution,
          camera: template.camera,
          vfx: template.vfx,
          restyle: template.restyle,
          audioCue: template.audioCue,
          outputPrefix: `tpl_${template.id}`,
          allowStaticFallback: parseAllowStaticFallback(body),
        });

        return {
          outputUrl: clip.url,
          thumbnailUrl: clip.thumbnailUrl,
          renderBackend: clip.renderBackend,
          assets: [
            {
              url: clip.url,
              filePath: clip.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              label: template.name,
              aspectRatio,
              resolution,
              duration: clip.duration,
              width: clip.width,
              height: clip.height,
            },
          ],
          metadata: { templateName: template.name, resolvedPrompt },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 14. CINEGEN R2 REAL-TIME INTERACTIVE WORLD
  // =========================================================================
  router.get('/world/r2/sessions', (_req: Request, res: Response) => {
    res.json({ sessions: worldR2Engine.listSessions() });
  });

  post('/world/r2/start', upload.any(), async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const prompt = String(body.prompt || '').trim();
      if (!prompt) {
        res.status(400).json({ error: 'prompt is required to start an R2 World session' });
        return;
      }
      const seedFile = findUploadedFile(req, ['seedImage', 'image', 'file']);
      const seedImage = seedFile?.path || (body.seedImage ? String(body.seedImage) : undefined);

      const session = await worldR2Engine.startSession({
        prompt,
        seedImage,
        aspectRatio: String(body.aspectRatio || '16:9'),
        resolution: String(body.resolution || '720p'),
        ambientAudio: parseBool(body.ambientAudio, true),
        stepDurationSec: Number(body.stepDurationSec) || 3,
        allowStaticFallback: parseAllowStaticFallback(body),
      });
      res.json(session);
    } catch (err: unknown) {
      res.status(500).json(formatErrorPayload(err));
    }
  });

  post('/world/r2/:sessionId/step', async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const result = await worldR2Engine.stepSession({
        sessionId: String(req.params.sessionId),
        action: (body.action as WorldActionKey) || 'forward',
        mutationPrompt: body.mutationPrompt ? String(body.mutationPrompt) : undefined,
        stepDurationSec: Number(body.stepDurationSec) || 3,
        allowStaticFallback: parseAllowStaticFallback(body),
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json(formatErrorPayload(err));
    }
  });

  post('/world/r2/:sessionId/export', async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    const resolution = req.body?.resolution ? String(req.body.resolution) : undefined;
    const job = jobManager.createJob({
      kind: 'world-r2-export',
      title: `R2 World Export • ${sessionId}`,
      model: 'cinegen-r2',
      webhookUrl: req.body?.webhookUrl ? String(req.body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(35, 'Stitching continuous R2 World session into master MP4...');
        const exported = await worldR2Engine.exportSession(sessionId, resolution);
        return {
          outputUrl: exported.url,
          thumbnailUrl: exported.thumbnailUrl,
          renderBackend: 'cinegen-r2-world+ffmpeg',
          assets: [
            {
              url: exported.url,
              filePath: exported.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              duration: exported.duration,
              width: exported.width,
              height: exported.height,
            },
          ],
          metadata: { sessionId, stepCount: exported.stepCount },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 15. AUDIO: LIP-SYNC & TALKING AVATARS, SFX GENERATOR, VIBEMV
  // =========================================================================
  post('/audio/lipsync', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const avatarFile = findUploadedFile(req, ['avatar', 'image', 'video', 'media']);
    const audioFile = findUploadedFile(req, ['audio', 'voice']);
    const mediaInput = avatarFile?.path || String(body.avatar || body.media || '');
    const audioInput = audioFile?.path || (body.audio ? String(body.audio) : undefined);
    const ttsText = String(body.ttsText || body.text || '').trim();
    const speakerId = String(body.speakerId || 'aria-cinema');
    const burnSubtitles = parseBool(body.burnSubtitles, true);
    const aspectRatio = String(body.aspectRatio || '9:16');
    const resolution = String(body.resolution || '720p');

    if (!mediaInput) {
      res.status(400).json({ error: 'Portrait image or video (avatar) is required' });
      return;
    }
    if (!audioInput && !ttsText) {
      res.status(400).json({ error: 'Either an audio file or ttsText is required' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'audio-lipsync',
      title: `Lip-Sync Avatar • ${ttsText ? ttsText.slice(0, 34) : 'Custom Voice'}`,
      prompt: ttsText,
      model: 'cinegen-lipsync',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(18, 'Preparing avatar media...');
        const mediaPath = await resolveMediaToLocalFile(mediaInput, 'avatar_src', 'png');
        const isVideo = /\.(mp4|mov|webm|mkv)$/i.test(mediaPath);

        let finalAudioPath: string;
        let ttsBackend = 'uploaded-audio';
        if (audioInput) {
          finalAudioPath = await resolveMediaToLocalFile(audioInput, 'avatar_voice', 'wav');
        } else {
          report(38, `Synthesizing voice via TTS speaker (${speakerId})...`);
          const tts = await generateTtsAudio(ttsText, speakerId);
          finalAudioPath = tts.filePath;
          ttsBackend = tts.backend;
        }

        const audioInfo = await probeMedia(finalAudioPath);
        const subtitles = ttsText
          ? [{ start: 0.1, end: Math.max(1, audioInfo.duration - 0.1), text: ttsText }]
          : undefined;

        report(65, 'Animating Lip-Sync avatar performance...');
        const rendered = await renderLipSyncAvatar({
          mediaPath,
          audioPath: finalAudioPath,
          isVideo,
          aspectRatio,
          resolution,
          subtitles,
          burnSubtitles,
        });

        return {
          outputUrl: rendered.url,
          thumbnailUrl: isVideo ? undefined : filePathToOutputUrl(mediaPath),
          subtitleUrl: rendered.subtitleUrl,
          renderBackend: `cinegen-lipsync+${ttsBackend}`,
          assets: [
            {
              url: rendered.url,
              filePath: rendered.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              aspectRatio,
              resolution,
              duration: rendered.duration,
              width: rendered.width,
              height: rendered.height,
            },
          ],
          metadata: { speakerId, ttsBackend },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  post('/audio/sfx', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const vidFile = findUploadedFile(req, ['video', 'file']);
    const videoInput = vidFile?.path || (body.video || body.videoUrl ? String(body.video || body.videoUrl) : undefined);
    const prompt = String(body.prompt || 'cinematic atmospheric foley and ambient soundscape').trim();
    const offsetSec = Math.max(0, Number(body.offsetSec) || 0);
    const durationSec = Math.max(1, Math.min(60, Number(body.durationSec) || 6));
    const mixOriginal = parseBool(body.mixOriginal, true);
    const sfxVolume = Number(body.volume ?? 1.0);

    const job = jobManager.createJob({
      kind: 'audio-sfx',
      title: `SFX • ${prompt.slice(0, 42)}`,
      prompt,
      model: 'cinegen-sfx',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        if (!videoInput) {
          report(45, 'Synthesizing standalone studio SFX WAV...');
          const sfx = await generateProceduralSfx(prompt, durationSec);
          return {
            outputUrl: sfx.url,
            renderBackend: 'ffmpeg-procedural-sfx',
            assets: [
              {
                url: sfx.url,
                filePath: sfx.filePath,
                mimeType: 'audio/wav',
                type: 'audio',
                duration: durationSec,
              },
            ],
          };
        }

        report(25, 'Probing target video duration...');
        const videoPath = await resolveMediaToLocalFile(videoInput, 'sfx_vid', 'mp4');
        const vInfo = await probeMedia(videoPath);
        const sfxDur = Math.max(1, Math.min(vInfo.duration, durationSec || vInfo.duration));

        report(55, 'Synthesizing custom SFX cue...');
        const sfx = await generateProceduralSfx(prompt, sfxDur);

        report(82, `Muxing SFX onto video at ${offsetSec}s...`);
        const muxed = await muxAudioOntoVideo({
          videoPath,
          audioPath: sfx.filePath,
          offsetSec,
          mixOriginal,
          sfxVolume,
          outputPrefix: 'video_sfx',
        });

        return {
          outputUrl: muxed.url,
          renderBackend: 'ffmpeg-sfx-mux',
          assets: [
            {
              url: muxed.url,
              filePath: muxed.filePath,
              mimeType: 'video/mp4',
              type: 'video',
              duration: muxed.duration,
              width: muxed.width,
              height: muxed.height,
            },
            {
              url: sfx.url,
              filePath: sfx.filePath,
              mimeType: 'audio/wav',
              type: 'audio',
              label: 'Isolated SFX Track',
              duration: sfxDur,
            },
          ],
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  post('/mv/vibemv', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const audioFile = findUploadedFile(req, ['audio', 'song']);
    const charFile = findUploadedFile(req, ['character', 'characterImage', 'image']);

    const audioInput = audioFile?.path || (body.audio ? String(body.audio) : undefined);
    const characterImage = charFile?.path || (body.characterImage ? String(body.characterImage) : undefined);
    const styleId = String(body.styleId || body.style || 'live-action-cinema');
    const lyrics = body.lyrics ? String(body.lyrics) : undefined;
    const conceptPrompt = body.prompt ? String(body.prompt) : undefined;
    const aspectRatio = String(body.aspectRatio || '16:9');
    const resolution = String(body.resolution || '720p');
    const burnCaptions = parseBool(body.burnCaptions, true);
    const maxDurationSec = Number(body.maxDurationSec) || 24;

    const job = jobManager.createJob({
      kind: 'mv-vibemv',
      title: `VibeMV • ${styleId}`,
      prompt: conceptPrompt || lyrics?.slice(0, 80) || styleId,
      model: 'cinegen-vibemv',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: { styleId, aspectRatio, resolution, burnCaptions },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const result = await generateVibeMusicVideo({
          audioInput,
          characterImage,
          lyrics,
          styleId,
          conceptPrompt,
          aspectRatio,
          resolution,
          burnCaptions,
          maxDurationSec,
          allowStaticFallback: parseAllowStaticFallback(body),
          onProgress: (p, s) => report(p, s),
        });

        return {
          outputUrl: result.videoUrl,
          thumbnailUrl: result.thumbnailUrl,
          subtitleUrl: result.subtitleUrl,
          renderBackend: result.renderBackend,
          assets: [
            {
              url: result.videoUrl,
              filePath: result.videoPath,
              mimeType: 'video/mp4',
              type: 'video',
              label: `VibeMV (${result.style.label})`,
              aspectRatio,
              resolution,
              duration: result.duration,
              width: result.width,
              height: result.height,
            },
            {
              url: result.subtitleUrl,
              filePath: result.subtitlePath,
              mimeType: 'text/plain',
              type: 'subtitle',
              label: 'Synchronized Lyrics (.srt)',
            },
          ],
          metadata: {
            style: result.style,
            transcriptSource: result.transcriptSource,
            segmentCount: result.segments.length,
          },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 16. AI IMAGE CREATION & EDIT SUITE
  // =========================================================================
  post('/image/generate', async (req: Request, res: Response) => {
    const body = req.body || {};
    const rawPrompt = String(body.prompt || '').trim();
    if (!rawPrompt) {
      res.status(400).json({ error: 'prompt is required' });
      return;
    }

    const templateId = body.templateId ? String(body.templateId) : undefined;
    const tpl = templateId ? IMAGE_TEMPLATES.find((t) => t.id === templateId) : undefined;
    const finalPrompt = tpl ? tpl.promptTemplate.replace('{{prompt}}', rawPrompt) : rawPrompt;
    const aspectRatio = String(body.aspectRatio || tpl?.aspectRatio || '16:9');
    const resolution = body.resolution ? String(body.resolution) : undefined;
    const width = body.width !== undefined ? Number(body.width) : undefined;
    const height = body.height !== undefined ? Number(body.height) : undefined;
    const model = body.model ? String(body.model) : undefined;
    const batchCount = Math.max(1, Number(body.batchCount ?? body.batch) || 1);
    const seedBase = body.seed !== undefined ? Number(body.seed) : undefined;

    const job = jobManager.createJob({
      kind: 'image-generate',
      title: `Image${tpl ? ` (${tpl.name})` : ''} • ${rawPrompt.slice(0, 40)}`,
      prompt: finalPrompt,
      model: model || 'flux.2-klein-4b',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: { aspectRatio, resolution, batchCount, templateId },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const assets: MediaAsset[] = [];
        let usedModel = model || 'flux.2-klein-4b';

        for (let i = 0; i < batchCount; i++) {
          report(15 + Math.round((i / batchCount) * 78), `Generating image ${i + 1}/${batchCount} via NVIDIA NIM...`);
          const img = await generateNvidiaImage({
            prompt: finalPrompt,
            aspectRatio,
            resolution,
            width: Number.isFinite(width) ? width : undefined,
            height: Number.isFinite(height) ? height : undefined,
            model,
            seed: seedBase !== undefined ? seedBase + i : undefined,
            prefix: 'cinegen_img',
          });
          usedModel = img.model;
          assets.push({
            url: img.url,
            filePath: img.filePath,
            mimeType: img.mimeType,
            type: 'image',
            label: batchCount > 1 ? `Image ${i + 1}` : tpl?.name || 'Generated Image',
            aspectRatio,
            width: img.width,
            height: img.height,
          });
        }

        return {
          outputUrl: assets[0]?.url,
          thumbnailUrl: assets[0]?.url,
          model: usedModel,
          renderBackend: `nvidia-nim:${usedModel}`,
          assets,
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  post('/image/edit', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const imgFile = findUploadedFile(req, ['image', 'file']);
    const maskFile = findUploadedFile(req, ['mask', 'maskImage']);
    const imageInput = imgFile?.path || String(body.image || body.imageUrl || '');
    const maskInput = maskFile?.path || String(body.mask || body.maskDataUrl || '');
    const operation = String(body.operation || 'upscale-4k');
    const prompt = String(body.prompt || '');
    const preset = String(body.preset || '');

    if (!imageInput) {
      res.status(400).json({ error: 'image is required' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'image-edit',
      title: `Image Edit • ${operation}`,
      prompt: prompt || operation,
      model: 'cinegen-image-edit',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
      metadata: { operation, preset },
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        report(15, 'Loading source image...');
        const sourcePath = await resolveMediaToLocalFile(imageInput, 'img_edit_src', 'png');

        if (operation === 'upscale-4k' || operation === 'upscale-1080p') {
          const targetRes = operation === 'upscale-1080p' ? '1080p' : '4K';
          report(45, `Upscaling image to ${targetRes}...`);
          const up = await upscaleMedia({
            inputPath: sourcePath,
            targetResolution: targetRes,
            isVideo: false,
            sharpness: Number(body.sharpness ?? 0.85),
            denoise: Number(body.denoise ?? 2.0),
          });
          return {
            outputUrl: up.url,
            thumbnailUrl: up.url,
            renderBackend: 'ffmpeg-4k-upscale',
            assets: [
              {
                url: up.url,
                filePath: up.filePath,
                mimeType: 'image/png',
                type: 'image',
                resolution: targetRes,
                width: up.width,
                height: up.height,
              },
            ],
          };
        }

        if (operation === 'magic-eraser') {
          if (!maskInput) {
            throw new Error('Brush mask is required for Magic Eraser / Inpaint');
          }
          report(35, 'Analyzing clean background around erased region via Super VL...');
          const vl = await analyzeReferencesWithSuperVL({
            attachments: [{ role: 'environment', filePath: sourcePath }],
            instruction: `Describe the clean continuous background texture, surface, and lighting to seamlessly fill an erased region. Optional replacement note: ${prompt || 'clean matching background without object'}`,
          });
          report(62, 'Generating seamless fill via NVIDIA NIM...');
          const fill = await generateNvidiaImage({
            prompt: sanitizePrompt(
              `${prompt || 'Clean seamless matching background texture, no foreground object'}. ${vl.summary}`,
              740
            ),
            aspectRatio: '1:1',
            prefix: 'eraser_fill',
          });
          report(84, 'Feather-blending fill through brush mask...');
          const maskPath = await resolveMediaToLocalFile(maskInput, 'eraser_mask', 'png');
          const comp = await compositeMaskedInpaint({
            basePath: sourcePath,
            replacementPath: fill.filePath,
            maskPath,
            isVideo: false,
            outputPrefix: 'magic_eraser',
          });
          return {
            outputUrl: comp.url,
            thumbnailUrl: comp.url,
            renderBackend: 'nvidia-keyframe+ffmpeg-inpaint',
            assets: [
              {
                url: comp.url,
                filePath: comp.filePath,
                mimeType: 'image/png',
                type: 'image',
                width: comp.width,
                height: comp.height,
              },
            ],
          };
        }

        if (operation === 'replace-bg') {
          report(38, 'Synthesizing replacement background via NVIDIA NIM...');
          const bg = await generateNvidiaImage({
            prompt: sanitizePrompt(
              prompt || 'Luxury architectural photography studio backdrop, warm espresso ambient light',
              720
            ),
            aspectRatio: String(body.aspectRatio || '16:9'),
            prefix: 'replace_bg',
          });
          report(78, 'Compositing foreground onto new background...');
          const result = await editImageWithFfmpeg({
            inputPath: sourcePath,
            operation: 'replace-bg',
            backgroundPath: bg.filePath,
          });
          return {
            outputUrl: result.url,
            thumbnailUrl: result.url,
            renderBackend: 'nvidia-nim+ffmpeg-composite',
            assets: [
              {
                url: result.url,
                filePath: result.filePath,
                mimeType: 'image/png',
                type: 'image',
                width: result.width,
                height: result.height,
              },
            ],
          };
        }

        if (operation === 'remove-bg' || operation === 'relight' || operation === 'style-transfer') {
          report(55, `Applying ${operation} (${preset || 'default'})...`);
          const result = await editImageWithFfmpeg({
            inputPath: sourcePath,
            operation,
            preset,
          });
          return {
            outputUrl: result.url,
            thumbnailUrl: result.url,
            renderBackend: 'ffmpeg-image-studio',
            assets: [
              {
                url: result.url,
                filePath: result.filePath,
                mimeType: 'image/png',
                type: 'image',
                width: result.width,
                height: result.height,
              },
            ],
          };
        }

        throw new Error(`Unsupported image edit operation: ${operation}`);
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 17. CINEGEN CANVAS DAG EXECUTOR
  // =========================================================================
  post('/canvas/execute', async (req: Request, res: Response) => {
    const body = req.body || {};
    const nodes = parseJsonField<CanvasNode[]>(body.nodes, []);
    const edges = parseJsonField<CanvasEdge[]>(body.edges, []);
    const targetNodeId = body.targetNodeId ? String(body.targetNodeId) : undefined;
    const projectMemory = parseJsonField<ProjectMemoryContext | undefined>(body.projectMemory, undefined);

    if (nodes.length === 0) {
      res.status(400).json({ error: 'Canvas graph must include at least one node' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'canvas-execute',
      title: targetNodeId ? `Canvas Node • ${targetNodeId}` : `Canvas DAG (${nodes.length} nodes)`,
      model: 'cinegen-canvas',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const result = await executeCanvasGraph({
          nodes,
          edges,
          targetNodeId,
          projectMemory,
          allowStaticFallback: parseAllowStaticFallback(body),
          onProgress: (p, s) => report(p, s),
        });

        const assets: MediaAsset[] = [];
        for (const out of Object.values(result.outputs)) {
          if (out.mediaUrl && (out.mediaType === 'video' || out.mediaType === 'image')) {
            assets.push({
              url: out.mediaUrl,
              filePath: out.mediaPath || '',
              mimeType: out.mediaType === 'video' ? 'video/mp4' : 'image/png',
              type: out.mediaType,
              label: out.nodeId,
            });
          }
          if (out.items) {
            for (const item of out.items) {
              assets.push({
                url: item.url,
                filePath: '',
                mimeType: item.mediaType === 'video' ? 'video/mp4' : 'image/png',
                type: item.mediaType,
                label: item.label,
              });
            }
          }
        }

        return {
          outputUrl: result.primaryMediaUrl,
          thumbnailUrl: result.primaryThumbnailUrl,
          renderBackend: 'cinegen-canvas-dag',
          assets,
          metadata: { nodeOutputs: result.outputs, executedOrder: result.executedOrder },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 18. GROWTH STUDIO (CATALOG ADS + META FEED + VIDEO REMAKE AGENT)
  // =========================================================================
  post('/growth/catalog-ads', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const prodFile = findUploadedFile(req, ['productImage', 'image', 'file']);
    const productImage = prodFile?.path || (body.productImage ? String(body.productImage) : undefined);
    const productUrl = body.productUrl ? String(body.productUrl) : undefined;
    const product = parseJsonField<Record<string, unknown>>(body.product, {
      title: body.title ? String(body.title) : undefined,
      description: body.description ? String(body.description) : undefined,
      price: body.price ? String(body.price) : undefined,
      brand: body.brand ? String(body.brand) : undefined,
    });
    const aspectRatios = parseJsonField<string[]>(body.aspectRatios, ['16:9', '9:16', '1:1']);
    const resolution = String(body.resolution || '720p');
    const durationSec = Math.max(3, Math.min(15, Number(body.durationSec) || 6));

    const job = jobManager.createJob({
      kind: 'growth-catalog-ads',
      title: `Growth Ads • ${String(product.title || productUrl || 'Product Campaign').slice(0, 38)}`,
      model: 'cinegen-growth',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const result = await generateCatalogAdsBatch({
          productUrl,
          product,
          productImage,
          aspectRatios,
          resolution,
          durationSec,
          language: body.language ? String(body.language) : 'en-US',
          speakerId: body.speakerId ? String(body.speakerId) : 'elena-commercial',
          brandTone: body.brandTone ? String(body.brandTone) : undefined,
          allowStaticFallback: parseAllowStaticFallback(body),
          onProgress: (p, s) => report(p, s),
        });

        const assets: MediaAsset[] = [
          ...result.variants.map((v) => ({
            url: v.videoUrl,
            filePath: v.videoPath,
            mimeType: 'video/mp4',
            type: 'video' as const,
            label: `${v.aspectRatio} • ${v.channel}`,
            aspectRatio: v.aspectRatio,
            resolution,
            duration: v.duration,
            width: v.width,
            height: v.height,
          })),
          {
            url: result.metaFeedJsonUrl,
            filePath: '',
            mimeType: 'application/json',
            type: 'json',
            label: 'Meta Catalog Feed (JSON)',
          },
          {
            url: result.metaFeedCsvUrl,
            filePath: '',
            mimeType: 'text/csv',
            type: 'csv',
            label: 'Meta Catalog Feed (CSV)',
          },
        ];

        return {
          outputUrl: result.variants[0]?.videoUrl,
          thumbnailUrl: result.variants[0]?.thumbnailUrl,
          renderBackend: result.renderBackend,
          assets,
          metadata: {
            product: result.product,
            variants: result.variants,
            metaFeedJsonUrl: result.metaFeedJsonUrl,
            metaFeedCsvUrl: result.metaFeedCsvUrl,
          },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  post('/growth/remake', upload.any(), async (req: Request, res: Response) => {
    const body = req.body || {};
    const refVidFile = findUploadedFile(req, ['referenceVideo', 'video']);
    const prodFile = findUploadedFile(req, ['productImage', 'image']);
    const referenceVideo = refVidFile?.path || String(body.referenceVideo || body.video || '');
    const productImage = prodFile?.path || (body.productImage ? String(body.productImage) : undefined);
    const productTitle = String(body.productTitle || body.title || 'Featured Product').trim();

    if (!referenceVideo) {
      res.status(400).json({ error: 'referenceVideo is required for Video Remake Agent' });
      return;
    }

    const job = jobManager.createJob({
      kind: 'growth-remake',
      title: `Ad Remake • ${productTitle.slice(0, 40)}`,
      prompt: String(body.instructions || productTitle),
      model: 'cinegen-remake-agent',
      webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
    });

    const finalJob = await jobManager.runJob(
      job,
      async (report) => {
        const result = await remakeReferenceAdVideo({
          referenceVideo,
          productImage,
          productTitle,
          instructions: body.instructions ? String(body.instructions) : undefined,
          aspectRatio: body.aspectRatio ? String(body.aspectRatio) : undefined,
          resolution: body.resolution ? String(body.resolution) : '720p',
          allowStaticFallback: parseAllowStaticFallback(body),
          onProgress: (p, s) => report(p, s),
        });

        return {
          outputUrl: result.videoUrl,
          thumbnailUrl: result.thumbnailUrl,
          renderBackend: result.renderBackend,
          assets: [
            {
              url: result.videoUrl,
              filePath: result.videoPath,
              mimeType: 'video/mp4',
              type: 'video',
              label: `Remade Ad • ${productTitle}`,
              duration: result.duration,
              width: result.width,
              height: result.height,
            },
          ],
          metadata: { adAnalysis: result.adAnalysis },
        };
      },
      shouldWait(req)
    );

    sendJobResponse(req, res, finalJob);
  });

  // =========================================================================
  // 19. CONVERSATIONAL CO-DIRECTOR AGENT
  // =========================================================================
  post('/agent/chat', upload.any(), async (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      let messages = parseJsonField<Array<{ role: 'user' | 'assistant'; content: string }>>(
        body.messages,
        []
      );
      if (messages.length === 0 && body.message) {
        messages = [{ role: 'user', content: String(body.message) }];
      }
      if (messages.length === 0) {
        res.status(400).json({ error: 'messages or message is required' });
        return;
      }

      const attachments: ReferenceAttachment[] = [];
      for (const f of getUploadedFiles(req)) {
        const isVid = f.mimetype.startsWith('video/') || /\.(mp4|mov|webm)$/i.test(f.originalname);
        attachments.push({
          role: isVid ? 'video' : 'character',
          filePath: f.path,
          isVideo: isVid,
          label: f.originalname,
        });
      }

      const rawAtt = parseJsonField<Array<{ url?: string; data?: string; isVideo?: boolean }>>(
        body.attachments,
        []
      );
      for (const a of rawAtt) {
        const src = a.url || a.data;
        if (!src) continue;
        const local = await resolveMediaToLocalFile(src, 'agent_att', a.isVideo ? 'mp4' : 'png');
        attachments.push({
          role: a.isVideo ? 'video' : 'character',
          filePath: local,
          isVideo: Boolean(a.isVideo),
        });
      }

      const result = await chatWithCoDirector({
        messages,
        attachments,
        projectMemory: body.projectMemory ? String(body.projectMemory) : undefined,
      });

      res.json(result);
    } catch (err: unknown) {
      res.status(500).json(formatErrorPayload(err));
    }
  });

  return router;
}
