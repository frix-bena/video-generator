import { AspectRatio, Resolution } from '../types/cinegen';

export type VideoProviderId = 'nvidia' | 'replicate' | 'minimax' | 'fal' | 'simulation';
export type PipelineStageKey = 'enhancing' | 'keyframe' | 'video' | 'completed';

export interface VideoModelInfo {
  id: string;
  name: string;
  provider: VideoProviderId;
  pipeline?: string;
  description: string;
  badge: string;
  isAvailable: boolean;
  supportsReferenceImage?: boolean;
  supportsPromptDirector?: boolean;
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

export interface ProvidersResponse {
  success: boolean;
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
  models: VideoModelInfo[];
}

export interface VideoModelsResponse {
  success: boolean;
  hasNvidiaKey?: boolean;
  nvidiaBaseUrl?: string;
  hasReplicateToken: boolean;
  hasMiniMaxKey?: boolean;
  hasFalKey: boolean;
  defaultProvider?: VideoProviderId;
  defaultModel: string;
  enablePromptDirector?: boolean;
  models: VideoModelInfo[];
}

export interface VideoGenerationRequest {
  prompt: string;
  model?: string;
  provider?: VideoProviderId;
  aspectRatio?: AspectRatio;
  duration?: number;
  resolution?: Resolution;
  waitForCompletion?: boolean;
  enhancePrompt?: boolean;
  referenceImage?: string;
}

export interface VideoTaskResponse {
  success: boolean;
  taskId: string;
  remoteId?: string;
  provider?: VideoProviderId | string;
  model: string;
  resolvedModel?: string;
  status: 'starting' | 'processing' | 'completed' | 'failed' | 'canceled';
  stage?: PipelineStageKey;
  stageLabel?: string;
  progress: number;
  message: string;
  videoUrl?: string;
  thumbnailUrl?: string;
  estimatedTimeSec?: number;
  prompt?: string;
  enhancedPrompt?: string;
  fallbackUsed?: boolean;
  fallbackReason?: string;
  code?: string;
  error?: string;
  elapsedSec?: number;
  completedAt?: number;
}

const API_BASE = '/api';

const OFFLINE_FALLBACK_MODELS: VideoModelInfo[] = [
  {
    id: 'stabilityai/stable-video-diffusion',
    name: 'NVIDIA Director + FLUX.1 + SVD',
    provider: 'nvidia',
    pipeline: 'text-to-video',
    description: 'FLUX.1-dev 1024×576 keyframe animated via Stable Video Diffusion with Nemotron 3.5 Prompt Director',
    badge: 'NVIDIA T2V',
    isAvailable: false,
    supportsReferenceImage: false,
    supportsPromptDirector: true,
    maxDuration: 4,
    supportedAspectRatios: ['16:9'],
  },
  {
    id: 'wan-ai/wan2.2-animate-2-14b',
    name: 'NVIDIA Wan 2.2 Animate (14B)',
    provider: 'nvidia',
    pipeline: 'character-animation',
    description: 'Character animation & motion transfer via Wan 2.2 Animate',
    badge: 'Wan 2.2 Animate',
    isAvailable: false,
    supportsReferenceImage: true,
    supportsPromptDirector: true,
    maxDuration: 5,
    supportedAspectRatios: ['16:9', '9:16', '1:1'],
  },
  {
    id: 'nvidia/cosmos-1_0-diffusion-7b',
    name: 'NVIDIA Cosmos 1.0 World Model',
    provider: 'nvidia',
    pipeline: 'world-simulation',
    description: 'Physics-aware world simulation with automatic FLUX + SVD fallback on quota limits',
    badge: 'Cosmos World',
    isAvailable: false,
    supportsReferenceImage: true,
    supportsPromptDirector: true,
    maxDuration: 5,
    supportedAspectRatios: ['16:9'],
  },
  {
    id: 'minimax/video-01',
    name: 'MiniMax Video-01',
    provider: 'replicate',
    pipeline: 'external-cloud',
    description: 'Ultra-photorealistic cinematic motion & facial detail',
    badge: 'Replicate',
    isAvailable: false,
    supportsReferenceImage: false,
    supportsPromptDirector: false,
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
    supportsPromptDirector: false,
    maxDuration: 60,
    supportedAspectRatios: ['16:9', '9:16', '1:1'],
  },
];

export class VideoApiService {
  /**
   * Fetches unified provider readiness & active models from GET /api/providers
   */
  static async getProviders(): Promise<ProvidersResponse> {
    try {
      const res = await fetch(`${API_BASE}/providers`);
      if (!res.ok) {
        throw new Error(`Failed to load providers: ${res.statusText}`);
      }
      return await res.json();
    } catch (err) {
      console.warn('[VideoApiService] getProviders failed, returning offline defaults:', err);
      return {
        success: true,
        defaultProvider: 'simulation',
        defaultModel: 'simulation/cinegen-diffusion',
        enablePromptDirector: true,
        promptDirector: {
          enabled: true,
          available: false,
          model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
          criticModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          provider: 'nvidia',
        },
        hasNvidiaKey: false,
        hasReplicateToken: false,
        hasMiniMaxKey: false,
        hasFalKey: false,
        providers: {
          nvidia: { id: 'nvidia', name: 'NVIDIA NIM', active: false, configured: false },
          replicate: { id: 'replicate', name: 'Replicate', active: false, configured: false },
          minimax: { id: 'minimax', name: 'MiniMax Direct', active: false, configured: false },
          fal: { id: 'fal', name: 'Fal.ai', active: false, configured: false },
          simulation: { id: 'simulation', name: 'Cinegen Neural Stream', active: true, configured: true },
        },
        models: OFFLINE_FALLBACK_MODELS,
      };
    }
  }

  /**
   * Fetches supported AI video diffusion models and server API key status (legacy endpoint)
   */
  static async getModels(): Promise<VideoModelsResponse> {
    try {
      const res = await fetch(`${API_BASE}/models`);
      if (!res.ok) {
        throw new Error(`Failed to load models: ${res.statusText}`);
      }
      return await res.json();
    } catch (err) {
      console.warn('[VideoApiService] getModels failed, returning offline defaults:', err);
      return {
        success: true,
        hasNvidiaKey: false,
        hasReplicateToken: false,
        hasMiniMaxKey: false,
        hasFalKey: false,
        defaultProvider: 'simulation',
        defaultModel: 'simulation/cinegen-diffusion',
        enablePromptDirector: true,
        models: OFFLINE_FALLBACK_MODELS,
      };
    }
  }

  /**
   * Enhances a short prompt using NVIDIA Nemotron via /api/enhance-prompt
   */
  static async enhancePrompt(prompt: string): Promise<{ enhancedPrompt: string; model: string }> {
    const res = await fetch(`${API_BASE}/enhance-prompt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt }),
    });

    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Prompt enhancement failed with status ${res.status}`);
    }

    return {
      enhancedPrompt: data.enhancedPrompt,
      model: data.model,
    };
  }

  /**
   * Submits prompt to backend /api/generate-video
   */
  static async generateVideo(request: VideoGenerationRequest): Promise<VideoTaskResponse> {
    const res = await fetch(`${API_BASE}/generate-video`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...request,
        waitForCompletion: request.waitForCompletion ?? true,
      }),
    });

    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || `Generation request failed with status ${res.status}`);
    }

    return data;
  }

  /**
   * Checks status of a video generation task
   */
  static async checkStatus(taskId: string): Promise<VideoTaskResponse> {
    const res = await fetch(`${API_BASE}/video-status/${taskId}`);
    const data = await res.json();
    if (!res.ok && !data.success) {
      throw new Error(data.error || `Status check failed with status ${res.status}`);
    }
    return data;
  }

  /**
   * Cancels a running video generation task
   */
  static async cancelTask(taskId: string): Promise<boolean> {
    try {
      const res = await fetch(`${API_BASE}/cancel-video/${taskId}`, {
        method: 'POST',
      });
      const data = await res.json();
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  /**
   * Polls task status until completion or failure
   */
  static async pollVideoUntilComplete(
    taskId: string,
    onProgress: (status: VideoTaskResponse) => void,
    signal?: AbortSignal,
    intervalMs: number = 1500
  ): Promise<VideoTaskResponse> {
    let attempts = 0;
    const maxAttempts = 160; // ~4 minutes max polling window

    return new Promise((resolve, reject) => {
      const interval = setInterval(async () => {
        if (signal?.aborted) {
          clearInterval(interval);
          this.cancelTask(taskId).catch(() => {});
          reject(new Error('Video generation was canceled.'));
          return;
        }

        attempts++;
        if (attempts > maxAttempts) {
          clearInterval(interval);
          reject(new Error('Video generation timed out.'));
          return;
        }

        try {
          const statusRes = await this.checkStatus(taskId);
          onProgress(statusRes);

          if (statusRes.status === 'completed' && statusRes.videoUrl) {
            clearInterval(interval);
            resolve(statusRes);
          } else if (statusRes.status === 'failed') {
            clearInterval(interval);
            reject(new Error(statusRes.error || 'Video rendering failed.'));
          } else if (statusRes.status === 'canceled') {
            clearInterval(interval);
            reject(new Error('Task was canceled.'));
          }
        } catch (pollErr) {
          console.warn('[VideoApiService] Polling tick error (retrying):', pollErr);
        }
      }, intervalMs);
    });
  }

  /**
   * High-level helper: starts generation and guarantees final .mp4 video URL
   */
  static async generateRealisticVideo(
    request: VideoGenerationRequest,
    onProgress?: (status: VideoTaskResponse) => void,
    signal?: AbortSignal
  ): Promise<VideoTaskResponse> {
    const initialResponse = await this.generateVideo({
      ...request,
      waitForCompletion: false,
    });

    if (initialResponse.status === 'completed' && initialResponse.videoUrl) {
      onProgress?.(initialResponse);
      return initialResponse;
    }

    if (onProgress) {
      onProgress(initialResponse);
    }

    return await this.pollVideoUntilComplete(
      initialResponse.taskId,
      (status) => {
        if (onProgress) onProgress(status);
      },
      signal,
      1500
    );
  }

  /**
   * Reloads / refreshes signed video stream URL if expired or decoding failed
   */
  static async reloadVideoUrl(params: {
    taskId?: string;
    videoUrl?: string | null;
    prompt?: string;
    model?: string;
  }): Promise<VideoTaskResponse> {
    try {
      const res = await fetch(`${API_BASE}/reload-video`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(params),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Stream reload failed with status ${res.status}`);
      }

      return data;
    } catch (err: unknown) {
      console.error('[VideoApiService] reloadVideoUrl error:', err);
      throw err;
    }
  }
}
