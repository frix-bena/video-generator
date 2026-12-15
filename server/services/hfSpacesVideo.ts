import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Client, handle_file } from '@gradio/client';
import { cleanEnvKey, getEnv, snapNvidiaImageDimension } from '../config/env.ts';
import {
  type SpeedMode,
  type VideoRestyleKey,
  extractVideoFrames,
  filePathToOutputUrl,
  makeOutputPath,
  normalizeVideoClipFast,
  probeMedia,
} from './ffmpegStudio.ts';

export type HfSpacesEngineBadge =
  | 'ltx-2-3'
  | 'ltx-video-distilled'
  | 'wan-2.2-fast'
  | 'wan-2.1-fast'
  | 'wan-2.1';

export interface HfSpacesVideoOptions {
  prompt: string;
  keyframePath?: string;
  keyframeUrl?: string;
  keyframeModel?: string;
  durationSec: number;
  aspectRatio: string;
  resolution: string;
  speedMode?: SpeedMode;
  seed?: number;
  restyle?: VideoRestyleKey;
  wantAudio?: boolean;
  audioCue?: string;
  audioPath?: string;
  narrationText?: string;
  /** Opt-in only: disabled by default so renders never block on remote MMAudio Space queues */
  useRemoteMmaudio?: boolean;
  outputPrefix?: string;
  /** Optional explicit destination path (e.g. outputs/films/<jobId>/clip_001.mp4) */
  outputPath?: string;
  /** Optional preferred Space ID to try first (e.g. matching previous clip in a chain) */
  preferredSpaceId?: string;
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
  hasAudio: boolean;
  preservedNativeAudio: boolean;
  maxChunkDurationSec: number;
  renderBackend: HfSpacesEngineBadge;
  spaceId: string;
  endpoint: string;
  keyframeModel: string;
  providerAttempts: string[];
}

export interface ZeroGpuQuotaInfo {
  requestedSeconds?: number;
  leftSeconds?: number;
  resetIn?: string;
}

const MIN_QUOTA_FOR_FALLBACK_SEC = 30;
const ZEROGPU_PARTIAL_QUOTA_RE = /(\d+)s\s+requested\s+vs\.\s*(-?\d+)s\s+left/i;
const ZEROGPU_RESET_RE =
  /(?:try again|resets?|available again|wait)\s+(?:in\s+)?(\d{1,2}:\d{2}(?::\d{2})?|\d+\s*(?:h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?:\s*,?\s*\d+\s*(?:m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?))*)/i;

export function parseZeroGpuQuotaInfo(text: string): ZeroGpuQuotaInfo {
  const info: ZeroGpuQuotaInfo = {};
  const quotaMatch = ZEROGPU_PARTIAL_QUOTA_RE.exec(text);
  if (quotaMatch) {
    const requested = Number.parseInt(quotaMatch[1], 10);
    const left = Number.parseInt(quotaMatch[2], 10);
    if (Number.isFinite(requested)) info.requestedSeconds = requested;
    if (Number.isFinite(left)) info.leftSeconds = left;
  }
  const resetMatch = ZEROGPU_RESET_RE.exec(text);
  if (resetMatch?.[1]) {
    info.resetIn = resetMatch[1].trim();
  }
  return info;
}

function isHfTokenConfigured(): boolean {
  return Boolean(process.env.HF_TOKEN?.trim() || getEnv().hfToken?.trim());
}

function formatZeroGpuQuotaMessage(
  detail: string,
  quotaInfo: ZeroGpuQuotaInfo,
  hasHfToken: boolean
): string {
  const summaryParts: string[] = [];
  if (quotaInfo.leftSeconds !== undefined) {
    const remaining = Math.max(0, quotaInfo.leftSeconds);
    if (quotaInfo.requestedSeconds !== undefined) {
      summaryParts.push(`${quotaInfo.requestedSeconds}s requested vs. ${remaining}s left`);
    } else {
      summaryParts.push(`${remaining}s remaining`);
    }
  }
  if (quotaInfo.resetIn) {
    summaryParts.push(`resets in ${quotaInfo.resetIn}`);
  }
  const summary = summaryParts.length > 0 ? summaryParts.join('; ') : detail;

  if (hasHfToken) {
    return `Hugging Face ZeroGPU quota exceeded for your active HF_TOKEN (${summary}). Try using a shorter clip, waiting for the quota reset, upgrading to Hugging Face PRO, or connecting Colab COMFYUI_URL, FAL_KEY, or REPLICATE_API_TOKEN in "Backends & Keys".`;
  }

  return `Hugging Face ZeroGPU daily free quota reached (${summary}). Open "Backends & Keys" in the top bar to add a free HF_TOKEN for higher ZeroGPU quota, or connect a free Google Colab T4 COMFYUI_URL, FAL_KEY, or REPLICATE_API_TOKEN (zero manual .env editing required).`;
}

export class HfSpacesQuotaError extends Error {
  public readonly code = 'HF_ZEROGPU_QUOTA_EXCEEDED';
  public readonly attempts: string[];
  public readonly quotaInfo: ZeroGpuQuotaInfo;
  public readonly hasHfToken: boolean;

  constructor(detail: string, attempts: string[], quotaInfo?: ZeroGpuQuotaInfo) {
    const parsed = parseZeroGpuQuotaInfo(detail);
    const merged: ZeroGpuQuotaInfo = {
      requestedSeconds: quotaInfo?.requestedSeconds ?? parsed.requestedSeconds,
      leftSeconds: quotaInfo?.leftSeconds ?? parsed.leftSeconds,
      resetIn: quotaInfo?.resetIn ?? parsed.resetIn,
    };
    const hasHfToken = isHfTokenConfigured();
    super(formatZeroGpuQuotaMessage(detail, merged, hasHfToken));
    this.name = 'HfSpacesQuotaError';
    this.attempts = attempts;
    this.quotaInfo = merged;
    this.hasHfToken = hasHfToken;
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

export interface SpaceCandidate {
  spaceId: string;
  badge: HfSpacesEngineBadge;
  supportsT2v: boolean;
  supportsI2v: boolean;
  requiresImage: boolean;
  hasNativeAudio: boolean;
  minDurationSec: number;
  maxDurationSec: number;
  turboMaxDurationSec?: number;
  dimMultiple: number;
  connectTimeoutMs: number;
  predictTimeoutMs: number;
}

/**
 * Fast distilled ZeroGPU cascade in exact priority order:
 * 1. Primary (T2V + I2V + Built-in Audio, 5s Turbo / up to 10s Quality): Lightricks/LTX-2-3
 * 2. Secondary (Fast T2V + I2V, up to 8.5s/clip; clamped to 4s-5s on partial quota): Lightricks/ltx-video-distilled
 * 3. Tertiary (Ultra-fast 6-step / 4-step I2V continuation):
 *    - zerogpu-aoti/wan2-2-fp8da-aoti-faster (6-step AOTI)
 *    - multimodalart/wan2-1-fast (4-step CausVid)
 * 4. Last Resort Only: Wan-AI/Wan2.1 (only if all fast distilled Spaces fail)
 */
export const SPACE_CASCADE: SpaceCandidate[] = [
  {
    spaceId: 'Lightricks/LTX-2-3',
    badge: 'ltx-2-3',
    supportsT2v: true,
    supportsI2v: true,
    requiresImage: false,
    hasNativeAudio: true,
    minDurationSec: 1,
    maxDurationSec: 10,
    turboMaxDurationSec: 5,
    dimMultiple: 64,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'Lightricks/ltx-video-distilled',
    badge: 'ltx-video-distilled',
    supportsT2v: true,
    supportsI2v: true,
    requiresImage: false,
    hasNativeAudio: false,
    minDurationSec: 3,
    maxDurationSec: 8.5,
    dimMultiple: 32,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'zerogpu-aoti/wan2-2-fp8da-aoti-faster',
    badge: 'wan-2.2-fast',
    supportsT2v: false,
    supportsI2v: true,
    requiresImage: true,
    hasNativeAudio: false,
    minDurationSec: 0.5,
    maxDurationSec: 5.0,
    dimMultiple: 32,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'multimodalart/wan2-1-fast',
    badge: 'wan-2.1-fast',
    supportsT2v: false,
    supportsI2v: true,
    requiresImage: true,
    hasNativeAudio: false,
    minDurationSec: 0.3,
    maxDurationSec: 3.4,
    dimMultiple: 32,
    connectTimeoutMs: 25_000,
    predictTimeoutMs: 240_000,
  },
  {
    spaceId: 'Wan-AI/Wan2.1',
    badge: 'wan-2.1',
    supportsT2v: true,
    supportsI2v: true,
    requiresImage: false,
    hasNativeAudio: false,
    minDurationSec: 1,
    maxDurationSec: 5,
    dimMultiple: 32,
    connectTimeoutMs: 20_000,
    predictTimeoutMs: 240_000,
  },
];

function resolveEffectiveMaxDurationSec(
  candidate: SpaceCandidate,
  speedMode: SpeedMode,
  partialQuotaLeftSeconds?: number
): number {
  let maxSec =
    speedMode === 'turbo' && candidate.turboMaxDurationSec !== undefined
      ? Math.min(candidate.maxDurationSec, candidate.turboMaxDurationSec)
      : candidate.maxDurationSec;

  if (partialQuotaLeftSeconds !== undefined) {
    switch (candidate.spaceId) {
      case 'Lightricks/LTX-2-3':
        maxSec = Math.min(maxSec, 5);
        break;
      case 'Lightricks/ltx-video-distilled':
        maxSec = Math.min(maxSec, partialQuotaLeftSeconds < 60 ? 4 : 5);
        break;
      case 'zerogpu-aoti/wan2-2-fp8da-aoti-faster':
        maxSec = Math.min(maxSec, partialQuotaLeftSeconds < 50 ? 3.5 : 4.5);
        break;
      case 'multimodalart/wan2-1-fast':
        maxSec = Math.min(maxSec, partialQuotaLeftSeconds < 40 ? 2.5 : 3.4);
        break;
      case 'Wan-AI/Wan2.1':
        maxSec = Math.min(maxSec, 3);
        break;
      default:
        maxSec = Math.min(maxSec, 4);
        break;
    }
  }

  return Math.max(candidate.minDurationSec, maxSec);
}

export function getSpaceMaxDurationSec(spaceId?: string, speedMode: SpeedMode = 'turbo'): number {
  const hit = spaceId
    ? SPACE_CASCADE.find((c) => c.spaceId === spaceId) ?? SPACE_CASCADE[0]
    : SPACE_CASCADE[0];
  return resolveEffectiveMaxDurationSec(hit, speedMode);
}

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
  return Math.max(multiple, snapped);
}

/**
 * Fast native ZeroGPU dimensions (always divisible by 32 and 64):
 * - Turbo (default): 768x448 (16:9), 448x768 (9:16), 512x512 (1:1)
 * - Quality (LTX-2-3): 1024x576 (16:9), 576x1024 (9:16), 768x768 (1:1)
 */
function resolveSpaceDimensions(
  aspectRatio: string,
  candidate: SpaceCandidate,
  speedMode: SpeedMode,
  conserveQuota = false
): { width: number; height: number } {
  const useQualityDims =
    !conserveQuota && speedMode === 'quality' && candidate.spaceId === 'Lightricks/LTX-2-3';
  if (useQualityDims) {
    switch (aspectRatio) {
      case '9:16':
        return { width: 576, height: 1024 };
      case '2:3':
      case '3:4':
        return { width: 640, height: 896 };
      case '1:1':
        return { width: 768, height: 768 };
      case '21:9':
        return { width: 1152, height: 512 };
      case '4:3':
      case '3:2':
        return { width: 896, height: 640 };
      case '16:9':
      default:
        return { width: 1024, height: 576 };
    }
  }

  // Fast native dimensions (all divisible by 64 and 32)
  switch (aspectRatio) {
    case '9:16':
      return { width: 448, height: 768 };
    case '2:3':
    case '3:4':
      return { width: 512, height: 640 };
    case '1:1':
      return { width: 512, height: 512 };
    case '21:9':
      return { width: 768, height: 384 };
    case '4:3':
    case '3:2':
      return { width: 640, height: 512 };
    case '16:9':
    default:
      return { width: 768, height: 448 };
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
  return /^\/?(on_|handle_|update_|upload_|select_|lambda)/i.test(endpointName);
}

function endpointHasImageInput(def: GradioEndpointDef): boolean {
  const params = def.parameters || [];
  return params.some((p) => {
    const comp = (p.component || '').toLowerCase();
    const name = (p.parameter_name || '').toLowerCase();
    return comp === 'image' || name === 'input_image' || name === 'image';
  });
}

function endpointHasOptionalImageInput(def: GradioEndpointDef): boolean {
  const params = def.parameters || [];
  return params.some((p) => {
    const comp = (p.component || '').toLowerCase();
    const label = (p.label || '').toLowerCase();
    return comp === 'image' && (label.includes('optional') || p.parameter_default === null);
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
    const unnamed = Object.entries(schema.unnamed_endpoints || {}).filter(([, def]) =>
      endpointReturnsVideo(def)
    );
    if (unnamed.length > 0) {
      return { endpoint: unnamed[0][0], def: unnamed[0][1] };
    }
    return null;
  }

  if (hasImage) {
    const i2vExact = videoEndpoints.find(([ep]) => /image.?to.?video|i2v/i.test(ep));
    if (i2vExact) return { endpoint: i2vExact[0], def: i2vExact[1] };

    const withImageAndPrompt = videoEndpoints.find(
      ([ep, def]) =>
        !/video.?to.?video|v2v/i.test(ep) &&
        endpointHasImageInput(def) &&
        endpointHasPromptInput(def)
    );
    if (withImageAndPrompt) return { endpoint: withImageAndPrompt[0], def: withImageAndPrompt[1] };

    const withImage = videoEndpoints.find(
      ([ep, def]) => !/video.?to.?video|v2v/i.test(ep) && endpointHasImageInput(def)
    );
    if (withImage) return { endpoint: withImage[0], def: withImage[1] };
  } else {
    const t2vExact = videoEndpoints.find(([ep]) => /text.?to.?video|t2v/i.test(ep));
    if (t2vExact) return { endpoint: t2vExact[0], def: t2vExact[1] };

    const t2vNoImage = videoEndpoints.find(
      ([ep, def]) =>
        !/video.?to.?video|v2v/i.test(ep) &&
        endpointHasPromptInput(def) &&
        !endpointHasImageInput(def)
    );
    if (t2vNoImage) return { endpoint: t2vNoImage[0], def: t2vNoImage[1] };

    // Unified endpoint with optional image input (e.g. Lightricks/LTX-2-3 /generate_video)
    const t2vOptionalImg = videoEndpoints.find(
      ([ep, def]) =>
        !/video.?to.?video|v2v/i.test(ep) &&
        endpointHasPromptInput(def) &&
        endpointHasOptionalImageInput(def)
    );
    if (t2vOptionalImg) return { endpoint: t2vOptionalImg[0], def: t2vOptionalImg[1] };
  }

  const fallback = videoEndpoints.find(
    ([ep, def]) => !/video.?to.?video|v2v/i.test(ep) && endpointHasPromptInput(def)
  );
  if (fallback) return { endpoint: fallback[0], def: fallback[1] };

  return { endpoint: videoEndpoints[0][0], def: videoEndpoints[0][1] };
}

function buildDynamicPredictArgs(params: {
  candidate: SpaceCandidate;
  endpoint: string;
  def: GradioEndpointDef;
  prompt: string;
  durationSec: number;
  effectiveMaxDurationSec: number;
  aspectRatio: string;
  speedMode: SpeedMode;
  conserveQuota?: boolean;
  seed?: number;
  imagePath?: string;
}): unknown[] {
  const { width: targetW, height: targetH } = resolveSpaceDimensions(
    params.aspectRatio,
    params.candidate,
    params.speedMode,
    Boolean(params.conserveQuota)
  );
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
      if (isI2v && params.imagePath && fs.existsSync(params.imagePath)) {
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

    // 2. Enhance prompt checkbox (keep false so we don't add LLM delay inside Space)
    if (name === 'enhance_prompt' || label.includes('enhance prompt')) {
      return false;
    }

    // 3. Negative prompt (check BEFORE generic 'prompt')
    if (name.includes('negative') || label.includes('negative')) {
      if (typeof p.parameter_default === 'string' && p.parameter_default.trim()) {
        return p.parameter_default;
      }
      return negativeDefault;
    }

    // 4. Prompt
    if (name.includes('prompt') || label.includes('prompt')) {
      return params.prompt;
    }

    // 5. Mode dropdown (e.g. LTX-Video uses 'text-to-video' vs 'image-to-video')
    if (name === 'mode' || label === 'mode' || name === 'task') {
      return isI2v ? 'image-to-video' : 'text-to-video';
    }

    // 6. Height / Width sliders & number inputs (always divisible by candidate.dimMultiple)
    if (
      name === 'height' ||
      name === 'height_ui' ||
      label === 'height' ||
      label.startsWith('output height')
    ) {
      return snapToMultiple(
        targetH,
        params.candidate.dimMultiple,
        bounds.min ?? 256,
        bounds.max ?? 1536
      );
    }
    if (
      name === 'width' ||
      name === 'width_ui' ||
      label === 'width' ||
      label.startsWith('output width')
    ) {
      return snapToMultiple(
        targetW,
        params.candidate.dimMultiple,
        bounds.min ?? 256,
        bounds.max ?? 1536
      );
    }

    // 7. Aspect ratio / size dropdown (e.g. Wan 2.1 Space)
    if (name.includes('size') || name.includes('resolution') || name.includes('aspect')) {
      if (p.parameter_has_default && p.parameter_default !== undefined) {
        return p.parameter_default;
      }
    }

    // 8. Duration (seconds) — intersect candidate bounds, mode/quota cap, and live schema bounds
    if (name.includes('duration') || label.includes('duration')) {
      const minD = Math.max(params.candidate.minDurationSec, bounds.min ?? 0.3);
      const maxD = Math.max(minD, Math.min(params.effectiveMaxDurationSec, bounds.max ?? 10));
      const clamped = clamp(params.durationSec, minD, maxD);
      const defNum = typeof p.parameter_default === 'number' ? p.parameter_default : 3;
      // Preserve integer precision on LTX-2-3 (1..10) and 0.1 precision on sliders like LTX-distilled (3..8.5)
      if (params.candidate.spaceId === 'Lightricks/LTX-2-3') {
        return Math.round(clamped);
      }
      return Number.isInteger(defNum) && Number.isInteger(maxD)
        ? Math.round(clamped)
        : Number(clamped.toFixed(1));
    }

    // 9. Enforce 4-step fast inference on multimodalart/wan2-1-fast
    if (
      params.candidate.spaceId === 'multimodalart/wan2-1-fast' &&
      (name.includes('step') || label.includes('step'))
    ) {
      return Math.round(clamp(4, bounds.min ?? 1, bounds.max ?? 10));
    }

    // 10. Seed / randomize_seed
    if (name.includes('randomize') || label.includes('randomize')) {
      return randomizeSeed;
    }
    if (name === 'seed' || name === 'seed_ui' || label === 'seed') {
      return Math.round(clamp(effectiveSeed, bounds.min ?? 0, bounds.max ?? 2_147_483_647));
    }

    // 11. Preserve Space default for guidance, steps, frames, improve_texture, etc.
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

function getSpaceSchemaCached(spaceId: string): GradioApiSchema | null {
  const hit = schemaCache.get(spaceId);
  if (hit && Date.now() - hit.fetchedAt < SCHEMA_CACHE_TTL_MS) {
    return hit.schema;
  }
  return null;
}

function buildOrderedCandidates(preferredSpaceId?: string): SpaceCandidate[] {
  if (!preferredSpaceId) return [...SPACE_CASCADE];
  const preferred = SPACE_CASCADE.find((c) => c.spaceId === preferredSpaceId);
  if (!preferred || preferred.spaceId === 'Wan-AI/Wan2.1') {
    return [...SPACE_CASCADE];
  }
  return [preferred, ...SPACE_CASCADE.filter((c) => c.spaceId !== preferred.spaceId)];
}

/**
 * Generates real AI video via fast distilled Hugging Face ZeroGPU Spaces using @gradio/client:
 * 1. Lightricks/LTX-2-3 (T2V + I2V + Built-in Synchronized Audio, up to 10s/clip)
 * 2. Lightricks/ltx-video-distilled (Fast T2V + I2V, up to 8.5s/clip)
 * 3. zerogpu-aoti/wan2-2-fp8da-aoti-faster & multimodalart/wan2-1-fast (Ultra-fast I2V)
 * 4. Wan-AI/Wan2.1 (Last Resort Only)
 */
export async function generateVideoViaHfSpaces(
  options: HfSpacesVideoOptions
): Promise<HfSpacesVideoResult> {
  const env = getEnv();
  const hfToken = cleanEnvKey(env.hfToken);
  const attempts = options.attempts ?? [];
  const outputPrefix = options.outputPrefix || 'hf_zerogpu';
  const speedMode: SpeedMode = options.speedMode === 'quality' ? 'quality' : 'turbo';

  const callerProvidedKeyframe = Boolean(options.keyframePath && fs.existsSync(options.keyframePath));
  let keyframePath = options.keyframePath;
  let keyframeUrl = options.keyframeUrl;
  let keyframeModel = options.keyframeModel || 'hf-zerogpu-native';

  const quotaErrors: string[] = [];
  let bestQuotaInfo: ZeroGpuQuotaInfo | undefined;
  let partialQuotaLeftSeconds: number | undefined;
  const errors: string[] = [];
  const candidates = buildOrderedCandidates(options.preferredSpaceId);

  for (const candidate of candidates) {
    // If a lighter Space already hit partial quota, skip backtracking to the heavier LTX-2-3 Space
    if (
      partialQuotaLeftSeconds !== undefined &&
      candidate.spaceId === 'Lightricks/LTX-2-3'
    ) {
      attempts.push(
        `hf-spaces-free (${candidate.spaceId}): skipped (heavier Space during partial-quota fallback with ${partialQuotaLeftSeconds}s left)`
      );
      continue;
    }

    // For native Text-to-Video Spaces (LTX-2-3, ltx-video-distilled, Wan-AI/Wan2.1),
    // always send the text prompt straight to T2V when no source keyframe was provided by the caller.
    let localImageForSpace =
      candidate.requiresImage || callerProvidedKeyframe ? keyframePath : undefined;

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

      // Dynamically inspect Space API via view_api() with cached schemas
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

      const effectiveMaxDurationSec = resolveEffectiveMaxDurationSec(
        candidate,
        speedMode,
        partialQuotaLeftSeconds
      );
      const args = buildDynamicPredictArgs({
        candidate,
        endpoint: resolved.endpoint,
        def: resolved.def,
        prompt: options.prompt,
        durationSec: options.durationSec,
        effectiveMaxDurationSec,
        aspectRatio: options.aspectRatio,
        speedMode,
        conserveQuota: partialQuotaLeftSeconds !== undefined,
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

      const rawPath = await downloadOrCopyVideo(
        videoLoc,
        `${outputPrefix}_raw`,
        hfToken || undefined
      );

      // Inspect raw MP4 with ffprobe so native synchronized audio (e.g. Lightricks/LTX-2-3) is preserved directly
      const rawProbe = await probeMedia(rawPath);
      const wantAudio = options.wantAudio ?? Boolean(options.audioCue || options.audioPath);

      const normalized = await normalizeVideoClipFast({
        inputPath: rawPath,
        outputPath: options.outputPath,
        outputPrefix,
        aspectRatio: options.aspectRatio,
        resolution: options.resolution,
        speedMode,
        restyle: options.restyle,
        wantAudio,
        audioCue: rawProbe.hasAudio ? undefined : options.audioCue,
        audioPath: rawProbe.hasAudio ? undefined : options.audioPath,
        narrationText: rawProbe.hasAudio ? undefined : options.narrationText,
      });
      await fsp.unlink(rawPath).catch(() => {});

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

      attempts.push(
        `hf-spaces-free (${candidate.spaceId}${resolved.endpoint}): succeeded (${normalized.duration.toFixed(
          2
        )}s, nativeAudio=${rawProbe.hasAudio})`
      );

      return {
        filePath: normalized.filePath,
        url: normalized.url,
        thumbnailUrl: thumbUrl,
        thumbnailPath: thumbPath,
        width: normalized.width,
        height: normalized.height,
        duration: normalized.duration,
        hasAudio: normalized.hasAudio,
        preservedNativeAudio: rawProbe.hasAudio,
        maxChunkDurationSec: effectiveMaxDurationSec,
        renderBackend: candidate.badge,
        spaceId: candidate.spaceId,
        endpoint: resolved.endpoint,
        keyframeModel,
        providerAttempts: attempts,
      };
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const normalizedMsg = rawMsg.replace(/\s+/g, ' ').trim();
      const cleanMsg = normalizedMsg.slice(0, 320);
      schemaCache.delete(candidate.spaceId);

      const quotaInfo = parseZeroGpuQuotaInfo(normalizedMsg);
      const isQuota = isQuotaErrorText(normalizedMsg) || quotaInfo.leftSeconds !== undefined;

      if (isQuota) {
        quotaErrors.push(`${candidate.spaceId}: ${cleanMsg}`);
        if (
          quotaInfo.leftSeconds !== undefined ||
          quotaInfo.requestedSeconds !== undefined ||
          quotaInfo.resetIn !== undefined
        ) {
          bestQuotaInfo = {
            requestedSeconds: quotaInfo.requestedSeconds ?? bestQuotaInfo?.requestedSeconds,
            leftSeconds: quotaInfo.leftSeconds ?? bestQuotaInfo?.leftSeconds,
            resetIn: quotaInfo.resetIn ?? bestQuotaInfo?.resetIn,
          };
        }

        if (
          quotaInfo.leftSeconds !== undefined &&
          quotaInfo.leftSeconds < MIN_QUOTA_FOR_FALLBACK_SEC
        ) {
          attempts.push(
            `hf-spaces-free (${candidate.spaceId}): quota exhausted (${
              quotaInfo.requestedSeconds ?? '?'
            }s requested vs. ${quotaInfo.leftSeconds}s left < ${MIN_QUOTA_FOR_FALLBACK_SEC}s) — aborting cascade`
          );
          errors.push(`${candidate.spaceId}: ${cleanMsg}`);
          throw new HfSpacesQuotaError(`${candidate.spaceId}: ${cleanMsg}`, attempts, bestQuotaInfo);
        }

        if (
          quotaInfo.leftSeconds !== undefined &&
          quotaInfo.leftSeconds >= MIN_QUOTA_FOR_FALLBACK_SEC
        ) {
          partialQuotaLeftSeconds = quotaInfo.leftSeconds;
          attempts.push(
            `hf-spaces-free (${candidate.spaceId}): partial quota (${
              quotaInfo.requestedSeconds ?? '?'
            }s requested vs. ${quotaInfo.leftSeconds}s left >= ${MIN_QUOTA_FOR_FALLBACK_SEC}s) — falling back to lighter Spaces`
          );
          errors.push(`${candidate.spaceId}: ${cleanMsg}`);
          continue;
        }
      }

      attempts.push(`hf-spaces-free (${candidate.spaceId}): failed (${cleanMsg})`);
      errors.push(`${candidate.spaceId}: ${cleanMsg}`);
    } finally {
      try {
        client?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  if (quotaErrors.length > 0) {
    throw new HfSpacesQuotaError(
      quotaErrors[quotaErrors.length - 1],
      attempts,
      bestQuotaInfo
    );
  }

  const hasHfToken = isHfTokenConfigured();
  throw new Error(
    hasHfToken
      ? `All Hugging Face ZeroGPU Spaces failed (${errors.join(' | ')}). Try a shorter clip, or connect Colab COMFYUI_URL, FAL_KEY, or REPLICATE_API_TOKEN in "Backends & Keys".`
      : `All Hugging Face ZeroGPU Spaces failed (${errors.join(' | ')}). You can add a free HF_TOKEN or connect a Colab COMFYUI_URL, FAL_KEY, or REPLICATE_API_TOKEN in "Backends & Keys".`
  );
}

function extractGradioImageLocation(payload: unknown): { url?: string; localPath?: string } | null {
  if (!payload) return null;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (/^https?:\/\//i.test(trimmed)) return { url: trimmed };
    if (/\.(png|jpe?g|webp)$/i.test(trimmed) && fs.existsSync(trimmed)) {
      return { localPath: trimmed };
    }
    return null;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractGradioImageLocation(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.url === 'string' && /^https?:\/\//i.test(obj.url)) {
      return { url: obj.url };
    }
    if (typeof obj.path === 'string') {
      if (/^https?:\/\//i.test(obj.path)) return { url: obj.path };
      if (fs.existsSync(obj.path)) return { localPath: obj.path };
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') {
        const deep = extractGradioImageLocation(val);
        if (deep) return deep;
      }
    }
  }
  return null;
}

/**
 * Free Hugging Face image Space fallback (black-forest-labs/FLUX.1-schnell via @gradio/client).
 * Used when an I2V fallback needs a starting keyframe and NVIDIA NIM rejects or safety-filters the prompt.
 */
export async function generateImageViaHfFluxSchnell(options: {
  prompt: string;
  width: number;
  height: number;
  seed?: number;
  prefix?: string;
}): Promise<{
  filePath: string;
  url: string;
  mimeType: string;
  base64: string;
  model: string;
  width: number;
  height: number;
  sanitizedPrompt: string;
}> {
  const env = getEnv();
  const hfToken = cleanEnvKey(env.hfToken);
  const spaceId = 'black-forest-labs/FLUX.1-schnell';
  const cleanPrompt = options.prompt.replace(/data:/gi, '').replace(/\s+/g, ' ').trim().slice(0, 780);
  const width = snapNvidiaImageDimension(options.width);
  const height = snapNvidiaImageDimension(options.height);
  const hasSeed = typeof options.seed === 'number' && Number.isFinite(options.seed);
  const seed = hasSeed ? Math.abs(Math.floor(options.seed!)) % 2_147_483_647 : 0;

  let client: Client | null = null;
  try {
    const connectOpts =
      hfToken && hfToken.startsWith('hf_') ? { token: hfToken as `hf_${string}` } : undefined;
    client = await withTimeout(
      Client.connect(spaceId, connectOpts),
      25_000,
      `Connect ${spaceId}`
    );

    const prediction = (await withTimeout(
      client.predict('/infer', {
        prompt: cleanPrompt,
        seed,
        randomize_seed: !hasSeed,
        width,
        height,
        num_inference_steps: 4,
      }),
      90_000,
      `Predict ${spaceId}/infer`
    )) as { data?: unknown };

    const loc = extractGradioImageLocation(prediction?.data);
    if (!loc) {
      throw new Error(`${spaceId}/infer returned no downloadable image URL or file path`);
    }

    let imgBuf: Buffer;
    let ext = 'png';
    let mimeType = 'image/png';

    if (loc.localPath && fs.existsSync(loc.localPath)) {
      imgBuf = await fsp.readFile(loc.localPath);
      const rawExt = path.extname(loc.localPath).toLowerCase();
      if (rawExt === '.jpg' || rawExt === '.jpeg') {
        ext = 'jpg';
        mimeType = 'image/jpeg';
      } else if (rawExt === '.webp') {
        ext = 'webp';
        mimeType = 'image/webp';
      }
    } else if (loc.url) {
      const headers: Record<string, string> = {};
      if (hfToken && /hf\.space|huggingface\.co/i.test(loc.url)) {
        headers.Authorization = `Bearer ${hfToken}`;
      }
      const resp = await fetch(loc.url, {
        headers,
        signal: AbortSignal.timeout(45_000),
      });
      if (!resp.ok) {
        throw new Error(`Failed to download HF FLUX.1-schnell image (${resp.status}) from ${loc.url}`);
      }
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('jpeg') || ct.includes('jpg') || /\.jpe?g($|\?)/i.test(loc.url)) {
        ext = 'jpg';
        mimeType = 'image/jpeg';
      } else if (ct.includes('webp') || /\.webp($|\?)/i.test(loc.url)) {
        ext = 'webp';
        mimeType = 'image/webp';
      }
      imgBuf = Buffer.from(await resp.arrayBuffer());
    } else {
      throw new Error(`${spaceId}/infer returned an empty image location`);
    }

    if (imgBuf.length < 256) {
      throw new Error(`${spaceId}/infer returned an unexpectedly small image (${imgBuf.length} bytes)`);
    }

    const out = makeOutputPath(options.prefix || 'hf_flux_kf', ext);
    await fsp.writeFile(out.filePath, imgBuf);

    return {
      filePath: out.filePath,
      url: out.url,
      mimeType,
      base64: imgBuf.toString('base64'),
      model: `hf:${spaceId}`,
      width,
      height,
      sanitizedPrompt: cleanPrompt,
    };
  } finally {
    try {
      client?.close();
    } catch {
      // Ignore close errors
    }
  }
}
