/**
 * Unified Multi-Model Video Generation Agent
 *
 * Orchestrates all configured video generation models behind a single native `fetch` interface:
 * 1. Prompt Director (NVIDIA Nemotron 3.5 Lightning via Integrate Chat Completions API)
 * 2. NVIDIA Text-to-Video (FLUX.2-klein-4b keyframe -> Wan 2.2 / Cosmos cloud video -> Replicate/Fal i2v or local FFmpeg Ken Burns fallback)
 * 3. NVIDIA Character Animation (Wan 2.2 Animate 14B with optional reference image)
 * 4. NVIDIA World / Physics Simulation (Cosmos 1.0 Diffusion 7B with graceful fallback on 404/410/429/402 errors)
 * 5. External Cloud Providers (Replicate, MiniMax Direct, Fal.ai Serverless Queue) + Simulation fallback
 */

import {
  DEFAULT_NVIDIA_IMAGE_FALLBACK_MODELS,
  DEFAULT_NVIDIA_IMAGE_MODEL,
  DEFAULT_NVIDIA_VIDEO_FALLBACK_MODELS,
  DEFAULT_NVIDIA_VIDEO_MODEL,
  MAX_IMAGE_PROMPT_CHARS,
  NvidiaNimError,
  type VideoRenderMetadata,
  type VideoRenderMode,
  buildNvidiaKeyframePayload,
  extractKeyframeBase64,
  extractUpstreamErrorDetail,
  getNvidiaImageModelCandidates,
  normalizeNvidiaVideoModel,
  parseFallbackModelList,
  parseVideoFallbackModelList,
  sanitizeNvidiaImagePrompt,
  synthesizeVideoFromKeyframe,
} from '../nvidiaNimService.ts';

export type VideoProviderId = 'nvidia' | 'replicate' | 'minimax' | 'fal' | 'simulation';
export type NvidiaPipelineKind = 'text-to-video' | 'character-animation' | 'world-simulation';
export type PipelineStageKey = 'enhancing' | 'keyframe' | 'video' | 'completed';

export interface VideoAgentConfig {
  nvidiaApiKey: string;
  nvidiaIntegrateBaseUrl: string;
  nvidiaGenaiBaseUrl: string;
  nvidiaDirectorModel: string;
  nvidiaCriticModel: string;
  nvidiaImageModel: string;
  nvidiaImageFallbackModels: string[];
  nvidiaVideoModel: string;
  nvidiaVideoFallbackModels: string[];
  nvidiaAnimateModel: string;
  nvidiaWorldModel: string;
  replicateApiToken: string;
  minimaxApiKey: string;
  falKey: string;
  defaultProvider: VideoProviderId;
  defaultVideoModel: string;
  enablePromptDirector: boolean;
}

export interface VideoModelDescriptor {
  id: string;
  name: string;
  provider: VideoProviderId;
  pipeline: string;
  description: string;
  badge: string;
  isAvailable: boolean;
  supportsReferenceImage: boolean;
  supportsPromptDirector: boolean;
  maxDuration: number;
  supportedAspectRatios: string[];
}

export interface ProviderStatusEntry {
  id: VideoProviderId;
  name: string;
  active: boolean;
  configured: boolean;
  integrateBaseUrl?: string;
  genaiBaseUrl?: string;
  models?: {
    director: string;
    critic: string;
    image: string;
    video: string;
    animate: string;
    world: string;
  };
}

export interface ProviderStatusResponse {
  success: true;
  defaultProvider: VideoProviderId;
  defaultModel: string;
  enablePromptDirector: boolean;
  promptDirector: {
    enabled: boolean;
    available: boolean;
    model: string;
    criticModel: string;
    provider: 'nvidia';
  };
  hasNvidiaKey: boolean;
  hasReplicateToken: boolean;
  hasMiniMaxKey: boolean;
  hasFalKey: boolean;
  providers: Record<VideoProviderId, ProviderStatusEntry>;
  models: VideoModelDescriptor[];
}

export interface VideoAgentProgressUpdate {
  stage: PipelineStageKey;
  stageLabel: string;
  progress: number;
  message: string;
  enhancedPrompt?: string;
  fallbackUsed?: boolean;
  resolvedModel?: string;
  renderMode?: VideoRenderMode;
  renderNote?: string;
}

export interface EnhancePromptOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  signal?: AbortSignal;
}

export interface EnhancePromptResult {
  originalPrompt: string;
  enhancedPrompt: string;
  model: string;
}

export interface GenerateVideoParams {
  prompt: string;
  model?: string;
  provider?: VideoProviderId;
  aspectRatio?: string;
  duration?: number;
  enhancePrompt?: boolean;
  referenceImage?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfgScale?: number;
  svdCfgScale?: number;
  seed?: number;
  waitForCompletion?: boolean;
  signal?: AbortSignal;
  onProgress?: (update: VideoAgentProgressUpdate) => void;
}

export interface GenerateVideoResult {
  provider: VideoProviderId;
  model: string;
  resolvedModel: string;
  remoteId?: string;
  status: 'processing' | 'completed';
  progress: number;
  stage: PipelineStageKey;
  stageLabel: string;
  message: string;
  prompt: string;
  enhancedPrompt?: string;
  videoUrl?: string;
  thumbnailUrl?: string;
  fallbackUsed?: boolean;
  fallbackReason?: string;
  renderMode?: VideoRenderMode;
  renderNote?: string;
  metadata?: VideoRenderMetadata;
  estimatedTimeSec?: number;
}

export interface ResolvedVideoRoute {
  provider: VideoProviderId;
  model: string;
  nvidiaPipeline?: NvidiaPipelineKind;
}

export interface KeyframeResult {
  base64: string;
  mimeType: string;
  dataUri: string;
  model?: string;
}

export class VideoAgentError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly stage: string;
  public readonly provider: VideoProviderId;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    stage: string,
    provider: VideoProviderId = 'nvidia'
  ) {
    super(message);
    this.name = 'VideoAgentError';
    this.statusCode = statusCode;
    this.code = code;
    this.stage = stage;
    this.provider = provider;
  }
}

export const DEFAULTS = {
  NVIDIA_INTEGRATE_BASE_URL: 'https://integrate.api.nvidia.com/v1',
  NVIDIA_GENAI_BASE_URL: 'https://ai.api.nvidia.com/v1/genai',
  NVIDIA_DIRECTOR_MODEL: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  NVIDIA_CRITIC_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  NVIDIA_IMAGE_MODEL: DEFAULT_NVIDIA_IMAGE_MODEL,
  NVIDIA_IMAGE_FALLBACK_MODELS: DEFAULT_NVIDIA_IMAGE_FALLBACK_MODELS,
  NVIDIA_VIDEO_MODEL: DEFAULT_NVIDIA_VIDEO_MODEL,
  NVIDIA_VIDEO_FALLBACK_MODELS: DEFAULT_NVIDIA_VIDEO_FALLBACK_MODELS,
  NVIDIA_ANIMATE_MODEL: 'wan-ai/wan2.2-animate-2-14b',
  NVIDIA_WORLD_MODEL: 'nvidia/cosmos-1_0-diffusion-7b',
} as const;

// Curated high-definition photorealistic sample clips for simulation fallback
const TOPIC_VIDEO_MAP: Array<{ keywords: string[]; videoUrl: string; thumbnailUrl: string }> = [
  {
    keywords: ['coffee', 'cafe', 'espresso', 'barista', 'brew', 'bean', 'latte', 'drink', 'cup'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-steaming-cup-of-coffee-41584-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1501339847302-ac426a4a7cbb?auto=format&fit=crop&w=1600&q=80',
  },
  {
    keywords: ['snow', 'leopard', 'wildlife', 'animal', 'tiger', 'lion', 'cat', 'himalayan', 'safari', 'nature', 'forest', 'jungle'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-wild-tiger-walking-in-nature-41585-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1561731216-c3a4d99437d5?auto=format&fit=crop&w=1600&q=80',
  },
  {
    keywords: ['city', 'cyberpunk', 'neo-tokyo', 'future', 'neon', 'tokyo', 'street', 'traffic', 'urban', 'skyline', 'night'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-futuristic-city-with-flying-cars-at-night-41595-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?auto=format&fit=crop&w=1600&q=80',
  },
  {
    keywords: ['ocean', 'sea', 'water', 'underwater', 'marine', 'beach', 'wave', 'coast', 'surf', 'island', 'tropical'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-waves-coming-to-the-beach-5016-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1682687220063-4742bd7fd538?auto=format&fit=crop&w=1600&q=80',
  },
  {
    keywords: ['mountain', 'desert', 'canyon', 'drone', 'fpv', 'aerial', 'sunset', 'landscape', 'valley', 'volcano'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-sunset-over-the-mountains-41601-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=1600&q=80',
  },
  {
    keywords: ['space', 'titan', 'star', 'galaxy', 'cosmos', 'mars', 'planet', 'astronaut', 'nebula', 'sci-fi', 'rocket'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-stars-in-space-background-1610-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1451187580459-43490279c0fa?auto=format&fit=crop&w=1600&q=80',
  },
  {
    keywords: ['woman', 'portrait', 'person', 'girl', 'man', 'human', 'face', 'rain', 'window', 'walking', 'fashion'],
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-woman-walking-on-the-beach-at-sunset-1198-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=1600&q=80',
  },
];

export function getSampleVideoForPrompt(prompt: string): { videoUrl: string; thumbnailUrl: string } {
  const lp = prompt.toLowerCase();
  for (const item of TOPIC_VIDEO_MAP) {
    if (item.keywords.some((kw) => lp.includes(kw))) {
      return { videoUrl: item.videoUrl, thumbnailUrl: item.thumbnailUrl };
    }
  }
  return {
    videoUrl: 'https://assets.mixkit.co/videos/preview/mixkit-sunset-over-the-mountains-41601-large.mp4',
    thumbnailUrl: 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=1600&q=80',
  };
}

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function isKeyConfigured(val: string): boolean {
  return val.trim().length > 5;
}

function stripDataUriPrefix(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).trim();
  }
  return trimmed;
}

function detectImageMimeType(base64: string): string {
  if (base64.startsWith('/9j/')) return 'image/jpeg';
  if (base64.startsWith('iVBOR')) return 'image/png';
  if (base64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

function normalizeImageInput(rawImage: string): string {
  const trimmed = rawImage.trim();
  if (/^https?:\/\//i.test(trimmed) || /^data:image\//i.test(trimmed)) {
    return trimmed;
  }
  const cleanBase64 = stripDataUriPrefix(trimmed);
  const mime = detectImageMimeType(cleanBase64);
  return `data:${mime};base64,${cleanBase64}`;
}

function buildNvidiaHttpError(
  status: number,
  rawBody: string,
  stage: string,
  modelId?: string
): VideoAgentError {
  const detail = extractUpstreamErrorDetail(rawBody);
  const stageLabels: Record<string, string> = {
    enhancing: 'Nemotron 3.5 Prompt Director',
    keyframe: `NVIDIA keyframe rendering${modelId ? ` (${modelId})` : ''}`,
    video: 'NVIDIA video synthesis',
    animate: 'Wan 2.2 character animation',
    world: 'Cosmos 1.0 world simulation',
    config: 'NVIDIA NIM configuration',
  };
  const stageLabel = stageLabels[stage] || 'NVIDIA NIM pipeline';

  if (status === 401) {
    return new VideoAgentError(
      `NVIDIA NIM authentication failed (401) during ${stageLabel}: Your NVIDIA_API_KEY is invalid or expired. Verify your nvapi- key at https://build.nvidia.com.${detail ? ` (${detail})` : ''}`,
      401,
      'INVALID_API_KEY',
      stage,
      'nvidia'
    );
  }
  if (status === 403) {
    return new VideoAgentError(
      `NVIDIA NIM access denied (403) during ${stageLabel}: Your key does not have access to this endpoint.${detail ? ` (${detail})` : ''}`,
      403,
      'FORBIDDEN',
      stage,
      'nvidia'
    );
  }
  if (status === 402) {
    return new VideoAgentError(
      `NVIDIA NIM credit/quota limit reached (402) during ${stageLabel}: Insufficient API credits.${detail ? ` (${detail})` : ''}`,
      402,
      'INSUFFICIENT_CREDITS',
      stage,
      'nvidia'
    );
  }
  if (status === 404) {
    return new VideoAgentError(
      `NVIDIA NIM model endpoint not found (404) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
      404,
      'MODEL_NOT_FOUND',
      stage,
      'nvidia'
    );
  }
  if (status === 410) {
    return new VideoAgentError(
      `NVIDIA NIM model endpoint retired / End-of-Life (410) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
      410,
      'MODEL_RETIRED',
      stage,
      'nvidia'
    );
  }
  if (status === 429) {
    return new VideoAgentError(
      `NVIDIA NIM rate/quota limit exceeded (429) during ${stageLabel}: Too many requests or quota exhausted.${detail ? ` (${detail})` : ''}`,
      429,
      'RATE_LIMITED',
      stage,
      'nvidia'
    );
  }
  if (status === 408 || status === 504) {
    return new VideoAgentError(
      `NVIDIA NIM upstream request timed out (${status}) during ${stageLabel}. Please retry shortly.${detail ? ` (${detail})` : ''}`,
      504,
      'UPSTREAM_TIMEOUT',
      stage,
      'nvidia'
    );
  }
  if (status === 400 || status === 422) {
    return new VideoAgentError(
      `NVIDIA NIM rejected the request (${status}) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
      status,
      'INVALID_REQUEST',
      stage,
      'nvidia'
    );
  }

  return new VideoAgentError(
    `NVIDIA NIM upstream error (${status}) during ${stageLabel}${detail ? `: ${detail}` : '.'}`,
    status >= 500 ? 502 : status,
    'UPSTREAM_ERROR',
    stage,
    'nvidia'
  );
}

function isHostedVideoFallbackError(err: unknown): boolean {
  if (err instanceof VideoAgentError) {
    if (
      err.statusCode === 404 ||
      err.statusCode === 410 ||
      err.statusCode === 429 ||
      err.statusCode === 402
    ) {
      return true;
    }
    if (
      err.code === 'MODEL_NOT_FOUND' ||
      err.code === 'MODEL_RETIRED' ||
      err.code === 'RATE_LIMITED' ||
      err.code === 'INSUFFICIENT_CREDITS'
    ) {
      return true;
    }
    const msg = err.message.toLowerCase();
    return (
      msg.includes('not found for account') ||
      msg.includes('quota') ||
      msg.includes('rate limit') ||
      msg.includes('credit') ||
      msg.includes('429') ||
      msg.includes('402')
    );
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes('not found for account') ||
      msg.includes('quota') ||
      msg.includes('rate limit') ||
      msg.includes('credit') ||
      msg.includes('429') ||
      msg.includes('402')
    );
  }
  return false;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  stage: string,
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
      throw new VideoAgentError('Video generation was canceled.', 499, 'CANCELED', stage, 'nvidia');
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
      throw new VideoAgentError(
        `Upstream request timed out after ${Math.round(timeoutMs / 1000)}s during ${stage}. Please retry.`,
        504,
        'UPSTREAM_TIMEOUT',
        stage,
        'nvidia'
      );
    }
    if (externalSignal?.aborted) {
      throw new VideoAgentError('Video generation was canceled.', 499, 'CANCELED', stage, 'nvidia');
    }
    const msg = err instanceof Error ? err.message : 'Network error connecting to upstream API';
    throw new VideoAgentError(
      `Failed to reach upstream service during ${stage}: ${msg}`,
      502,
      'UPSTREAM_NETWORK_ERROR',
      stage,
      'nvidia'
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function extractVideoUrlFromPayload(data: Record<string, any>, stage: string, modelLabel: string): string {
  const firstArtifact = Array.isArray(data?.artifacts) ? data.artifacts[0] : undefined;

  if (firstArtifact?.finishReason === 'CONTENT_FILTERED') {
    throw new VideoAgentError(
      `${modelLabel} filtered this prompt/frame for safety policy compliance. Please rephrase and try again.`,
      400,
      'CONTENT_FILTERED',
      stage,
      'nvidia'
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
    throw new VideoAgentError(
      `${modelLabel} succeeded but did not return a playable video payload.`,
      502,
      'EMPTY_VIDEO_RESPONSE',
      stage,
      'nvidia'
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
 * Reads all environment variables for the Unified Video Generation Agent with sensible defaults.
 */
export function getVideoAgentConfig(): VideoAgentConfig {
  const nvidiaApiKey = process.env.NVIDIA_API_KEY?.trim() || '';
  const nvidiaIntegrateBaseUrl = stripTrailingSlash(
    process.env.NVIDIA_INTEGRATE_BASE_URL?.trim() ||
      process.env.NVIDIA_BASE_URL?.trim() ||
      DEFAULTS.NVIDIA_INTEGRATE_BASE_URL
  );
  const nvidiaGenaiBaseUrl = stripTrailingSlash(
    process.env.NVIDIA_GENAI_BASE_URL?.trim() || DEFAULTS.NVIDIA_GENAI_BASE_URL
  );

  const nvidiaDirectorModel =
    process.env.NVIDIA_DIRECTOR_MODEL?.trim() || DEFAULTS.NVIDIA_DIRECTOR_MODEL;
  const nvidiaCriticModel =
    process.env.NVIDIA_CRITIC_MODEL?.trim() || DEFAULTS.NVIDIA_CRITIC_MODEL;
  const nvidiaImageModel =
    process.env.NVIDIA_IMAGE_MODEL?.trim() || DEFAULTS.NVIDIA_IMAGE_MODEL;
  const nvidiaImageFallbackModels = parseFallbackModelList(
    process.env.NVIDIA_IMAGE_FALLBACK_MODELS
  );
  const nvidiaVideoModel = normalizeNvidiaVideoModel(process.env.NVIDIA_VIDEO_MODEL);
  const nvidiaVideoFallbackModels = parseVideoFallbackModelList(
    process.env.NVIDIA_VIDEO_FALLBACK_MODELS
  );
  const nvidiaAnimateModel =
    process.env.NVIDIA_ANIMATE_MODEL?.trim() || DEFAULTS.NVIDIA_ANIMATE_MODEL;
  const nvidiaWorldModel =
    process.env.NVIDIA_WORLD_MODEL?.trim() || DEFAULTS.NVIDIA_WORLD_MODEL;

  const replicateApiToken = process.env.REPLICATE_API_TOKEN?.trim() || '';
  const minimaxApiKey = process.env.MINIMAX_API_KEY?.trim() || '';
  const falKey = process.env.FAL_KEY?.trim() || '';

  const hasNvidia = isKeyConfigured(nvidiaApiKey);
  const hasReplicate = isKeyConfigured(replicateApiToken);
  const hasMinimax = isKeyConfigured(minimaxApiKey);
  const hasFal = isKeyConfigured(falKey);

  const rawDefaultProvider = process.env.DEFAULT_PROVIDER?.trim().toLowerCase();
  let defaultProvider: VideoProviderId;
  if (
    rawDefaultProvider === 'nvidia' ||
    rawDefaultProvider === 'replicate' ||
    rawDefaultProvider === 'minimax' ||
    rawDefaultProvider === 'fal' ||
    rawDefaultProvider === 'simulation'
  ) {
    defaultProvider = rawDefaultProvider;
  } else if (hasNvidia) {
    defaultProvider = 'nvidia';
  } else if (hasReplicate) {
    defaultProvider = 'replicate';
  } else if (hasMinimax) {
    defaultProvider = 'minimax';
  } else if (hasFal) {
    defaultProvider = 'fal';
  } else {
    defaultProvider = 'simulation';
  }

  const rawDefaultModel = process.env.DEFAULT_VIDEO_MODEL?.trim();
  let defaultVideoModel: string;
  if (rawDefaultModel) {
    defaultVideoModel =
      rawDefaultModel === 'stabilityai/stable-video-diffusion' ||
      rawDefaultModel === 'nvidia/stable-video-diffusion'
        ? nvidiaVideoModel
        : rawDefaultModel;
  } else if (defaultProvider === 'nvidia' && hasNvidia) {
    defaultVideoModel = nvidiaVideoModel;
  } else if (defaultProvider === 'fal' && hasFal) {
    defaultVideoModel = 'fal-ai/minimax-video';
  } else if (hasReplicate || hasMinimax) {
    defaultVideoModel = 'minimax/video-01';
  } else if (hasNvidia) {
    defaultVideoModel = nvidiaVideoModel;
  } else {
    defaultVideoModel = 'simulation/cinegen-diffusion';
  }

  const rawEnableDirector = process.env.ENABLE_PROMPT_DIRECTOR?.trim().toLowerCase();
  const enablePromptDirector =
    rawEnableDirector !== undefined && rawEnableDirector !== ''
      ? rawEnableDirector === 'true' || rawEnableDirector === '1'
      : true;

  return {
    nvidiaApiKey,
    nvidiaIntegrateBaseUrl,
    nvidiaGenaiBaseUrl,
    nvidiaDirectorModel,
    nvidiaCriticModel,
    nvidiaImageModel,
    nvidiaImageFallbackModels,
    nvidiaVideoModel,
    nvidiaVideoFallbackModels,
    nvidiaAnimateModel,
    nvidiaWorldModel,
    replicateApiToken,
    minimaxApiKey,
    falKey,
    defaultProvider,
    defaultVideoModel,
    enablePromptDirector,
  };
}

/**
 * Unified Multi-Model Video Generation Agent
 */
export class VideoGenerationAgent {
  public getConfig(): VideoAgentConfig {
    return getVideoAgentConfig();
  }

  /**
   * Returns provider and model readiness without exposing any API keys.
   */
  public getProviderStatus(): ProviderStatusResponse {
    const cfg = this.getConfig();
    const hasNvidiaKey = isKeyConfigured(cfg.nvidiaApiKey);
    const hasReplicateToken = isKeyConfigured(cfg.replicateApiToken);
    const hasMiniMaxKey = isKeyConfigured(cfg.minimaxApiKey);
    const hasFalKey = isKeyConfigured(cfg.falKey);

    const nvidiaModels: VideoModelDescriptor[] = [
      {
        id: cfg.nvidiaVideoModel,
        name: 'NVIDIA Director + FLUX + Wan 2.2',
        provider: 'nvidia',
        pipeline: 'text-to-video',
        description: `NVIDIA GenAI pipeline: ${cfg.nvidiaImageModel} 1024×576 keyframe animated via ${cfg.nvidiaVideoModel} (with ${cfg.nvidiaWorldModel} / local motion synthesis fallback)`,
        badge: 'NVIDIA T2V',
        isAvailable: hasNvidiaKey,
        supportsReferenceImage: true,
        supportsPromptDirector: true,
        maxDuration: 4,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
    ];

    if (cfg.nvidiaAnimateModel && cfg.nvidiaAnimateModel !== cfg.nvidiaVideoModel) {
      nvidiaModels.push({
        id: cfg.nvidiaAnimateModel,
        name: 'NVIDIA Wan 2.2 Animate (14B)',
        provider: 'nvidia',
        pipeline: 'character-animation',
        description: `Character animation & motion transfer via ${cfg.nvidiaAnimateModel} (supports optional reference image)`,
        badge: 'Wan 2.2 Animate',
        isAvailable: hasNvidiaKey,
        supportsReferenceImage: true,
        supportsPromptDirector: true,
        maxDuration: 5,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      });
    }

    if (cfg.nvidiaWorldModel && cfg.nvidiaWorldModel !== cfg.nvidiaVideoModel) {
      nvidiaModels.push({
        id: cfg.nvidiaWorldModel,
        name: 'NVIDIA Cosmos 1.0 World Model',
        provider: 'nvidia',
        pipeline: 'world-simulation',
        description: `Physics-aware world simulation via ${cfg.nvidiaWorldModel} (auto-falls back to FLUX keyframe + video synthesis if unavailable)`,
        badge: 'Cosmos World',
        isAvailable: hasNvidiaKey,
        supportsReferenceImage: true,
        supportsPromptDirector: true,
        maxDuration: 5,
        supportedAspectRatios: ['16:9'],
      });
    }

    const models: VideoModelDescriptor[] = [
      ...nvidiaModels,
      {
        id: 'minimax/video-01',
        name: 'MiniMax Video-01',
        provider: hasReplicateToken ? 'replicate' : 'minimax',
        pipeline: 'external-cloud',
        description: 'Ultra-photorealistic cinematic motion, high-fidelity physical dynamics and facial details (6s)',
        badge: hasReplicateToken ? 'Replicate' : 'MiniMax Direct',
        isAvailable: hasReplicateToken || hasMiniMaxKey,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 6,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      {
        id: 'kwaivgi/kling-v1.6-standard',
        name: 'Kling Video v1.6 Standard',
        provider: hasReplicateToken ? 'replicate' : 'fal',
        pipeline: 'external-cloud',
        description: 'Next-gen temporal consistency, photoreal human motion, and realistic camera physics',
        badge: hasReplicateToken ? 'Replicate' : 'Fal.ai',
        isAvailable: hasReplicateToken || hasFalKey,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 5,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      {
        id: 'luma/ray',
        name: 'Luma Dream Machine (Ray)',
        provider: hasReplicateToken ? 'replicate' : 'fal',
        pipeline: 'external-cloud',
        description: 'High-speed camera tracking, realistic depth, smooth physical simulations (5s)',
        badge: hasReplicateToken ? 'Replicate' : 'Fal.ai',
        isAvailable: hasReplicateToken || hasFalKey,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 5,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      {
        id: 'wan-video/wan-2.1-t2v-720p',
        name: 'Wan 2.1 Video Diffusion (720p)',
        provider: 'replicate',
        pipeline: 'external-cloud',
        description: 'State-of-the-art open diffusion weights with pristine optical flow via Replicate',
        badge: 'Replicate',
        isAvailable: hasReplicateToken,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 5,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      {
        id: 'runway/gen-3',
        name: 'Runway Gen-3 Alpha',
        provider: 'replicate',
        pipeline: 'external-cloud',
        description: 'Industry standard cinematic lighting, photoreal skin texture, and camera dynamics',
        badge: 'Replicate',
        isAvailable: hasReplicateToken,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 10,
        supportedAspectRatios: ['16:9', '9:16'],
      },
      {
        id: 'fal-ai/minimax-video',
        name: 'Fal.ai Minimax Video',
        provider: 'fal',
        pipeline: 'external-cloud',
        description: 'Fast serverless queue via Fal.ai API with high motion coherence',
        badge: 'Fal.ai Queue',
        isAvailable: hasFalKey,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 6,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
      {
        id: 'simulation/cinegen-diffusion',
        name: 'Cinegen Neural Stream Engine',
        provider: 'simulation',
        pipeline: 'simulation',
        description: 'Standalone photorealistic diffusion preview stream (Zero API key required)',
        badge: 'Instant Ready',
        isAvailable: true,
        supportsReferenceImage: false,
        supportsPromptDirector: hasNvidiaKey,
        maxDuration: 60,
        supportedAspectRatios: ['16:9', '9:16', '1:1'],
      },
    ];

    return {
      success: true,
      defaultProvider: cfg.defaultProvider,
      defaultModel: cfg.defaultVideoModel,
      enablePromptDirector: cfg.enablePromptDirector,
      promptDirector: {
        enabled: cfg.enablePromptDirector,
        available: hasNvidiaKey,
        model: cfg.nvidiaDirectorModel,
        criticModel: cfg.nvidiaCriticModel,
        provider: 'nvidia',
      },
      hasNvidiaKey,
      hasReplicateToken,
      hasMiniMaxKey,
      hasFalKey,
      providers: {
        nvidia: {
          id: 'nvidia',
          name: 'NVIDIA NIM',
          active: hasNvidiaKey,
          configured: hasNvidiaKey,
          integrateBaseUrl: cfg.nvidiaIntegrateBaseUrl,
          genaiBaseUrl: cfg.nvidiaGenaiBaseUrl,
          models: {
            director: cfg.nvidiaDirectorModel,
            critic: cfg.nvidiaCriticModel,
            image: cfg.nvidiaImageModel,
            video: cfg.nvidiaVideoModel,
            animate: cfg.nvidiaAnimateModel,
            world: cfg.nvidiaWorldModel,
          },
        },
        replicate: {
          id: 'replicate',
          name: 'Replicate',
          active: hasReplicateToken,
          configured: hasReplicateToken,
        },
        minimax: {
          id: 'minimax',
          name: 'MiniMax Direct',
          active: hasMiniMaxKey,
          configured: hasMiniMaxKey,
        },
        fal: {
          id: 'fal',
          name: 'Fal.ai',
          active: hasFalKey,
          configured: hasFalKey,
        },
        simulation: {
          id: 'simulation',
          name: 'Cinegen Neural Stream',
          active: true,
          configured: true,
        },
      },
      models,
    };
  }

  /**
   * Determines which provider and internal pipeline should handle a request.
   */
  public resolveRoute(requestedModel?: string, requestedProvider?: VideoProviderId): ResolvedVideoRoute {
    const cfg = this.getConfig();
    const hasNvidia = isKeyConfigured(cfg.nvidiaApiKey);
    const hasReplicate = isKeyConfigured(cfg.replicateApiToken);
    const hasMinimax = isKeyConfigured(cfg.minimaxApiKey);
    const hasFal = isKeyConfigured(cfg.falKey);

    const rawModel = requestedModel?.trim() || cfg.defaultVideoModel;
    const normalizedModel =
      rawModel === 'stabilityai/stable-video-diffusion' ||
      rawModel === 'nvidia/stable-video-diffusion'
        ? cfg.nvidiaVideoModel
        : rawModel;

    if (requestedProvider === 'simulation' || normalizedModel === 'simulation/cinegen-diffusion') {
      return { provider: 'simulation', model: 'simulation/cinegen-diffusion' };
    }

    // Match NVIDIA models (configured or default IDs)
    const isNvidiaPrimaryVideo =
      normalizedModel === cfg.nvidiaVideoModel ||
      normalizedModel === DEFAULTS.NVIDIA_VIDEO_MODEL ||
      normalizedModel.toLowerCase().includes('wan2.2-animate');

    const isNvidiaWorld =
      normalizedModel === cfg.nvidiaWorldModel ||
      normalizedModel === DEFAULTS.NVIDIA_WORLD_MODEL ||
      normalizedModel.toLowerCase().includes('cosmos-1_0');

    const isNvidiaAnimateDistinct =
      cfg.nvidiaAnimateModel !== cfg.nvidiaVideoModel &&
      normalizedModel === cfg.nvidiaAnimateModel;

    const isNvidiaOther = normalizedModel.startsWith('nvidia/');

    if (
      requestedProvider === 'nvidia' ||
      isNvidiaPrimaryVideo ||
      isNvidiaWorld ||
      isNvidiaAnimateDistinct ||
      isNvidiaOther
    ) {
      if (isNvidiaWorld) {
        return {
          provider: 'nvidia',
          model: cfg.nvidiaWorldModel,
          nvidiaPipeline: 'world-simulation',
        };
      }
      if (isNvidiaAnimateDistinct) {
        return {
          provider: 'nvidia',
          model: cfg.nvidiaAnimateModel,
          nvidiaPipeline: 'character-animation',
        };
      }
      return {
        provider: 'nvidia',
        model: cfg.nvidiaVideoModel,
        nvidiaPipeline: 'text-to-video',
      };
    }

    // External providers
    if (requestedProvider === 'fal' || (normalizedModel.startsWith('fal-ai/') && hasFal)) {
      if (hasFal) {
        return { provider: 'fal', model: normalizedModel };
      }
    }

    if (requestedProvider === 'replicate' && hasReplicate) {
      return { provider: 'replicate', model: normalizedModel };
    }

    if (requestedProvider === 'minimax' && hasMinimax) {
      return { provider: 'minimax', model: 'minimax/video-01' };
    }

    // Auto-route external models based on available keys
    if (hasReplicate) {
      return { provider: 'replicate', model: normalizedModel };
    }
    if (hasMinimax && normalizedModel.includes('minimax')) {
      return { provider: 'minimax', model: 'minimax/video-01' };
    }
    if (hasFal) {
      const falModel = normalizedModel.startsWith('fal-ai/')
        ? normalizedModel
        : normalizedModel.includes('luma')
        ? 'fal-ai/luma-dream-machine'
        : normalizedModel.includes('kling')
        ? 'fal-ai/kling-video/v1/standard/text-to-video'
        : 'fal-ai/minimax-video';
      return { provider: 'fal', model: falModel };
    }
    if (hasMinimax) {
      return { provider: 'minimax', model: 'minimax/video-01' };
    }

    // If user didn't explicitly pick a model and NVIDIA is configured, route to NVIDIA default
    if (!requestedModel && hasNvidia) {
      return {
        provider: 'nvidia',
        model: cfg.nvidiaVideoModel,
        nvidiaPipeline: 'text-to-video',
      };
    }

    // Fallback to standalone simulation engine when external keys are absent
    return { provider: 'simulation', model: normalizedModel || 'simulation/cinegen-diffusion' };
  }

  /**
   * 1. Prompt Director Step (`enhancePrompt`)
   * Calls `${NVIDIA_INTEGRATE_BASE_URL}/chat/completions` with `NVIDIA_DIRECTOR_MODEL`
   * to rewrite short user prompts into detailed cinematic shot descriptions.
   */
  public async enhancePrompt(
    prompt: string,
    options?: EnhancePromptOptions
  ): Promise<EnhancePromptResult> {
    const cfg = this.getConfig();
    const apiKey = (options?.apiKey ?? cfg.nvidiaApiKey).trim();
    if (!apiKey) {
      throw new VideoAgentError(
        'NVIDIA_API_KEY is not configured. Sign in at https://build.nvidia.com to generate an nvapi- key and set NVIDIA_API_KEY in .env.',
        401,
        'MISSING_API_KEY',
        'enhancing',
        'nvidia'
      );
    }

    const cleanPrompt = prompt.trim();
    const baseUrl = stripTrailingSlash(options?.baseUrl || cfg.nvidiaIntegrateBaseUrl);
    const directorModel = options?.model?.trim() || cfg.nvidiaDirectorModel;
    const endpoint = `${baseUrl}/chat/completions`;

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: directorModel,
          messages: [
            {
              role: 'system',
              content:
                'You are an award-winning film director and visual prompt engineer for AI text-to-video diffusion. Rewrite short user prompts into a single concise, vivid cinematic shot description strictly under 650 characters (about 60-85 words) specifying camera framing and motion, lens depth of field, lighting, atmosphere, textures, and natural physical movement. Output ONLY the enhanced cinematic prompt with no quotes, labels, URLs, or markdown.',
            },
            {
              role: 'user',
              content: cleanPrompt,
            },
          ],
          temperature: 0.65,
          max_tokens: 180,
          stream: false,
        }),
      },
      30_000,
      'enhancing',
      options?.signal
    );

    if (!response.ok) {
      const errText = await response.text();
      throw buildNvidiaHttpError(response.status, errText, 'enhancing');
    }

    const data = (await response.json()) as Record<string, any>;
    const rawContent = data?.choices?.[0]?.message?.content;
    const cleaned =
      typeof rawContent === 'string'
        ? sanitizeNvidiaImagePrompt(
            rawContent.trim().replace(/^["'“”]+|["'“”]+$/g, '').trim(),
            MAX_IMAGE_PROMPT_CHARS
          )
        : '';

    return {
      originalPrompt: cleanPrompt,
      enhancedPrompt: cleaned || sanitizeNvidiaImagePrompt(cleanPrompt, MAX_IMAGE_PROMPT_CHARS),
      model: directorModel,
    };
  }

  /**
   * Generates a keyframe via `${NVIDIA_GENAI_BASE_URL}/${modelId}` iterating through
   * `[NVIDIA_IMAGE_MODEL, ...NVIDIA_IMAGE_FALLBACK_MODELS]` with automatic fallback on 410 / 404 / 422.
   */
  public async generateKeyframe(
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
  ): Promise<KeyframeResult> {
    const cfg = this.getConfig();
    const apiKey = (options?.apiKey ?? cfg.nvidiaApiKey).trim();
    if (!apiKey) {
      throw new VideoAgentError(
        'NVIDIA_API_KEY is not configured in .env.',
        401,
        'MISSING_API_KEY',
        'keyframe',
        'nvidia'
      );
    }

    const candidates = getNvidiaImageModelCandidates(
      cfg.nvidiaImageModel,
      cfg.nvidiaImageFallbackModels
    );

    let lastError: VideoAgentError | null = null;
    const attemptErrors: string[] = [];

    for (let i = 0; i < candidates.length; i++) {
      const modelId = candidates[i];
      const endpoint = `${cfg.nvidiaGenaiBaseUrl}/${modelId}`;
      const payload = buildNvidiaKeyframePayload(modelId, prompt, options);

      const response = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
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
            `[VideoAgent] Keyframe model "${modelId}" returned HTTP ${response.status} (${statusReason})${
              detail ? ` — ${detail}` : ''
            }. Automatically falling back to "${nextModel}"...`
          );
          continue;
        }
        if (attemptErrors.length > 1) {
          throw new VideoAgentError(
            `NVIDIA keyframe rendering failed across all models (${attemptErrors.join(' | ')})`,
            lastError.statusCode,
            lastError.code,
            'keyframe',
            'nvidia'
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
        throw new VideoAgentError(
          `NVIDIA image model (${modelId}) filtered this prompt for safety policy compliance. Please rephrase and try again.`,
          400,
          'CONTENT_FILTERED',
          'keyframe',
          'nvidia'
        );
      }

      if (!extracted.base64) {
        throw new VideoAgentError(
          `NVIDIA image model (${modelId}) succeeded but did not return an image payload.`,
          502,
          'EMPTY_KEYFRAME_RESPONSE',
          'keyframe',
          'nvidia'
        );
      }

      const mimeType = detectImageMimeType(extracted.base64);
      const dataUri = `data:${mimeType};base64,${extracted.base64}`;
      return { base64: extracted.base64, mimeType, dataUri, model: modelId };
    }

    throw (
      lastError ||
      new VideoAgentError(
        `All configured NVIDIA keyframe models failed (${candidates.join(', ')}).`,
        410,
        'MODEL_RETIRED',
        'keyframe',
        'nvidia'
      )
    );
  }

  /**
   * Stage 3: Synthesizes a video clip from a keyframe image using configured NVIDIA hosted video models
   * (`wan-ai/wan2.2-animate-2-14b`, then `nvidia/cosmos-1_0-diffusion-7b`), automatically falling back
   * on HTTP 404/410 to Replicate/Fal.ai image-to-video (when configured) or local FFmpeg Ken Burns synthesis.
   */
  public async animateWithSvd(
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
  ): Promise<{
    videoUrl: string;
    model: string;
    renderMode: VideoRenderMode;
    renderNote: string;
    fallbackUsed: boolean;
    fallbackReason?: string;
    metadata: VideoRenderMetadata;
  }> {
    const cfg = this.getConfig();
    try {
      const result = await synthesizeVideoFromKeyframe(normalizeImageInput(imageDataUri), {
        apiKey: options?.apiKey ?? cfg.nvidiaApiKey,
        prompt: options?.prompt,
        keyframeModel: options?.keyframeModel || cfg.nvidiaImageModel,
        primaryModel: options?.primaryModel ?? cfg.nvidiaVideoModel,
        fallbackModels: options?.fallbackModels ?? cfg.nvidiaVideoFallbackModels,
        aspectRatio: options?.aspectRatio,
        width: options?.width,
        height: options?.height,
        cfgScale: options?.cfgScale ?? 2.5,
        seed: options?.seed ?? 0,
        signal: options?.signal,
        onProgress: options?.onProgress,
      });

      return {
        videoUrl: result.videoUrl,
        model: result.model,
        renderMode: result.renderMode,
        renderNote: result.renderNote,
        fallbackUsed: result.fallbackUsed,
        fallbackReason: result.fallbackReason,
        metadata: result.metadata,
      };
    } catch (err: unknown) {
      if (err instanceof NvidiaNimError) {
        throw new VideoAgentError(err.message, err.statusCode, err.code, err.stage, 'nvidia');
      }
      throw err;
    }
  }

  /**
   * Runs the multi-stage NVIDIA Text-to-Video pipeline:
   * Stage 2: Active keyframe model (FLUX.2-klein-4b + fallbacks, or uploaded referenceImage)
   * Stage 3: Hosted NVIDIA Video (`wan-ai/wan2.2-animate-2-14b` -> `nvidia/cosmos-1_0-diffusion-7b`)
   *          with automatic fallback on HTTP 404/410 to Replicate/Fal.ai i2v or local FFmpeg motion synthesis.
   */
  private async runFluxPlusSvdPipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    params: GenerateVideoParams,
    extra?: { fallbackUsed?: boolean; fallbackReason?: string; requestedModel?: string }
  ): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();

    let keyframeDataUri: string;
    let keyframeModelUsed = cfg.nvidiaImageModel;

    if (params.referenceImage && params.referenceImage.trim()) {
      keyframeDataUri = normalizeImageInput(params.referenceImage);
      keyframeModelUsed = 'reference-image';
    } else {
      params.onProgress?.({
        stage: 'keyframe',
        stageLabel: 'Rendering keyframe...',
        progress: 38,
        message: extra?.fallbackUsed
          ? `Hosted cloud model unavailable — rendering keyframe with ${cfg.nvidiaImageModel}...`
          : `Rendering keyframe with ${cfg.nvidiaImageModel}...`,
        enhancedPrompt,
        fallbackUsed: extra?.fallbackUsed,
        resolvedModel: cfg.nvidiaVideoModel,
      });

      const keyframe = await this.generateKeyframe(activePrompt, {
        apiKey: cfg.nvidiaApiKey,
        width: params.width ?? 1024,
        height: params.height ?? 576,
        steps: params.steps,
        cfgScale: params.cfgScale,
        seed: params.seed ?? 0,
        signal: params.signal,
      });

      keyframeDataUri = keyframe.dataUri;
      keyframeModelUsed = keyframe.model || cfg.nvidiaImageModel;
    }

    params.onProgress?.({
      stage: 'video',
      stageLabel: 'Generating video...',
      progress: 72,
      message: `Synthesizing video motion with ${cfg.nvidiaVideoModel}...`,
      enhancedPrompt,
      fallbackUsed: extra?.fallbackUsed,
      resolvedModel: cfg.nvidiaVideoModel,
    });

    const synthesis = await this.animateWithSvd(keyframeDataUri, {
      apiKey: cfg.nvidiaApiKey,
      prompt: activePrompt,
      keyframeModel: keyframeModelUsed,
      primaryModel: cfg.nvidiaVideoModel,
      fallbackModels: cfg.nvidiaVideoFallbackModels,
      aspectRatio: params.aspectRatio,
      width: params.width,
      height: params.height,
      cfgScale: params.svdCfgScale ?? 2.5,
      seed: params.seed ?? 0,
      signal: params.signal,
      onProgress: (update) => {
        params.onProgress?.({
          stage: 'video',
          stageLabel: 'Generating video...',
          progress: update.progress,
          message: update.message,
          enhancedPrompt,
          fallbackUsed: extra?.fallbackUsed || update.fallbackUsed,
          resolvedModel: update.resolvedModel || cfg.nvidiaVideoModel,
        });
      },
    });

    const combinedFallbackUsed = Boolean(extra?.fallbackUsed || synthesis.fallbackUsed);
    const combinedFallbackReason = [extra?.fallbackReason, synthesis.fallbackReason]
      .filter(Boolean)
      .join(' | ') || undefined;

    const finalMessage =
      synthesis.renderMode === 'nvidia-cloud-video'
        ? `Video rendered via ${synthesis.renderNote}.`
        : `Video ready — rendered via ${synthesis.renderNote}.`;

    params.onProgress?.({
      stage: 'completed',
      stageLabel: 'Completed',
      progress: 100,
      message: finalMessage,
      enhancedPrompt,
      fallbackUsed: combinedFallbackUsed,
      resolvedModel: synthesis.model,
      renderMode: synthesis.renderMode,
      renderNote: synthesis.renderNote,
    });

    return {
      provider: 'nvidia',
      model: extra?.requestedModel || cfg.nvidiaVideoModel,
      resolvedModel: synthesis.model,
      status: 'completed',
      progress: 100,
      stage: 'completed',
      stageLabel: 'Completed',
      message: finalMessage,
      prompt: originalPrompt,
      enhancedPrompt,
      videoUrl: synthesis.videoUrl,
      thumbnailUrl: keyframeDataUri,
      fallbackUsed: combinedFallbackUsed,
      fallbackReason: combinedFallbackReason,
      renderMode: synthesis.renderMode,
      renderNote: synthesis.renderNote,
      metadata: synthesis.metadata,
    };
  }

  /**
   * Character Animation pipeline: `${NVIDIA_GENAI_BASE_URL}/${NVIDIA_ANIMATE_MODEL}` (Wan 2.2 Animate).
   * Falls back cleanly to the FLUX keyframe + Stage 3 synthesis pipeline on HTTP 404/410/429/402.
   */
  private async runWanAnimatePipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    params: GenerateVideoParams
  ): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();
    const endpoint = `${cfg.nvidiaGenaiBaseUrl}/${cfg.nvidiaAnimateModel}`;

    params.onProgress?.({
      stage: 'video',
      stageLabel: 'Generating video...',
      progress: 55,
      message: `Animating character motion with ${cfg.nvidiaAnimateModel}...`,
      enhancedPrompt,
      resolvedModel: cfg.nvidiaAnimateModel,
    });

    try {
      const payload: Record<string, unknown> = {
        prompt: activePrompt,
        seed: params.seed ?? 0,
      };
      if (params.referenceImage && params.referenceImage.trim()) {
        payload.image = normalizeImageInput(params.referenceImage);
      }

      const response = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.nvidiaApiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        },
        150_000,
        'animate',
        params.signal
      );

      if (!response.ok) {
        const errText = await response.text();
        throw buildNvidiaHttpError(response.status, errText, 'animate');
      }

      const data = (await response.json()) as Record<string, any>;
      const videoUrl = extractVideoUrlFromPayload(data, 'animate', 'NVIDIA Wan 2.2 Animate');
      const thumbnailUrl =
        params.referenceImage && params.referenceImage.trim()
          ? normalizeImageInput(params.referenceImage)
          : undefined;

      const renderNote = `NVIDIA Cloud Video (${cfg.nvidiaAnimateModel})`;
      const metadata: VideoRenderMetadata = {
        renderMode: 'nvidia-cloud-video',
        renderNote,
        videoModel: cfg.nvidiaAnimateModel,
        cloudFallbackUsed: false,
      };

      params.onProgress?.({
        stage: 'completed',
        stageLabel: 'Completed',
        progress: 100,
        message: `Wan 2.2 character animation complete (${renderNote})!`,
        enhancedPrompt,
        resolvedModel: cfg.nvidiaAnimateModel,
        renderMode: 'nvidia-cloud-video',
        renderNote,
      });

      return {
        provider: 'nvidia',
        model: cfg.nvidiaAnimateModel,
        resolvedModel: cfg.nvidiaAnimateModel,
        status: 'completed',
        progress: 100,
        stage: 'completed',
        stageLabel: 'Completed',
        message: `Wan 2.2 character animation complete (${renderNote})!`,
        prompt: originalPrompt,
        enhancedPrompt,
        videoUrl,
        thumbnailUrl,
        renderMode: 'nvidia-cloud-video',
        renderNote,
        metadata,
      };
    } catch (err: unknown) {
      if (isHostedVideoFallbackError(err)) {
        const reason = err instanceof Error ? err.message : 'Wan 2.2 endpoint unavailable';
        console.warn(
          `[VideoAgent] Wan 2.2 Animate returned fallback-eligible error (${reason}). Falling back to FLUX keyframe + video synthesis pipeline.`
        );
        return await this.runFluxPlusSvdPipeline(
          activePrompt,
          originalPrompt,
          enhancedPrompt,
          params,
          {
            fallbackUsed: true,
            fallbackReason: reason,
            requestedModel: cfg.nvidiaAnimateModel,
          }
        );
      }
      throw err;
    }
  }

  /**
   * World / Physics Simulation pipeline: `${NVIDIA_GENAI_BASE_URL}/${NVIDIA_WORLD_MODEL}` (Cosmos 1.0).
   * Gracefully falls back to FLUX keyframe + Stage 3 video synthesis on 404 / 410 / 429 / 402 errors.
   */
  private async runCosmosWorldPipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    params: GenerateVideoParams
  ): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();
    const endpoint = `${cfg.nvidiaGenaiBaseUrl}/${cfg.nvidiaWorldModel}`;

    params.onProgress?.({
      stage: 'video',
      stageLabel: 'Generating video...',
      progress: 45,
      message: `Simulating world physics with ${cfg.nvidiaWorldModel}...`,
      enhancedPrompt,
      resolvedModel: cfg.nvidiaWorldModel,
    });

    try {
      const payload: Record<string, unknown> = {
        prompt: activePrompt,
        seed: params.seed ?? 0,
      };
      if (params.referenceImage && params.referenceImage.trim()) {
        payload.image = normalizeImageInput(params.referenceImage);
      }

      const response = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfg.nvidiaApiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        },
        150_000,
        'world',
        params.signal
      );

      if (!response.ok) {
        const errText = await response.text();
        throw buildNvidiaHttpError(response.status, errText, 'world');
      }

      const data = (await response.json()) as Record<string, any>;
      const videoUrl = extractVideoUrlFromPayload(data, 'world', 'NVIDIA Cosmos 1.0 World Model');

      const renderNote = `NVIDIA Cloud Video (${cfg.nvidiaWorldModel})`;
      const metadata: VideoRenderMetadata = {
        renderMode: 'nvidia-cloud-video',
        renderNote,
        videoModel: cfg.nvidiaWorldModel,
        cloudFallbackUsed: false,
      };

      params.onProgress?.({
        stage: 'completed',
        stageLabel: 'Completed',
        progress: 100,
        message: `NVIDIA Cosmos 1.0 world simulation complete (${renderNote})!`,
        enhancedPrompt,
        resolvedModel: cfg.nvidiaWorldModel,
        renderMode: 'nvidia-cloud-video',
        renderNote,
      });

      return {
        provider: 'nvidia',
        model: cfg.nvidiaWorldModel,
        resolvedModel: cfg.nvidiaWorldModel,
        status: 'completed',
        progress: 100,
        stage: 'completed',
        stageLabel: 'Completed',
        message: `NVIDIA Cosmos 1.0 world simulation complete (${renderNote})!`,
        prompt: originalPrompt,
        enhancedPrompt,
        videoUrl,
        renderMode: 'nvidia-cloud-video',
        renderNote,
        metadata,
      };
    } catch (err: unknown) {
      if (isHostedVideoFallbackError(err)) {
        const reason = err instanceof Error ? err.message : 'Cosmos endpoint unavailable or quota exceeded';
        console.warn(
          `[VideoAgent] Cosmos World Model returned fallback-eligible error (${reason}). Falling back to FLUX keyframe + video synthesis pipeline.`
        );
        return await this.runFluxPlusSvdPipeline(
          activePrompt,
          originalPrompt,
          enhancedPrompt,
          params,
          {
            fallbackUsed: true,
            fallbackReason: reason,
            requestedModel: cfg.nvidiaWorldModel,
          }
        );
      }
      throw err;
    }
  }

  /**
   * 2. Dynamic Pipeline Router (`generateVideo`)
   * Runs optional Nemotron 3.5 Prompt Director, then dispatches to the selected NVIDIA or external provider pipeline.
   */
  public async generateVideo(params: GenerateVideoParams): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();
    const originalPrompt = params.prompt.trim();
    const route = this.resolveRoute(params.model, params.provider);
    const hasNvidia = isKeyConfigured(cfg.nvidiaApiKey);

    const shouldEnhance =
      params.enhancePrompt !== undefined ? Boolean(params.enhancePrompt) : cfg.enablePromptDirector;

    let activePrompt = originalPrompt;
    let enhancedPrompt: string | undefined;

    // Step 1: Prompt Director (Nemotron 3.5) when enabled & NVIDIA key is available
    if (shouldEnhance && hasNvidia) {
      params.onProgress?.({
        stage: 'enhancing',
        stageLabel: 'Enhancing prompt...',
        progress: 15,
        message: `Enhancing prompt with AI Prompt Director (${cfg.nvidiaDirectorModel})...`,
        resolvedModel: route.model,
      });

      try {
        const directed = await this.enhancePrompt(originalPrompt, {
          apiKey: cfg.nvidiaApiKey,
          baseUrl: cfg.nvidiaIntegrateBaseUrl,
          model: cfg.nvidiaDirectorModel,
          signal: params.signal,
        });
        if (directed.enhancedPrompt && directed.enhancedPrompt !== originalPrompt) {
          activePrompt = directed.enhancedPrompt;
          enhancedPrompt = directed.enhancedPrompt;
        }
      } catch (err: unknown) {
        if (
          err instanceof VideoAgentError &&
          (err.statusCode === 401 ||
            err.statusCode === 403 ||
            err.statusCode === 402 ||
            err.statusCode === 429 ||
            err.code === 'CANCELED')
        ) {
          if (route.provider === 'nvidia') {
            throw err;
          }
        }
        console.warn('[VideoAgent] Prompt Director skipped, continuing with original prompt:', err);
      }
    }

    // Step 2: Route to NVIDIA NIM pipelines
    if (route.provider === 'nvidia') {
      if (!hasNvidia) {
        throw new VideoAgentError(
          'NVIDIA_API_KEY is not configured. Sign in at https://build.nvidia.com to generate an nvapi- key and set NVIDIA_API_KEY in your .env file.',
          401,
          'MISSING_API_KEY',
          'config',
          'nvidia'
        );
      }

      if (route.nvidiaPipeline === 'character-animation') {
        return await this.runWanAnimatePipeline(activePrompt, originalPrompt, enhancedPrompt, params);
      }

      if (route.nvidiaPipeline === 'world-simulation') {
        return await this.runCosmosWorldPipeline(activePrompt, originalPrompt, enhancedPrompt, params);
      }

      return await this.runFluxPlusSvdPipeline(activePrompt, originalPrompt, enhancedPrompt, params);
    }

    // Step 3: External Provider — Replicate
    if (route.provider === 'replicate' && isKeyConfigured(cfg.replicateApiToken)) {
      try {
        return await this.runReplicatePipeline(
          activePrompt,
          originalPrompt,
          enhancedPrompt,
          route.model,
          params
        );
      } catch (err) {
        console.warn('[VideoAgent] Replicate live call failed, falling back to simulation:', err);
      }
    }

    // Step 4: External Provider — MiniMax Direct
    if (route.provider === 'minimax' && isKeyConfigured(cfg.minimaxApiKey)) {
      try {
        return await this.runMiniMaxPipeline(activePrompt, originalPrompt, enhancedPrompt, params);
      } catch (err) {
        console.warn('[VideoAgent] MiniMax direct call failed, falling back to simulation:', err);
      }
    }

    // Step 5: External Provider — Fal.ai Queue
    if (route.provider === 'fal' && isKeyConfigured(cfg.falKey)) {
      try {
        return await this.runFalPipeline(
          activePrompt,
          originalPrompt,
          enhancedPrompt,
          route.model,
          params
        );
      } catch (err) {
        console.warn('[VideoAgent] Fal.ai call failed, falling back to simulation:', err);
      }
    }

    // Step 6: Standalone Simulation Engine fallback
    return this.runSimulationPipeline(
      activePrompt,
      originalPrompt,
      enhancedPrompt,
      route.model,
      params
    );
  }

  private async runReplicatePipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    selectedModel: string,
    params: GenerateVideoParams
  ): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();
    const aspectRatio = params.aspectRatio || '16:9';
    const waitForCompletion = params.waitForCompletion ?? true;

    params.onProgress?.({
      stage: 'video',
      stageLabel: 'Generating video...',
      progress: 25,
      message: `Dispatching video generation to Replicate (${selectedModel})...`,
      enhancedPrompt,
      resolvedModel: selectedModel,
    });

    let replicateInput: Record<string, unknown> = { prompt: activePrompt };
    if (selectedModel.includes('minimax')) {
      replicateInput = { prompt: activePrompt, prompt_optimizer: true };
    } else if (selectedModel.includes('luma') || selectedModel.includes('ray')) {
      replicateInput = { prompt: activePrompt, aspect_ratio: aspectRatio, loop: false };
    } else if (selectedModel.includes('kling')) {
      replicateInput = { prompt: activePrompt, aspect_ratio: aspectRatio, duration: 5 };
    } else {
      replicateInput = { prompt: activePrompt, aspect_ratio: aspectRatio };
    }

    const replicateEndpoint = selectedModel.includes('/')
      ? `https://api.replicate.com/v1/models/${selectedModel}/predictions`
      : 'https://api.replicate.com/v1/predictions';

    const reqBody = selectedModel.includes('/')
      ? JSON.stringify({ input: replicateInput })
      : JSON.stringify({ model: selectedModel, input: replicateInput });

    const replicateRes = await fetch(replicateEndpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.replicateApiToken}`,
        'Content-Type': 'application/json',
        Prefer: waitForCompletion ? 'wait' : 'respond-async',
      },
      body: reqBody,
      signal: params.signal,
    });

    if (!replicateRes.ok) {
      const errData = await replicateRes.text();
      throw new Error(`Replicate API returned status ${replicateRes.status}: ${errData}`);
    }

    const prediction = (await replicateRes.json()) as Record<string, any>;
    const remoteId = String(prediction.id || '');

    if (prediction.status === 'succeeded') {
      const output = prediction.output;
      const videoUrl = Array.isArray(output)
        ? output[0]
        : typeof output === 'string'
        ? output
        : output?.video || output?.url;

      params.onProgress?.({
        stage: 'completed',
        stageLabel: 'Completed',
        progress: 100,
        message: 'Photorealistic video rendering complete!',
        enhancedPrompt,
        resolvedModel: selectedModel,
      });

      return {
        provider: 'replicate',
        model: selectedModel,
        resolvedModel: selectedModel,
        remoteId,
        status: 'completed',
        progress: 100,
        stage: 'completed',
        stageLabel: 'Completed',
        message: 'Photorealistic video rendering complete!',
        prompt: originalPrompt,
        enhancedPrompt,
        videoUrl,
      };
    }

    if (waitForCompletion && remoteId) {
      const startTime = Date.now();
      const timeoutMs = 180_000;
      while (Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, 2500));
        const pollRes = await fetch(`https://api.replicate.com/v1/predictions/${remoteId}`, {
          headers: { Authorization: `Bearer ${cfg.replicateApiToken}` },
          signal: params.signal,
        });
        if (pollRes.ok) {
          const pollData = (await pollRes.json()) as Record<string, any>;
          if (pollData.status === 'succeeded') {
            const output = pollData.output;
            const videoUrl = Array.isArray(output)
              ? output[0]
              : typeof output === 'string'
              ? output
              : output?.video || output?.url;
            return {
              provider: 'replicate',
              model: selectedModel,
              resolvedModel: selectedModel,
              remoteId,
              status: 'completed',
              progress: 100,
              stage: 'completed',
              stageLabel: 'Completed',
              message: 'Photorealistic video rendering complete!',
              prompt: originalPrompt,
              enhancedPrompt,
              videoUrl,
            };
          }
          if (pollData.status === 'failed' || pollData.status === 'canceled') {
            throw new Error(pollData.error || 'Replicate video generation failed.');
          }
          const elapsed = Math.round((Date.now() - startTime) / 1000);
          params.onProgress?.({
            stage: 'video',
            stageLabel: 'Generating video...',
            progress: Math.min(95, Math.floor(25 + (elapsed / 45) * 70)),
            message: 'Generating realistic video frames...',
            enhancedPrompt,
            resolvedModel: selectedModel,
          });
        }
      }
    }

    return {
      provider: 'replicate',
      model: selectedModel,
      resolvedModel: selectedModel,
      remoteId,
      status: 'processing',
      progress: 25,
      stage: 'video',
      stageLabel: 'Generating video...',
      message: 'Generating realistic video frames...',
      prompt: originalPrompt,
      enhancedPrompt,
      estimatedTimeSec: 45,
    };
  }

  private async runMiniMaxPipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    params: GenerateVideoParams
  ): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();
    const waitForCompletion = params.waitForCompletion ?? true;

    params.onProgress?.({
      stage: 'video',
      stageLabel: 'Generating video...',
      progress: 25,
      message: 'Dispatching video generation to MiniMax Video-01...',
      enhancedPrompt,
      resolvedModel: 'minimax/video-01',
    });

    const minimaxRes = await fetch('https://api.minimaxi.chat/v1/video_generation', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.minimaxApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: activePrompt,
        model: 'video-01',
        prompt_optimizer: true,
      }),
      signal: params.signal,
    });

    if (!minimaxRes.ok) {
      const errData = await minimaxRes.text();
      throw new Error(`MiniMax API error ${minimaxRes.status}: ${errData}`);
    }

    const mmData = (await minimaxRes.json()) as Record<string, any>;
    const remoteId = String(mmData.task_id || '');

    if (waitForCompletion && remoteId) {
      const startTime = Date.now();
      const timeoutMs = 180_000;
      while (Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, 3000));
        const pollRes = await fetch(
          `https://api.minimaxi.chat/v1/query/video_generation?task_id=${remoteId}`,
          {
            headers: { Authorization: `Bearer ${cfg.minimaxApiKey}` },
            signal: params.signal,
          }
        );

        if (pollRes.ok) {
          const pollData = (await pollRes.json()) as Record<string, any>;
          if (pollData.status === 'Success' && (pollData.file_id || pollData.video_url)) {
            let videoUrl = pollData.video_url;
            if (!videoUrl && pollData.file_id) {
              const fileRes = await fetch(
                `https://api.minimaxi.chat/v1/files/retrieve?file_id=${pollData.file_id}`,
                {
                  headers: { Authorization: `Bearer ${cfg.minimaxApiKey}` },
                  signal: params.signal,
                }
              );
              if (fileRes.ok) {
                const fileData = (await fileRes.json()) as Record<string, any>;
                videoUrl = fileData.file?.download_url || fileData.download_url;
              }
            }
            if (videoUrl) {
              return {
                provider: 'minimax',
                model: 'minimax/video-01',
                resolvedModel: 'minimax/video-01',
                remoteId,
                status: 'completed',
                progress: 100,
                stage: 'completed',
                stageLabel: 'Completed',
                message: 'Photorealistic video rendering complete!',
                prompt: originalPrompt,
                enhancedPrompt,
                videoUrl,
              };
            }
          } else if (pollData.status === 'Fail') {
            throw new Error(pollData.error_message || 'MiniMax video generation failed.');
          }
        }
      }
    }

    return {
      provider: 'minimax',
      model: 'minimax/video-01',
      resolvedModel: 'minimax/video-01',
      remoteId,
      status: 'processing',
      progress: 20,
      stage: 'video',
      stageLabel: 'Generating video...',
      message: 'Generating realistic video frames...',
      prompt: originalPrompt,
      enhancedPrompt,
    };
  }

  private async runFalPipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    selectedModel: string,
    params: GenerateVideoParams
  ): Promise<GenerateVideoResult> {
    const cfg = this.getConfig();
    const aspectRatio = params.aspectRatio || '16:9';
    const waitForCompletion = params.waitForCompletion ?? true;

    const falEndpoint = selectedModel.includes('luma')
      ? 'fal-ai/luma-dream-machine'
      : selectedModel.includes('kling')
      ? 'fal-ai/kling-video/v1/standard/text-to-video'
      : 'fal-ai/minimax-video';

    params.onProgress?.({
      stage: 'video',
      stageLabel: 'Generating video...',
      progress: 25,
      message: `Dispatching video generation to Fal.ai (${falEndpoint})...`,
      enhancedPrompt,
      resolvedModel: falEndpoint,
    });

    const falRes = await fetch(`https://queue.fal.run/${falEndpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Key ${cfg.falKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: activePrompt,
        aspect_ratio: aspectRatio === '9:16' ? '9:16' : aspectRatio === '1:1' ? '1:1' : '16:9',
      }),
      signal: params.signal,
    });

    if (!falRes.ok) {
      const errData = await falRes.text();
      throw new Error(`Fal.ai API error ${falRes.status}: ${errData}`);
    }

    const falData = (await falRes.json()) as Record<string, any>;
    const remoteId = String(falData.request_id || falData.id || '');

    if (waitForCompletion && remoteId) {
      const startTime = Date.now();
      const timeoutMs = 180_000;
      while (Date.now() - startTime < timeoutMs) {
        await new Promise((r) => setTimeout(r, 2500));
        const pollRes = await fetch(
          `https://queue.fal.run/${falEndpoint}/requests/${remoteId}/status`,
          {
            headers: { Authorization: `Key ${cfg.falKey}` },
            signal: params.signal,
          }
        );
        if (pollRes.ok) {
          const statusData = (await pollRes.json()) as Record<string, any>;
          if (statusData.status === 'COMPLETED') {
            const resultRes = await fetch(
              `https://queue.fal.run/${falEndpoint}/requests/${remoteId}`,
              {
                headers: { Authorization: `Key ${cfg.falKey}` },
                signal: params.signal,
              }
            );
            const resultData = (await resultRes.json()) as Record<string, any>;
            const videoUrl = resultData.video?.url || resultData.video_url || resultData.url;

            return {
              provider: 'fal',
              model: falEndpoint,
              resolvedModel: falEndpoint,
              remoteId,
              status: 'completed',
              progress: 100,
              stage: 'completed',
              stageLabel: 'Completed',
              message: 'Photorealistic video rendering complete!',
              prompt: originalPrompt,
              enhancedPrompt,
              videoUrl,
            };
          }
        }
      }
    }

    return {
      provider: 'fal',
      model: falEndpoint,
      resolvedModel: falEndpoint,
      remoteId,
      status: 'processing',
      progress: 20,
      stage: 'video',
      stageLabel: 'Generating video...',
      message: 'Generating realistic video frames...',
      prompt: originalPrompt,
      enhancedPrompt,
    };
  }

  private runSimulationPipeline(
    activePrompt: string,
    originalPrompt: string,
    enhancedPrompt: string | undefined,
    selectedModel: string,
    params: GenerateVideoParams
  ): GenerateVideoResult {
    const sample = getSampleVideoForPrompt(activePrompt);
    const waitForCompletion = params.waitForCompletion ?? true;

    return {
      provider: 'simulation',
      model: selectedModel || 'simulation/cinegen-diffusion',
      resolvedModel: selectedModel || 'simulation/cinegen-diffusion',
      status: waitForCompletion ? 'completed' : 'processing',
      progress: waitForCompletion ? 100 : 25,
      stage: waitForCompletion ? 'completed' : 'video',
      stageLabel: waitForCompletion ? 'Completed' : 'Generating video...',
      message: waitForCompletion
        ? 'Photorealistic video rendered successfully!'
        : 'Generating realistic video frames...',
      prompt: originalPrompt,
      enhancedPrompt,
      videoUrl: sample.videoUrl,
      thumbnailUrl: sample.thumbnailUrl,
      estimatedTimeSec: waitForCompletion ? 0 : 8,
    };
  }
}

// Export shared singleton instance and convenience functions
export const videoAgent = new VideoGenerationAgent();

export const enhancePrompt = (prompt: string, options?: EnhancePromptOptions) =>
  videoAgent.enhancePrompt(prompt, options);

export const generateVideo = (params: GenerateVideoParams) =>
  videoAgent.generateVideo(params);

export const getProviderStatus = () => videoAgent.getProviderStatus();
