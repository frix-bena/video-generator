import { useSyncExternalStore } from 'react';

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
  transfer: TransferPayload | null;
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
  transfer: null,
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
    const resp = await fetch('/api/v2/providers');
    if (resp.ok) {
      const data = (await resp.json()) as ProviderHealthClient;
      if (data.appName) {
        document.title = data.appName;
      }
      setState({ providers: data, appName: data.appName || 'Cinegen Studio' });
    }
  } catch {
    // Server might be starting up
  }
}

export async function refreshJobs(): Promise<void> {
  try {
    const resp = await fetch('/api/v2/jobs?limit=80');
    if (resp.ok) {
      const data = (await resp.json()) as { jobs: StudioJob[] };
      setState({ jobs: data.jobs || [] });
    }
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

  const resp = await fetch(asyncUrl, {
    method: 'POST',
    headers: isForm ? undefined : { 'Content-Type': 'application/json' },
    body: isForm ? body : JSON.stringify(body),
  });

  const data = (await resp.json()) as StudioJob & { error?: string };
  if (!resp.ok) {
    throw new Error(data.error || `Request failed (${resp.status})`);
  }

  upsertJob(data);
  onProgress?.(data);

  if (data.status === 'completed' || data.status === 'failed') {
    if (data.status === 'failed') throw new Error(data.error || 'Job failed');
    return data;
  }

  // Stream live SSE progress until job completes
  return await new Promise<StudioJob>((resolve, reject) => {
    const es = new EventSource(`/api/v2/jobs/${data.id}/stream`);
    let finished = false;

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

    es.addEventListener('progress', (ev) => handleJobUpdate((ev as MessageEvent).data));
    es.addEventListener('done', (ev) => handleJobUpdate((ev as MessageEvent).data));
    es.onerror = async () => {
      es.close();
      if (finished) return;
      // Fallback poll once in case SSE closed right at completion
      try {
        const pollResp = await fetch(`/api/v2/jobs/${data.id}`);
        if (pollResp.ok) {
          const finalJob = (await pollResp.json()) as StudioJob;
          upsertJob(finalJob);
          if (finalJob.status === 'completed') {
            resolve(finalJob);
            return;
          }
          if (finalJob.status === 'failed') {
            reject(new Error(finalJob.error || 'Studio job failed'));
            return;
          }
        }
      } catch {
        // Ignore
      }
      reject(new Error('Lost connection to live job progress stream'));
    };
  });
}

export async function uploadLocalFile(file: File): Promise<{ url: string; filePath: string; mimeType: string }> {
  const form = new FormData();
  form.append('file', file);
  const resp = await fetch('/api/v2/upload', { method: 'POST', body: form });
  const data = (await resp.json()) as {
    primary?: { url: string; filePath: string; mimeType: string };
    error?: string;
  };
  if (!resp.ok || !data.primary) {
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
