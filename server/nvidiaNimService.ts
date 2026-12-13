/**
 * NVIDIA NIM Video Generation & Prompt Enhancement Service
 *
 * Uses native `fetch` (no external SDKs) to call NVIDIA NIM endpoints:
 * 1. Prompt Enhancer: POST ${NVIDIA_INTEGRATE_BASE_URL}/chat/completions (nvidia/nemotron-3.5-lightning-30b-a3b)
 * 2. Keyframe Generation: POST ${NVIDIA_GENAI_BASE_URL}/${modelId} (default: black-forest-labs/flux.2-klein-4b + automatic fallbacks)
 * 3. Video Synthesis: POST ${NVIDIA_GENAI_BASE_URL}/${videoModel} (wan-ai/wan2.2-animate-2-14b -> nvidia/cosmos-1_0-diffusion-7b)
 *    with automatic fallback on HTTP 404/410 to Replicate/Fal.ai image-to-video or local FFmpeg Ken Burns motion synthesis.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_NVIDIA_GENAI_BASE_URL = 'https://ai.api.nvidia.com/v1/genai';
export const DEFAULT_NVIDIA_IMAGE_MODEL = 'black-forest-labs/flux.2-klein-4b';
export const DEFAULT_NVIDIA_IMAGE_FALLBACK_MODELS =
  'black-forest-labs/flux-3-image-klein,qwen/qwen-image,black-forest-labs/flux.1-schnell';
export const DEFAULT_NVIDIA_VIDEO_MODEL = 'wan-ai/wan2.2-animate-2-14b';
export const DEFAULT_NVIDIA_VIDEO_FALLBACK_MODELS = 'nvidia/cosmos-1_0-diffusion-7b';

const DEPRECATED_NVIDIA_VIDEO_MODELS = new Set([
  'stabilityai/stable-video-diffusion',
  'nvidia/stable-video-diffusion',
]);

export const MAX_IMAGE_PROMPT_CHARS = 780;

export const MAX_SVD_KEYFRAME_BYTES = 180 * 1024; // 180 KB safety ceiling for inline video synthesis JSON payloads

export function normalizeNvidiaVideoModel(modelId?: string): string {
  const trimmed = modelId?.trim();
  if (!trimmed || DEPRECATED_NVIDIA_VIDEO_MODELS.has(trimmed.toLowerCase())) {
    return DEFAULT_NVIDIA_VIDEO_MODEL;
  }
  return trimmed;
}

export const NVIDIA_NEMOTRON_MODEL =
  process.env.NVIDIA_DIRECTOR_MODEL?.trim() || 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const NVIDIA_IMAGE_MODEL_ID =
  process.env.NVIDIA_IMAGE_MODEL?.trim() || DEFAULT_NVIDIA_IMAGE_MODEL;
export const NVIDIA_FLUX_ENDPOINT = `${(
  process.env.NVIDIA_GENAI_BASE_URL?.trim() || DEFAULT_NVIDIA_GENAI_BASE_URL
).replace(/\/+$/, '')}/${NVIDIA_IMAGE_MODEL_ID}`;
export const NVIDIA_VIDEO_MODEL_ID = normalizeNvidiaVideoModel(process.env.NVIDIA_VIDEO_MODEL);
export const NVIDIA_VIDEO_ENDPOINT = `${(
  process.env.NVIDIA_GENAI_BASE_URL?.trim() || DEFAULT_NVIDIA_GENAI_BASE_URL
).replace(/\/+$/, '')}/${NVIDIA_VIDEO_MODEL_ID}`;
/** @deprecated Alias kept for backward compatibility; resolves to active NVIDIA video model endpoint. */
export const NVIDIA_SVD_ENDPOINT = NVIDIA_VIDEO_ENDPOINT;

export type NvidiaStage = 'config' | 'prompt_enhance' | 'keyframe' | 'video';

export type VideoRenderMode =
  | 'nvidia-cloud-video'
  | 'nvidia-keyframe-replicate-i2v'
  | 'nvidia-keyframe-fal-i2v'
  | 'nvidia-keyframe-local-motion';

export interface VideoRenderMetadata {
  renderMode: VideoRenderMode;
  renderNote: string;
  keyframeModel?: string;
  videoModel?: string;
  cloudFallbackUsed?: boolean;
}

export interface NvidiaNimConfig {
  apiKey: string;
  baseUrl: string;
  genaiBaseUrl: string;
  imageModel: string;
  imageFallbackModels: string[];
  videoModel: string;
  videoFallbackModels: string[];
}

export interface NvidiaKeyframeResult {
  base64: string;
  mimeType: string;
  dataUri: string;
  model?: string;
}

export interface NvidiaAnimatedVideoResult {
  videoUrl: string;
  mimeType: string;
  model: string;
  renderMode: VideoRenderMode;
  renderNote: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  metadata: VideoRenderMetadata;
}

export interface NvidiaVideoPipelineParams {
  prompt: string;
  enhancePrompt?: boolean;
  aspectRatio?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfgScale?: number;
  svdCfgScale?: number;
  seed?: number;
  signal?: AbortSignal;
  onProgress?: (update: {
    progress: number;
    message: string;
    enhancedPrompt?: string;
    fallbackUsed?: boolean;
    resolvedModel?: string;
  }) => void;
}

export interface NvidiaVideoPipelineResult {
  provider: 'nvidia';
  model: string;
  resolvedModel: string;
  prompt: string;
  enhancedPrompt?: string;
  videoUrl: string;
  thumbnailUrl: string;
  renderMode: VideoRenderMode;
  renderNote: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  metadata: VideoRenderMetadata;
}

export class NvidiaNimError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly stage: NvidiaStage;

  constructor(message: string, statusCode: number, code: string, stage: NvidiaStage) {
    super(message);
    this.name = 'NvidiaNimError';
    this.statusCode = statusCode;
    this.code = code;
    this.stage = stage;
  }
}

/**
 * Parses a comma-separated fallback model list from environment variables or defaults.
 */
export function parseFallbackModelList(raw?: string): string[] {
  const source = raw?.trim() || DEFAULT_NVIDIA_IMAGE_FALLBACK_MODELS;
  return source
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
}

/**
 * Returns the deduplicated ordered list of keyframe image models to try:
 * [NVIDIA_IMAGE_MODEL, ...NVIDIA_IMAGE_FALLBACK_MODELS]
 */
export function getNvidiaImageModelCandidates(
  primaryOverride?: string,
  fallbacksOverride?: string[]
): string[] {
  const primary =
    primaryOverride?.trim() ||
    process.env.NVIDIA_IMAGE_MODEL?.trim() ||
    DEFAULT_NVIDIA_IMAGE_MODEL;
  const fallbacks =
    fallbacksOverride ?? parseFallbackModelList(process.env.NVIDIA_IMAGE_FALLBACK_MODELS);

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const modelId of [primary, ...fallbacks]) {
    const clean = modelId.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      candidates.push(clean);
    }
  }
  return candidates;
}

/**
 * Parses a comma-separated fallback video model list from environment variables or defaults,
 * stripping any deprecated NVIDIA SVD model IDs.
 */
export function parseVideoFallbackModelList(raw?: string): string[] {
  const source = raw?.trim() || DEFAULT_NVIDIA_VIDEO_FALLBACK_MODELS;
  return source
    .split(',')
    .map((m) => m.trim())
    .filter((m) => Boolean(m) && !DEPRECATED_NVIDIA_VIDEO_MODELS.has(m.toLowerCase()));
}

/**
 * Returns the deduplicated ordered list of hosted NVIDIA video models to try:
 * [NVIDIA_VIDEO_MODEL, ...NVIDIA_VIDEO_FALLBACK_MODELS, NVIDIA_WORLD_MODEL]
 * Default order: ['wan-ai/wan2.2-animate-2-14b', 'nvidia/cosmos-1_0-diffusion-7b']
 */
export function getNvidiaVideoModelCandidates(
  primaryOverride?: string,
  fallbacksOverride?: string[]
): string[] {
  const primary = normalizeNvidiaVideoModel(
    primaryOverride?.trim() || process.env.NVIDIA_VIDEO_MODEL
  );
  const fallbacks =
    fallbacksOverride ?? parseVideoFallbackModelList(process.env.NVIDIA_VIDEO_FALLBACK_MODELS);
  const worldModel = process.env.NVIDIA_WORLD_MODEL?.trim();

  const ordered = [
    primary,
    ...fallbacks,
    ...(worldModel ? [worldModel] : []),
    DEFAULT_NVIDIA_VIDEO_MODEL,
    'nvidia/cosmos-1_0-diffusion-7b',
  ];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const modelId of ordered) {
    const clean = modelId.trim();
    if (
      clean &&
      !DEPRECATED_NVIDIA_VIDEO_MODELS.has(clean.toLowerCase()) &&
      !seen.has(clean)
    ) {
      seen.add(clean);
      candidates.push(clean);
    }
  }
  return candidates;
}

/**
 * Reads NVIDIA NIM credentials and URLs dynamically from environment variables.
 */
export function getNvidiaConfig(): NvidiaNimConfig {
  const apiKey = process.env.NVIDIA_API_KEY?.trim() || '';
  const rawBaseUrl =
    process.env.NVIDIA_INTEGRATE_BASE_URL?.trim() ||
    process.env.NVIDIA_BASE_URL?.trim() ||
    DEFAULT_NVIDIA_BASE_URL;
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const genaiBaseUrl = (
    process.env.NVIDIA_GENAI_BASE_URL?.trim() || DEFAULT_NVIDIA_GENAI_BASE_URL
  ).replace(/\/+$/, '');
  const imageModel = process.env.NVIDIA_IMAGE_MODEL?.trim() || DEFAULT_NVIDIA_IMAGE_MODEL;
  const imageFallbackModels = parseFallbackModelList(process.env.NVIDIA_IMAGE_FALLBACK_MODELS);
  const videoModel = normalizeNvidiaVideoModel(process.env.NVIDIA_VIDEO_MODEL);
  const videoFallbackModels = parseVideoFallbackModelList(process.env.NVIDIA_VIDEO_FALLBACK_MODELS);

  return {
    apiKey,
    baseUrl,
    genaiBaseUrl,
    imageModel,
    imageFallbackModels,
    videoModel,
    videoFallbackModels,
  };
}

/**
 * Checks whether an NVIDIA API key is configured in the environment.
 */
export function isNvidiaConfigured(): boolean {
  const { apiKey } = getNvidiaConfig();
  return apiKey.length > 5;
}

/**
 * Ensures an API key is present before making upstream calls.
 */
function requireNvidiaApiKey(overrideKey?: string): string {
  const apiKey = (overrideKey ?? getNvidiaConfig().apiKey).trim();
  if (!apiKey) {
    throw new NvidiaNimError(
      'NVIDIA_API_KEY is not configured. Sign in at https://build.nvidia.com to generate an nvapi- key and set NVIDIA_API_KEY in your .env file.',
      401,
      'MISSING_API_KEY',
      'config'
    );
  }
  return apiKey;
}

function stringifyUpstreamErrorField(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const loc = Array.isArray(obj.loc)
            ? obj.loc.map((part) => String(part)).join('.')
            : typeof obj.loc === 'string'
            ? obj.loc
            : '';
          const msg =
            (typeof obj.msg === 'string' && obj.msg.trim()) ||
            (typeof obj.message === 'string' && obj.message.trim()) ||
            (typeof obj.detail === 'string' && obj.detail.trim()) ||
            '';
          if (msg) {
            return loc ? `${loc}: ${msg}` : msg;
          }
          try {
            return JSON.stringify(obj);
          } catch {
            return '';
          }
        }
        return String(item ?? '').trim();
      })
      .filter(Boolean);
    return parts.join('; ');
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const nested =
      stringifyUpstreamErrorField(obj.detail) ||
      stringifyUpstreamErrorField(obj.message) ||
      stringifyUpstreamErrorField(obj.error) ||
      stringifyUpstreamErrorField(obj.title);
    if (nested) return nested;
    try {
      return JSON.stringify(obj);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Extracts a concise human-readable detail string from an upstream error payload.
 * Supports string, nested object, and FastAPI/Pydantic array formats for `detail`, `message`, `error`, `errors`, and `title`.
 */
export function extractUpstreamErrorDetail(rawBody: string): string {
  if (!rawBody || !rawBody.trim()) return '';
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    const detail =
      stringifyUpstreamErrorField(parsed.detail) ||
      stringifyUpstreamErrorField(parsed.message) ||
      stringifyUpstreamErrorField(parsed.error) ||
      stringifyUpstreamErrorField(parsed.errors) ||
      stringifyUpstreamErrorField(parsed.title) ||
      rawBody.trim();
    return detail.replace(/\s+/g, ' ').trim().slice(0, 500);
  } catch {
    return rawBody.replace(/\s+/g, ' ').trim().slice(0, 500);
  }
}

/**
 * Sanitizes and hard-truncates image prompts before sending them to NVIDIA NIM image models:
 * - Strips accidental `"data:"` substrings that trigger NVIDIA's content/safety filter
 * - Collapses excessive whitespace
 * - Enforces a strict maximum character length (default 780 characters)
 */
export function sanitizeNvidiaImagePrompt(
  prompt: string,
  maxLength: number = MAX_IMAGE_PROMPT_CHARS
): string {
  const cleaned = prompt
    .replace(/data:/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= maxLength) {
    return cleaned;
  }

  return cleaned.slice(0, maxLength).trim();
}

/**
 * Maps upstream NVIDIA HTTP error responses to clear, actionable HTTP errors.
 */
function buildNvidiaHttpError(
  status: number,
  rawBody: string,
  stage: NvidiaStage,
  modelId?: string
): NvidiaNimError {
  const detail = extractUpstreamErrorDetail(rawBody);
  const stageLabel =
    stage === 'prompt_enhance'
      ? 'Nemotron prompt enhancement'
      : stage === 'keyframe'
      ? `NVIDIA keyframe generation${modelId ? ` (${modelId})` : ''}`
      : stage === 'video'
      ? `NVIDIA video synthesis${modelId ? ` (${modelId})` : ''}`
      : 'NVIDIA NIM configuration';

  if (status === 401) {
    return new NvidiaNimError(
      `NVIDIA NIM authentication failed (401) during ${stageLabel}: Your NVIDIA_API_KEY is invalid or expired. Verify your nvapi- key at https://build.nvidia.com and update .env.${detail ? ` (${detail})` : ''}`,
      401,
      'INVALID_API_KEY',
      stage
    );
  }

  if (status === 403) {
    return new NvidiaNimError(
      `NVIDIA NIM access denied (403) during ${stageLabel}: Your nvapi- key does not have permission for this model or endpoint. Verify your key permissions at https://build.nvidia.com.${detail ? ` (${detail})` : ''}`,
      403,
      'FORBIDDEN',
      stage
    );
  }

  if (status === 402) {
    return new NvidiaNimError(
      `NVIDIA NIM credit limit reached (402) during ${stageLabel}: Your account has insufficient API credits. Top up credits or check your account quota at https://build.nvidia.com.${detail ? ` (${detail})` : ''}`,
      402,
      'INSUFFICIENT_CREDITS',
      stage
    );
  }

  if (status === 404) {
    return new NvidiaNimError(
      `NVIDIA NIM model endpoint not found (404) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
      404,
      'MODEL_NOT_FOUND',
      stage
    );
  }

  if (status === 410) {
    return new NvidiaNimError(
      `NVIDIA NIM model endpoint retired / End-of-Life (410) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
      410,
      'MODEL_RETIRED',
      stage
    );
  }

  if (status === 429) {
    return new NvidiaNimError(
      `NVIDIA NIM rate limit exceeded (429) during ${stageLabel}: Too many requests or concurrent invocations. Please wait a moment and try again.${detail ? ` (${detail})` : ''}`,
      429,
      'RATE_LIMITED',
      stage
    );
  }

  if (status === 408 || status === 504) {
    return new NvidiaNimError(
      `NVIDIA NIM upstream request timed out (${status}) during ${stageLabel}. Please retry in a few seconds.${detail ? ` (${detail})` : ''}`,
      504,
      'UPSTREAM_TIMEOUT',
      stage
    );
  }

  if (status === 400 || status === 422) {
    return new NvidiaNimError(
      `NVIDIA NIM rejected the request (${status}) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
      status,
      'INVALID_REQUEST',
      stage
    );
  }

  return new NvidiaNimError(
    `NVIDIA NIM upstream error (${status}) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
    status >= 500 ? 502 : status,
    'UPSTREAM_ERROR',
    stage
  );
}

/**
 * Performs a native `fetch` with a dedicated timeout and optional external AbortSignal.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  stage: NvidiaStage,
  externalSignal?: AbortSignal
): Promise<globalThis.Response> {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new NvidiaNimError('Video generation was canceled.', 499, 'CANCELED', stage);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (timedOut) {
      const stageLabel =
        stage === 'prompt_enhance'
          ? 'Nemotron prompt enhancement'
          : stage === 'keyframe'
          ? 'NVIDIA keyframe generation'
          : 'NVIDIA video synthesis';
      throw new NvidiaNimError(
        `NVIDIA NIM upstream request timed out after ${Math.round(timeoutMs / 1000)}s during ${stageLabel}. Please try again.`,
        504,
        'UPSTREAM_TIMEOUT',
        stage
      );
    }

    if (externalSignal?.aborted) {
      throw new NvidiaNimError('Video generation was canceled.', 499, 'CANCELED', stage);
    }

    const msg = err instanceof Error ? err.message : 'Network error connecting to NVIDIA NIM';
    throw new NvidiaNimError(
      `Failed to reach NVIDIA NIM upstream service: ${msg}`,
      502,
      'UPSTREAM_NETWORK_ERROR',
      stage
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Detects image MIME type from a base64 payload prefix.
 */
export function detectImageMimeType(base64: string): string {
  if (base64.startsWith('/9j/')) return 'image/jpeg';
  if (base64.startsWith('iVBOR')) return 'image/png';
  if (base64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * Strips any existing data URI header and whitespace from a base64 string.
 */
export function stripDataUriPrefix(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).trim();
  }
  return trimmed;
}

/**
 * Builds a model-compatible request body for NVIDIA GenAI image generation endpoints.
 */
export function buildNvidiaKeyframePayload(
  modelId: string,
  prompt: string,
  options?: {
    width?: number;
    height?: number;
    steps?: number;
    cfgScale?: number;
    seed?: number;
  }
): Record<string, unknown> {
  const normalizedModel = modelId.toLowerCase();
  const cleanPrompt = sanitizeNvidiaImagePrompt(prompt, MAX_IMAGE_PROMPT_CHARS);

  // FLUX.2-klein-4b: strictly { prompt, width: 1024, height: 576, steps: 4 }
  // (never send steps > 4, seed, cfg_scale, samples, or aspect_ratio — NVIDIA NIM rejects extra fields with 422)
  if (normalizedModel.includes('flux.2-klein')) {
    const steps = Math.min(4, Math.max(1, options?.steps ?? 4));
    return {
      prompt: cleanPrompt,
      width: 1024,
      height: 576,
      steps,
    };
  }

  // FLUX-3-image-klein & Qwen-Image: { prompt, width: 1024, height: 1024, steps: 25, cfg_scale: 3.5, samples: 1 }
  if (normalizedModel.includes('flux-3-image-klein') || normalizedModel.includes('qwen')) {
    return {
      prompt: cleanPrompt,
      width: 1024,
      height: 1024,
      steps: options?.steps ?? 25,
      cfg_scale: options?.cfgScale ?? 3.5,
      samples: 1,
    };
  }

  // FLUX.1-schnell: strictly { prompt, width: 1024, height: 576, steps: 4 }
  if (normalizedModel.includes('flux.1-schnell')) {
    const steps = Math.min(4, Math.max(1, options?.steps ?? 4));
    return {
      prompt: cleanPrompt,
      width: 1024,
      height: 576,
      steps,
    };
  }

  return {
    prompt: cleanPrompt,
    width: options?.width ?? 1024,
    height: options?.height ?? 576,
    steps: options?.steps ?? 25,
    cfg_scale: options?.cfgScale ?? 3.5,
    samples: 1,
  };
}

/**
 * Extracts raw base64 image data across different NVIDIA GenAI response JSON shapes:
 * - `artifacts[0].base64`
 * - `data[0].b64_json`
 * - `image` (string or `{ base64, b64_json }`)
 * - `images[0]` (string or `{ base64, b64_json }`)
 * - `b64_json`
 */
export function extractKeyframeBase64(
  data: Record<string, any>
): { base64?: string; contentFiltered: boolean } {
  const firstArtifact = Array.isArray(data?.artifacts) ? data.artifacts[0] : undefined;
  const firstDataItem = Array.isArray(data?.data) ? data.data[0] : undefined;
  const firstImageItem = Array.isArray(data?.images) ? data.images[0] : undefined;

  if (
    firstArtifact?.finishReason === 'CONTENT_FILTERED' ||
    firstDataItem?.finishReason === 'CONTENT_FILTERED'
  ) {
    return { contentFiltered: true };
  }

  const imageField =
    typeof data?.image === 'string'
      ? data.image
      : data?.image && typeof data.image === 'object'
      ? data.image.base64 || data.image.b64_json
      : undefined;

  const imagesField =
    typeof firstImageItem === 'string'
      ? firstImageItem
      : firstImageItem && typeof firstImageItem === 'object'
      ? firstImageItem.base64 || firstImageItem.b64_json
      : undefined;

  const rawBase64: unknown =
    firstArtifact?.base64 ||
    firstDataItem?.b64_json ||
    imageField ||
    firstArtifact?.image ||
    firstDataItem?.base64 ||
    imagesField ||
    data?.b64_json;

  if (typeof rawBase64 !== 'string' || !rawBase64.trim()) {
    return { contentFiltered: false };
  }

  return {
    base64: stripDataUriPrefix(rawBase64),
    contentFiltered: false,
  };
}

/**
 * Runs an external CLI encoder (`ffmpeg` or ImageMagick `convert`) over stdin/stdout buffers.
 */
function runBufferEncoder(command: string, args: string[], inputBuffer: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: Buffer | null) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    try {
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      const stdoutChunks: Buffer[] = [];

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(null);
      }, 15_000);

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.on('error', () => {
        clearTimeout(timer);
        finish(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && stdoutChunks.length > 0) {
          finish(Buffer.concat(stdoutChunks));
        } else {
          finish(null);
        }
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE when the child exits early
      });
      child.stdin.end(inputBuffer);
    } catch {
      finish(null);
    }
  });
}

/**
 * Compresses and resizes an image buffer to JPEG at the specified dimensions and quality.
 * Prefers `sharp` if installed, falling back to `ffmpeg` or ImageMagick `convert`.
 */
async function encodeJpegBuffer(
  inputBuffer: Buffer,
  width: number,
  height: number,
  quality: number
): Promise<Buffer | null> {
  // 1. Try `sharp` dynamically if installed
  try {
    const sharpModuleName = 'sharp';
    const sharpMod = (await import(sharpModuleName)) as {
      default?: (input: Buffer) => {
        resize: (
          w: number,
          h: number,
          opts: { fit: string; position: string }
        ) => {
          jpeg: (opts: { quality: number; mozjpeg?: boolean }) => {
            toBuffer: () => Promise<Buffer>;
          };
        };
      };
    };
    const sharpFn = sharpMod?.default;
    if (typeof sharpFn === 'function') {
      return await sharpFn(inputBuffer)
        .resize(width, height, { fit: 'cover', position: 'centre' })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
    }
  } catch {
    // sharp is optional; fall through to buffer CLI helpers
  }

  // 2. Fallback to `ffmpeg` (stdin -> stdout MJPEG single frame, zero temp files)
  const qscale =
    quality >= 80 ? 4 : quality >= 70 ? 6 : quality >= 60 ? 9 : quality >= 50 ? 12 : 16;
  const ffmpegBuffer = await runBufferEncoder(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-vf',
      `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`,
      '-frames:v',
      '1',
      '-q:v',
      String(qscale),
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ],
    inputBuffer
  );
  if (ffmpegBuffer && ffmpegBuffer.length > 0) {
    return ffmpegBuffer;
  }

  // 3. Fallback to ImageMagick `convert`
  const convertBuffer = await runBufferEncoder(
    'convert',
    [
      '-',
      '-resize',
      `${width}x${height}^`,
      '-gravity',
      'center',
      '-extent',
      `${width}x${height}`,
      '-strip',
      '-quality',
      String(quality),
      'jpeg:-',
    ],
    inputBuffer
  );
  if (convertBuffer && convertBuffer.length > 0) {
    return convertBuffer;
  }

  return null;
}

/**
 * Ensures an inline image data URI stays within size limits for NVIDIA's hosted
 * video synthesis endpoints (inline JPEG/PNG data URI under ~200 KB).
 *
 * If the image payload exceeds `maxBytes` (default 180 KB), compresses and resizes it to
 * `1024x576` JPEG (starting at quality 80 and stepping down if needed to stay under limit).
 */
export async function compressKeyframeForSvd(
  imageDataUri: string,
  options?: {
    maxBytes?: number;
    targetWidth?: number;
    targetHeight?: number;
    initialQuality?: number;
  }
): Promise<string> {
  const trimmed = imageDataUri.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  const maxBytes = options?.maxBytes ?? MAX_SVD_KEYFRAME_BYTES;
  const targetWidth = options?.targetWidth ?? 1024;
  const targetHeight = options?.targetHeight ?? 576;
  const initialQuality = options?.initialQuality ?? 80;

  const cleanBase64 = stripDataUriPrefix(trimmed);
  const originalMime = detectImageMimeType(cleanBase64);
  const normalizedDataUri = `data:${originalMime};base64,${cleanBase64}`;
  const rawBuffer = Buffer.from(cleanBase64, 'base64');
  const dataUriBytes = Buffer.byteLength(normalizedDataUri, 'utf8');

  // If already JPEG/PNG and safely under the 180 KB threshold, return as-is
  if (
    dataUriBytes <= maxBytes &&
    rawBuffer.length <= maxBytes &&
    (originalMime === 'image/jpeg' || originalMime === 'image/png')
  ) {
    return normalizedDataUri;
  }

  console.log(
    `[NVIDIA NIM] Keyframe payload is ${Math.round(dataUriBytes / 1024)} KB (raw ${Math.round(
      rawBuffer.length / 1024
    )} KB, ${originalMime}); compressing to ${targetWidth}x${targetHeight} JPEG for NVIDIA video synthesis...`
  );

  const attempts: Array<{ width: number; height: number; quality: number }> = [
    { width: targetWidth, height: targetHeight, quality: initialQuality },
    { width: targetWidth, height: targetHeight, quality: 70 },
    { width: targetWidth, height: targetHeight, quality: 60 },
    { width: targetWidth, height: targetHeight, quality: 50 },
    { width: 896, height: 504, quality: 55 },
    { width: 768, height: 432, quality: 45 },
  ];

  let smallestDataUri: string | null = null;
  let smallestBytes = Infinity;

  for (const attempt of attempts) {
    const encoded = await encodeJpegBuffer(rawBuffer, attempt.width, attempt.height, attempt.quality);
    if (!encoded) {
      break;
    }

    const candidateUri = `data:image/jpeg;base64,${encoded.toString('base64')}`;
    const candidateBytes = Buffer.byteLength(candidateUri, 'utf8');

    if (candidateBytes < smallestBytes) {
      smallestBytes = candidateBytes;
      smallestDataUri = candidateUri;
    }

    if (candidateBytes <= maxBytes) {
      console.log(
        `[NVIDIA NIM] Compressed keyframe to ${attempt.width}x${attempt.height} JPEG (q=${attempt.quality}, data URI ${Math.round(
          candidateBytes / 1024
        )} KB, raw ${Math.round(encoded.length / 1024)} KB).`
      );
      return candidateUri;
    }
  }

  if (smallestDataUri) {
    console.warn(
      `[NVIDIA NIM] Using best-effort compressed keyframe JPEG (${Math.round(
        smallestBytes / 1024
      )} KB data URI).`
    );
    return smallestDataUri;
  }

  console.warn(
    '[NVIDIA NIM] Unable to compress oversized keyframe (neither sharp, ffmpeg, nor convert available); sending original payload.'
  );
  return normalizedDataUri;
}

/**
 * 1. Prompt Enhancer via NVIDIA NIM Chat Completions (Nemotron 3.5 Lightning)
 * Expands short user prompts into concise, vivid cinematic motion prompts.
 */
export async function enhancePromptWithNemotron(
  prompt: string,
  options?: { apiKey?: string; baseUrl?: string; signal?: AbortSignal }
): Promise<string> {
  const apiKey = requireNvidiaApiKey(options?.apiKey);
  const baseUrl = (options?.baseUrl || getNvidiaConfig().baseUrl).replace(/\/+$/, '');
  const directorModel =
    process.env.NVIDIA_DIRECTOR_MODEL?.trim() || NVIDIA_NEMOTRON_MODEL;
  const endpoint = `${baseUrl}/chat/completions`;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        model: directorModel,
        messages: [
          {
            role: 'system',
            content:
              'You are a cinematic director and visual prompt engineer for AI text-to-video diffusion. Expand short user prompts into a single concise, vivid cinematic scene and motion description strictly under 650 characters (about 60-85 words) with camera movement, lighting, lens depth, atmosphere, and natural physical motion. Output ONLY the enhanced prompt text with no quotes, markdown, URLs, or commentary.',
          },
          {
            role: 'user',
            content: prompt.trim(),
          },
        ],
        temperature: 0.6,
        max_tokens: 180,
        stream: false,
      }),
    },
    30_000,
    'prompt_enhance',
    options?.signal
  );

  if (!response.ok) {
    const errText = await response.text();
    throw buildNvidiaHttpError(response.status, errText, 'prompt_enhance');
  }

  const data = (await response.json()) as Record<string, any>;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    return prompt.trim();
  }

  // Strip surrounding quotation marks if the LLM wrapped its reply, and sanitize/truncate to safe length
  const cleaned = content.trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
  return sanitizeNvidiaImagePrompt(cleaned || prompt.trim(), MAX_IMAGE_PROMPT_CHARS);
}

/**
 * 2A. Keyframe Generation via NVIDIA GenAI Image Models with Automatic Fallback
 * Iterates through [NVIDIA_IMAGE_MODEL, ...NVIDIA_IMAGE_FALLBACK_MODELS], automatically
 * falling back on HTTP 410 (Gone / End-of-Life), 404 (Not Found), or 422 (Unprocessable Entity).
 */
export async function generateKeyframeWithFlux(
  prompt: string,
  options?: {
    apiKey?: string;
    width?: number;
    height?: number;
    steps?: number;
    cfgScale?: number;
    seed?: number;
    signal?: AbortSignal;
  }
): Promise<NvidiaKeyframeResult> {
  const apiKey = requireNvidiaApiKey(options?.apiKey);
  const { genaiBaseUrl } = getNvidiaConfig();
  const candidates = getNvidiaImageModelCandidates();

  let lastError: NvidiaNimError | null = null;
  const attemptErrors: string[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const modelId = candidates[i];
    const endpoint = `${genaiBaseUrl}/${modelId}`;
    const payload = buildNvidiaKeyframePayload(modelId, prompt, options);

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify(payload),
      },
      90_000,
      'keyframe',
      options?.signal
    );

    if (response.status === 410 || response.status === 404 || response.status === 422) {
      const errText = await response.text();
      const detail = extractUpstreamErrorDetail(errText);
      lastError = buildNvidiaHttpError(response.status, errText, 'keyframe', modelId);
      attemptErrors.push(`${modelId} (${response.status}${detail ? `: ${detail}` : ''})`);
      const nextModel = candidates[i + 1];
      if (nextModel) {
        const statusReason =
          response.status === 410
            ? 'Gone / End-of-Life'
            : response.status === 404
            ? 'Not Found'
            : 'Unprocessable Entity';
        console.warn(
          `[NVIDIA NIM] Keyframe model "${modelId}" returned HTTP ${response.status} (${statusReason})${
            detail ? ` — ${detail}` : ''
          }. Automatically falling back to "${nextModel}"...`
        );
        continue;
      }
      if (attemptErrors.length > 1) {
        throw new NvidiaNimError(
          `NVIDIA keyframe generation failed across all models (${attemptErrors.join(' | ')})`,
          lastError.statusCode,
          lastError.code,
          'keyframe'
        );
      }
      throw lastError;
    }

    if (!response.ok) {
      const errText = await response.text();
      throw buildNvidiaHttpError(response.status, errText, 'keyframe', modelId);
    }

    const data = (await response.json()) as Record<string, any>;
    const extracted = extractKeyframeBase64(data);

    if (extracted.contentFiltered) {
      throw new NvidiaNimError(
        `NVIDIA image model (${modelId}) filtered this prompt for safety policy compliance. Please rephrase your prompt and try again.`,
        400,
        'CONTENT_FILTERED',
        'keyframe'
      );
    }

    if (!extracted.base64) {
      throw new NvidiaNimError(
        `NVIDIA image model (${modelId}) succeeded but did not return an image payload.`,
        502,
        'EMPTY_KEYFRAME_RESPONSE',
        'keyframe'
      );
    }

    const mimeType = detectImageMimeType(extracted.base64);
    const dataUri = `data:${mimeType};base64,${extracted.base64}`;

    return { base64: extracted.base64, mimeType, dataUri, model: modelId };
  }

  throw (
    lastError ||
    new NvidiaNimError(
      `All configured NVIDIA keyframe models failed (${candidates.join(', ')}).`,
      410,
      'MODEL_RETIRED',
      'keyframe'
    )
  );
}

/**
 * Builds a model-compatible payload for NVIDIA hosted video synthesis endpoints.
 */
export function buildNvidiaVideoPayload(
  modelId: string,
  imageDataUri: string,
  options?: {
    prompt?: string;
    cfgScale?: number;
    seed?: number;
  }
): Record<string, unknown> {
  const normalized = modelId.toLowerCase();
  const cleanPrompt = options?.prompt
    ? sanitizeNvidiaImagePrompt(options.prompt, MAX_IMAGE_PROMPT_CHARS)
    : undefined;

  if (normalized.includes('wan2.2') || normalized.includes('cosmos')) {
    return {
      ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
      image: imageDataUri,
      seed: options?.seed ?? 0,
    };
  }

  return {
    ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
    image: imageDataUri,
    cfg_scale: options?.cfgScale ?? 2.5,
    seed: options?.seed ?? 0,
  };
}

/**
 * Extracts a playable MP4 URL or base64 data URI from an NVIDIA GenAI video JSON response.
 */
function extractNvidiaVideoUrl(data: Record<string, any>, modelId: string): string {
  const firstArtifact = Array.isArray(data?.artifacts) ? data.artifacts[0] : undefined;

  if (firstArtifact?.finishReason === 'CONTENT_FILTERED') {
    throw new NvidiaNimError(
      `NVIDIA video model (${modelId}) filtered this frame for safety compliance. Please try a different prompt.`,
      400,
      'CONTENT_FILTERED',
      'video'
    );
  }

  const nestedVideo =
    data?.video && typeof data.video === 'object' ? data.video.url || data.video.base64 : undefined;
  const firstOutput = Array.isArray(data?.output) ? data.output[0] : data?.output;
  const rawVideo: unknown =
    (typeof data?.video === 'string' && data.video) ||
    nestedVideo ||
    firstArtifact?.base64 ||
    firstArtifact?.video ||
    firstArtifact?.url ||
    data?.video_url ||
    data?.url ||
    data?.b64_json ||
    (typeof firstOutput === 'string' && firstOutput) ||
    (firstOutput && typeof firstOutput === 'object' && (firstOutput.video || firstOutput.url));

  if (typeof rawVideo !== 'string' || !rawVideo.trim()) {
    throw new NvidiaNimError(
      `NVIDIA video model (${modelId}) succeeded but did not return a video payload.`,
      502,
      'EMPTY_VIDEO_RESPONSE',
      'video'
    );
  }

  const trimmed = rawVideo.trim();
  if (/^https?:\/\//i.test(trimmed) || /^data:video\//i.test(trimmed)) {
    return trimmed;
  }

  const cleanBase64 = stripDataUriPrefix(trimmed);
  return `data:video/mp4;base64,${cleanBase64}`;
}

/**
 * Hands off a generated FLUX keyframe to Replicate's image-to-video endpoint when
 * REPLICATE_API_TOKEN is configured and hosted NVIDIA video endpoints return 404/410.
 */
async function handoffKeyframeToReplicateI2V(
  imageDataUri: string,
  options?: {
    prompt?: string;
    aspectRatio?: string;
    signal?: AbortSignal;
  }
): Promise<{ videoUrl: string; model: string }> {
  const token = process.env.REPLICATE_API_TOKEN?.trim() || '';
  if (token.length <= 5) {
    throw new Error('REPLICATE_API_TOKEN is not configured');
  }

  const model = process.env.REPLICATE_I2V_MODEL?.trim() || 'minimax/video-01';
  const endpoint = model.includes('/')
    ? `https://api.replicate.com/v1/models/${model}/predictions`
    : 'https://api.replicate.com/v1/predictions';

  const cleanPrompt = (options?.prompt || 'Smooth cinematic camera motion, photorealistic scene').trim();
  const input: Record<string, unknown> = model.includes('minimax')
    ? {
        prompt: cleanPrompt,
        first_frame_image: imageDataUri,
        prompt_optimizer: true,
      }
    : {
        prompt: cleanPrompt,
        image: imageDataUri,
        ...(options?.aspectRatio ? { aspect_ratio: options.aspectRatio } : {}),
      };

  const body = model.includes('/')
    ? JSON.stringify({ input })
    : JSON.stringify({ model, input });

  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Prefer: 'wait',
      },
      body,
    },
    120_000,
    'video',
    options?.signal
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Replicate i2v returned HTTP ${res.status}: ${extractUpstreamErrorDetail(errText)}`);
  }

  let prediction = (await res.json()) as Record<string, any>;
  const extractReplicateUrl = (pred: Record<string, any>): string | undefined => {
    const out = pred?.output;
    const candidate = Array.isArray(out)
      ? out[0]
      : typeof out === 'string'
      ? out
      : out?.video || out?.url;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
  };

  if (prediction.status === 'succeeded') {
    const url = extractReplicateUrl(prediction);
    if (url) return { videoUrl: url, model };
  }

  const predictionId = String(prediction.id || '');
  if (!predictionId) {
    throw new Error('Replicate i2v did not return a prediction ID');
  }

  const startTime = Date.now();
  const timeoutMs = 180_000;
  while (Date.now() - startTime < timeoutMs) {
    if (options?.signal?.aborted) {
      throw new NvidiaNimError('Video generation was canceled.', 499, 'CANCELED', 'video');
    }
    await new Promise((r) => setTimeout(r, 2500));
    const pollRes = await fetchWithTimeout(
      `https://api.replicate.com/v1/predictions/${predictionId}`,
      { headers: { Authorization: `Bearer ${token}` } },
      30_000,
      'video',
      options?.signal
    );
    if (!pollRes.ok) continue;
    prediction = (await pollRes.json()) as Record<string, any>;
    if (prediction.status === 'succeeded') {
      const url = extractReplicateUrl(prediction);
      if (url) return { videoUrl: url, model };
      throw new Error('Replicate i2v succeeded without an output URL');
    }
    if (prediction.status === 'failed' || prediction.status === 'canceled') {
      throw new Error(String(prediction.error || 'Replicate i2v failed'));
    }
  }

  throw new Error('Replicate i2v timed out waiting for completion');
}

/**
 * Hands off a generated FLUX keyframe to Fal.ai's image-to-video queue endpoint when
 * FAL_KEY is configured and hosted NVIDIA video endpoints return 404/410.
 */
async function handoffKeyframeToFalI2V(
  imageDataUri: string,
  options?: {
    prompt?: string;
    signal?: AbortSignal;
  }
): Promise<{ videoUrl: string; model: string }> {
  const falKey = process.env.FAL_KEY?.trim() || '';
  if (falKey.length <= 5) {
    throw new Error('FAL_KEY is not configured');
  }

  const model = process.env.FAL_I2V_MODEL?.trim() || 'fal-ai/minimax-video/image-to-video';
  const cleanPrompt = (options?.prompt || 'Smooth cinematic camera motion, photorealistic scene').trim();

  const submitRes = await fetchWithTimeout(
    `https://queue.fal.run/${model}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Key ${falKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: cleanPrompt,
        image_url: imageDataUri,
      }),
    },
    60_000,
    'video',
    options?.signal
  );

  if (!submitRes.ok) {
    const errText = await submitRes.text();
    throw new Error(`Fal.ai i2v returned HTTP ${submitRes.status}: ${extractUpstreamErrorDetail(errText)}`);
  }

  const submitted = (await submitRes.json()) as Record<string, any>;
  const immediateUrl = submitted?.video?.url || submitted?.video_url || submitted?.url;
  if (typeof immediateUrl === 'string' && immediateUrl.trim()) {
    return { videoUrl: immediateUrl.trim(), model };
  }

  const requestId = String(submitted.request_id || submitted.id || '');
  if (!requestId) {
    throw new Error('Fal.ai i2v did not return a request_id');
  }

  const startTime = Date.now();
  const timeoutMs = 180_000;
  while (Date.now() - startTime < timeoutMs) {
    if (options?.signal?.aborted) {
      throw new NvidiaNimError('Video generation was canceled.', 499, 'CANCELED', 'video');
    }
    await new Promise((r) => setTimeout(r, 2500));
    const statusRes = await fetchWithTimeout(
      `https://queue.fal.run/${model}/requests/${requestId}/status`,
      { headers: { Authorization: `Key ${falKey}` } },
      30_000,
      'video',
      options?.signal
    );
    if (!statusRes.ok) continue;
    const statusData = (await statusRes.json()) as Record<string, any>;
    if (statusData.status === 'COMPLETED') {
      const resultRes = await fetchWithTimeout(
        `https://queue.fal.run/${model}/requests/${requestId}`,
        { headers: { Authorization: `Key ${falKey}` } },
        30_000,
        'video',
        options?.signal
      );
      const resultData = (await resultRes.json()) as Record<string, any>;
      const url = resultData?.video?.url || resultData?.video_url || resultData?.url;
      if (typeof url === 'string' && url.trim()) {
        return { videoUrl: url.trim(), model };
      }
      throw new Error('Fal.ai i2v completed without returning a video URL');
    }
    if (statusData.status === 'FAILED') {
      throw new Error(String(statusData.error || 'Fal.ai i2v failed'));
    }
  }

  throw new Error('Fal.ai i2v timed out waiting for completion');
}

/**
 * Resolves even output dimensions for local FFmpeg Ken Burns MP4 synthesis.
 * Defaults to 1024x576 (16:9 576p matching FLUX.2-klein-4b native resolution).
 */
function resolveLocalMotionDimensions(options?: {
  width?: number;
  height?: number;
  aspectRatio?: string;
}): { width: number; height: number } {
  const toEven = (n: number) => Math.max(256, Math.round(n / 2) * 2);

  if (options?.width && options?.height) {
    return { width: toEven(options.width), height: toEven(options.height) };
  }

  if (options?.aspectRatio === '9:16') {
    return { width: 576, height: 1024 };
  }
  if (options?.aspectRatio === '1:1') {
    return { width: 768, height: 768 };
  }
  return { width: 1024, height: 576 };
}

/**
 * Decodes an image data URI or fetches an HTTP(S) image URL into a raw Buffer and file extension.
 */
async function resolveImageBuffer(
  imageInput: string,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; ext: string }> {
  const trimmed = imageInput.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const res = await fetchWithTimeout(trimmed, { method: 'GET' }, 30_000, 'video', signal);
    if (!res.ok) {
      throw new NvidiaNimError(
        `Failed to fetch keyframe image for local motion synthesis (HTTP ${res.status}).`,
        502,
        'KEYFRAME_FETCH_FAILED',
        'video'
      );
    }
    const arrayBuf = await res.arrayBuffer();
    const contentType = res.headers.get('content-type') || 'image/jpeg';
    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    return { buffer: Buffer.from(arrayBuf), ext };
  }

  const cleanBase64 = stripDataUriPrefix(trimmed);
  const mime = detectImageMimeType(cleanBase64);
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  return { buffer: Buffer.from(cleanBase64, 'base64'), ext };
}

/**
 * Synthesizes a smooth 4-second H.264 MP4 video locally on the server from a keyframe image
 * using `ffmpeg` with a cinematic slow Ken Burns zoom/pan (`zoompan`) and `libx264 -pix_fmt yuv420p`.
 *
 * Returns a browser-playable `data:video/mp4;base64,...` URL so generation works end-to-end
 * with only `NVIDIA_API_KEY`.
 */
export async function synthesizeLocalMotionVideo(
  imageDataUri: string,
  options?: {
    width?: number;
    height?: number;
    aspectRatio?: string;
    durationSec?: number;
    fps?: number;
    seed?: number;
    signal?: AbortSignal;
  }
): Promise<{ videoUrl: string; mimeType: string; width: number; height: number; durationSec: number }> {
  const { width, height } = resolveLocalMotionDimensions(options);
  const durationSec = Math.max(2, Math.min(10, Math.round(options?.durationSec ?? 4)));
  const fps = options?.fps ?? 25;
  const totalFrames = durationSec * fps;

  // Upscale working canvas 2x before zoompan so sub-pixel camera motion is silky-smooth with zero jitter
  const workW = width * 2;
  const workH = height * 2;

  const variant = Math.abs(Math.floor(options?.seed ?? 0)) % 3;
  // All expressions start/stay >= 1.04 zoom so horizontal/vertical pan stays strictly inside frame bounds
  const zoomExpr =
    variant === 2
      ? `1.16-0.12*(on/${totalFrames})`
      : `1.04+0.12*(on/${totalFrames})`;
  const xExpr =
    variant === 1
      ? `iw/2-(iw/zoom/2)-(iw*0.03)*(on/${totalFrames}-0.5)`
      : `iw/2-(iw/zoom/2)+(iw*0.03)*(on/${totalFrames}-0.5)`;
  const yExpr =
    variant === 2
      ? `ih/2-(ih/zoom/2)-(ih*0.02)*(on/${totalFrames}-0.5)`
      : `ih/2-(ih/zoom/2)+(ih*0.015)*(on/${totalFrames}-0.5)`;

  const filterGraph = [
    `scale=${workW}:${workH}:force_original_aspect_ratio=increase:out_range=tv`,
    `crop=${workW}:${workH}`,
    'setsar=1',
    `zoompan=z='${zoomExpr}':x='${xExpr}':y='${yExpr}':d=${totalFrames}:s=${width}x${height}:fps=${fps}`,
    'format=yuv420p',
  ].join(',');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cinegen-motion-'));
  try {
    const { buffer, ext } = await resolveImageBuffer(imageDataUri, options?.signal);
    const inputPath = path.join(tmpDir, `keyframe.${ext}`);
    const outputPath = path.join(tmpDir, 'output.mp4');

    await fs.writeFile(inputPath, buffer);

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      inputPath,
      '-vf',
      filterGraph,
      '-t',
      String(durationSec),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'main',
      '-level',
      '3.1',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-movflags',
      '+faststart',
      outputPath,
    ];

    await new Promise<void>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new NvidiaNimError('Video generation was canceled.', 499, 'CANCELED', 'video'));
        return;
      }

      const child = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (options?.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => {
        child.kill('SIGKILL');
        finish(new NvidiaNimError('Video generation was canceled.', 499, 'CANCELED', 'video'));
      };

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(
          new NvidiaNimError(
            'Local FFmpeg motion synthesis timed out after 60s.',
            504,
            'LOCAL_SYNTHESIS_TIMEOUT',
            'video'
          )
        );
      }, 60_000);

      if (options?.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.on('error', (err) => {
        finish(
          new NvidiaNimError(
            `Local FFmpeg motion synthesis failed to start (${err.message}). Ensure ffmpeg is installed on the server.`,
            500,
            'FFMPEG_UNAVAILABLE',
            'video'
          )
        );
      });

      child.on('close', (code) => {
        if (code === 0) {
          finish();
        } else {
          finish(
            new NvidiaNimError(
              `Local FFmpeg motion synthesis exited with code ${code}: ${stderr.trim().slice(0, 300)}`,
              500,
              'FFMPEG_SYNTHESIS_FAILED',
              'video'
            )
          );
        }
      });
    });

    const mp4Buffer = await fs.readFile(outputPath);
    if (!mp4Buffer || mp4Buffer.length === 0) {
      throw new NvidiaNimError(
        'Local FFmpeg motion synthesis produced an empty MP4 file.',
        500,
        'FFMPEG_EMPTY_OUTPUT',
        'video'
      );
    }

    console.log(
      `[NVIDIA NIM] Local FFmpeg Ken Burns synthesis succeeded (${width}x${height}, ${durationSec}s @ ${fps}fps, ${Math.round(
        mp4Buffer.length / 1024
      )} KB MP4).`
    );

    return {
      videoUrl: `data:video/mp4;base64,${mp4Buffer.toString('base64')}`,
      mimeType: 'video/mp4',
      width,
      height,
      durationSec,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 2B. Stage 3 Video Synthesis from Keyframe with Multi-Stage Automatic Fallback:
 * 1. Tries configured hosted NVIDIA video models (`wan-ai/wan2.2-animate-2-14b`, then `nvidia/cosmos-1_0-diffusion-7b`).
 * 2. If NVIDIA hosted video endpoints return HTTP 404 ("Function ... Not found for account") or 410:
 *    - Hands off the FLUX keyframe to Replicate (`REPLICATE_API_TOKEN`) or Fal.ai (`FAL_KEY`) if configured.
 *    - Otherwise synthesizes a 4-second cinematic Ken Burns MP4 locally using `ffmpeg`.
 */
export async function synthesizeVideoFromKeyframe(
  imageDataUri: string,
  options?: {
    apiKey?: string;
    prompt?: string;
    keyframeModel?: string;
    primaryModel?: string;
    fallbackModels?: string[];
    aspectRatio?: string;
    width?: number;
    height?: number;
    cfgScale?: number;
    seed?: number;
    signal?: AbortSignal;
    onProgress?: (update: {
      progress: number;
      message: string;
      fallbackUsed?: boolean;
      resolvedModel?: string;
    }) => void;
  }
): Promise<NvidiaAnimatedVideoResult> {
  const apiKey = requireNvidiaApiKey(options?.apiKey);
  const cfg = getNvidiaConfig();
  const candidates = getNvidiaVideoModelCandidates(
    options?.primaryModel ?? cfg.videoModel,
    options?.fallbackModels ?? cfg.videoFallbackModels
  );
  const keyframeModelLabel = options?.keyframeModel || cfg.imageModel;

  const compressedImageUri = await compressKeyframeForSvd(imageDataUri);

  const attemptErrors: string[] = [];
  let sawNotFoundOrGone = false;
  let lastError: NvidiaNimError | null = null;

  for (let i = 0; i < candidates.length; i++) {
    const modelId = candidates[i];
    const endpoint = `${cfg.genaiBaseUrl}/${modelId}`;

    if (i > 0) {
      options?.onProgress?.({
        progress: 76,
        message: `Trying secondary NVIDIA cloud video model (${modelId})...`,
        fallbackUsed: true,
        resolvedModel: modelId,
      });
    }

    const payload = buildNvidiaVideoPayload(modelId, compressedImageUri, {
      prompt: options?.prompt,
      cfgScale: options?.cfgScale,
      seed: options?.seed,
    });

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify(payload),
      },
      120_000,
      'video',
      options?.signal
    );

    if (response.ok) {
      const data = (await response.json()) as Record<string, any>;
      const videoUrl = extractNvidiaVideoUrl(data, modelId);
      const renderNote = `NVIDIA Cloud Video (${modelId})`;
      return {
        videoUrl,
        mimeType: 'video/mp4',
        model: modelId,
        renderMode: 'nvidia-cloud-video',
        renderNote,
        fallbackUsed: i > 0,
        fallbackReason: i > 0 ? attemptErrors.join(' | ') : undefined,
        metadata: {
          renderMode: 'nvidia-cloud-video',
          renderNote,
          keyframeModel: keyframeModelLabel,
          videoModel: modelId,
          cloudFallbackUsed: i > 0,
        },
      };
    }

    const errText = await response.text();
    const detail = extractUpstreamErrorDetail(errText);
    lastError = buildNvidiaHttpError(response.status, errText, 'video', modelId);

    // Surface authentication/cancellation errors immediately
    if (response.status === 401 || response.status === 403) {
      throw lastError;
    }

    if (response.status === 404 || response.status === 410) {
      sawNotFoundOrGone = true;
      attemptErrors.push(`${modelId} (HTTP ${response.status}${detail ? `: ${detail}` : ''})`);
      const nextModel = candidates[i + 1];
      console.warn(
        `[NVIDIA NIM] Hosted video model "${modelId}" returned HTTP ${response.status}${
          detail ? ` (${detail})` : ''
        }.${nextModel ? ` Trying "${nextModel}" next...` : ' All hosted NVIDIA video candidates unavailable; triggering automatic fallback.'}`
      );
      continue;
    }

    // For 422/400/429/402 on a candidate, try next candidate if available before giving up
    attemptErrors.push(`${modelId} (HTTP ${response.status}${detail ? `: ${detail}` : ''})`);
    if (candidates[i + 1]) {
      console.warn(
        `[NVIDIA NIM] Hosted video model "${modelId}" returned HTTP ${response.status}${
          detail ? ` (${detail})` : ''
        }. Trying "${candidates[i + 1]}" next...`
      );
      continue;
    }
    break;
  }

  // If NVIDIA hosted video functions returned 404/410, trigger automatic fallback
  if (sawNotFoundOrGone) {
    const cloudReason = attemptErrors.join(' | ');
    const hasReplicate = (process.env.REPLICATE_API_TOKEN?.trim() || '').length > 5;
    const hasFal = (process.env.FAL_KEY?.trim() || '').length > 5;

    // Fallback 1: External Replicate Image-to-Video handoff when REPLICATE_API_TOKEN is set
    if (hasReplicate) {
      try {
        options?.onProgress?.({
          progress: 82,
          message: 'Hosted NVIDIA video unavailable (404) — handing off FLUX keyframe to Replicate image-to-video...',
          fallbackUsed: true,
          resolvedModel: process.env.REPLICATE_I2V_MODEL?.trim() || 'minimax/video-01',
        });

        const repResult = await handoffKeyframeToReplicateI2V(imageDataUri, {
          prompt: options?.prompt,
          aspectRatio: options?.aspectRatio,
          signal: options?.signal,
        });
        const renderNote = `NVIDIA Keyframe (${keyframeModelLabel}) + Replicate Cloud Video (${repResult.model})`;
        return {
          videoUrl: repResult.videoUrl,
          mimeType: 'video/mp4',
          model: repResult.model,
          renderMode: 'nvidia-keyframe-replicate-i2v',
          renderNote,
          fallbackUsed: true,
          fallbackReason: cloudReason,
          metadata: {
            renderMode: 'nvidia-keyframe-replicate-i2v',
            renderNote,
            keyframeModel: keyframeModelLabel,
            videoModel: repResult.model,
            cloudFallbackUsed: true,
          },
        };
      } catch (repErr: unknown) {
        if (repErr instanceof NvidiaNimError && repErr.code === 'CANCELED') {
          throw repErr;
        }
        console.warn('[NVIDIA NIM] Replicate i2v fallback failed, continuing to next fallback:', repErr);
      }
    }

    // Fallback 2: External Fal.ai Image-to-Video handoff when FAL_KEY is set
    if (hasFal) {
      try {
        options?.onProgress?.({
          progress: 84,
          message: 'Hosted NVIDIA video unavailable (404) — handing off FLUX keyframe to Fal.ai image-to-video...',
          fallbackUsed: true,
          resolvedModel: process.env.FAL_I2V_MODEL?.trim() || 'fal-ai/minimax-video/image-to-video',
        });

        const falResult = await handoffKeyframeToFalI2V(imageDataUri, {
          prompt: options?.prompt,
          signal: options?.signal,
        });
        const renderNote = `NVIDIA Keyframe (${keyframeModelLabel}) + Fal.ai Cloud Video (${falResult.model})`;
        return {
          videoUrl: falResult.videoUrl,
          mimeType: 'video/mp4',
          model: falResult.model,
          renderMode: 'nvidia-keyframe-fal-i2v',
          renderNote,
          fallbackUsed: true,
          fallbackReason: cloudReason,
          metadata: {
            renderMode: 'nvidia-keyframe-fal-i2v',
            renderNote,
            keyframeModel: keyframeModelLabel,
            videoModel: falResult.model,
            cloudFallbackUsed: true,
          },
        };
      } catch (falErr: unknown) {
        if (falErr instanceof NvidiaNimError && falErr.code === 'CANCELED') {
          throw falErr;
        }
        console.warn('[NVIDIA NIM] Fal.ai i2v fallback failed, continuing to local motion synthesis:', falErr);
      }
    }

    // Fallback 3: Local server-side FFmpeg Ken Burns motion synthesis from the FLUX.2-klein-4b keyframe
    const resolvedLocalModel = `${keyframeModelLabel} + local-motion-synthesis`;
    options?.onProgress?.({
      progress: 86,
      message: 'Synthesizing cinematic camera motion locally from NVIDIA FLUX keyframe...',
      fallbackUsed: true,
      resolvedModel: resolvedLocalModel,
    });

    const localVideo = await synthesizeLocalMotionVideo(imageDataUri, {
      width: options?.width,
      height: options?.height,
      aspectRatio: options?.aspectRatio,
      durationSec: 4,
      fps: 25,
      seed: options?.seed ?? 0,
      signal: options?.signal,
    });

    const renderNote = 'NVIDIA Keyframe + Local Motion Synthesis';
    return {
      videoUrl: localVideo.videoUrl,
      mimeType: localVideo.mimeType,
      model: resolvedLocalModel,
      renderMode: 'nvidia-keyframe-local-motion',
      renderNote,
      fallbackUsed: true,
      fallbackReason: cloudReason,
      metadata: {
        renderMode: 'nvidia-keyframe-local-motion',
        renderNote,
        keyframeModel: keyframeModelLabel,
        videoModel: 'local-ffmpeg-ken-burns',
        cloudFallbackUsed: true,
      },
    };
  }

  throw (
    lastError ||
    new NvidiaNimError(
      `NVIDIA video synthesis failed across all candidates (${attemptErrors.join(' | ') || candidates.join(', ')}).`,
      502,
      'UPSTREAM_ERROR',
      'video'
    )
  );
}

/**
 * Backward-compatible alias for Stage 3 video synthesis from a keyframe image.
 */
export async function animateKeyframeWithSvd(
  imageDataUri: string,
  options?: {
    apiKey?: string;
    prompt?: string;
    keyframeModel?: string;
    cfgScale?: number;
    seed?: number;
    signal?: AbortSignal;
  }
): Promise<NvidiaAnimatedVideoResult> {
  return synthesizeVideoFromKeyframe(imageDataUri, options);
}

/**
 * Full Text-to-Video Pipeline via NVIDIA NIM:
 * (Optional) Nemotron prompt enhancement -> Active keyframe model -> Hosted NVIDIA Video (with Replicate/Fal/FFmpeg fallback).
 */
export async function generateVideoWithNvidiaNim(
  params: NvidiaVideoPipelineParams
): Promise<NvidiaVideoPipelineResult> {
  const apiKey = requireNvidiaApiKey();
  const cfg = getNvidiaConfig();
  const originalPrompt = params.prompt.trim();
  let activePrompt = originalPrompt;
  let enhancedPrompt: string | undefined;

  // Optional Pre-Step: Enhance prompt using Nemotron 3.5 Lightning
  if (params.enhancePrompt) {
    params.onProgress?.({
      progress: 15,
      message: 'Enhancing cinematic prompt with NVIDIA Nemotron...',
    });

    try {
      const enhanced = await enhancePromptWithNemotron(originalPrompt, {
        apiKey,
        signal: params.signal,
      });
      if (enhanced && enhanced !== originalPrompt) {
        activePrompt = enhanced;
        enhancedPrompt = enhanced;
      }
    } catch (err: unknown) {
      // Surface auth, billing, rate-limit, and cancellation errors immediately
      if (
        err instanceof NvidiaNimError &&
        (err.statusCode === 401 ||
          err.statusCode === 403 ||
          err.statusCode === 402 ||
          err.statusCode === 429 ||
          err.code === 'CANCELED')
      ) {
        throw err;
      }
      // For transient Nemotron errors, warn and continue with original prompt
      console.warn('[NVIDIA NIM] Nemotron prompt enhancement skipped, continuing with original prompt:', err);
    }
  }

  // Step A: Keyframe generation with configured active image model + fallbacks
  params.onProgress?.({
    progress: 35,
    message: `Generating keyframe with ${cfg.imageModel}...`,
    enhancedPrompt,
  });

  const keyframe = await generateKeyframeWithFlux(activePrompt, {
    apiKey,
    width: params.width ?? 1024,
    height: params.height ?? 576,
    steps: params.steps,
    cfgScale: params.cfgScale,
    seed: params.seed ?? 0,
    signal: params.signal,
  });

  // Step B: Synthesize video from keyframe (NVIDIA Cloud Video -> Replicate/Fal i2v -> Local FFmpeg Motion)
  params.onProgress?.({
    progress: 70,
    message: `Synthesizing video motion with ${cfg.videoModel}...`,
    enhancedPrompt,
  });

  const animated = await synthesizeVideoFromKeyframe(keyframe.dataUri, {
    apiKey,
    prompt: activePrompt,
    keyframeModel: keyframe.model || cfg.imageModel,
    primaryModel: cfg.videoModel,
    fallbackModels: cfg.videoFallbackModels,
    aspectRatio: params.aspectRatio,
    width: params.width,
    height: params.height,
    cfgScale: params.svdCfgScale ?? 2.5,
    seed: params.seed ?? 0,
    signal: params.signal,
    onProgress: (update) => {
      params.onProgress?.({
        progress: update.progress,
        message: update.message,
        enhancedPrompt,
        fallbackUsed: update.fallbackUsed,
        resolvedModel: update.resolvedModel,
      });
    },
  });

  params.onProgress?.({
    progress: 100,
    message: `Video ready (${animated.renderNote}).`,
    enhancedPrompt,
    fallbackUsed: animated.fallbackUsed,
    resolvedModel: animated.model,
  });

  return {
    provider: 'nvidia',
    model: cfg.videoModel,
    resolvedModel: animated.model,
    prompt: originalPrompt,
    enhancedPrompt,
    videoUrl: animated.videoUrl,
    thumbnailUrl: keyframe.dataUri,
    renderMode: animated.renderMode,
    renderNote: animated.renderNote,
    fallbackUsed: animated.fallbackUsed,
    fallbackReason: animated.fallbackReason,
    metadata: animated.metadata,
  };
}
