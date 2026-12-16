import { useSyncExternalStore } from 'react';
import { safeFetchJson } from '../utils/safeFetchJson.ts';

export type WorkspaceTab =
  | 'video'
  | 'world'
  | 'edit'
  | 'audio'
  | 'image'
  | 'canvas'
  | 'growth'
  | 'templates'
  | 'docs';

export interface MediaAsset {
  url: string;
  filePath?: string;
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
  kind: string;
  title: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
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
}

export interface VideoDiffusionProviderClient {
  priority: 1 | 2 | 3 | 4 | 5 | 6;
  provider: 'comfyui' | 'modal' | 'fal' | 'replicate' | 'hf-spaces-free' | 'nvidia-hosted';
  engineBadge: string;
  label: string;
  status: 'active' | 'unreachable' | 'unconfigured' | 'account-gated';
  configured: boolean;
  active: boolean;
  envVar: string;
  endpoint?: string;
  models: string[];
  keyPreview?: string;
  note?: string;
}

export interface VideoDiffusionHealthClient {
  hasRealVideoBackend: boolean;
  primaryEngine: string;
  activeEngines: string[];
  unconfiguredEngines: string[];
  allowStaticFfmpegFallback: boolean;
  warning: string | null;
  providers: VideoDiffusionProviderClient[];
}

export interface ProviderHealthClient {
  appName: string;
  unrestricted: boolean;
  watermarks: boolean;
  limits: {
    durations: string;
    resolutions: string[];
    aspectRatios: string[];
    maxBatch: string;
    commercialUse: boolean;
  };
  nvidia: {
    configured: boolean;
    keyPreview: string;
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
  videoDiffusion?: VideoDiffusionHealthClient;
  engines: {
    ffmpeg: { available: boolean; version?: string };
    ffprobe: { available: boolean; version?: string };
    ttsBackend: string;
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

export interface ProjectMemory {
  characterSheets: string;
  styleRules: string;
  brandGuidelines: string;
}

export interface TransferPayload {
  targetTab: WorkspaceTab;
  action:
    | 'extend'
    | 'upscale-4k'
    | 'restyle'
    | 'add-sfx'
    | 'send-canvas'
    | 'image-to-video'
    | 'fusion-ref'
    | 'agent-render';
  mediaUrl?: string;
  mediaType?: 'video' | 'image';
  prompt?: string;
  model?: string;
  aspectRatio?: string;
  durationSec?: number;
  resolution?: string;
  camera?: string;
  nativeAudio?: boolean;
  timestamp: number;
}

export interface StudioState {
  activeTab: WorkspaceTab;
  appName: string;
  providers: ProviderHealthClient | null;
  jobs: StudioJob[];
  projectMemory: ProjectMemory;
  agentOpen: boolean;
  backendsModalOpen: boolean;
  transfer: TransferPayload | null;
  storyboardPreviewMode: boolean;
}

const MEMORY_STORAGE_KEY = 'cinegen_studio_project_memory_v2';

function loadSavedMemory(): ProjectMemory {
  try {
    const raw = localStorage.getItem(MEMORY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ProjectMemory>;
      return {
        characterSheets: parsed.characterSheets || '',
        styleRules: parsed.styleRules || '',
        brandGuidelines: parsed.brandGuidelines || '',
      };
    }
  } catch {
    // Ignore storage errors
  }
  return {
    characterSheets: '',
    styleRules: '35mm anamorphic cinema, obsidian shadows, burnished warm amber highlights',
    brandGuidelines: '',
  };
}

let state: StudioState = {
  activeTab: 'video',
  appName: 'Cinegen Studio',
  providers: null,
  jobs: [],
  projectMemory: loadSavedMemory(),
  agentOpen: false,
  backendsModalOpen: false,
  transfer: null,
  storyboardPreviewMode: false,
};

const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function setState(patch: Partial<StudioState>) {
  state = { ...state, ...patch };
  emit();
}

export function setActiveTab(tab: WorkspaceTab) {
  setState({ activeTab: tab });
}

export function setAgentOpen(open: boolean) {
  setState({ agentOpen: open });
}

export function toggleAgentDrawer() {
  setState({ agentOpen: !state.agentOpen });
}

export function setBackendsModalOpen(open: boolean) {
  setState({ backendsModalOpen: open });
}

export async function saveBackendSettings(payload: {
  comfyuiUrl?: string;
  modalVideoUrl?: string;
  hfToken?: string;
  falKey?: string;
  replicateToken?: string;
}): Promise<ProviderHealthClient & { ok: boolean; updatedKeys: string[] }> {
  const data = await safeFetchJson<
    ProviderHealthClient & { ok: boolean; updatedKeys: string[] }
  >('/api/v2/settings/backends', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  setState({ providers: data, appName: data.appName || state.appName });
  return data;
}

export function setStoryboardPreviewMode(enabled: boolean) {
  setState({ storyboardPreviewMode: enabled });
}

export function updateProjectMemory(patch: Partial<ProjectMemory>) {
  const next = { ...state.projectMemory, ...patch };
  try {
    localStorage.setItem(MEMORY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  setState({ projectMemory: next });
}

export function formatProjectMemoryString(mem: ProjectMemory = state.projectMemory): string {
  return [
    mem.characterSheets ? `Characters: ${mem.characterSheets}` : '',
    mem.styleRules ? `Style Rules: ${mem.styleRules}` : '',
    mem.brandGuidelines ? `Brand Guidelines: ${mem.brandGuidelines}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

export function upsertJob(job: StudioJob) {
  const existingIdx = state.jobs.findIndex((j) => j.id === job.id);
  const nextJobs =
    existingIdx >= 0
      ? state.jobs.map((j, idx) => (idx === existingIdx ? job : j))
      : [job, ...state.jobs];
  setState({ jobs: nextJobs.slice(0, 120) });
}

export function dispatchTransfer(payload: Omit<TransferPayload, 'timestamp'>) {
  setState({
    activeTab: payload.targetTab,
    transfer: { ...payload, timestamp: Date.now() },
  });
}

export function clearTransfer() {
  setState({ transfer: null });
}

export async function refreshProviders(): Promise<void> {
  try {
    const data = await safeFetchJson<ProviderHealthClient>('/api/v2/providers');
    if (data.appName) {
      document.title = data.appName;
    }
    setState({ providers: data, appName: data.appName || 'Cinegen Studio' });
  } catch {
    // Server might be starting up
  }
}

export async function refreshJobs(): Promise<void> {
  try {
    const data = await safeFetchJson<{ jobs: StudioJob[] }>('/api/v2/jobs?limit=80');
    setState({ jobs: data.jobs || [] });
  } catch {
    // Ignore transient network errors
  }
}

/**
 * Submits a JSON or FormData request to an /api/v2/... endpoint,
 * supports async SSE progress streaming when `async=true` is passed,
 * and automatically updates the global job history store.
 */
export async function submitStudioJob(
  endpoint: string,
  body: Record<string, unknown> | FormData,
  onProgress?: (job: StudioJob) => void
): Promise<StudioJob> {
  const isForm = body instanceof FormData;
  const sep = endpoint.includes('?') ? '&' : '?';
  const asyncUrl = `${endpoint}${sep}async=true`;

  const data = await safeFetchJson<StudioJob & { jobId?: string; error?: string }>(asyncUrl, {
    method: 'POST',
    headers: isForm ? undefined : { 'Content-Type': 'application/json' },
    body: isForm ? body : JSON.stringify(body),
  });

  const jobId = data.id || data.jobId;
  if (!jobId) {
    throw new Error('Server response missing job identifier.');
  }
  const normalizedJob: StudioJob = { ...data, id: jobId };

  upsertJob(normalizedJob);
  onProgress?.(normalizedJob);

  if (normalizedJob.status === 'completed' || normalizedJob.status === 'failed') {
    if (normalizedJob.status === 'failed') throw new Error(normalizedJob.error || 'Job failed');
    return normalizedJob;
  }

  // Stream live SSE progress until job completes, with resilient polling fallback
  return await new Promise<StudioJob>((resolve, reject) => {
    const es = new EventSource(`/api/v2/jobs/${jobId}/stream`);
    let finished = false;
    let polling = false;

    const handleJobUpdate = (raw: string) => {
      try {
        const job = JSON.parse(raw) as StudioJob;
        upsertJob(job);
        onProgress?.(job);
        if (job.status === 'completed') {
          finished = true;
          es.close();
          resolve(job);
        } else if (job.status === 'failed') {
          finished = true;
          es.close();
          reject(new Error(job.error || 'Studio pipeline failed'));
        }
      } catch {
        // Ignore malformed SSE event
      }
    };

    const pollUntilDone = async () => {
      if (polling || finished) return;
      polling = true;
      let consecutiveErrors = 0;

      while (!finished) {
        try {
          const latest = await safeFetchJson<StudioJob>(`/api/v2/jobs/${jobId}`);
          consecutiveErrors = 0;
          upsertJob(latest);
          onProgress?.(latest);
          if (latest.status === 'completed') {
            finished = true;
            resolve(latest);
            return;
          }
          if (latest.status === 'failed') {
            finished = true;
            reject(new Error(latest.error || 'Studio job failed'));
            return;
          }
        } catch (err: unknown) {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            finished = true;
            reject(err instanceof Error ? err : new Error('Lost connection to live job progress stream'));
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    };

    es.addEventListener('progress', (ev) => handleJobUpdate((ev as MessageEvent).data));
    es.addEventListener('done', (ev) => handleJobUpdate((ev as MessageEvent).data));
    es.onerror = () => {
      es.close();
      if (!finished) {
        void pollUntilDone();
      }
    };
  });
}

export async function uploadLocalFile(file: File): Promise<{ url: string; filePath: string; mimeType: string }> {
  const form = new FormData();
  form.append('file', file);
  const data = await safeFetchJson<{
    primary?: { url: string; filePath: string; mimeType: string };
    error?: string;
  }>('/api/v2/upload', { method: 'POST', body: form });
  if (!data.primary) {
    throw new Error(data.error || 'Upload failed');
  }
  return data.primary;
}

export function useStudioStore(): StudioState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => state
  );
}
