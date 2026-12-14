import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Client, handle_file } from '@gradio/client';
import { getEnv, resolveVideoDimensions } from '../config/env.ts';
import {
  type VideoRestyleKey,
  applyVideoRestyle,
  extractVideoFrames,
  filePathToOutputUrl,
  generateProceduralSfx,
  makeOutputPath,
  muxAudioOntoVideo,
  probeMedia,
  runFfmpeg,
} from './ffmpegStudio.ts';

export type HfSpacesEngineBadge = 'ltx-video-distilled' | 'wan-2.1';

export interface HfSpacesVideoOptions {
  prompt: string;
  keyframePath?: string;
  keyframeUrl?: string;
  keyframeModel?: string;
  durationSec: number;
  aspectRatio: string;
  resolution: string;
  seed?: number;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  outputPrefix?: string;
  /** Optional lazy keyframe generator used only if T2V Spaces fail and an I2V ZeroGPU Space can take over */
  ensureKeyframe?: () => Promise<{ filePath: string; url: string; model: string } | null>;
  attempts?: string[];
}

export interface HfSpacesVideoResult {
  filePath: string;
  url: string;
  thumbnailUrl: string;
  thumbnailPath: string;
  width: number;
  height: number;
  duration: number;
  renderBackend: HfSpacesEngineBadge;
  spaceId: string;
  endpoint: string;
  keyframeModel: string;
  providerAttempts: string[];
}

export class HfSpacesQuotaError extends Error {
  public readonly code = 'HF_ZEROGPU_QUOTA_EXCEEDED';
  public readonly attempts: string[];

  constructor(detail: string, attempts: string[]) {
    super(
      `Hugging Face ZeroGPU daily free quota reached (${detail}). Open "Backends & Keys" in the top bar to add a free HF_TOKEN for higher ZeroGPU quota, or connect a free Google Colab T4 COMFYUI_URL (zero manual .env editing required).`
    );
    this.name = 'HfSpacesQuotaError';
    this.attempts = attempts;
  }
}

interface GradioParamDef {
  label?: string;
  parameter_name?: string;
  parameter_default?: unknown;
  parameter_has_default?: boolean;
  type?: string | { type?: unknown; description?: string };
  description?: string;
  component?: string;
  example_input?: unknown;
  python_type?: { type?: string; description?: string };
}

interface GradioEndpointDef {
  parameters?: GradioParamDef[];
  returns?: GradioParamDef[];
}

interface GradioApiSchema {
  named_endpoints?: Record<string, GradioEndpointDef>;
  unnamed_endpoints?: Record<string, GradioEndpointDef>;
}

interface CachedSchema {
  schema: GradioApiSchema;
  fetchedAt: number;
}

const SCHEMA_CACHE_TTL_MS = 15 * 60 * 1000;
const schemaCache = new Map<string, CachedSchema>();

interface SpaceCandidate {
  spaceId: string;
  badge: HfSpacesEngineBadge;
  supportsT2v: boolean;
  supportsI2v: boolean;
  requiresImage: boolean;
  connectTimeoutMs: number;
  predictTimeoutMs: number;
}

const SPACE_CASCADE: SpaceCandidate[] = [
  {
    spaceId: 'Lightricks/ltx-video-distilled',
    badge: 'ltx-video-distilled',
    supportsT2v: true,
    supportsI2v: true,
    requiresImage: false,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'Wan-AI/Wan2.1',
    badge: 'wan-2.1',
    supportsT2v: true,
    supportsI2v: true,
    requiresImage: false,
    connectTimeoutMs: 20_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'multimodalart/wan2-1-fast',
    badge: 'wan-2.1',
    supportsT2v: false,
    supportsI2v: true,
    requiresImage: true,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'zerogpu-aoti/wan2-2-fp8da-aoti-faster',
    badge: 'wan-2.1',
    supportsT2v: false,
    supportsI2v: true,
    requiresImage: true,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
];

function isQuotaErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('zerogpu') ||
    lower.includes('gpu quota') ||
    lower.includes('exceeded your') ||
    lower.includes('daily quota') ||
    lower.includes('too many requests') ||
    lower.includes('429') ||
    lower.includes('unlogged user') ||
    lower.includes('sign in to continue')
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function parseNumericBounds(description?: string): { min?: number; max?: number } {
  if (!description) return {};
  const match = /between\s+(-?\d+(?:\.\d+)?)\s+and\s+(-?\d+(?:\.\d+)?)/i.exec(description);
  if (!match) return {};
  const min = Number(match[1]);
  const max = Number(match[2]);
  return {
    min: Number.isFinite(min) ? min : undefined,
    max: Number.isFinite(max) ? max : undefined,
  };
}

function clamp(val: number, min?: number, max?: number): number {
  let out = val;
  if (min !== undefined) out = Math.max(min, out);
  if (max !== undefined) out = Math.min(max, out);
  return out;
}

function snapToMultiple(val: number, multiple: number, min?: number, max?: number): number {
  const clamped = clamp(val, min, max);
  let snapped = Math.round(clamped / multiple) * multiple;
  if (min !== undefined && snapped < min) snapped = Math.ceil(min / multiple) * multiple;
  if (max !== undefined && snapped > max) snapped = Math.floor(max / multiple) * multiple;
  return snapped;
}

function resolveSpaceDimensions(aspectRatio: string): { width: number; height: number } {
  switch (aspectRatio) {
    case '9:16':
    case '2:3':
    case '3:4':
      return { width: 512, height: 704 };
    case '1:1':
      return { width: 576, height: 576 };
    case '21:9':
      return { width: 768, height: 384 };
    case '4:3':
    case '3:2':
      return { width: 640, height: 512 };
    case '16:9':
    default:
      return { width: 704, height: 512 };
  }
}

function endpointReturnsVideo(def: GradioEndpointDef): boolean {
  const rets = def.returns || [];
  return rets.some((r) => {
    const comp = (r.component || '').toLowerCase();
    const label = (r.label || '').toLowerCase();
    return comp === 'video' || (comp !== 'slider' && comp !== 'number' && label.includes('video'));
  });
}

function isHelperEndpoint(endpointName: string): boolean {
  return /^\/?(handle_|update_|upload_|select_|lambda)/i.test(endpointName);
}

function endpointHasImageInput(def: GradioEndpointDef): boolean {
  const params = def.parameters || [];
  return params.some((p) => {
    const comp = (p.component || '').toLowerCase();
    const name = (p.parameter_name || '').toLowerCase();
    return comp === 'image' || name === 'input_image' || name === 'image';
  });
}

function endpointHasPromptInput(def: GradioEndpointDef): boolean {
  const params = def.parameters || [];
  return params.some((p) => {
    const name = (p.parameter_name || '').toLowerCase();
    const label = (p.label || '').toLowerCase();
    return name.includes('prompt') || label.includes('prompt');
  });
}

function selectEndpointFromSchema(
  schema: GradioApiSchema,
  hasImage: boolean
): { endpoint: string; def: GradioEndpointDef } | null {
  const named = Object.entries(schema.named_endpoints || {});
  const videoEndpoints = named.filter(
    ([ep, def]) => !isHelperEndpoint(ep) && endpointReturnsVideo(def)
  );

  if (videoEndpoints.length === 0) {
    // Fallback: check unnamed endpoints
    const unnamed = Object.entries(schema.unnamed_endpoints || {}).filter(([, def]) =>
      endpointReturnsVideo(def)
    );
    if (unnamed.length > 0) {
      return { endpoint: unnamed[0][0], def: unnamed[0][1] };
    }
    return null;
  }

  if (hasImage) {
    // Prefer explicit image-to-video endpoint
    const i2vExact = videoEndpoints.find(([ep]) =>
      /image.?to.?video|i2v/i.test(ep)
    );
    if (i2vExact) return { endpoint: i2vExact[0], def: i2vExact[1] };

    // Next prefer any video generation endpoint that accepts both an Image and a Prompt
    const withImageAndPrompt = videoEndpoints.find(
      ([ep, def]) =>
        !/video.?to.?video|v2v/i.test(ep) &&
        endpointHasImageInput(def) &&
        endpointHasPromptInput(def)
    );
    if (withImageAndPrompt) return { endpoint: withImageAndPrompt[0], def: withImageAndPrompt[1] };

    // Next prefer any video endpoint that accepts an Image component
    const withImage = videoEndpoints.find(
      ([ep, def]) => !/video.?to.?video|v2v/i.test(ep) && endpointHasImageInput(def)
    );
    if (withImage) return { endpoint: withImage[0], def: withImage[1] };
  } else {
    // Prefer explicit text-to-video endpoint
    const t2vExact = videoEndpoints.find(([ep]) =>
      /text.?to.?video|t2v/i.test(ep)
    );
    if (t2vExact) return { endpoint: t2vExact[0], def: t2vExact[1] };

    // Prefer video endpoint with prompt that doesn't require an Image component
    const t2vGeneric = videoEndpoints.find(
      ([ep, def]) =>
        !/video.?to.?video|v2v/i.test(ep) &&
        endpointHasPromptInput(def) &&
        !endpointHasImageInput(def)
    );
    if (t2vGeneric) return { endpoint: t2vGeneric[0], def: t2vGeneric[1] };
  }

  // Last resort: any generate/predict video endpoint
  const fallback = videoEndpoints.find(
    ([ep, def]) => !/video.?to.?video|v2v/i.test(ep) && endpointHasPromptInput(def)
  );
  if (fallback) return { endpoint: fallback[0], def: fallback[1] };

  return { endpoint: videoEndpoints[0][0], def: videoEndpoints[0][1] };
}

function buildDynamicPredictArgs(params: {
  endpoint: string;
  def: GradioEndpointDef;
  prompt: string;
  durationSec: number;
  aspectRatio: string;
  seed?: number;
  imagePath?: string;
}): unknown[] {
  const { width: targetW, height: targetH } = resolveSpaceDimensions(params.aspectRatio);
  const isI2v = Boolean(params.imagePath) && !/text.?to.?video|t2v/i.test(params.endpoint);
  const effectiveSeed =
    typeof params.seed === 'number' && Number.isFinite(params.seed)
      ? Math.abs(Math.floor(params.seed)) % 2_147_483_647
      : Math.floor(Math.random() * 1_000_000);
  const randomizeSeed = params.seed === undefined;
  const negativeDefault =
    'worst quality, inconsistent motion, blurry, jittery, distorted, watermark, static frame';

  const schemaParams = params.def.parameters || [];

  return schemaParams.map((p) => {
    const name = (p.parameter_name || '').toLowerCase();
    const label = (p.label || '').toLowerCase();
    const comp = (p.component || '').toLowerCase();
    const bounds = parseNumericBounds(p.description);

    // 1. Image input parameter
    if (comp === 'image') {
      if (params.imagePath && fs.existsSync(params.imagePath)) {
        return handle_file(params.imagePath);
      }
      return p.parameter_has_default ? p.parameter_default : null;
    }

    // Non-image filepath fields (e.g. input_image_filepath / input_video_filepath on T2V endpoint)
    if (name.includes('image_filepath') || name.includes('video_filepath')) {
      if (name.includes('image') && isI2v && params.imagePath && fs.existsSync(params.imagePath)) {
        return handle_file(params.imagePath);
      }
      return p.parameter_has_default ? p.parameter_default : null;
    }

    // 2. Negative prompt (must check BEFORE generic 'prompt')
    if (name.includes('negative') || label.includes('negative')) {
      if (typeof p.parameter_default === 'string' && p.parameter_default.trim()) {
        return p.parameter_default;
      }
      return negativeDefault;
    }

    // 3. Prompt
    if (name.includes('prompt') || label.includes('prompt')) {
      return params.prompt;
    }

    // 4. Mode dropdown (e.g. LTX-Video uses 'text-to-video' vs 'image-to-video')
    if (name === 'mode' || label === 'mode' || name === 'task') {
      return isI2v ? 'image-to-video' : 'text-to-video';
    }

    // 5. Height / Width sliders (snap to multiple of 32 inside Space slider bounds)
    if (name === 'height' || name === 'height_ui' || label === 'height' || label.startsWith('output height')) {
      return snapToMultiple(targetH, 32, bounds.min ?? 256, bounds.max ?? 1024);
    }
    if (name === 'width' || name === 'width_ui' || label === 'width' || label.startsWith('output width')) {
      return snapToMultiple(targetW, 32, bounds.min ?? 256, bounds.max ?? 1024);
    }

    // 6. Aspect ratio / size dropdown (e.g. Wan 2.1 Space)
    if (name.includes('size') || name.includes('resolution') || name.includes('aspect')) {
      if (p.parameter_has_default && p.parameter_default !== undefined) {
        return p.parameter_default;
      }
    }

    // 7. Duration (seconds)
    if (name.includes('duration') || label.includes('duration')) {
      const clamped = clamp(params.durationSec, bounds.min ?? 1, bounds.max ?? 5);
      // Keep integer if bounds/default look integer-based, else 1 decimal
      const defNum = typeof p.parameter_default === 'number' ? p.parameter_default : 2;
      return Number.isInteger(defNum) ? Math.round(clamped) : Number(clamped.toFixed(1));
    }

    // 8. Seed / randomize_seed
    if (name.includes('randomize') || label.includes('randomize')) {
      return randomizeSeed;
    }
    if (name === 'seed' || name === 'seed_ui' || label === 'seed') {
      return Math.round(clamp(effectiveSeed, bounds.min ?? 0, bounds.max ?? 2_147_483_647));
    }

    // 9. Preserve Space default for guidance, steps, frames, improve_texture, etc.
    if (p.parameter_has_default && p.parameter_default !== undefined) {
      return p.parameter_default;
    }

    if (comp === 'checkbox') return false;
    if (comp === 'slider' || comp === 'number') return bounds.min ?? 1;
    return null;
  });
}

function extractVideoLocation(payload: unknown): { url?: string; localPath?: string } | null {
  if (!payload) return null;

  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (/^https?:\/\//i.test(trimmed)) return { url: trimmed };
    if (/\.(mp4|webm|mov|mkv)$/i.test(trimmed) && fs.existsSync(trimmed)) {
      return { localPath: trimmed };
    }
    return null;
  }

  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractVideoLocation(item);
      if (found) return found;
    }
    return null;
  }

  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    // Gradio VideoData: { video: { url, path }, subtitles }
    if (obj.video) {
      const nested = extractVideoLocation(obj.video);
      if (nested) return nested;
    }
    if (typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url)) {
      return { url: obj.url };
    }
    if (typeof obj.path === 'string') {
      if (/^https?:\/\//i.test(obj.path)) return { url: obj.path };
      if (fs.existsSync(obj.path)) return { localPath: obj.path };
    }
    if (typeof obj.data === 'string' && /^https?:\/\//i.test(obj.data)) {
      return { url: obj.data };
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') {
        const deep = extractVideoLocation(val);
        if (deep) return deep;
      }
    }
  }

  return null;
}

async function downloadOrCopyVideo(
  loc: { url?: string; localPath?: string },
  prefix: string,
  hfToken?: string
): Promise<string> {
  if (loc.localPath && fs.existsSync(loc.localPath)) {
    const ext = path.extname(loc.localPath).replace(/^\./, '') || 'mp4';
    const out = makeOutputPath(prefix, ext);
    await fsp.copyFile(loc.localPath, out.filePath);
    return out.filePath;
  }

  if (!loc.url) {
    throw new Error('Gradio Space returned no downloadable video URL or file path');
  }

  const headers: Record<string, string> = {};
  if (hfToken && /hf\.space|huggingface\.co/i.test(loc.url)) {
    headers.Authorization = `Bearer ${hfToken}`;
  }

  const resp = await fetch(loc.url, {
    headers,
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok) {
    throw new Error(`Failed to download ZeroGPU video (${resp.status}) from ${loc.url}`);
  }

  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  const ext = ct.includes('webm') || loc.url.toLowerCase().includes('.webm') ? 'webm' : 'mp4';
  const out = makeOutputPath(prefix, ext);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 1024) {
    throw new Error(`Downloaded ZeroGPU video payload was unexpectedly small (${buf.length} bytes)`);
  }
  await fsp.writeFile(out.filePath, buf);
  return out.filePath;
}

async function normalizeAndMuxVideo(params: {
  rawVideoPath: string;
  aspectRatio: string;
  resolution: string;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  outputPrefix: string;
}): Promise<{ filePath: string; url: string; width: number; height: number; duration: number }> {
  const { width: targetW, height: targetH } = resolveVideoDimensions(
    params.aspectRatio,
    params.resolution
  );
  const normOut = makeOutputPath(`${params.outputPrefix}_norm`, 'mp4');

  // Always normalize to H.264 yuv420p MP4 scaled cleanly to the requested resolution
  const vf = `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetW}:${targetH},setsar=1,format=yuv420p`;

  await runFfmpeg([
    '-i',
    params.rawVideoPath,
    '-vf',
    vf,
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '19',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    normOut.filePath,
  ]);

  await fsp.unlink(params.rawVideoPath).catch(() => {});
  let currentPath = normOut.filePath;

  if (params.restyle) {
    const restyled = await applyVideoRestyle(
      currentPath,
      params.restyle,
      `${params.outputPrefix}_restyle`
    );
    await fsp.unlink(currentPath).catch(() => {});
    currentPath = restyled.filePath;
  }

  let info = await probeMedia(currentPath);

  if ((params.audioPath || params.audioCue) && !info.hasAudio) {
    let tempSfxPath: string | undefined;
    try {
      let audioFile = params.audioPath;
      if (!audioFile && params.audioCue) {
        const sfx = await generateProceduralSfx(params.audioCue, Math.max(1, info.duration));
        audioFile = sfx.filePath;
        tempSfxPath = sfx.filePath;
      }
      if (audioFile) {
        const muxed = await muxAudioOntoVideo({
          videoPath: currentPath,
          audioPath: audioFile,
          mixOriginal: false,
          outputPrefix: `${params.outputPrefix}_av`,
        });
        await fsp.unlink(currentPath).catch(() => {});
        currentPath = muxed.filePath;
        info = await probeMedia(currentPath);
      }
    } catch {
      // Non-fatal: keep normalized real diffusion video if optional SFX mux fails
    } finally {
      if (tempSfxPath) {
        await fsp.unlink(tempSfxPath).catch(() => {});
      }
    }
  }

  return {
    filePath: currentPath,
    url: filePathToOutputUrl(currentPath),
    width: info.width,
    height: info.height,
    duration: info.duration,
  };
}

function getSpaceSchemaCached(spaceId: string): GradioApiSchema | null {
  const hit = schemaCache.get(spaceId);
  if (hit && Date.now() - hit.fetchedAt < SCHEMA_CACHE_TTL_MS) {
    return hit.schema;
  }
  return null;
}

/**
 * Generates real AI video via public Hugging Face ZeroGPU Spaces using @gradio/client.
 * Works anonymously out-of-the-box (zero keys) and automatically uses HF_TOKEN when set in .env.
 */
export async function generateVideoViaHfSpaces(
  options: HfSpacesVideoOptions
): Promise<HfSpacesVideoResult> {
  const env = getEnv();
  const hfToken = env.hfToken?.trim() || '';
  const attempts = options.attempts ?? [];
  const outputPrefix = options.outputPrefix || 'hf_zerogpu';

  let keyframePath = options.keyframePath;
  let keyframeUrl = options.keyframeUrl;
  let keyframeModel = options.keyframeModel || 'hf-zerogpu-native';

  const quotaErrors: string[] = [];
  const errors: string[] = [];

  // Order candidates: if an image keyframe is provided, prioritize I2V-capable Spaces;
  // otherwise start with Primary T2V (Lightricks/ltx-video-distilled -> Wan-AI/Wan2.1),
  // then fall back to fast I2V ZeroGPU Spaces with a FLUX.2 keyframe if available.
  const candidates = [...SPACE_CASCADE];

  for (const candidate of candidates) {
    let localImageForSpace = keyframePath;

    if (candidate.requiresImage && !localImageForSpace) {
      if (options.ensureKeyframe) {
        try {
          const kf = await options.ensureKeyframe();
          if (kf) {
            keyframePath = kf.filePath;
            keyframeUrl = kf.url;
            keyframeModel = kf.model;
            localImageForSpace = kf.filePath;
          }
        } catch (kfErr: unknown) {
          attempts.push(
            `hf-spaces-free (${candidate.spaceId}): skipped (keyframe synthesis failed: ${
              kfErr instanceof Error ? kfErr.message : String(kfErr)
            })`
          );
          continue;
        }
      }
      if (!localImageForSpace) {
        attempts.push(`hf-spaces-free (${candidate.spaceId}): skipped (requires image keyframe)`);
        continue;
      }
    }

    let client: Client | null = null;
    try {
      const connectOpts =
        hfToken && hfToken.startsWith('hf_')
          ? { token: hfToken as `hf_${string}` }
          : undefined;

      client = await withTimeout(
        Client.connect(candidate.spaceId, connectOpts),
        candidate.connectTimeoutMs,
        `Connect ${candidate.spaceId}`
      );

      // Dynamically inspect Space API via view_api() and cache the schema
      let schema = getSpaceSchemaCached(candidate.spaceId);
      if (!schema) {
        schema = (await withTimeout(
          client.view_api(),
          15_000,
          `view_api ${candidate.spaceId}`
        )) as unknown as GradioApiSchema;
        schemaCache.set(candidate.spaceId, { schema, fetchedAt: Date.now() });
      }

      const hasImage = Boolean(localImageForSpace && fs.existsSync(localImageForSpace));
      const resolved = selectEndpointFromSchema(schema, hasImage);
      if (!resolved) {
        throw new Error(`No video generation endpoint discovered in ${candidate.spaceId} view_api()`);
      }

      const args = buildDynamicPredictArgs({
        endpoint: resolved.endpoint,
        def: resolved.def,
        prompt: options.prompt,
        durationSec: options.durationSec,
        aspectRatio: options.aspectRatio,
        seed: options.seed,
        imagePath: hasImage ? localImageForSpace : undefined,
      });

      const prediction = (await withTimeout(
        client.predict(resolved.endpoint, args),
        candidate.predictTimeoutMs,
        `Predict ${candidate.spaceId}${resolved.endpoint}`
      )) as { data?: unknown };

      const videoLoc = extractVideoLocation(prediction?.data);
      if (!videoLoc) {
        throw new Error(
          `${candidate.spaceId}${resolved.endpoint} returned no video URL/path in result payload`
        );
      }

      const rawPath = await downloadOrCopyVideo(videoLoc, `${outputPrefix}_raw`, hfToken || undefined);
      const normalized = await normalizeAndMuxVideo({
        rawVideoPath: rawPath,
        aspectRatio: options.aspectRatio,
        resolution: options.resolution,
        restyle: options.restyle,
        audioCue: options.audioCue,
        audioPath: options.audioPath,
        outputPrefix,
      });

      let thumbPath = keyframePath || '';
      let thumbUrl = keyframeUrl || '';
      if (!thumbPath || !thumbUrl) {
        try {
          const frames = await extractVideoFrames(normalized.filePath, 1);
          if (frames[0]) {
            thumbPath = frames[0];
            thumbUrl = filePathToOutputUrl(frames[0]);
          }
        } catch {
          // Optional thumbnail
        }
      }

      attempts.push(`hf-spaces-free (${candidate.spaceId}${resolved.endpoint}): succeeded`);

      return {
        filePath: normalized.filePath,
        url: normalized.url,
        thumbnailUrl: thumbUrl,
        thumbnailPath: thumbPath,
        width: normalized.width,
        height: normalized.height,
        duration: normalized.duration,
        renderBackend: candidate.badge,
        spaceId: candidate.spaceId,
        endpoint: resolved.endpoint,
        keyframeModel,
        providerAttempts: attempts,
      };
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const cleanMsg = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 320);
      attempts.push(`hf-spaces-free (${candidate.spaceId}): failed (${cleanMsg})`);
      errors.push(`${candidate.spaceId}: ${cleanMsg}`);
      if (isQuotaErrorText(cleanMsg)) {
        quotaErrors.push(`${candidate.spaceId}: ${cleanMsg}`);
      }
      // Invalidate cached schema in case endpoint signature changed
      schemaCache.delete(candidate.spaceId);
    } finally {
      try {
        client?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  if (quotaErrors.length > 0) {
    throw new HfSpacesQuotaError(quotaErrors[0], attempts);
  }

  throw new Error(
    `All Hugging Face ZeroGPU Spaces failed (${errors.join(' | ')}). You can add a free HF_TOKEN or connect a Colab COMFYUI_URL in "Backends & Keys".`
  );
}
