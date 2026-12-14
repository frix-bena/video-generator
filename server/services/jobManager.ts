import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { getEnv } from '../config/env.ts';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed';
export type JobKind =
  | 'video-text'
  | 'video-image'
  | 'video-first-last'
  | 'video-fusion'
  | 'video-transition'
  | 'video-extend'
  | 'video-expand'
  | 'video-modify'
  | 'video-swap'
  | 'video-mimic'
  | 'video-restyle'
  | 'video-upscale'
  | 'video-template'
  | 'world-r2-export'
  | 'audio-lipsync'
  | 'audio-sfx'
  | 'mv-vibemv'
  | 'image-generate'
  | 'image-edit'
  | 'canvas-execute'
  | 'growth-catalog-ads'
  | 'growth-remake';

export interface MediaAsset {
  url: string;
  filePath: string;
  mimeType: string;
  type: 'video' | 'image' | 'audio' | 'subtitle' | 'json' | 'csv';
  label?: string;
  aspectRatio?: string;
  resolution?: string;
  duration?: number;
  width?: number;
  height?: number;
}

export interface StudioJob {
  id: string;
  kind: JobKind;
  title: string;
  status: JobStatus;
  progress: number;
  stage: string;
  createdAt: string;
  updatedAt: string;
  prompt?: string;
  model?: string;
  renderBackend?: string;
  outputUrl?: string;
  thumbnailUrl?: string;
  subtitleUrl?: string;
  assets: MediaAsset[];
  metadata: Record<string, unknown>;
  error?: string;
  webhookUrl?: string;
}

type SseSubscriber = {
  res: Response;
  jobId: string;
};

class JobManager {
  private jobs = new Map<string, StudioJob>();
  private subscribers = new Map<string, Set<SseSubscriber>>();
  private jobsFilePath: string;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const env = getEnv();
    this.jobsFilePath = path.join(env.outputDir, 'jobs.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (fs.existsSync(this.jobsFilePath)) {
        const raw = fs.readFileSync(this.jobsFilePath, 'utf8');
        const list = JSON.parse(raw) as StudioJob[];
        if (Array.isArray(list)) {
          for (const item of list) {
            if (item && typeof item.id === 'string') {
              // Mark stale in-flight jobs from previous crashed runs as failed
              if (item.status === 'running' || item.status === 'queued') {
                item.status = 'failed';
                item.error = 'Interrupted by server restart';
              }
              this.jobs.set(item.id, item);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt jobs file and start fresh
    }
  }

  private schedulePersist(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persistNow();
    }, 150);
  }

  public persistNow(): void {
    try {
      const env = getEnv();
      fs.mkdirSync(env.outputDir, { recursive: true });
      const ordered = this.listJobs(500);
      fs.writeFileSync(this.jobsFilePath, JSON.stringify(ordered, null, 2), 'utf8');
    } catch {
      // Non-fatal persistence error
    }
  }

  public createJob(params: {
    kind: JobKind;
    title: string;
    prompt?: string;
    model?: string;
    webhookUrl?: string;
    metadata?: Record<string, unknown>;
  }): StudioJob {
    const now = new Date().toISOString();
    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const job: StudioJob = {
      id,
      kind: params.kind,
      title: params.title,
      status: 'queued',
      progress: 0,
      stage: 'Queued',
      createdAt: now,
      updatedAt: now,
      prompt: params.prompt,
      model: params.model,
      assets: [],
      metadata: params.metadata || {},
      webhookUrl: params.webhookUrl,
    };
    this.jobs.set(id, job);
    this.schedulePersist();
    this.broadcast(job);
    return job;
  }

  public updateJob(
    id: string,
    patch: Partial<
      Pick<
        StudioJob,
        | 'status'
        | 'progress'
        | 'stage'
        | 'renderBackend'
        | 'outputUrl'
        | 'thumbnailUrl'
        | 'subtitleUrl'
        | 'assets'
        | 'error'
        | 'model'
      >
    > & { metadataPatch?: Record<string, unknown> }
  ): StudioJob | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;

    if (patch.status !== undefined) {
      job.status = patch.status;
      if (patch.status === 'running' && patch.error === undefined) {
        delete job.error;
      }
    }
    if (patch.progress !== undefined) job.progress = Math.min(100, Math.max(0, Math.round(patch.progress)));
    if (patch.stage !== undefined) job.stage = patch.stage;
    if (patch.renderBackend !== undefined) job.renderBackend = patch.renderBackend;
    if (patch.outputUrl !== undefined) job.outputUrl = patch.outputUrl;
    if (patch.thumbnailUrl !== undefined) job.thumbnailUrl = patch.thumbnailUrl;
    if (patch.subtitleUrl !== undefined) job.subtitleUrl = patch.subtitleUrl;
    if (patch.assets !== undefined) job.assets = patch.assets;
    if (patch.error !== undefined) job.error = patch.error;
    if (patch.model !== undefined) job.model = patch.model;
    if (patch.metadataPatch) {
      job.metadata = { ...job.metadata, ...patch.metadataPatch };
    }
    job.updatedAt = new Date().toISOString();

    this.schedulePersist();
    this.broadcast(job);

    if (job.status === 'completed' || job.status === 'failed') {
      this.persistNow();
      this.deliverWebhook(job).catch(() => {});
      this.closeSubscribers(id);
    }

    return job;
  }

  public getJob(id: string): StudioJob | undefined {
    return this.jobs.get(id);
  }

  public listJobs(limit: number = 100): StudioJob[] {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  /**
   * Executes an async worker task tied to a job. If `wait` is true, awaits completion and returns the final job;
   * otherwise runs in the background and returns the queued job immediately.
   */
  public async runJob(
    job: StudioJob,
    worker: (report: (progress: number, stage: string, extra?: Record<string, unknown>) => void) => Promise<{
      outputUrl?: string;
      thumbnailUrl?: string;
      subtitleUrl?: string;
      renderBackend?: string;
      model?: string;
      assets?: MediaAsset[];
      metadata?: Record<string, unknown>;
    }>,
    wait: boolean = true
  ): Promise<StudioJob> {
    const execPromise = (async () => {
      this.updateJob(job.id, { status: 'running', progress: 5, stage: 'Starting pipeline...' });
      try {
        const result = await worker((progress, stage, extra) => {
          this.updateJob(job.id, {
            status: 'running',
            progress,
            stage,
            metadataPatch: extra,
          });
        });
        return (
          this.updateJob(job.id, {
            status: 'completed',
            progress: 100,
            stage: 'Completed',
            outputUrl: result.outputUrl,
            thumbnailUrl: result.thumbnailUrl,
            subtitleUrl: result.subtitleUrl,
            renderBackend: result.renderBackend,
            model: result.model ?? job.model,
            assets: result.assets ?? job.assets,
            metadataPatch: result.metadata,
          }) || job
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const errObj = err as { code?: string; attempts?: string[]; keyframeUrl?: string };
        const metadataPatch: Record<string, unknown> | undefined =
          errObj && (errObj.code || errObj.attempts || errObj.keyframeUrl)
            ? {
                ...(errObj.code ? { errorCode: errObj.code } : {}),
                ...(errObj.attempts ? { providerAttempts: errObj.attempts } : {}),
                ...(errObj.keyframeUrl ? { keyframePreviewUrl: errObj.keyframeUrl } : {}),
              }
            : undefined;
        return (
          this.updateJob(job.id, {
            status: 'failed',
            stage: 'Failed',
            error: message,
            metadataPatch,
          }) || job
        );
      }
    })();

    if (wait) {
      return await execPromise;
    }
    execPromise.catch(() => {});
    return job;
  }

  public subscribeSse(jobId: string, res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const existing = this.jobs.get(jobId);
    if (existing) {
      res.write(`event: progress\ndata: ${JSON.stringify(existing)}\n\n`);
      if (existing.status === 'completed' || existing.status === 'failed') {
        res.write(`event: done\ndata: ${JSON.stringify(existing)}\n\n`);
        res.end();
        return;
      }
    }

    const sub: SseSubscriber = { res, jobId };
    let set = this.subscribers.get(jobId);
    if (!set) {
      set = new Set();
      this.subscribers.set(jobId, set);
    }
    set.add(sub);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 15_000);

    res.on('close', () => {
      clearInterval(keepAlive);
      set?.delete(sub);
    });
  }

  private broadcast(job: StudioJob): void {
    const set = this.subscribers.get(job.id);
    if (!set || set.size === 0) return;
    const payload = `event: progress\ndata: ${JSON.stringify(job)}\n\n`;
    for (const sub of set) {
      try {
        sub.res.write(payload);
      } catch {
        set.delete(sub);
      }
    }
  }

  private closeSubscribers(jobId: string): void {
    const set = this.subscribers.get(jobId);
    if (!set) return;
    const job = this.jobs.get(jobId);
    for (const sub of set) {
      try {
        if (job) {
          sub.res.write(`event: done\ndata: ${JSON.stringify(job)}\n\n`);
        }
        sub.res.end();
      } catch {
        // Ignore closed socket
      }
    }
    this.subscribers.delete(jobId);
  }

  private async deliverWebhook(job: StudioJob): Promise<void> {
    if (!job.webhookUrl || !/^https?:\/\//i.test(job.webhookUrl)) return;
    try {
      await fetch(job.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(job),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // Best-effort webhook delivery
    }
  }
}

export const jobManager = new JobManager();
