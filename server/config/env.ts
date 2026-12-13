import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

dotenv.config();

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
}

const DEPRECATED_MODELS = new Set([
  'black-forest-labs/flux.1-dev',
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

export function getEnv(): EnvConfig {
  const outputDir = path.resolve(process.cwd(), process.env.OUTPUT_DIR?.trim() || './outputs');
  const uploadsDir = path.join(outputDir, 'uploads');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  return {
    appName: process.env.APP_NAME?.trim() || 'Cinegen Studio',
    port: Number(process.env.PORT) || 3001,
    outputDir,
    uploadsDir,
    nvidiaApiKey: process.env.NVIDIA_API_KEY?.trim() || '',
    nvidiaIntegrateBaseUrl: (
      process.env.NVIDIA_INTEGRATE_BASE_URL?.trim() || 'https://integrate.api.nvidia.com/v1'
    ).replace(/\/+$/, ''),
    nvidiaGenaiBaseUrl: (
      process.env.NVIDIA_GENAI_BASE_URL?.trim() || 'https://ai.api.nvidia.com/v1/genai'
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
      'qwen/qwen-image',
      'black-forest-labs/flux.1-schnell',
    ]),
    nvidiaVideoModel: cleanModel(process.env.NVIDIA_VIDEO_MODEL, 'wan-ai/wan2.2-animate-2-14b'),
    nvidiaWorldModel: cleanModel(process.env.NVIDIA_WORLD_MODEL, 'nvidia/cosmos-1_0-diffusion-7b'),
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

export function getProviderHealth(): ProviderHealth {
  const env = getEnv();
  const engines = detectSystemEngines();
  const configured = env.nvidiaApiKey.length > 8;
  const keyPreview = configured
    ? `${env.nvidiaApiKey.slice(0, 8)}...${env.nvidiaApiKey.slice(-4)}`
    : 'not-set';

  return {
    appName: env.appName,
    unrestricted: true,
    watermarks: false,
    limits: {
      durations: '1s-15s (+ continuous R2 World & unlimited extension)',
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
        id: 'qwen-image',
        label: 'Qwen-Image',
        category: 'image',
        backendModel: 'qwen/qwen-image',
        description: 'Rich typography and multilingual visual layout synthesis',
      },
      {
        id: 'flux.1-schnell',
        label: 'FLUX.1 Schnell',
        category: 'image',
        backendModel: 'black-forest-labs/flux.1-schnell',
        description: 'Ultra-fast 4-step image fallback',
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

/**
 * Computes NVIDIA NIM keyframe dimensions snapped to multiples of 16 within 512..1568
 * while strictly enforcing width * height <= 1,062,400 pixels.
 */
export function resolveNvidiaImageDimensions(aspectRatio: string = '16:9'): {
  width: number;
  height: number;
} {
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
  if (preset && preset.width * preset.height <= 1_062_400) {
    return preset;
  }

  const [rw, rh] = ASPECT_RATIO_VALUES[aspectRatio as AspectRatioKey] || [16, 9];
  const maxArea = 1_062_400;
  const scale = Math.sqrt(maxArea / (rw * rh));
  let width = Math.min(1568, Math.max(512, Math.floor((rw * scale) / 16) * 16));
  let height = Math.min(1568, Math.max(512, Math.floor((rh * scale) / 16) * 16));
  while (width * height > maxArea && (width > 512 || height > 512)) {
    if (width >= height && width > 512) width -= 16;
    else if (height > 512) height -= 16;
    else break;
  }
  return { width, height };
}
