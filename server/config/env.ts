import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

dotenv.config();

export interface RuntimeBackendSettings {
  comfyuiUrl?: string;
  modalVideoUrl?: string;
  hfToken?: string;
  falKey?: string;
  replicateToken?: string;
}

const RUNTIME_BACKEND_FIELD_MAP: ReadonlyArray<{
  field: keyof RuntimeBackendSettings;
  envKey: 'COMFYUI_URL' | 'MODAL_VIDEO_URL' | 'HF_TOKEN' | 'FAL_KEY' | 'REPLICATE_API_TOKEN';
  stripTrailingSlashes?: boolean;
}> = [
  { field: 'comfyuiUrl', envKey: 'COMFYUI_URL', stripTrailingSlashes: true },
  { field: 'modalVideoUrl', envKey: 'MODAL_VIDEO_URL', stripTrailingSlashes: true },
  { field: 'hfToken', envKey: 'HF_TOKEN' },
  { field: 'falKey', envKey: 'FAL_KEY' },
  { field: 'replicateToken', envKey: 'REPLICATE_API_TOKEN' },
];

export function cleanEnvKey(raw?: string): string {
  if (!raw) return '';
  let val = raw.replace(/[\r\n\0]+/g, '').trim();
  while (
    val.length >= 2 &&
    ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function sanitizeRuntimeSetting(raw: unknown, stripTrailingSlashes = false): string {
  const cleaned = cleanEnvKey(String(raw ?? ''));
  return stripTrailingSlashes ? cleaned.replace(/\/+$/, '') : cleaned;
}

export function getBackendsConfigPath(): string {
  const outputDir = path.resolve(process.cwd(), process.env.OUTPUT_DIR?.trim() || './outputs');
  return path.join(outputDir, 'backends.json');
}

function readBackendsJsonFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (err) {
    console.warn(`[Cinegen Studio] Ignoring invalid JSON in ${filePath}:`, err);
    return {};
  }
}

/**
 * Merges any non-empty runtime backend keys from outputs/backends.json into process.env.
 * Never modifies NVIDIA_API_KEY (which remains untouched in .env).
 */
export function loadRuntimeBackendsConfig(): void {
  const filePath = getBackendsConfigPath();
  const data = readBackendsJsonFile(filePath);
  for (const { field, envKey, stripTrailingSlashes } of RUNTIME_BACKEND_FIELD_MAP) {
    const raw = data[field] !== undefined ? data[field] : data[envKey];
    if (typeof raw !== 'string') continue;
    const val = sanitizeRuntimeSetting(raw, stripTrailingSlashes);
    if (val) {
      process.env[envKey] = val;
    }
  }
}

/**
 * Persists runtime backend keys to outputs/backends.json and updates process.env in memory.
 * Never writes to .env during live HTTP requests (which would trigger dev server restarts).
 */
export function saveRuntimeBackendsConfig(updates: {
  comfyuiUrl?: unknown;
  modalVideoUrl?: unknown;
  hfToken?: unknown;
  falKey?: unknown;
  replicateToken?: unknown;
}): { updatedKeys: string[]; filePath: string } {
  const filePath = getBackendsConfigPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const existing = readBackendsJsonFile(filePath);
  const next: RuntimeBackendSettings = {};
  for (const { field, envKey, stripTrailingSlashes } of RUNTIME_BACKEND_FIELD_MAP) {
    const prevRaw = existing[field] !== undefined ? existing[field] : existing[envKey];
    if (typeof prevRaw === 'string') {
      const cleanedPrev = sanitizeRuntimeSetting(prevRaw, stripTrailingSlashes);
      if (cleanedPrev) {
        next[field] = cleanedPrev;
      }
    }
  }

  const updatedKeys: string[] = [];
  for (const { field, envKey, stripTrailingSlashes } of RUNTIME_BACKEND_FIELD_MAP) {
    if (updates[field] === undefined) continue;
    const val = sanitizeRuntimeSetting(updates[field], stripTrailingSlashes);
    if (val) {
      next[field] = val;
    } else {
      delete next[field];
    }
    process.env[envKey] = val;
    updatedKeys.push(envKey);
  }

  if (updatedKeys.length > 0) {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  return { updatedKeys, filePath };
}

loadRuntimeBackendsConfig();

export type AspectRatioKey = '16:9' | '9:16' | '4:3' | '3:4' | '1:1' | '2:3' | '3:2' | '21:9';
export type ResolutionKey = '360p' | '540p' | '720p' | '1080p' | '4K';

export interface EnvConfig {
  appName: string;
  port: number;
  outputDir: string;
  uploadsDir: string;
  nvidiaApiKey: string;
  nvidiaIntegrateBaseUrl: string;
  nvidiaGenaiBaseUrl: string;
  nvidiaDirectorModel: string;
  nvidiaCriticModel: string;
  nvidiaTranscribeModel: string;
  nvidiaImageModel: string;
  nvidiaImageFallbackModels: string[];
  nvidiaVideoModel: string;
  nvidiaWorldModel: string;
  comfyuiUrl: string;
  comfyuiVideoWorkflow: 'wan2.1' | 'ltx-video';
  modalVideoUrl: string;
  hfToken: string;
  falKey: string;
  falT2vModel: string;
  falI2vModel: string;
  replicateApiToken: string;
  replicateVideoModel: string;
  allowStaticFfmpegFallback: boolean;
}

const DEPRECATED_MODELS = new Set([
  'qwen/qwen-image',
  'qwen-image',
  'black-forest-labs/flux.1-schnell',
  'flux.1-schnell',
  'stabilityai/stable-video-diffusion',
  'nvidia/stable-video-diffusion',
]);

function cleanModel(raw: string | undefined, fallback: string): string {
  const val = raw?.trim();
  if (!val || DEPRECATED_MODELS.has(val.toLowerCase())) {
    return fallback;
  }
  return val;
}

function parseList(raw: string | undefined, fallback: string[]): string[] {
  if (!raw || !raw.trim()) return fallback;
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !DEPRECATED_MODELS.has(s.toLowerCase()));
  return items.length > 0 ? items : fallback;
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  return fallback;
}

export function getEnv(): EnvConfig {
  const outputDir = path.resolve(process.cwd(), process.env.OUTPUT_DIR?.trim() || './outputs');
  const uploadsDir = path.join(outputDir, 'uploads');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  const workflowRaw = (process.env.COMFYUI_VIDEO_WORKFLOW?.trim() || 'wan2.1').toLowerCase();
  const comfyuiVideoWorkflow: 'wan2.1' | 'ltx-video' =
    workflowRaw === 'ltx-video' || workflowRaw === 'ltx' ? 'ltx-video' : 'wan2.1';

  return {
    appName: process.env.APP_NAME?.trim() || 'Cinegen Studio',
    port: Number(process.env.PORT) || 3001,
    outputDir,
    uploadsDir,
    nvidiaApiKey: cleanEnvKey(process.env.NVIDIA_API_KEY),
    nvidiaIntegrateBaseUrl: (
      cleanEnvKey(process.env.NVIDIA_INTEGRATE_BASE_URL) || 'https://integrate.api.nvidia.com/v1'
    ).replace(/\/+$/, ''),
    nvidiaGenaiBaseUrl: (
      cleanEnvKey(process.env.NVIDIA_GENAI_BASE_URL) || 'https://ai.api.nvidia.com/v1/genai'
    ).replace(/\/+$/, ''),
    nvidiaDirectorModel: cleanModel(
      process.env.NVIDIA_DIRECTOR_MODEL,
      'nvidia/nemotron-3.5-lightning-30b-a3b'
    ),
    nvidiaCriticModel: cleanModel(
      process.env.NVIDIA_CRITIC_MODEL,
      'nvidia/nemotron-3.5-super-vl-120b-a12b'
    ),
    nvidiaTranscribeModel: cleanModel(
      process.env.NVIDIA_TRANSCRIBE_MODEL,
      'nvidia/nemotron-transcribe'
    ),
    nvidiaImageModel: cleanModel(
      process.env.NVIDIA_IMAGE_MODEL,
      'black-forest-labs/flux.2-klein-4b'
    ),
    nvidiaImageFallbackModels: parseList(process.env.NVIDIA_IMAGE_FALLBACK_MODELS, [
      'black-forest-labs/flux-3-image-klein',
      'black-forest-labs/flux.1-dev',
    ]),
    nvidiaVideoModel: cleanModel(process.env.NVIDIA_VIDEO_MODEL, 'wan-ai/wan2.2-animate-2-14b'),
    nvidiaWorldModel: cleanModel(process.env.NVIDIA_WORLD_MODEL, 'nvidia/cosmos-1_0-diffusion-7b'),
    comfyuiUrl: cleanEnvKey(process.env.COMFYUI_URL).replace(/\/+$/, ''),
    comfyuiVideoWorkflow,
    modalVideoUrl: cleanEnvKey(process.env.MODAL_VIDEO_URL).replace(/\/+$/, ''),
    hfToken: cleanEnvKey(process.env.HF_TOKEN),
    falKey: cleanEnvKey(process.env.FAL_KEY),
    falT2vModel: cleanEnvKey(process.env.FAL_T2V_MODEL) || 'fal-ai/wan-t2v',
    falI2vModel: cleanEnvKey(process.env.FAL_I2V_MODEL) || 'fal-ai/wan-i2v',
    replicateApiToken: cleanEnvKey(process.env.REPLICATE_API_TOKEN),
    replicateVideoModel:
      cleanEnvKey(process.env.REPLICATE_VIDEO_MODEL) || 'wan-video/wan-2.1-t2v-480p',
    allowStaticFfmpegFallback: parseBoolEnv(process.env.ALLOW_STATIC_FFMPEG_FALLBACK, false),
  };
}

function checkBinary(cmd: string, args: string[] = ['-version']): { available: boolean; version?: string } {
  try {
    const out = execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 })
      .toString('utf8')
      .split('\n')[0]
      ?.trim();
    return { available: true, version: out || 'detected' };
  } catch {
    return { available: false };
  }
}

export type VideoProviderStatus = 'active' | 'unreachable' | 'unconfigured' | 'account-gated';

export interface VideoDiffusionProviderEntry {
  priority: 1 | 2 | 3 | 4 | 5 | 6;
  provider: 'comfyui' | 'modal' | 'fal' | 'replicate' | 'hf-spaces-free' | 'nvidia-hosted';
  engineBadge: string;
  label: string;
  status: VideoProviderStatus;
  configured: boolean;
  active: boolean;
  envVar: string;
  endpoint?: string;
  models: string[];
  keyPreview?: string;
  note?: string;
}

export interface VideoDiffusionHealth {
  hasRealVideoBackend: boolean;
  primaryEngine: string;
  activeEngines: string[];
  unconfiguredEngines: string[];
  allowStaticFfmpegFallback: boolean;
  warning: string | null;
  providers: VideoDiffusionProviderEntry[];
}

export interface ProviderHealth {
  appName: string;
  unrestricted: true;
  watermarks: false;
  limits: {
    durations: string;
    resolutions: ResolutionKey[];
    aspectRatios: AspectRatioKey[];
    maxBatch: 'unlimited';
    commercialUse: true;
  };
  nvidia: {
    configured: boolean;
    keyPreview: string;
    integrateBaseUrl: string;
    genaiBaseUrl: string;
    models: {
      director: string;
      critic: string;
      transcribe: string;
      image: string;
      imageFallbacks: string[];
      video: string;
      world: string;
    };
  };
  videoDiffusion: VideoDiffusionHealth;
  engines: {
    ffmpeg: { available: boolean; version?: string };
    ffprobe: { available: boolean; version?: string };
    ttsBackend: 'espeak-ng' | 'piper' | 'ffmpeg-formant';
  };
  studioModels: Array<{
    id: string;
    label: string;
    category: 'video' | 'world' | 'image' | 'agent';
    backendModel: string;
    description: string;
    supportsAudio?: boolean;
    maxRefs?: number;
  }>;
}

let cachedBinaryStatus: ProviderHealth['engines'] | null = null;
let cachedComfyReachable: { url: string; reachable: boolean; checkedAt: number } | null = null;
let lastNvidiaVideoProbe: { status: 'unknown' | 'active' | 'unavailable'; detail?: string } = {
  status: 'unknown',
};

export function recordNvidiaHostedVideoStatus(
  status: 'active' | 'unavailable',
  detail?: string
): void {
  lastNvidiaVideoProbe = { status, detail };
}

export function isNvidiaHostedVideoUnavailable(): boolean {
  return lastNvidiaVideoProbe.status === 'unavailable';
}

export function resetComfyProbeCache(): void {
  cachedComfyReachable = null;
}

export async function probeComfyUIReachable(url: string, forceRefresh: boolean = false): Promise<boolean> {
  const cleanUrl = url.trim().replace(/\/+$/, '');
  if (!cleanUrl) return false;
  if (
    !forceRefresh &&
    cachedComfyReachable &&
    cachedComfyReachable.url === cleanUrl &&
    Date.now() - cachedComfyReachable.checkedAt < 10_000
  ) {
    return cachedComfyReachable.reachable;
  }
  try {
    const resp = await fetch(`${cleanUrl}/system_stats`, {
      method: 'GET',
      signal: AbortSignal.timeout(1500),
    });
    const reachable = resp.ok;
    cachedComfyReachable = { url: cleanUrl, reachable, checkedAt: Date.now() };
    return reachable;
  } catch {
    cachedComfyReachable = { url: cleanUrl, reachable: false, checkedAt: Date.now() };
    return false;
  }
}

function maskKey(val: string): string {
  if (!val || val.length < 8) return 'not-set';
  return `${val.slice(0, 6)}...${val.slice(-4)}`;
}

export function resolveFalEngineBadge(modelId: string, isI2v: boolean = false): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('kling')) return 'kling-v1.6';
  if (isI2v || lower.includes('i2v')) return 'wan-2.1-i2v';
  return 'wan-2.1-t2v';
}

export function resolveReplicateEngineBadge(modelId: string): string {
  const lower = modelId.toLowerCase();
  if (lower.includes('minimax')) return 'minimax/video-01';
  return 'wan-2.1-t2v';
}

function buildVideoDiffusionHealth(env: EnvConfig, comfyReachable: boolean): VideoDiffusionHealth {
  const comfyConfigured = Boolean(env.comfyuiUrl);
  const modalConfigured = /^https?:\/\//i.test(env.modalVideoUrl);
  const falConfigured = env.falKey.length > 6;
  const replicateConfigured = env.replicateApiToken.length > 6;
  const hfTokenConfigured = env.hfToken.length > 6;
  const nvidiaConfigured = env.nvidiaApiKey.length > 8;

  const falBadge = resolveFalEngineBadge(env.falT2vModel, false);
  const repBadge = resolveReplicateEngineBadge(env.replicateVideoModel);

  const nvidiaStatus: VideoProviderStatus = !nvidiaConfigured
    ? 'unconfigured'
    : lastNvidiaVideoProbe.status === 'active'
    ? 'active'
    : 'account-gated';

  const providers: VideoDiffusionProviderEntry[] = [
    {
      priority: 1,
      provider: 'comfyui',
      engineBadge: 'comfyui-local',
      label: 'ComfyUI (Local / Google Colab T4)',
      status: !comfyConfigured ? 'unconfigured' : comfyReachable ? 'active' : 'unreachable',
      configured: comfyConfigured,
      active: comfyConfigured && comfyReachable,
      envVar: 'COMFYUI_URL',
      endpoint: env.comfyuiUrl || undefined,
      models: [env.comfyuiVideoWorkflow === 'ltx-video' ? 'ltx-video' : 'wan-2.1', 'wan-2.1-i2v'],
      note: !comfyConfigured
        ? 'Paste a local or Colab T4 tunnel URL in Backends & Keys for unlimited Wan 2.1 diffusion.'
        : comfyReachable
        ? `Connected to ${env.comfyuiUrl} (${env.comfyuiVideoWorkflow})`
        : `Configured (${env.comfyuiUrl}) but unreachable on /system_stats`,
    },
    {
      priority: 2,
      provider: 'modal',
      engineBadge: 'modal-ltx-video',
      label: 'Modal Serverless GPU (LTX-Video L4)',
      status: modalConfigured ? 'active' : 'unconfigured',
      configured: modalConfigured,
      active: modalConfigured,
      envVar: 'MODAL_VIDEO_URL',
      endpoint: env.modalVideoUrl || undefined,
      models: ['Lightricks/LTX-Video'],
      note: modalConfigured
        ? `Active serverless L4 T2V + I2V at ${env.modalVideoUrl} (60s idle scaledown, zero ZeroGPU cap).`
        : 'Deploy modal/cinegen_video_api.py and paste your *.modal.run URL in Backends & Keys.',
    },
    {
      priority: 3,
      provider: 'fal',
      engineBadge: falBadge,
      label: 'Fal.ai Video Diffusion (Wan 2.1 / Kling v1.6)',
      status: falConfigured ? 'active' : 'unconfigured',
      configured: falConfigured,
      active: falConfigured,
      envVar: 'FAL_KEY',
      endpoint: 'https://queue.fal.run',
      models: [env.falT2vModel, 'fal-ai/kling-video/v1.6/standard/text-to-video', env.falI2vModel],
      keyPreview: maskKey(env.falKey),
      note: falConfigured
        ? `Active T2V (${env.falT2vModel}) & I2V (${env.falI2vModel})`
        : 'Add FAL_KEY in Backends & Keys to enable Fal.ai Wan 2.1 / Kling v1.6 real video diffusion.',
    },
    {
      priority: 4,
      provider: 'replicate',
      engineBadge: repBadge,
      label: 'Replicate Video Diffusion (Wan 2.1 / Minimax Video-01)',
      status: replicateConfigured ? 'active' : 'unconfigured',
      configured: replicateConfigured,
      active: replicateConfigured,
      envVar: 'REPLICATE_API_TOKEN',
      endpoint: 'https://api.replicate.com/v1/models',
      models: [env.replicateVideoModel, 'minimax/video-01'],
      keyPreview: maskKey(env.replicateApiToken),
      note: replicateConfigured
        ? `Active model: ${env.replicateVideoModel}`
        : 'Add REPLICATE_API_TOKEN in Backends & Keys to enable Replicate Wan 2.1 / Minimax Video-01.',
    },
    {
      priority: 5,
      provider: 'hf-spaces-free',
      engineBadge: 'ltx-2-3',
      label: 'Hugging Face ZeroGPU Free (LTX-2-3 / LTX-Distilled / Fast Wan)',
      status: 'active',
      configured: true,
      active: true,
      envVar: 'HF_TOKEN',
      endpoint: 'https://huggingface.co/spaces/Lightricks/LTX-2-3',
      models: [
        'Lightricks/LTX-2-3',
        'Lightricks/ltx-video-distilled',
        'zerogpu-aoti/wan2-2-fp8da-aoti-faster',
        'multimodalart/wan2-1-fast',
        'Wan-AI/Wan2.1',
      ],
      keyPreview: hfTokenConfigured ? maskKey(env.hfToken) : 'free-anonymous',
      note: hfTokenConfigured
        ? 'Active with HF_TOKEN: Lightricks/LTX-2-3 (10s native audio) -> ltx-video-distilled (8.5s) -> fast Wan I2V.'
        : 'Active zero-key by default via Lightricks/LTX-2-3 & distilled ZeroGPU Spaces (add free HF_TOKEN in Backends & Keys for higher quota).',
    },
    {
      priority: 6,
      provider: 'nvidia-hosted',
      engineBadge: 'nvidia-hosted-video',
      label: 'NVIDIA Hosted Video NIM',
      status: nvidiaStatus,
      configured: nvidiaConfigured,
      active: nvidiaConfigured && lastNvidiaVideoProbe.status === 'active',
      envVar: 'NVIDIA_VIDEO_MODEL',
      endpoint: `${env.nvidiaGenaiBaseUrl}/${env.nvidiaVideoModel}`,
      models: [env.nvidiaVideoModel, env.nvidiaWorldModel],
      keyPreview: maskKey(env.nvidiaApiKey),
      note: !nvidiaConfigured
        ? 'Add NVIDIA_API_KEY in .env.'
        : lastNvidiaVideoProbe.status === 'active'
        ? `Hosted video NIM verified (${env.nvidiaVideoModel})`
        : lastNvidiaVideoProbe.status === 'unavailable'
        ? `Hosted video endpoint unavailable (${lastNvidiaVideoProbe.detail || 'HTTP 404'}). NVIDIA_API_KEY still powers Director, Super VL, Agent Chat, and FLUX keyframes.`
        : `Account-gated NIM endpoint (${env.nvidiaVideoModel}); attempted as Priority 6 if enabled on account. NVIDIA_API_KEY always powers Director, Super VL, Agent, and FLUX images.`,
    },
  ];

  const activeProviders = providers.filter((p) => p.active);
  const unconfiguredProviders = providers.filter((p) => !p.active);
  const hasRealVideoBackend = providers.some(
    (p) => p.priority <= 5 && p.active
  ) || activeProviders.length > 0;
  const primaryEngine = hasRealVideoBackend
    ? activeProviders[0].engineBadge
    : env.allowStaticFfmpegFallback
    ? 'storyboard-preview'
    : 'none';

  const warning = hasRealVideoBackend
    ? null
    : 'Real video motion requires an active video diffusion backend (connect COMFYUI_URL, MODAL_VIDEO_URL, FAL_KEY, REPLICATE_API_TOKEN, or ZeroGPU HF Spaces in Backends & Keys).';

  return {
    hasRealVideoBackend,
    primaryEngine,
    activeEngines: activeProviders.map((p) => p.engineBadge),
    unconfiguredEngines: unconfiguredProviders.map((p) => `${p.provider}:${p.status}`),
    allowStaticFfmpegFallback: env.allowStaticFfmpegFallback,
    warning,
    providers,
  };
}

export function detectSystemEngines(): ProviderHealth['engines'] {
  if (cachedBinaryStatus) return cachedBinaryStatus;
  const ffmpeg = checkBinary('ffmpeg', ['-version']);
  const ffprobe = checkBinary('ffprobe', ['-version']);
  const espeak = checkBinary('espeak-ng', ['--version']);
  const piper = checkBinary('piper', ['--version']);
  const ttsBackend: 'espeak-ng' | 'piper' | 'ffmpeg-formant' = espeak.available
    ? 'espeak-ng'
    : piper.available
    ? 'piper'
    : 'ffmpeg-formant';
  cachedBinaryStatus = { ffmpeg, ffprobe, ttsBackend };
  return cachedBinaryStatus;
}

export function getProviderHealth(comfyReachableOverride?: boolean): ProviderHealth {
  const env = getEnv();
  const engines = detectSystemEngines();
  const configured = env.nvidiaApiKey.length > 8;
  const keyPreview = configured
    ? `${env.nvidiaApiKey.slice(0, 8)}...${env.nvidiaApiKey.slice(-4)}`
    : 'not-set';
  const comfyReachable =
    comfyReachableOverride !== undefined
      ? comfyReachableOverride
      : Boolean(
          env.comfyuiUrl &&
            cachedComfyReachable &&
            cachedComfyReachable.url === env.comfyuiUrl &&
            cachedComfyReachable.reachable
        );
  const videoDiffusion = buildVideoDiffusionHealth(env, comfyReachable);

  return {
    appName: env.appName,
    unrestricted: true,
    watermarks: false,
    limits: {
      durations: '1s-180s (auto-chained multi-clip + continuous R2 World & unlimited extension)',
      resolutions: ['360p', '540p', '720p', '1080p', '4K'],
      aspectRatios: ['16:9', '9:16', '4:3', '3:4', '1:1', '2:3', '3:2', '21:9'],
      maxBatch: 'unlimited',
      commercialUse: true,
    },
    nvidia: {
      configured,
      keyPreview,
      integrateBaseUrl: env.nvidiaIntegrateBaseUrl,
      genaiBaseUrl: env.nvidiaGenaiBaseUrl,
      models: {
        director: env.nvidiaDirectorModel,
        critic: env.nvidiaCriticModel,
        transcribe: env.nvidiaTranscribeModel,
        image: env.nvidiaImageModel,
        imageFallbacks: env.nvidiaImageFallbackModels,
        video: env.nvidiaVideoModel,
        world: env.nvidiaWorldModel,
      },
    },
    videoDiffusion,
    engines,
    studioModels: [
      {
        id: 'cinegen-v6',
        label: 'Cinegen V6',
        category: 'video',
        backendModel: env.nvidiaVideoModel,
        description: 'Flagship multi-shot cinema, 1-15s, up to 4K, native sync audio, 10 refs + 2 ref videos',
        supportsAudio: true,
        maxRefs: 10,
      },
      {
        id: 'cinegen-c1',
        label: 'Cinegen C1',
        category: 'video',
        backendModel: env.nvidiaVideoModel,
        description: 'Film production, combat choreography, VFX physics, Storyboard-to-Video, up to 7 refs',
        supportsAudio: true,
        maxRefs: 7,
      },
      {
        id: 'cinegen-r2',
        label: 'Cinegen R2 World',
        category: 'world',
        backendModel: env.nvidiaWorldModel,
        description: 'Real-time interactive continuous world simulator with WASD & live text mutations',
        supportsAudio: true,
      },
      {
        id: 'cinegen-v5.6-fast',
        label: 'Cinegen v5.6 Fast',
        category: 'video',
        backendModel: env.nvidiaImageModel,
        description: 'Low-latency rapid drafting (5s / 8s / 10s)',
        supportsAudio: true,
      },
      {
        id: 'cinegen-v5.0-fast',
        label: 'Cinegen v5.0 Fast',
        category: 'video',
        backendModel: env.nvidiaImageModel,
        description: 'Balanced speed & cinematic fidelity drafting',
        supportsAudio: true,
      },
      {
        id: 'cinegen-v4.5-fast',
        label: 'Cinegen v4.5 Fast',
        category: 'video',
        backendModel: env.nvidiaImageModel,
        description: 'Classic rapid iteration preset',
        supportsAudio: false,
      },
      {
        id: 'flux.2-klein-4b',
        label: 'FLUX.2 Klein 4B',
        category: 'image',
        backendModel: 'black-forest-labs/flux.2-klein-4b',
        description: '4-step photorealistic keyframe & image synthesis',
      },
      {
        id: 'flux-3-image-klein',
        label: 'FLUX.3 Image Klein',
        category: 'image',
        backendModel: 'black-forest-labs/flux-3-image-klein',
        description: 'High-detail cinematic image synthesis',
      },
      {
        id: 'flux.1-dev',
        label: 'FLUX.1 Dev',
        category: 'image',
        backendModel: 'black-forest-labs/flux.1-dev',
        description: 'High-fidelity FLUX.1 image synthesis fallback',
      },
      {
        id: 'wan2.2-animate',
        label: 'Wan 2.2 Animate 14B',
        category: 'video',
        backendModel: env.nvidiaVideoModel,
        description: 'Hosted NVIDIA NIM video animation engine',
        supportsAudio: true,
      },
      {
        id: 'cosmos-world',
        label: 'Cosmos 1.0 Diffusion 7B',
        category: 'world',
        backendModel: env.nvidiaWorldModel,
        description: 'Physics-aware world diffusion engine',
      },
      {
        id: 'nemotron-director',
        label: 'Nemotron 3.5 Director',
        category: 'agent',
        backendModel: env.nvidiaDirectorModel,
        description: 'Multi-shot director, script breakdown & audio cue planner',
      },
      {
        id: 'nemotron-super-vl',
        label: 'Nemotron 3.5 Super VL',
        category: 'agent',
        backendModel: env.nvidiaCriticModel,
        description: 'Multimodal vision critic, reference anchor extractor & ad deconstructor',
      },
    ],
  };
}

export async function getProviderHealthAsync(): Promise<ProviderHealth> {
  const env = getEnv();
  const comfyReachable = env.comfyuiUrl ? await probeComfyUIReachable(env.comfyuiUrl, true) : false;
  return getProviderHealth(comfyReachable);
}

export const ASPECT_RATIO_VALUES: Record<AspectRatioKey, [number, number]> = {
  '16:9': [16, 9],
  '9:16': [9, 16],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '1:1': [1, 1],
  '2:3': [2, 3],
  '3:2': [3, 2],
  '21:9': [21, 9],
};

export const RESOLUTION_HEIGHTS: Record<ResolutionKey, number> = {
  '360p': 360,
  '540p': 540,
  '720p': 720,
  '1080p': 1080,
  '4K': 2160,
};

/**
 * Computes exact even output video dimensions for any aspect ratio + resolution (360p..4K).
 */
export function resolveVideoDimensions(
  aspectRatio: string = '16:9',
  resolution: string = '1080p'
): { width: number; height: number } {
  const ratio = ASPECT_RATIO_VALUES[(aspectRatio as AspectRatioKey)] || [16, 9];
  const baseH = RESOLUTION_HEIGHTS[(resolution as ResolutionKey)] || 1080;

  if (resolution === '4K' && aspectRatio === '16:9') {
    return { width: 3840, height: 2160 };
  }

  let width: number;
  let height: number;
  if (ratio[0] >= ratio[1]) {
    height = baseH;
    width = Math.round((baseH * ratio[0]) / ratio[1]);
  } else {
    width = baseH;
    height = Math.round((baseH * ratio[1]) / ratio[0]);
  }
  // Ensure even dimensions for yuv420p libx264
  width = Math.max(256, Math.round(width / 2) * 2);
  height = Math.max(256, Math.round(height / 2) * 2);
  return { width, height };
}

export function snapNvidiaImageDimension(value: number): number {
  const safe = Number.isFinite(value) ? value : 512;
  const clamped = Math.min(1568, Math.max(512, safe));
  const snapped = Math.round(clamped / 16) * 16;
  return Math.min(1568, Math.max(512, snapped));
}

function clampNvidiaImageArea(width: number, height: number): { width: number; height: number } {
  const maxArea = 1_062_400;
  let w = snapNvidiaImageDimension(width);
  let h = snapNvidiaImageDimension(height);
  while (w * h > maxArea && (w > 512 || h > 512)) {
    if (w >= h && w > 512) w -= 16;
    else if (h > 512) h -= 16;
    else break;
  }
  return { width: w, height: h };
}

/**
 * Computes NVIDIA NIM keyframe dimensions snapped to multiples of 16 within 512..1568
 * while strictly enforcing width * height <= 1,062,400 pixels.
 * Examples: 540p 16:9 -> 960x544, 720p 16:9 -> 1024x576.
 */
export function resolveNvidiaImageDimensions(
  aspectRatio: string = '16:9',
  resolution?: string,
  explicitWidth?: number,
  explicitHeight?: number
): {
  width: number;
  height: number;
} {
  if (
    typeof explicitWidth === 'number' &&
    Number.isFinite(explicitWidth) &&
    explicitWidth > 0 &&
    typeof explicitHeight === 'number' &&
    Number.isFinite(explicitHeight) &&
    explicitHeight > 0
  ) {
    return clampNvidiaImageArea(explicitWidth, explicitHeight);
  }

  const resLower = (resolution || '').trim().toLowerCase();
  const [rw, rh] = ASPECT_RATIO_VALUES[aspectRatio as AspectRatioKey] || [16, 9];

  if (resLower === '540p') {
    const baseShort = 540;
    const rawW = rw >= rh ? (baseShort * rw) / rh : baseShort;
    const rawH = rw >= rh ? baseShort : (baseShort * rh) / rw;
    return clampNvidiaImageArea(rawW, rawH);
  }

  if (resLower === '360p') {
    const baseShort = 512;
    const rawW = rw >= rh ? (baseShort * rw) / rh : baseShort;
    const rawH = rw >= rh ? baseShort : (baseShort * rh) / rw;
    return clampNvidiaImageArea(rawW, rawH);
  }

  const presets: Record<string, { width: number; height: number }> = {
    '16:9': { width: 1024, height: 576 },
    '9:16': { width: 576, height: 1024 },
    '4:3': { width: 1024, height: 768 },
    '3:4': { width: 768, height: 1024 },
    '1:1': { width: 1024, height: 1024 },
    '2:3': { width: 768, height: 1152 },
    '3:2': { width: 1152, height: 768 },
    '21:9': { width: 1344, height: 576 },
  };
  const preset = presets[aspectRatio];
  if (preset) {
    return clampNvidiaImageArea(preset.width, preset.height);
  }

  const maxArea = 1_062_400;
  const scale = Math.sqrt(maxArea / (rw * rh));
  return clampNvidiaImageArea(rw * scale, rh * scale);
}
