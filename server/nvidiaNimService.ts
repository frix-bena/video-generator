/**
 * NVIDIA NIM Video Generation & Prompt Enhancement Service
 *
 * Uses native `fetch` (no external SDKs) to call NVIDIA NIM endpoints:
 * 1. Prompt Enhancer: POST ${NVIDIA_BASE_URL}/chat/completions (nvidia/nemotron-3.5-lightning-30b-a3b)
 * 2. Keyframe Generation: POST https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev
 * 3. Video Animation: POST https://ai.api.nvidia.com/v1/genai/stabilityai/stable-video-diffusion
 */

export const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_NVIDIA_GENAI_BASE_URL = 'https://ai.api.nvidia.com/v1/genai';
export const NVIDIA_NEMOTRON_MODEL =
  process.env.NVIDIA_DIRECTOR_MODEL?.trim() || 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const NVIDIA_FLUX_ENDPOINT = `${(
  process.env.NVIDIA_GENAI_BASE_URL?.trim() || DEFAULT_NVIDIA_GENAI_BASE_URL
).replace(/\/+$/, '')}/${process.env.NVIDIA_IMAGE_MODEL?.trim() || 'black-forest-labs/flux.1-dev'}`;
export const NVIDIA_SVD_ENDPOINT = `${(
  process.env.NVIDIA_GENAI_BASE_URL?.trim() || DEFAULT_NVIDIA_GENAI_BASE_URL
).replace(/\/+$/, '')}/${process.env.NVIDIA_VIDEO_MODEL?.trim() || 'stabilityai/stable-video-diffusion'}`;
export const NVIDIA_VIDEO_MODEL_ID =
  process.env.NVIDIA_VIDEO_MODEL?.trim() || 'stabilityai/stable-video-diffusion';

export type NvidiaStage = 'config' | 'prompt_enhance' | 'keyframe' | 'video';

export interface NvidiaNimConfig {
  apiKey: string;
  baseUrl: string;
}

export interface NvidiaKeyframeResult {
  base64: string;
  mimeType: string;
  dataUri: string;
}

export interface NvidiaAnimatedVideoResult {
  videoUrl: string;
  mimeType: string;
}

export interface NvidiaVideoPipelineParams {
  prompt: string;
  enhancePrompt?: boolean;
  width?: number;
  height?: number;
  steps?: number;
  cfgScale?: number;
  svdCfgScale?: number;
  seed?: number;
  signal?: AbortSignal;
  onProgress?: (update: { progress: number; message: string; enhancedPrompt?: string }) => void;
}

export interface NvidiaVideoPipelineResult {
  provider: 'nvidia';
  model: string;
  prompt: string;
  enhancedPrompt?: string;
  videoUrl: string;
  thumbnailUrl: string;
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
 * Reads NVIDIA NIM credentials and base URL from environment variables.
 */
export function getNvidiaConfig(): NvidiaNimConfig {
  const apiKey = process.env.NVIDIA_API_KEY?.trim() || '';
  const rawBaseUrl =
    process.env.NVIDIA_INTEGRATE_BASE_URL?.trim() ||
    process.env.NVIDIA_BASE_URL?.trim() ||
    DEFAULT_NVIDIA_BASE_URL;
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  return { apiKey, baseUrl };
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

/**
 * Extracts a concise human-readable detail string from an upstream error payload.
 */
function extractUpstreamErrorDetail(rawBody: string): string {
  if (!rawBody) return '';
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    const nestedError =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>).message
        : undefined;
    const detail =
      (typeof parsed.detail === 'string' && parsed.detail) ||
      (typeof parsed.message === 'string' && parsed.message) ||
      (typeof parsed.title === 'string' && parsed.title) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      (typeof nestedError === 'string' && nestedError) ||
      '';
    return detail.trim().slice(0, 300);
  } catch {
    return rawBody.trim().slice(0, 300);
  }
}

/**
 * Maps upstream NVIDIA HTTP error responses to clear, actionable HTTP errors.
 */
function buildNvidiaHttpError(status: number, rawBody: string, stage: NvidiaStage): NvidiaNimError {
  const detail = extractUpstreamErrorDetail(rawBody);
  const stageLabel =
    stage === 'prompt_enhance'
      ? 'Nemotron prompt enhancement'
      : stage === 'keyframe'
      ? 'FLUX.1-dev keyframe generation'
      : stage === 'video'
      ? 'Stable Video Diffusion animation'
      : 'NVIDIA NIM configuration';

  if (status === 401) {
    return new NvidiaNimError(
      `NVIDIA NIM authentication failed (401) during ${stageLabel}: Your NVIDIA_API_KEY is invalid or expired. Verify your nvapi- key at https://build.nvidia.com and update .env.`,
      401,
      'INVALID_API_KEY',
      stage
    );
  }

  if (status === 403) {
    return new NvidiaNimError(
      `NVIDIA NIM access denied (403) during ${stageLabel}: Your nvapi- key does not have permission for this model or endpoint. Verify your key permissions at https://build.nvidia.com.`,
      403,
      'FORBIDDEN',
      stage
    );
  }

  if (status === 402) {
    return new NvidiaNimError(
      `NVIDIA NIM credit limit reached (402) during ${stageLabel}: Your account has insufficient API credits. Top up credits or check your account quota at https://build.nvidia.com.`,
      402,
      'INSUFFICIENT_CREDITS',
      stage
    );
  }

  if (status === 429) {
    return new NvidiaNimError(
      `NVIDIA NIM rate limit exceeded (429) during ${stageLabel}: Too many requests or concurrent invocations. Please wait a moment and try again.`,
      429,
      'RATE_LIMITED',
      stage
    );
  }

  if (status === 408 || status === 504) {
    return new NvidiaNimError(
      `NVIDIA NIM upstream request timed out (${status}) during ${stageLabel}. Please retry in a few seconds.`,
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
          ? 'FLUX.1-dev keyframe generation'
          : 'Stable Video Diffusion animation';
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
function detectImageMimeType(base64: string): string {
  if (base64.startsWith('/9j/')) return 'image/jpeg';
  if (base64.startsWith('iVBOR')) return 'image/png';
  if (base64.startsWith('UklGR')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * Strips any existing data URI header and whitespace from a base64 string.
 */
function stripDataUriPrefix(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  if (trimmed.startsWith('data:') && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).trim();
  }
  return trimmed;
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
        model: NVIDIA_NEMOTRON_MODEL,
        messages: [
          {
            role: 'system',
            content:
              'You are a cinematic director and visual prompt engineer for AI text-to-video diffusion. Expand short user prompts into a single concise, vivid cinematic scene and motion description (under 90 words) with camera movement, lighting, lens depth, atmosphere, and natural physical motion. Output ONLY the enhanced prompt text with no quotes, markdown, or commentary.',
          },
          {
            role: 'user',
            content: prompt.trim(),
          },
        ],
        temperature: 0.6,
        max_tokens: 220,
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

  // Strip surrounding quotation marks if the LLM wrapped its reply
  return content.trim().replace(/^["'“”]+|["'“”]+$/g, '').trim() || prompt.trim();
}

/**
 * 2A. Keyframe Generation via NVIDIA GenAI FLUX.1-dev
 * Produces a 1024x576 starting frame from the text prompt.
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

  const response = await fetchWithTimeout(
    NVIDIA_FLUX_ENDPOINT,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        prompt: prompt.trim(),
        width: options?.width ?? 1024,
        height: options?.height ?? 576,
        steps: options?.steps ?? 25,
        cfg_scale: options?.cfgScale ?? 3.5,
        seed: options?.seed ?? 0,
      }),
    },
    90_000,
    'keyframe',
    options?.signal
  );

  if (!response.ok) {
    const errText = await response.text();
    throw buildNvidiaHttpError(response.status, errText, 'keyframe');
  }

  const data = (await response.json()) as Record<string, any>;
  const firstArtifact = Array.isArray(data?.artifacts) ? data.artifacts[0] : undefined;

  if (firstArtifact?.finishReason === 'CONTENT_FILTERED') {
    throw new NvidiaNimError(
      'NVIDIA FLUX.1-dev filtered this prompt for safety policy compliance. Please rephrase your prompt and try again.',
      400,
      'CONTENT_FILTERED',
      'keyframe'
    );
  }

  const rawBase64: unknown =
    firstArtifact?.base64 ||
    data?.image ||
    data?.data?.[0]?.b64_json ||
    data?.b64_json;

  if (typeof rawBase64 !== 'string' || !rawBase64.trim()) {
    throw new NvidiaNimError(
      'NVIDIA FLUX.1-dev succeeded but did not return an image payload.',
      502,
      'EMPTY_KEYFRAME_RESPONSE',
      'keyframe'
    );
  }

  const base64 = stripDataUriPrefix(rawBase64);
  const mimeType = detectImageMimeType(base64);
  const dataUri = `data:${mimeType};base64,${base64}`;

  return { base64, mimeType, dataUri };
}

/**
 * 2B. Video Animation via NVIDIA GenAI Stable Video Diffusion
 * Animates the generated keyframe image data URI into a video clip.
 */
export async function animateKeyframeWithSvd(
  imageDataUri: string,
  options?: {
    apiKey?: string;
    cfgScale?: number;
    seed?: number;
    signal?: AbortSignal;
  }
): Promise<NvidiaAnimatedVideoResult> {
  const apiKey = requireNvidiaApiKey(options?.apiKey);

  const response = await fetchWithTimeout(
    NVIDIA_SVD_ENDPOINT,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        image: imageDataUri,
        cfg_scale: options?.cfgScale ?? 2.5,
        seed: options?.seed ?? 0,
      }),
    },
    120_000,
    'video',
    options?.signal
  );

  if (!response.ok) {
    const errText = await response.text();
    throw buildNvidiaHttpError(response.status, errText, 'video');
  }

  const data = (await response.json()) as Record<string, any>;
  const firstArtifact = Array.isArray(data?.artifacts) ? data.artifacts[0] : undefined;

  if (firstArtifact?.finishReason === 'CONTENT_FILTERED') {
    throw new NvidiaNimError(
      'NVIDIA Stable Video Diffusion filtered this frame for safety compliance. Please try a different prompt.',
      400,
      'CONTENT_FILTERED',
      'video'
    );
  }

  const rawVideo: unknown =
    data?.video ||
    firstArtifact?.base64 ||
    firstArtifact?.video ||
    data?.video_url ||
    data?.url ||
    data?.b64_json ||
    data?.output;

  if (typeof rawVideo !== 'string' || !rawVideo.trim()) {
    throw new NvidiaNimError(
      'NVIDIA Stable Video Diffusion succeeded but did not return a video payload.',
      502,
      'EMPTY_VIDEO_RESPONSE',
      'video'
    );
  }

  const trimmed = rawVideo.trim();

  // If upstream returned a remote video URL, pass it through directly
  if (/^https?:\/\//i.test(trimmed)) {
    return { videoUrl: trimmed, mimeType: 'video/mp4' };
  }

  // If already a video data URL, return directly
  if (/^data:video\//i.test(trimmed)) {
    return { videoUrl: trimmed, mimeType: 'video/mp4' };
  }

  // Normalize raw base64 video payload into a playable MP4 data URL
  const cleanBase64 = stripDataUriPrefix(trimmed);
  return {
    videoUrl: `data:video/mp4;base64,${cleanBase64}`,
    mimeType: 'video/mp4',
  };
}

/**
 * Full Text-to-Video Pipeline via NVIDIA NIM:
 * (Optional) Nemotron prompt enhancement -> FLUX.1-dev keyframe -> Stable Video Diffusion clip.
 */
export async function generateVideoWithNvidiaNim(
  params: NvidiaVideoPipelineParams
): Promise<NvidiaVideoPipelineResult> {
  const apiKey = requireNvidiaApiKey();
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

  // Step A: Keyframe generation with FLUX.1-dev (1024x576, 25 steps)
  params.onProgress?.({
    progress: 35,
    message: 'Generating 1024×576 keyframe with NVIDIA FLUX.1-dev...',
    enhancedPrompt,
  });

  const keyframe = await generateKeyframeWithFlux(activePrompt, {
    apiKey,
    width: params.width ?? 1024,
    height: params.height ?? 576,
    steps: params.steps ?? 25,
    cfgScale: params.cfgScale ?? 3.5,
    seed: params.seed ?? 0,
    signal: params.signal,
  });

  // Step B: Animate keyframe with Stable Video Diffusion
  params.onProgress?.({
    progress: 70,
    message: 'Animating keyframe with NVIDIA Stable Video Diffusion...',
    enhancedPrompt,
  });

  const animated = await animateKeyframeWithSvd(keyframe.dataUri, {
    apiKey,
    cfgScale: params.svdCfgScale ?? 2.5,
    seed: params.seed ?? 0,
    signal: params.signal,
  });

  params.onProgress?.({
    progress: 100,
    message: 'NVIDIA NIM video rendering complete!',
    enhancedPrompt,
  });

  return {
    provider: 'nvidia',
    model: NVIDIA_VIDEO_MODEL_ID,
    prompt: originalPrompt,
    enhancedPrompt,
    videoUrl: animated.videoUrl,
    thumbnailUrl: keyframe.dataUri,
  };
}
