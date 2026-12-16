import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  cleanEnvKey,
  getEnv,
  isNvidiaHostedVideoUnavailable,
  probeComfyUIReachable,
  recordNvidiaHostedVideoStatus,
  resolveFalEngineBadge,
  resolveNvidiaImageDimensions,
  resolveReplicateEngineBadge,
  snapNvidiaImageDimension,
} from '../config/env.ts';
import {
  HfSpacesQuotaError,
  generateImageViaHfFluxSchnell,
  generateVideoViaHfSpaces,
} from './hfSpacesVideo.ts';
import {
  type CameraMovement,
  type SpeedMode,
  type SubtitleSegment,
  type VideoRestyleKey,
  applyVideoRestyle,
  extractVideoFrames,
  filePathToOutputUrl,
  fileToBase64DataUri,
  generateProceduralSfx,
  makeOutputPath,
  muxAudioOntoVideo,
  normalizeVideoClipFast,
  probeMedia,
  runFfmpeg,
  saveBase64ToOutput,
  synthesizeMotionClip,
} from './ffmpegStudio.ts';

export const MAX_IMAGE_PROMPT_CHARS = 780;

export interface ShotPlanItem {
  shotNumber: number;
  shotType: 'Wide Establishing' | 'Medium Action' | 'Close-Up Reaction' | 'Transition Cut';
  durationSec: number;
  camera: CameraMovement;
  lightingAndLens: string;
  keyframePrompt: string;
  audioCue: string;
  dialogue?: string;
  transitionToNext: 'cut' | 'dissolve' | 'fade' | 'wipeleft' | 'wiperight' | 'zoomin' | 'whip-pan';
}

export interface DirectorPlan {
  title: string;
  styleNotes: string;
  shots: ShotPlanItem[];
  ambientAudioCue: string;
  directorModel: string;
}

export interface ReferenceAttachment {
  role: 'character' | 'outfit' | 'product' | 'prop' | 'environment' | 'video' | 'storyboard';
  filePath: string;
  isVideo?: boolean;
  label?: string;
}

export interface GeneratedImageResult {
  filePath: string;
  url: string;
  mimeType: string;
  base64: string;
  model: string;
  width: number;
  height: number;
  sanitizedPrompt: string;
}

export type VideoEngineBadge =
  | 'comfyui-local'
  | 'modal-ltx-video'
  | 'wan-2.1-t2v'
  | 'wan-2.1-i2v'
  | 'kling-v1.6'
  | 'minimax/video-01'
  | 'ltx-2-3'
  | 'ltx-video-distilled'
  | 'wan-2.2-fast'
  | 'wan-2.1-fast'
  | 'wan-2.1'
  | 'nvidia-hosted-video'
  | 'storyboard-preview';

export class VideoDiffusionUnavailableError extends Error {
  public readonly code = 'NO_VIDEO_DIFFUSION_BACKEND';
  public readonly attempts: string[];
  public readonly keyframeUrl?: string;

  constructor(attempts: string[], keyframeUrl?: string) {
    super(
      'Real video motion requires an active video diffusion backend (connect COMFYUI_URL, MODAL_VIDEO_URL, HF_TOKEN, FAL_KEY, or REPLICATE_API_TOKEN in "Backends & Keys", or enable Storyboard Preview Mode).'
    );
    this.name = 'VideoDiffusionUnavailableError';
    this.attempts = attempts;
    this.keyframeUrl = keyframeUrl;
  }
}

export interface GeneratedVideoClipResult {
  filePath: string;
  url: string;
  thumbnailUrl: string;
  thumbnailPath: string;
  width: number;
  height: number;
  duration: number;
  hasAudio?: boolean;
  preservedNativeAudio?: boolean;
  maxChunkDurationSec?: number;
  spaceId?: string;
  renderBackend: VideoEngineBadge;
  keyframeModel: string;
  videoModelAttempted: string;
  providerAttempts?: string[];
  fallbackReason?: string;
}

export function sanitizePrompt(raw: string, maxLen: number = MAX_IMAGE_PROMPT_CHARS): string {
  const cleaned = raw
    .replace(/data:/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trim();
}

function getCleanNvidiaApiKey(): string {
  const fromEnv = cleanEnvKey(getEnv().nvidiaApiKey);
  if (fromEnv) return fromEnv;
  return cleanEnvKey(process.env.NVIDIA_API_KEY);
}

function requireApiKey(): string {
  const nvidiaApiKey = getCleanNvidiaApiKey();
  if (!nvidiaApiKey || nvidiaApiKey.length < 8) {
    throw new Error('NVIDIA_API_KEY is not configured in .env. Please add a valid nvapi- key.');
  }
  return nvidiaApiKey;
}

function extractErrorDetail(raw: string): string {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const detail = parsed.detail ?? parsed.message ?? parsed.error ?? parsed.title;
    if (typeof detail === 'string') return detail.slice(0, 400);
    if (detail) return JSON.stringify(detail).slice(0, 400);
  } catch {
    // Plain text
  }
  return raw.replace(/\s+/g, ' ').trim().slice(0, 400);
}

function extractJsonBlock<T>(text: string): T | null {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callChatCompletion(options: {
  model: string;
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }>;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<string> {
  const env = getEnv();
  const apiKey = requireApiKey();
  const url = `${env.nvidiaIntegrateBaseUrl}/chat/completions`;

  const bodyPayload: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    temperature: options.temperature ?? 0.5,
    max_tokens: options.maxTokens ?? 1800,
  };
  if (options.model.toLowerCase().includes('nemotron')) {
    bodyPayload.chat_template_kwargs = { enable_thinking: false };
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(bodyPayload),
    signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
  });

  const rawText = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `NVIDIA chat error (${resp.status}) on ${options.model}: ${extractErrorDetail(rawText)}`
    );
  }

  const parsed = JSON.parse(rawText) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ text?: string }> | null;
        reasoning_content?: string | null;
      };
    }>;
  };
  const msg = parsed.choices?.[0]?.message;
  const content = msg?.content;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  if (typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim()) {
    return msg.reasoning_content.trim();
  }
  return '';
}

/**
 * 1. Prompt Director & Multi-Shot Planner (nvidia/nemotron-3.5-lightning-30b-a3b)
 */
export async function planDirectorShots(params: {
  prompt: string;
  durationSec: number;
  multiShot: boolean;
  desiredShotCount?: number;
  camera?: CameraMovement;
  styleNotes?: string;
  visualAnchors?: string;
  projectMemory?: string;
  modelPreset?: string;
}): Promise<DirectorPlan> {
  const env = getEnv();
  const totalDur = Math.max(1, Math.min(180, Math.round(params.durationSec || 5)));
  const desiredShots = params.desiredShotCount
    ? Math.max(1, Math.min(24, Math.round(params.desiredShotCount)))
    : params.multiShot
    ? Math.min(24, Math.max(2, Math.ceil(totalDur / 8)))
    : totalDur > 10
    ? Math.min(24, Math.ceil(totalDur / 8))
    : 1;

  const systemPrompt = [
    'You are the Cinegen Studio Film Director.',
    'Output ONLY valid JSON matching this schema:',
    '{"title":"short title","styleNotes":"lighting/lens/color notes","ambientAudioCue":"concise ambient SFX cue","shots":[{"shotNumber":1,"shotType":"Wide Establishing|Medium Action|Close-Up Reaction|Transition Cut","durationSec":8,"camera":"slow-push-in|pull-out|handheld-tracking|360-orbit|pan-left|pan-right|tilt-up|tilt-down|low-angle-hero|aerial-drone|fpv-pov","lightingAndLens":"35mm anamorphic...","keyframePrompt":"vivid visual continuation motion prompt <= 420 chars","audioCue":"foley/ambient cue","dialogue":"optional short spoken line","transitionToNext":"cut|dissolve|fade|wipeleft|wiperight|zoomin|whip-pan"}]}',
    'CRITICAL RULES:',
    '- Every keyframePrompt MUST be <= 420 characters, concrete visual action & continuous camera motion, zero "data:" substrings.',
    '- Keep character, outfit, product, and environment strictly consistent across all consecutive beats.',
    `- Return exactly ${desiredShots} beat(s) whose durationSec sums to ${totalDur}.`,
  ].join('\n');

  const userParts = [
    `Concept: ${params.prompt}`,
    `Total duration: ${totalDur}s | Mode: ${
      params.multiShot
        ? 'Multi-Shot Cinematic Sequence'
        : desiredShots > 1
        ? 'Continuous Chained Long-Form Shot'
        : 'Single-Shot'
    }`,
    params.camera ? `Preferred camera: ${params.camera}` : '',
    params.modelPreset ? `Studio engine preset: ${params.modelPreset}` : '',
    params.styleNotes ? `Style/VFX notes: ${params.styleNotes}` : '',
    params.visualAnchors ? `Strict Visual Reference Anchors: ${params.visualAnchors}` : '',
    params.projectMemory ? `Project Memory (MUST obey): ${params.projectMemory}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const content = await callChatCompletion({
      model: env.nvidiaDirectorModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userParts },
      ],
      temperature: 0.45,
      maxTokens: Math.min(3600, Math.max(1200, desiredShots * 220)),
      timeoutMs: 35_000,
    });

    const parsed = extractJsonBlock<{
      title?: string;
      styleNotes?: string;
      ambientAudioCue?: string;
      shots?: Array<Partial<ShotPlanItem>>;
    }>(content);

    if (parsed && Array.isArray(parsed.shots) && parsed.shots.length > 0) {
      const normalizedShots: ShotPlanItem[] = parsed.shots.slice(0, desiredShots).map((s, idx) => ({
        shotNumber: idx + 1,
        shotType:
          (s.shotType as ShotPlanItem['shotType']) ||
          (idx === 0 ? 'Wide Establishing' : idx === 1 ? 'Medium Action' : 'Close-Up Reaction'),
        durationSec: Math.max(1, Math.min(180, Number(s.durationSec) || Math.round(totalDur / desiredShots))),
        camera: (s.camera as CameraMovement) || params.camera || (idx === 0 ? 'slow-push-in' : 'handheld-tracking'),
        lightingAndLens: String(s.lightingAndLens || '35mm anamorphic, cinematic warm key light'),
        keyframePrompt: sanitizePrompt(
          String(s.keyframePrompt || params.prompt),
          650
        ),
        audioCue: String(s.audioCue || parsed.ambientAudioCue || 'cinematic ambient pad'),
        dialogue: s.dialogue ? String(s.dialogue) : undefined,
        transitionToNext:
          (s.transitionToNext as ShotPlanItem['transitionToNext']) || (idx % 2 === 0 ? 'dissolve' : 'cut'),
      }));

      // Pad if model returned fewer beats than requested
      while (normalizedShots.length < desiredShots) {
        const idx = normalizedShots.length;
        normalizedShots.push({
          shotNumber: idx + 1,
          shotType: idx % 2 === 0 ? 'Medium Action' : 'Close-Up Reaction',
          durationSec: Math.max(1, Math.round(totalDur / desiredShots)),
          camera: params.camera || 'slow-push-in',
          lightingAndLens: '35mm anamorphic, continuous lighting',
          keyframePrompt: sanitizePrompt(
            `Continuous visual progression beat ${idx + 1}: ${params.prompt}`,
            650
          ),
          audioCue: String(parsed.ambientAudioCue || 'cinematic ambient pad'),
          transitionToNext: 'cut',
        });
      }

      // Normalize total duration to exact requested seconds
      const sum = normalizedShots.reduce((acc, s) => acc + s.durationSec, 0);
      if (sum !== totalDur && normalizedShots.length > 0) {
        normalizedShots[normalizedShots.length - 1].durationSec = Math.max(
          1,
          normalizedShots[normalizedShots.length - 1].durationSec + (totalDur - sum)
        );
      }

      return {
        title: String(parsed.title || params.prompt.slice(0, 48)),
        styleNotes: String(parsed.styleNotes || params.styleNotes || 'Cinematic film look'),
        ambientAudioCue: String(parsed.ambientAudioCue || 'cinematic warm ambient'),
        shots: normalizedShots,
        directorModel: env.nvidiaDirectorModel,
      };
    }
  } catch {
    // Graceful deterministic fallback if LLM response is malformed
  }

  const perShot = Math.max(1, Math.floor(totalDur / desiredShots));
  const shotTypes: ShotPlanItem['shotType'][] = [
    'Wide Establishing',
    'Medium Action',
    'Close-Up Reaction',
    'Transition Cut',
  ];
  const cameras: CameraMovement[] = [
    params.camera || 'slow-push-in',
    'handheld-tracking',
    'low-angle-hero',
    'pull-out',
  ];

  const fallbackShots: ShotPlanItem[] = Array.from({ length: desiredShots }, (_, i) => ({
    shotNumber: i + 1,
    shotType: shotTypes[i % shotTypes.length],
    durationSec: i === desiredShots - 1 ? Math.max(1, totalDur - perShot * (desiredShots - 1)) : perShot,
    camera: cameras[i % cameras.length],
    lightingAndLens: '35mm cinema lens, moody espresso-amber key light, shallow depth of field',
    keyframePrompt: sanitizePrompt(
      `${shotTypes[i % shotTypes.length]} shot: ${params.prompt}. ${params.visualAnchors || ''} ${params.styleNotes || ''} Photorealistic cinema still, dramatic lighting.`,
      650
    ),
    audioCue: 'cinematic ambient pad and subtle atmospheric foley',
    transitionToNext: i % 2 === 0 ? 'dissolve' : 'cut',
  }));

  return {
    title: params.prompt.slice(0, 48),
    styleNotes: params.styleNotes || '35mm Cinema',
    ambientAudioCue: 'cinematic ambient score',
    shots: fallbackShots,
    directorModel: env.nvidiaDirectorModel,
  };
}

/**
 * 2. Multimodal Vision Critic & Reference Extractor (nvidia/nemotron-3.5-super-vl-120b-a12b)
 * Accepts up to 10 reference images + sampled frames from up to 2 reference videos.
 */
export async function analyzeReferencesWithSuperVL(options: {
  attachments: ReferenceAttachment[];
  instruction: string;
}): Promise<{ summary: string; model: string; analyzedFrames: number }> {
  const env = getEnv();
  const images = options.attachments.filter((a) => !a.isVideo).slice(0, 10);
  const videos = options.attachments.filter((a) => a.isVideo).slice(0, 2);

  const contentParts: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: options.instruction,
    },
  ];

  let analyzedFrames = 0;
  const tempFrames: string[] = [];

  try {
    for (const img of images) {
      const uri = await fileToBase64DataUri(img.filePath, 640);
      contentParts.push({
        type: 'text',
        text: `Reference (${img.role}${img.label ? `: ${img.label}` : ''}):`,
      });
      contentParts.push({
        type: 'image_url',
        image_url: { url: uri },
      });
      analyzedFrames++;
    }

    for (const vid of videos) {
      const frames = await extractVideoFrames(vid.filePath, 3);
      tempFrames.push(...frames);
      contentParts.push({
        type: 'text',
        text: `Reference Video (${vid.role}${vid.label ? `: ${vid.label}` : ''}) sampled frames:`,
      });
      for (const framePath of frames) {
        const uri = await fileToBase64DataUri(framePath, 512);
        contentParts.push({
          type: 'image_url',
          image_url: { url: uri },
        });
        analyzedFrames++;
      }
    }

    if (analyzedFrames === 0) {
      return { summary: '', model: env.nvidiaCriticModel, analyzedFrames: 0 };
    }

    try {
      const reply = await callChatCompletion({
        model: env.nvidiaCriticModel,
        messages: [
          {
            role: 'system',
            content:
              'You are a meticulous Cinematography Visual Continuity Analyst. Extract concrete, concise visual anchors (character face/hair/wardrobe, product geometry/color/branding, props, lighting, camera pacing) in under 420 characters so downstream image generators preserve exact continuity.',
          },
          { role: 'user', content: contentParts },
        ],
        temperature: 0.25,
        maxTokens: 600,
        timeoutMs: 65_000,
      });
      return { summary: reply, model: env.nvidiaCriticModel, analyzedFrames };
    } catch {
      // Fallback to text director if VL model temporarily rate-limits
      const fallbackText = await callChatCompletion({
        model: env.nvidiaDirectorModel,
        messages: [
          {
            role: 'user',
            content: `Synthesize concise visual continuity anchors for: ${options.instruction}. Referenced slots: ${options.attachments
              .map((a) => `${a.role}${a.label ? `(${a.label})` : ''}`)
              .join(', ')}`,
          },
        ],
        temperature: 0.3,
        maxTokens: 350,
      });
      return { summary: fallbackText, model: env.nvidiaDirectorModel, analyzedFrames };
    }
  } finally {
    for (const f of tempFrames) {
      await fsp.unlink(f).catch(() => {});
    }
  }
}

/**
 * 3. Transcription / Lyric Alignment (nvidia/nemotron-transcribe) with automatic fallback.
 */
export async function transcribeOrAlignAudio(options: {
  audioPath: string;
  userLyrics?: string;
}): Promise<{ segments: SubtitleSegment[]; source: 'nvidia-transcribe' | 'lyrics-aligned' | 'beat-segmented'; duration: number }> {
  const env = getEnv();
  const info = await probeMedia(options.audioPath);
  const duration = Math.max(2, info.duration);

  // Attempt NVIDIA Nemotron Transcribe endpoint if API key is present
  const nvidiaApiKey = getCleanNvidiaApiKey();
  if (nvidiaApiKey.length > 8) {
    try {
      const audioBuf = await fsp.readFile(options.audioPath);
      const form = new FormData();
      form.append('model', env.nvidiaTranscribeModel);
      form.append('response_format', 'verbose_json');
      form.append('file', new Blob([audioBuf], { type: 'audio/wav' }), 'audio.wav');

      const resp = await fetch(`${env.nvidiaIntegrateBaseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nvidiaApiKey}`,
        },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });

      if (resp.ok) {
        const data = (await resp.json()) as {
          text?: string;
          segments?: Array<{ start?: number; end?: number; text?: string }>;
        };
        if (Array.isArray(data.segments) && data.segments.length > 0) {
          const segs = data.segments
            .filter((s) => typeof s.text === 'string' && s.text.trim())
            .map((s) => ({
              start: Number(s.start) || 0,
              end: Number(s.end) || Math.min(duration, (Number(s.start) || 0) + 3),
              text: String(s.text).trim(),
            }));
          if (segs.length > 0) {
            return { segments: segs, source: 'nvidia-transcribe', duration };
          }
        } else if (typeof data.text === 'string' && data.text.trim()) {
          const lines = data.text.split(/[.!?\n]+/).map((l) => l.trim()).filter(Boolean);
          const step = duration / Math.max(1, lines.length);
          return {
            segments: lines.map((line, i) => ({
              start: Number((i * step).toFixed(2)),
              end: Number(Math.min(duration, (i + 1) * step).toFixed(2)),
              text: line,
            })),
            source: 'nvidia-transcribe',
            duration,
          };
        }
      }
    } catch {
      // Gracefully fall through to user lyrics or rhythmic beat segmentation
    }
  }

  // Fallback 1: User-supplied lyrics aligned evenly across beat windows
  if (options.userLyrics && options.userLyrics.trim()) {
    const lines = options.userLyrics
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      const step = duration / lines.length;
      return {
        segments: lines.map((text, idx) => ({
          start: Number((idx * step).toFixed(2)),
          end: Number(Math.min(duration, (idx + 1) * step).toFixed(2)),
          text,
        })),
        source: 'lyrics-aligned',
        duration,
      };
    }
  }

  // Fallback 2: Beat-window rhythmic segmentation
  const sceneCount = Math.max(3, Math.min(8, Math.round(duration / 3.5)));
  const step = duration / sceneCount;
  const beatLabels = [
    'Opening Atmospheric Intro',
    'Rising Rhythm & Motion',
    'Chorus Peak Energy',
    'Cinematic Visual Hook',
    'Bridge & Light Shift',
    'Climax Finale Burst',
    'Outro Echo',
    'Fade Into Shadow',
  ];
  const segments: SubtitleSegment[] = Array.from({ length: sceneCount }, (_, i) => ({
    start: Number((i * step).toFixed(2)),
    end: Number(Math.min(duration, (i + 1) * step).toFixed(2)),
    text: beatLabels[i % beatLabels.length],
  }));

  return { segments, source: 'beat-segmented', duration };
}

const DEAD_NVIDIA_IMAGE_MODELS = new Set([
  'qwen/qwen-image',
  'qwen-image',
  'black-forest-labs/flux.1-schnell',
  'flux.1-schnell',
]);

const NVIDIA_IMAGE_DEFAULT_CHAIN = [
  'black-forest-labs/flux.2-klein-4b',
  'black-forest-labs/flux-3-image-klein',
  'black-forest-labs/flux.1-dev',
] as const;

export const NVIDIA_SAFETY_FILTER_MESSAGE =
  'NVIDIA safety filter blocked this image prompt — rephrase the prompt or switch to direct Text-to-Video';

function buildImagePayload(
  modelId: string,
  cleanPrompt: string,
  width: number,
  height: number,
  seed?: number,
  includeSeedForKlein2: boolean = true
): Record<string, unknown> {
  const lower = modelId.toLowerCase();
  const snappedWidth = snapNvidiaImageDimension(width);
  const snappedHeight = snapNvidiaImageDimension(height);

  if (lower.includes('flux.2-klein')) {
    const payload: Record<string, unknown> = {
      prompt: cleanPrompt,
      width: snappedWidth,
      height: snappedHeight,
      steps: 4,
    };
    if (includeSeedForKlein2 && typeof seed === 'number' && Number.isFinite(seed)) {
      payload.seed = Math.abs(Math.floor(seed)) % 2147483647;
    }
    return payload;
  }

  if (lower.includes('flux-3-image-klein')) {
    return {
      prompt: cleanPrompt,
      width: snappedWidth,
      height: snappedHeight,
      steps: 25,
      cfg_scale: 3.5,
      samples: 1,
    };
  }

  return {
    prompt: cleanPrompt,
    width: snappedWidth,
    height: snappedHeight,
    steps: 25,
    cfg_scale: 3.5,
    samples: 1,
  };
}

function nonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function extractBase64Image(json: Record<string, unknown>): string | null {
  // 1. NVIDIA NIM standard: json?.artifacts?.[0]?.base64
  const artifacts = json?.artifacts as Array<Record<string, unknown>> | undefined;
  const artifactB64 = Array.isArray(artifacts) ? nonEmptyString(artifacts[0]?.base64) : null;
  if (artifactB64) return artifactB64;

  // 2. OpenAI-compatible: json?.data?.[0]?.b64_json (or base64)
  const arr = json?.data as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(arr) && arr[0]) {
    const dataB64Json = nonEmptyString(arr[0]?.b64_json);
    if (dataB64Json) return dataB64Json;
    const dataB64 = nonEmptyString(arr[0]?.base64);
    if (dataB64) return dataB64;
  }

  // 3. Direct json?.image (string or nested object)
  const directImage = nonEmptyString(json?.image);
  if (directImage) return directImage;
  if (json?.image && typeof json.image === 'object') {
    const imgObj = json.image as Record<string, unknown>;
    const nested = nonEmptyString(imgObj.base64) || nonEmptyString(imgObj.b64_json);
    if (nested) return nested;
  }

  // 4. Array json?.images?.[0] (string or nested object)
  const images = json?.images as Array<unknown> | undefined;
  if (Array.isArray(images) && images.length > 0) {
    const firstStr = nonEmptyString(images[0]);
    if (firstStr) return firstStr;
    if (images[0] && typeof images[0] === 'object') {
      const firstObj = images[0] as Record<string, unknown>;
      const nested = nonEmptyString(firstObj.base64) || nonEmptyString(firstObj.b64_json);
      if (nested) return nested;
    }
  }

  return null;
}

function extractArtifactFinishReason(json: Record<string, unknown>): string {
  const artifacts = json?.artifacts as Array<Record<string, unknown>> | undefined;
  const raw = Array.isArray(artifacts) ? artifacts[0]?.finishReason : undefined;
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

/**
 * 4. Keyframe & Image Generation with strict schema validation + fallback cascade
 *    Cascade: flux.2-klein-4b (steps: 4) -> flux-3-image-klein -> flux.1-dev
 */
export async function generateNvidiaImage(options: {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  width?: number;
  height?: number;
  model?: string;
  seed?: number;
  prefix?: string;
}): Promise<GeneratedImageResult> {
  const env = getEnv();
  const apiKey = requireApiKey();
  const sanitizedPrompt = sanitizePrompt(options.prompt, MAX_IMAGE_PROMPT_CHARS);
  const { width, height } = resolveNvidiaImageDimensions(
    options.aspectRatio || '16:9',
    options.resolution,
    options.width,
    options.height
  );

  // Map friendly UI aliases to active NVIDIA model IDs
  const aliasMap: Record<string, string> = {
    'flux.2-klein-4b': 'black-forest-labs/flux.2-klein-4b',
    'flux-3-image-klein': 'black-forest-labs/flux-3-image-klein',
    'flux.1-dev': 'black-forest-labs/flux.1-dev',
  };
  const rawRequested = options.model ? aliasMap[options.model] || options.model : env.nvidiaImageModel;
  const requested = DEAD_NVIDIA_IMAGE_MODELS.has(rawRequested.toLowerCase())
    ? NVIDIA_IMAGE_DEFAULT_CHAIN[0]
    : rawRequested;

  const candidates = Array.from(
    new Set(
      [
        requested,
        env.nvidiaImageModel,
        ...env.nvidiaImageFallbackModels,
        ...NVIDIA_IMAGE_DEFAULT_CHAIN,
      ]
        .filter(Boolean)
        .map((m) => aliasMap[m] || m)
        .filter((m) => !DEAD_NVIDIA_IMAGE_MODELS.has(m.toLowerCase()))
    )
  );

  const errors: string[] = [];

  for (const modelId of candidates) {
    const endpoint = `${env.nvidiaGenaiBaseUrl}/${modelId}`;
    const trySeeds = modelId.toLowerCase().includes('flux.2-klein') && options.seed !== undefined
      ? [true, false]
      : [false];

    for (const includeSeed of trySeeds) {
      const payload = buildImagePayload(
        modelId,
        sanitizedPrompt,
        width,
        height,
        options.seed,
        includeSeed
      );

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(75_000),
      });

      const rawText = await resp.text();
      if (!resp.ok) {
        const detail = extractErrorDetail(rawText);
        errors.push(`${modelId} [${resp.status}]: ${detail}`);
        // Retry without seed if flux.2-klein rejects seed with 422
        if (resp.status === 422 && includeSeed) {
          continue;
        }
        // Cascade automatically on 404, 410, 422, or 400
        if (resp.status === 404 || resp.status === 410 || resp.status === 422 || resp.status === 400) {
          break;
        }
        if (resp.status === 401 || resp.status === 403) {
          throw new Error(`NVIDIA NIM authentication error (${resp.status}) on ${modelId}: ${detail}`);
        }
        break;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        errors.push(`${modelId}: response was not valid JSON`);
        break;
      }

      const rawB64 = extractBase64Image(parsed);
      if (!rawB64) {
        const finishReason = extractArtifactFinishReason(parsed);
        if (finishReason === 'CONTENT_FILTERED' || finishReason === 'ERROR') {
          throw new Error(NVIDIA_SAFETY_FILTER_MESSAGE);
        }
        errors.push(`${modelId}: response contained no image base64 payload`);
        break;
      }

      const cleanB64 = rawB64.replace(/^data:[^;]+;base64,/, '').trim();
      const isJpeg = cleanB64.startsWith('/9j/');
      const savedRaw = await saveBase64ToOutput(
        `data:${isJpeg ? 'image/jpeg' : 'image/png'};base64,${cleanB64}`,
        options.prefix || 'img',
        isJpeg ? 'jpg' : 'png'
      );

      let finalPath = savedRaw.filePath;
      let finalUrl = savedRaw.url;
      let finalMime = savedRaw.mimeType;

      // Guarantee real PNG output in outputs/ when possible; keep valid JPEG if conversion fails
      if (isJpeg) {
        try {
          const pngOut = makeOutputPath(options.prefix || 'img', 'png');
          await runFfmpeg(['-i', savedRaw.filePath, '-frames:v', '1', pngOut.filePath]);
          await fsp.unlink(savedRaw.filePath).catch(() => {});
          finalPath = pngOut.filePath;
          finalUrl = pngOut.url;
          finalMime = 'image/png';
        } catch {
          // Keep the valid saved JPEG file
        }
      }

      const actualW = (payload.width as number) || width;
      const actualH = (payload.height as number) || height;

      return {
        filePath: finalPath,
        url: finalUrl,
        mimeType: finalMime,
        base64: cleanB64,
        model: modelId,
        width: actualW,
        height: actualH,
        sanitizedPrompt,
      };
    }
  }

  throw new Error(`All NVIDIA NIM image models failed. Upstream details: ${errors.join(' | ')}`);
}

/**
 * Generates a starting keyframe for Image-to-Video fallbacks.
 * Tries NVIDIA NIM first when configured; if NVIDIA NIM rejects, filters, or fails,
 * automatically falls back to free Hugging Face Space `black-forest-labs/FLUX.1-schnell`
 * via `@gradio/client` instead of aborting the video render.
 */
export async function generateKeyframeWithHfFallback(options: {
  prompt: string;
  aspectRatio?: string;
  resolution?: string;
  width?: number;
  height?: number;
  model?: string;
  seed?: number;
  prefix?: string;
  attempts?: string[];
}): Promise<GeneratedImageResult> {
  const nvidiaApiKey = getCleanNvidiaApiKey();
  let nvidiaErrMsg: string | undefined;

  if (nvidiaApiKey.length >= 8) {
    try {
      return await generateNvidiaImage({
        prompt: options.prompt,
        aspectRatio: options.aspectRatio,
        resolution: options.resolution,
        width: options.width,
        height: options.height,
        model: options.model,
        seed: options.seed,
        prefix: options.prefix,
      });
    } catch (err: unknown) {
      nvidiaErrMsg = err instanceof Error ? err.message : String(err);
      options.attempts?.push(
        `nvidia-nim-keyframe: rejected/failed (${nvidiaErrMsg}) — falling back to HF Space black-forest-labs/FLUX.1-schnell`
      );
    }
  }

  const { width, height } = resolveNvidiaImageDimensions(
    options.aspectRatio || '16:9',
    options.resolution,
    options.width,
    options.height
  );

  try {
    const hfImg = await generateImageViaHfFluxSchnell({
      prompt: options.prompt,
      width,
      height,
      seed: options.seed,
      prefix: options.prefix || 'hf_kf',
    });
    options.attempts?.push('hf-image-space (black-forest-labs/FLUX.1-schnell): succeeded');
    return hfImg;
  } catch (hfErr: unknown) {
    const hfMsg = hfErr instanceof Error ? hfErr.message : String(hfErr);
    options.attempts?.push(`hf-image-space (black-forest-labs/FLUX.1-schnell): failed (${hfMsg})`);
    if (nvidiaErrMsg) {
      throw new Error(
        `Keyframe generation failed on both NVIDIA NIM (${nvidiaErrMsg}) and HF FLUX.1-schnell (${hfMsg})`
      );
    }
    throw new Error(`HF FLUX.1-schnell keyframe generation failed: ${hfMsg}`);
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapDiffusionAspectRatio(
  aspectRatio: string,
  allowed: string[] = ['16:9', '9:16', '1:1']
): string {
  if (allowed.includes(aspectRatio)) return aspectRatio;
  if (['3:4', '2:3'].includes(aspectRatio) && allowed.includes('9:16')) return '9:16';
  if (['4:3', '3:2', '21:9'].includes(aspectRatio) && allowed.includes('16:9')) return '16:9';
  return allowed[0] || '16:9';
}

function resolveComfyVideoDims(aspectRatio: string): { width: number; height: number } {
  switch (aspectRatio) {
    case '9:16':
    case '2:3':
    case '3:4':
      return { width: 480, height: 832 };
    case '1:1':
      return { width: 640, height: 640 };
    case '21:9':
      return { width: 896, height: 384 };
    default:
      return { width: 832, height: 480 };
  }
}

async function downloadRemoteVideoToOutputs(
  remoteUrl: string,
  prefix: string,
  headers?: Record<string, string>
): Promise<{ filePath: string; url: string }> {
  const resp = await fetch(remoteUrl, {
    headers,
    signal: AbortSignal.timeout(120_000),
  });
  if (!resp.ok) {
    throw new Error(`Failed to download rendered video (${resp.status}) from ${remoteUrl}`);
  }
  const ct = (resp.headers.get('content-type') || '').toLowerCase();
  const ext = ct.includes('webm') || remoteUrl.toLowerCase().includes('.webm') ? 'webm' : 'mp4';
  const out = makeOutputPath(prefix, ext);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length < 1024) {
    throw new Error(`Downloaded video payload was unexpectedly small (${buf.length} bytes)`);
  }
  await fsp.writeFile(out.filePath, buf);
  return { filePath: out.filePath, url: out.url };
}

async function finalizeDiffusionVideo(params: {
  rawVideoPath: string;
  renderBackend: VideoEngineBadge;
  videoModelAttempted: string;
  keyframeModel: string;
  existingThumbPath?: string;
  existingThumbUrl?: string;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  outputPrefix: string;
  providerAttempts: string[];
}): Promise<GeneratedVideoClipResult> {
  let currentPath = params.rawVideoPath;

  // Ensure standard H.264 MP4 container if provider returned WebM
  if (path.extname(currentPath).toLowerCase() !== '.mp4') {
    const mp4Out = makeOutputPath(`${params.outputPrefix}_mp4`, 'mp4');
    await runFfmpeg([
      '-i',
      currentPath,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '22',
      '-threads',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '48000',
      '-ac',
      '2',
      mp4Out.filePath,
    ]);
    await fsp.unlink(currentPath).catch(() => {});
    currentPath = mp4Out.filePath;
  }

  if (params.restyle) {
    const restyled = await applyVideoRestyle(
      currentPath,
      params.restyle,
      `${params.outputPrefix}_restyle`
    );
    currentPath = restyled.filePath;
  }

  let info = await probeMedia(currentPath);

  if ((params.audioPath || params.audioCue) && !info.hasAudio) {
    try {
      let audioFile = params.audioPath;
      if (!audioFile && params.audioCue) {
        const sfx = await generateProceduralSfx(params.audioCue, Math.max(1, info.duration));
        audioFile = sfx.filePath;
      }
      if (audioFile) {
        const muxed = await muxAudioOntoVideo({
          videoPath: currentPath,
          audioPath: audioFile,
          mixOriginal: false,
          outputPrefix: `${params.outputPrefix}_av`,
        });
        currentPath = muxed.filePath;
        info = await probeMedia(currentPath);
      }
    } catch {
      // Non-fatal: keep silent real diffusion video if optional SFX mux fails
    }
  }

  let thumbPath = params.existingThumbPath || '';
  let thumbUrl = params.existingThumbUrl || '';
  if (!thumbPath || !thumbUrl) {
    try {
      const frames = await extractVideoFrames(currentPath, 1);
      if (frames[0]) {
        thumbPath = frames[0];
        thumbUrl = filePathToOutputUrl(frames[0]);
      }
    } catch {
      // Optional thumbnail extraction
    }
  }

  return {
    filePath: currentPath,
    url: filePathToOutputUrl(currentPath),
    thumbnailUrl: thumbUrl,
    thumbnailPath: thumbPath,
    width: info.width,
    height: info.height,
    duration: info.duration,
    renderBackend: params.renderBackend,
    keyframeModel: params.keyframeModel,
    videoModelAttempted: params.videoModelAttempted,
    providerAttempts: params.providerAttempts,
  };
}

function firstMatchingModel(list: unknown, patterns: RegExp[], fallback: string): string {
  if (!Array.isArray(list)) return fallback;
  const strings = list.filter((x): x is string => typeof x === 'string');
  for (const pat of patterns) {
    const found = strings.find((s) => pat.test(s));
    if (found) return found;
  }
  return strings[0] || fallback;
}

/**
 * Priority 1: Local ComfyUI (Wan 2.1 / LTX-Video text-to-video & image-to-video)
 */
async function tryComfyUIVideo(options: {
  prompt: string;
  keyframePath?: string;
  keyframeUrl?: string;
  keyframeModel?: string;
  durationSec: number;
  aspectRatio: string;
  seed?: number;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  outputPrefix: string;
  attempts: string[];
}): Promise<GeneratedVideoClipResult | null> {
  const env = getEnv();
  if (!env.comfyuiUrl) {
    options.attempts.push('comfyui-local: unconfigured (COMFYUI_URL not set)');
    return null;
  }

  const reachable = await probeComfyUIReachable(env.comfyuiUrl, true);
  if (!reachable) {
    options.attempts.push(`comfyui-local: unreachable at ${env.comfyuiUrl}`);
    return null;
  }

  try {
    const baseUrl = env.comfyuiUrl;
    const cleanPrompt = sanitizePrompt(options.prompt, 700);
    const seed = options.seed ?? Math.floor(Math.random() * 2_000_000_000);
    const { width, height } = resolveComfyVideoDims(options.aspectRatio);
    // Wan 2.1 / LTX-Video require frame count of form 4n + 1 (or 8n + 1)
    const rawFrames = Math.max(17, Math.min(97, Math.round(options.durationSec * 16)));
    const frameCount = Math.floor((rawFrames - 1) / 4) * 4 + 1;

    // Inspect available ComfyUI nodes & models to build a compatible workflow
    let objectInfo: Record<string, Record<string, unknown>> = {};
    try {
      const infoResp = await fetch(`${baseUrl}/object_info`, { signal: AbortSignal.timeout(5000) });
      if (infoResp.ok) {
        objectInfo = (await infoResp.json()) as Record<string, Record<string, unknown>>;
      }
    } catch {
      // Proceed with standard default node names
    }

    const getInputList = (nodeType: string, inputName: string): unknown => {
      const node = objectInfo[nodeType] as
        | { input?: { required?: Record<string, unknown[]> } }
        | undefined;
      return node?.input?.required?.[inputName]?.[0];
    };

    const unetList = getInputList('UNETLoader', 'unet_name');
    const ckptList = getInputList('CheckpointLoaderSimple', 'ckpt_name');
    const clipList = getInputList('CLIPLoader', 'clip_name');
    const vaeList = getInputList('VAELoader', 'vae_name');
    const hasVhs = Boolean(objectInfo['VHS_VideoCombine']);
    const hasSaveVideo = Boolean(objectInfo['SaveVideo']);
    const hasLtx =
      env.comfyuiVideoWorkflow === 'ltx-video' ||
      Boolean(objectInfo['EmptyLTXVLatentVideo'] && !objectInfo['EmptyHunyuanLatentVideo']);

    // Upload source keyframe image for Image-to-Video workflows if present
    let uploadedImageName: string | undefined;
    if (options.keyframePath) {
      const imgBuf = await fsp.readFile(options.keyframePath);
      const ext = path.extname(options.keyframePath).toLowerCase() || '.png';
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
      const form = new FormData();
      form.append('image', new Blob([imgBuf], { type: mime }), `cinegen_i2v_${Date.now()}${ext}`);
      form.append('overwrite', 'true');
      const upResp = await fetch(`${baseUrl}/upload/image`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(20_000),
      });
      if (upResp.ok) {
        const upJson = (await upResp.json()) as { name?: string };
        uploadedImageName = upJson.name;
      }
    }

    const workflow: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {};
    const negativePrompt =
      'blurry, low quality, distorted, watermark, text overlay, static frame, jitter, artifacts';

    let decodedImagesRef: [string, number];
    const fps = hasLtx ? 24 : 16;

    if (hasLtx) {
      const ckptName = firstMatchingModel(
        ckptList,
        [/ltx.*video/i, /ltxv/i],
        'ltx-video-2b-v0.9.5.safetensors'
      );
      const clipName = firstMatchingModel(
        clipList,
        [/t5xxl/i, /umt5/i],
        't5xxl_fp16.safetensors'
      );

      workflow['1'] = { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckptName } };
      workflow['2'] = { class_type: 'CLIPLoader', inputs: { clip_name: clipName, type: 'ltxv' } };
      workflow['3'] = {
        class_type: 'CLIPTextEncode',
        inputs: { text: cleanPrompt, clip: ['2', 0] },
      };
      workflow['4'] = {
        class_type: 'CLIPTextEncode',
        inputs: { text: negativePrompt, clip: ['2', 0] },
      };

      if (uploadedImageName && objectInfo['LTXVImgToVideo']) {
        workflow['10'] = { class_type: 'LoadImage', inputs: { image: uploadedImageName } };
        workflow['5'] = {
          class_type: 'LTXVImgToVideo',
          inputs: {
            positive: ['3', 0],
            negative: ['4', 0],
            vae: ['1', 2],
            image: ['10', 0],
            width,
            height,
            length: frameCount,
            batch_size: 1,
          },
        };
        workflow['6'] = {
          class_type: 'LTXVConditioning',
          inputs: { positive: ['5', 0], negative: ['5', 1], frame_rate: fps },
        };
        workflow['7'] = {
          class_type: 'KSampler',
          inputs: {
            model: ['1', 0],
            positive: ['6', 0],
            negative: ['6', 1],
            latent_image: ['5', 2],
            seed,
            steps: 24,
            cfg: 3.5,
            sampler_name: 'euler',
            scheduler: 'normal',
            denoise: 1.0,
          },
        };
      } else {
        workflow['5'] = {
          class_type: 'EmptyLTXVLatentVideo',
          inputs: { width, height, length: frameCount, batch_size: 1 },
        };
        workflow['6'] = {
          class_type: 'LTXVConditioning',
          inputs: { positive: ['3', 0], negative: ['4', 0], frame_rate: fps },
        };
        workflow['7'] = {
          class_type: 'KSampler',
          inputs: {
            model: ['1', 0],
            positive: ['6', 0],
            negative: ['6', 1],
            latent_image: ['5', 0],
            seed,
            steps: 24,
            cfg: 3.5,
            sampler_name: 'euler',
            scheduler: 'normal',
            denoise: 1.0,
          },
        };
      }

      workflow['8'] = {
        class_type: 'VAEDecode',
        inputs: { samples: ['7', 0], vae: ['1', 2] },
      };
      decodedImagesRef = ['8', 0];
    } else {
      // Wan 2.1 native ComfyUI workflow (T2V or I2V when an I2V UNET is available)
      const hasI2vUnet =
        Array.isArray(unetList) &&
        unetList.some((m) => typeof m === 'string' && /i2v/i.test(m));
      const isI2vWorkflow = Boolean(uploadedImageName && objectInfo['WanImageToVideo'] && hasI2vUnet);
      const unetName = firstMatchingModel(
        unetList,
        isI2vWorkflow
          ? [/wan2\.1.*i2v/i, /wan.*i2v/i, /wan/i]
          : [/wan2\.1.*t2v.*1\.3b/i, /wan2\.1.*t2v/i, /wan.*t2v/i, /wan/i],
        isI2vWorkflow
          ? 'wan2.1_i2v_480p_14B_fp8_e4m3fn.safetensors'
          : 'wan2.1_t2v_1.3B_fp16.safetensors'
      );
      const clipName = firstMatchingModel(
        clipList,
        [/umt5_xxl/i, /umt5/i, /t5xxl/i],
        'umt5_xxl_fp8_e4m3fn_scaled.safetensors'
      );
      const vaeName = firstMatchingModel(vaeList, [/wan_2\.1_vae/i, /wan.*vae/i], 'wan_2.1_vae.safetensors');

      workflow['1'] = {
        class_type: 'UNETLoader',
        inputs: { unet_name: unetName, weight_dtype: 'default' },
      };
      workflow['2'] = {
        class_type: 'CLIPLoader',
        inputs: { clip_name: clipName, type: 'wan' },
      };
      workflow['3'] = {
        class_type: 'VAELoader',
        inputs: { vae_name: vaeName },
      };
      workflow['4'] = {
        class_type: 'CLIPTextEncode',
        inputs: { text: cleanPrompt, clip: ['2', 0] },
      };
      workflow['5'] = {
        class_type: 'CLIPTextEncode',
        inputs: { text: negativePrompt, clip: ['2', 0] },
      };

      if (isI2vWorkflow && uploadedImageName) {
        workflow['10'] = { class_type: 'LoadImage', inputs: { image: uploadedImageName } };
        workflow['6'] = {
          class_type: 'WanImageToVideo',
          inputs: {
            positive: ['4', 0],
            negative: ['5', 0],
            vae: ['3', 0],
            start_image: ['10', 0],
            width,
            height,
            length: frameCount,
            batch_size: 1,
          },
        };
        workflow['7'] = {
          class_type: 'KSampler',
          inputs: {
            model: ['1', 0],
            positive: ['6', 0],
            negative: ['6', 1],
            latent_image: ['6', 2],
            seed,
            steps: 24,
            cfg: 6.0,
            sampler_name: 'uni_pc',
            scheduler: 'simple',
            denoise: 1.0,
          },
        };
      } else {
        workflow['6'] = {
          class_type: 'EmptyHunyuanLatentVideo',
          inputs: { width, height, length: frameCount, batch_size: 1 },
        };
        workflow['7'] = {
          class_type: 'KSampler',
          inputs: {
            model: ['1', 0],
            positive: ['4', 0],
            negative: ['5', 0],
            latent_image: ['6', 0],
            seed,
            steps: 24,
            cfg: 6.0,
            sampler_name: 'uni_pc',
            scheduler: 'simple',
            denoise: 1.0,
          },
        };
      }

      workflow['8'] = {
        class_type: 'VAEDecode',
        inputs: { samples: ['7', 0], vae: ['3', 0] },
      };
      decodedImagesRef = ['8', 0];
    }

    const hasCreateAndSaveVideo =
      (hasSaveVideo && Boolean(objectInfo['CreateVideo'])) ||
      Object.keys(objectInfo).length === 0;

    if (hasVhs) {
      workflow['9'] = {
        class_type: 'VHS_VideoCombine',
        inputs: {
          images: decodedImagesRef,
          frame_rate: fps,
          loop_count: 0,
          filename_prefix: options.outputPrefix || 'cinegen_comfy',
          format: 'video/h264-mp4',
          pix_fmt: 'yuv420p',
          crf: 18,
          save_metadata: false,
          pingpong: false,
          save_output: true,
        },
      };
    } else if (hasCreateAndSaveVideo) {
      const saveVideoCodecs = getInputList('SaveVideo', 'codec');
      const codecChoice =
        Array.isArray(saveVideoCodecs) && saveVideoCodecs.includes('h264')
          ? 'h264'
          : Array.isArray(saveVideoCodecs) && saveVideoCodecs.includes('auto')
          ? 'auto'
          : 'auto';
      const saveVideoFormats = getInputList('SaveVideo', 'format');
      const formatChoice =
        Array.isArray(saveVideoFormats) && saveVideoFormats.includes('mp4')
          ? 'mp4'
          : Array.isArray(saveVideoFormats) && saveVideoFormats.includes('auto')
          ? 'auto'
          : 'mp4';

      workflow['90'] = {
        class_type: 'CreateVideo',
        inputs: { images: decodedImagesRef, fps },
      };
      workflow['9'] = {
        class_type: 'SaveVideo',
        inputs: {
          video: ['90', 0],
          filename_prefix: options.outputPrefix || 'cinegen_comfy',
          format: formatChoice,
          codec: codecChoice,
        },
      };
    } else {
      workflow['9'] = {
        class_type: 'SaveWEBM',
        inputs: {
          images: decodedImagesRef,
          filename_prefix: options.outputPrefix || 'cinegen_comfy',
          codec: 'vp9',
          fps,
          crf: 24,
        },
      };
    }

    const clientId = `cinegen_${crypto.randomBytes(4).toString('hex')}`;
    const submitResp = await fetch(`${baseUrl}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
      signal: AbortSignal.timeout(20_000),
    });

    const submitText = await submitResp.text();
    if (!submitResp.ok) {
      throw new Error(`ComfyUI /prompt HTTP ${submitResp.status}: ${extractErrorDetail(submitText)}`);
    }

    const submitJson = JSON.parse(submitText) as { prompt_id?: string; error?: unknown };
    const promptId = submitJson.prompt_id;
    if (!promptId) {
      throw new Error(`ComfyUI did not return a prompt_id: ${submitText.slice(0, 240)}`);
    }

    // Poll /history/{prompt_id} until output video is available (up to 6 minutes)
    const deadline = Date.now() + 360_000;
    let videoFileMeta: { filename: string; subfolder?: string; type?: string } | null = null;

    while (Date.now() < deadline) {
      await sleepMs(2000);
      const histResp = await fetch(`${baseUrl}/history/${encodeURIComponent(promptId)}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (!histResp.ok) continue;

      const histJson = (await histResp.json()) as Record<
        string,
        {
          status?: { status_str?: string; completed?: boolean; messages?: unknown[] };
          outputs?: Record<
            string,
            {
              gifs?: Array<{ filename: string; subfolder?: string; type?: string }>;
              videos?: Array<{ filename: string; subfolder?: string; type?: string }>;
              images?: Array<{ filename: string; subfolder?: string; type?: string }>;
            }
          >;
        }
      >;

      const entry = histJson[promptId];
      if (!entry) continue;

      if (entry.status?.status_str === 'error') {
        throw new Error(`ComfyUI execution failed for prompt ${promptId}`);
      }

      if (entry.outputs) {
        for (const out of Object.values(entry.outputs)) {
          const list = [...(out.videos || []), ...(out.gifs || []), ...(out.images || [])];
          const vid = list.find((item) => /\.(mp4|webm|mov|mkv)$/i.test(item.filename));
          if (vid) {
            videoFileMeta = vid;
            break;
          }
        }
      }

      if (videoFileMeta) break;
      if (entry.status?.completed) break;
    }

    if (!videoFileMeta) {
      throw new Error(`ComfyUI prompt ${promptId} timed out or produced no video file`);
    }

    const qs = new URLSearchParams({
      filename: videoFileMeta.filename,
      subfolder: videoFileMeta.subfolder || '',
      type: videoFileMeta.type || 'output',
    });
    const downloaded = await downloadRemoteVideoToOutputs(
      `${baseUrl}/view?${qs.toString()}`,
      `${options.outputPrefix}_comfy`
    );

    options.attempts.push(`comfyui-local: succeeded (${hasLtx ? 'ltx-video' : 'wan2.1'})`);
    return await finalizeDiffusionVideo({
      rawVideoPath: downloaded.filePath,
      renderBackend: 'comfyui-local',
      videoModelAttempted: hasLtx ? 'comfyui/ltx-video' : 'comfyui/wan-2.1',
      keyframeModel: options.keyframeModel || 'comfyui-native',
      existingThumbPath: options.keyframePath,
      existingThumbUrl: options.keyframeUrl,
      restyle: options.restyle,
      audioCue: options.audioCue,
      audioPath: options.audioPath,
      outputPrefix: options.outputPrefix,
      providerAttempts: options.attempts,
    });
  } catch (err: unknown) {
    options.attempts.push(
      `comfyui-local: failed (${err instanceof Error ? err.message : String(err)})`
    );
    return null;
  }
}

function resolveModalVideoDims(aspectRatio: string): { width: number; height: number } {
  switch (aspectRatio) {
    case '9:16':
    case '2:3':
    case '3:4':
      return { width: 480, height: 704 };
    case '1:1':
      return { width: 576, height: 576 };
    case '4:3':
    case '3:2':
      return { width: 640, height: 480 };
    case '21:9':
      return { width: 768, height: 352 };
    default:
      return { width: 704, height: 480 };
  }
}

function snapModalLtxFrames(durationSec: number): number {
  const clampedSec = Math.max(1, Math.min(8, durationSec || 5));
  const targetFrames = Math.round(clampedSec * 24) + 1;
  const clampedFrames = Math.max(25, Math.min(193, targetFrames));
  return Math.floor((clampedFrames - 1) / 8) * 8 + 1;
}

/**
 * Priority 2: Modal Serverless L4 GPU (Lightricks/LTX-Video T2V + I2V)
 * Streams MP4 directly back from Modal and muxes audio locally via ffmpeg/msedge-tts.
 */
async function tryModalVideo(options: {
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
  outputPath?: string;
  outputPrefix: string;
  attempts: string[];
}): Promise<GeneratedVideoClipResult | null> {
  const env = getEnv();
  if (!env.modalVideoUrl || !/^https?:\/\//i.test(env.modalVideoUrl)) {
    options.attempts.push('modal-ltx-video: unconfigured (MODAL_VIDEO_URL not set)');
    return null;
  }

  try {
    const cleanPrompt = sanitizePrompt(options.prompt, 700);
    const { width, height } = resolveModalVideoDims(options.aspectRatio);
    const numFrames = snapModalLtxFrames(options.durationSec);
    const speedMode: SpeedMode = options.speedMode === 'quality' ? 'quality' : 'turbo';
    const numInferenceSteps = speedMode === 'quality' ? 20 : 8;

    let imageBase64: string | undefined;
    if (options.keyframePath) {
      const dataUri = await fileToBase64DataUri(options.keyframePath, 1024);
      const commaIdx = dataUri.indexOf(',');
      imageBase64 = commaIdx >= 0 ? dataUri.slice(commaIdx + 1) : dataUri;
    }

    const payload: Record<string, unknown> = {
      prompt: cleanPrompt,
      width,
      height,
      num_frames: numFrames,
      num_inference_steps: numInferenceSteps,
      ...(options.seed !== undefined ? { seed: Math.abs(Math.floor(options.seed)) } : {}),
      ...(imageBase64 ? { image_base64: imageBase64 } : {}),
    };

    const resp = await fetch(env.modalVideoUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'video/mp4',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(300_000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Modal HTTP ${resp.status}: ${extractErrorDetail(errText) || resp.statusText}`);
    }

    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 1024) {
      throw new Error(`Modal returned an unexpectedly small payload (${buf.length} bytes)`);
    }

    const rawOut = makeOutputPath(`${options.outputPrefix}_modal_raw`, 'mp4');
    await fsp.writeFile(rawOut.filePath, buf);

    const modelId = resp.headers.get('x-cinegen-model') || 'Lightricks/LTX-Video';
    const modeLabel = imageBase64 ? 'i2v' : 't2v';
    const wantAudio = options.wantAudio ?? Boolean(options.audioCue || options.audioPath || options.narrationText);

    const normalized = await normalizeVideoClipFast({
      inputPath: rawOut.filePath,
      outputPath: options.outputPath,
      outputPrefix: options.outputPrefix,
      aspectRatio: options.aspectRatio,
      resolution: options.resolution,
      speedMode,
      restyle: options.restyle,
      wantAudio,
      audioCue: options.audioCue,
      audioPath: options.audioPath,
      narrationText: options.narrationText,
    });
    await fsp.unlink(rawOut.filePath).catch(() => {});

    let thumbPath = options.keyframePath || '';
    let thumbUrl = options.keyframeUrl || '';
    if (!thumbPath || !thumbUrl) {
      try {
        const frames = await extractVideoFrames(normalized.filePath, 1);
        if (frames[0]) {
          thumbPath = frames[0];
          thumbUrl = filePathToOutputUrl(frames[0]);
        }
      } catch {
        // Optional thumbnail extraction
      }
    }

    options.attempts.push(
      `modal-ltx-video (${modeLabel}, ${width}x${height}, ${numFrames}f): succeeded (${normalized.duration.toFixed(2)}s)`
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
      preservedNativeAudio: false,
      maxChunkDurationSec: 5,
      renderBackend: 'modal-ltx-video',
      keyframeModel: options.keyframeModel || (imageBase64 ? env.nvidiaImageModel : 'modal-ltx-native'),
      videoModelAttempted: modelId,
      providerAttempts: options.attempts,
    };
  } catch (err: unknown) {
    options.attempts.push(
      `modal-ltx-video: failed (${err instanceof Error ? err.message : String(err)})`
    );
    return null;
  }
}

async function callFalVideoEndpoint(params: {
  modelId: string;
  payload: Record<string, unknown>;
  falKey: string;
}): Promise<string> {
  const cleanModel = params.modelId.replace(/^\/+|\/+$/g, '');
  const submitUrl = `https://queue.fal.run/${cleanModel}`;

  const submitResp = await fetch(submitUrl, {
    method: 'POST',
    headers: {
      Authorization: `Key ${params.falKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(params.payload),
    signal: AbortSignal.timeout(45_000),
  });

  const submitText = await submitResp.text();
  if (!submitResp.ok) {
    throw new Error(`Fal ${cleanModel} HTTP ${submitResp.status}: ${extractErrorDetail(submitText)}`);
  }

  const submitData = JSON.parse(submitText) as {
    request_id?: string;
    status?: string;
    status_url?: string;
    response_url?: string;
    video?: { url?: string };
    output?: { video?: { url?: string } };
  };

  // Sync response shortcut if video URL returned immediately
  const directUrl = submitData.video?.url || submitData.output?.video?.url;
  if (typeof directUrl === 'string' && directUrl.startsWith('http')) {
    return directUrl;
  }

  const requestId = submitData.request_id;
  if (!requestId) {
    throw new Error(`Fal ${cleanModel} returned no request_id or video URL`);
  }

  const basePath = cleanModel.split('/').slice(0, 2).join('/');
  const statusUrl =
    submitData.status_url || `https://queue.fal.run/${basePath}/requests/${requestId}/status`;
  const responseUrl =
    submitData.response_url || `https://queue.fal.run/${basePath}/requests/${requestId}`;

  const deadline = Date.now() + 360_000;
  while (Date.now() < deadline) {
    await sleepMs(2500);
    const stResp = await fetch(statusUrl, {
      method: 'GET',
      headers: { Authorization: `Key ${params.falKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!stResp.ok) {
      if (stResp.status === 401 || stResp.status === 403) {
        throw new Error(`Fal authentication error (${stResp.status}) while polling ${cleanModel}`);
      }
      continue;
    }
    const stData = (await stResp.json()) as { status?: string; error?: string };
    const status = String(stData.status || '').toUpperCase();
    if (status === 'COMPLETED') {
      break;
    }
    if (status === 'FAILED' || status === 'CANCELLED' || status === 'ERROR') {
      throw new Error(`Fal ${cleanModel} job ${status}: ${stData.error || 'upstream failure'}`);
    }
  }

  const resResp = await fetch(responseUrl, {
    method: 'GET',
    headers: { Authorization: `Key ${params.falKey}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  const resText = await resResp.text();
  if (!resResp.ok) {
    throw new Error(`Fal ${cleanModel} result fetch HTTP ${resResp.status}: ${extractErrorDetail(resText)}`);
  }

  const resJson = JSON.parse(resText) as {
    video?: { url?: string } | string;
    output?: { video?: { url?: string } };
    video_url?: string;
    data?: { video?: { url?: string } };
  };

  const videoUrl =
    (typeof resJson.video === 'string' ? resJson.video : resJson.video?.url) ||
    resJson.output?.video?.url ||
    resJson.data?.video?.url ||
    resJson.video_url;

  if (!videoUrl || typeof videoUrl !== 'string') {
    throw new Error(`Fal ${cleanModel} completed without a downloadable video URL`);
  }
  return videoUrl;
}

/**
 * Priority 2: Fal.ai (real T2V: fal-ai/wan-t2v, fal-ai/kling-video/v1.6/standard/text-to-video; I2V: fal-ai/wan-i2v)
 */
async function tryFalVideo(options: {
  prompt: string;
  keyframePath?: string;
  keyframeUrl?: string;
  keyframeModel?: string;
  durationSec: number;
  aspectRatio: string;
  resolution: string;
  seed?: number;
  imageModel?: string;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  outputPrefix: string;
  attempts: string[];
}): Promise<GeneratedVideoClipResult | null> {
  const env = getEnv();
  if (!env.falKey || env.falKey.length <= 6) {
    options.attempts.push('fal.ai: unconfigured (FAL_KEY not set)');
    return null;
  }

  const cleanPrompt = sanitizePrompt(options.prompt, 700);
  const ratio = mapDiffusionAspectRatio(options.aspectRatio, ['16:9', '9:16', '1:1']);
  const wanRes = ['360p', '540p'].includes(options.resolution) ? '480p' : '720p';

  // If caller supplied a source keyframe, run real Image-to-Video (fal-ai/wan-i2v)
  if (options.keyframePath) {
    try {
      const dataUri = await fileToBase64DataUri(options.keyframePath, 1024);
      const modelId = env.falI2vModel || 'fal-ai/wan-i2v';
      const videoUrl = await callFalVideoEndpoint({
        modelId,
        falKey: env.falKey,
        payload: {
          prompt: cleanPrompt,
          image_url: dataUri,
          aspect_ratio: ratio,
          resolution: wanRes,
          enable_safety_checker: false,
          ...(options.seed !== undefined ? { seed: Math.abs(Math.floor(options.seed)) } : {}),
        },
      });
      const downloaded = await downloadRemoteVideoToOutputs(videoUrl, `${options.outputPrefix}_fal`);
      const badge = resolveFalEngineBadge(modelId, true) as VideoEngineBadge;
      options.attempts.push(`fal.ai (${modelId}): succeeded`);
      return await finalizeDiffusionVideo({
        rawVideoPath: downloaded.filePath,
        renderBackend: badge,
        videoModelAttempted: modelId,
        keyframeModel: options.keyframeModel || env.nvidiaImageModel,
        existingThumbPath: options.keyframePath,
        existingThumbUrl: options.keyframeUrl,
        restyle: options.restyle,
        audioCue: options.audioCue,
        audioPath: options.audioPath,
        outputPrefix: options.outputPrefix,
        providerAttempts: options.attempts,
      });
    } catch (err: unknown) {
      options.attempts.push(
        `fal.ai (${env.falI2vModel}): failed (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  // Real Text-to-Video cascade on Fal.ai: primary T2V -> secondary T2V
  const t2vCandidates = Array.from(
    new Set([
      env.falT2vModel || 'fal-ai/wan-t2v',
      'fal-ai/wan-t2v',
      'fal-ai/kling-video/v1.6/standard/text-to-video',
    ])
  );

  for (const modelId of t2vCandidates) {
    try {
      const isKling = modelId.toLowerCase().includes('kling');
      const payload: Record<string, unknown> = isKling
        ? {
            prompt: cleanPrompt,
            duration: options.durationSec >= 8 ? '10' : '5',
            aspect_ratio: ratio,
          }
        : {
            prompt: cleanPrompt,
            aspect_ratio: ratio,
            resolution: wanRes,
            enable_safety_checker: false,
            ...(options.seed !== undefined ? { seed: Math.abs(Math.floor(options.seed)) } : {}),
          };

      const videoUrl = await callFalVideoEndpoint({
        modelId,
        falKey: env.falKey,
        payload,
      });
      const downloaded = await downloadRemoteVideoToOutputs(videoUrl, `${options.outputPrefix}_fal`);
      const badge = resolveFalEngineBadge(modelId, false) as VideoEngineBadge;
      options.attempts.push(`fal.ai (${modelId}): succeeded`);
      return await finalizeDiffusionVideo({
        rawVideoPath: downloaded.filePath,
        renderBackend: badge,
        videoModelAttempted: modelId,
        keyframeModel: options.keyframeModel || 'fal-t2v-native',
        existingThumbPath: options.keyframePath,
        existingThumbUrl: options.keyframeUrl,
        restyle: options.restyle,
        audioCue: options.audioCue,
        audioPath: options.audioPath,
        outputPrefix: options.outputPrefix,
        providerAttempts: options.attempts,
      });
    } catch (err: unknown) {
      options.attempts.push(
        `fal.ai (${modelId}): failed (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  // Final Fal fallback: generate keyframe (NVIDIA NIM -> HF FLUX.1-schnell fallback) and animate with fal-ai/wan-i2v
  if (!options.keyframePath) {
    try {
      const img = await generateKeyframeWithHfFallback({
        prompt: cleanPrompt,
        aspectRatio: options.aspectRatio,
        resolution: options.resolution,
        model: options.imageModel,
        seed: options.seed,
        prefix: 'kf_fali2v',
        attempts: options.attempts,
      });
      const dataUri = await fileToBase64DataUri(img.filePath, 1024);
      const modelId = env.falI2vModel || 'fal-ai/wan-i2v';
      const videoUrl = await callFalVideoEndpoint({
        modelId,
        falKey: env.falKey,
        payload: {
          prompt: cleanPrompt,
          image_url: dataUri,
          aspect_ratio: ratio,
          resolution: wanRes,
          enable_safety_checker: false,
        },
      });
      const downloaded = await downloadRemoteVideoToOutputs(videoUrl, `${options.outputPrefix}_fali2v`);
      const badge = resolveFalEngineBadge(modelId, true) as VideoEngineBadge;
      options.attempts.push(`fal.ai (${modelId} + NVIDIA keyframe): succeeded`);
      return await finalizeDiffusionVideo({
        rawVideoPath: downloaded.filePath,
        renderBackend: badge,
        videoModelAttempted: modelId,
        keyframeModel: img.model,
        existingThumbPath: img.filePath,
        existingThumbUrl: img.url,
        restyle: options.restyle,
        audioCue: options.audioCue,
        audioPath: options.audioPath,
        outputPrefix: options.outputPrefix,
        providerAttempts: options.attempts,
      });
    } catch (err: unknown) {
      options.attempts.push(
        `fal.ai (${env.falI2vModel} keyframe fallback): failed (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  return null;
}

/**
 * Priority 3: Replicate (wan-video/wan-2.1-t2v-480p or minimax/video-01)
 */
async function tryReplicateVideo(options: {
  prompt: string;
  keyframePath?: string;
  keyframeUrl?: string;
  keyframeModel?: string;
  durationSec: number;
  aspectRatio: string;
  seed?: number;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  outputPrefix: string;
  attempts: string[];
}): Promise<GeneratedVideoClipResult | null> {
  const env = getEnv();
  if (!env.replicateApiToken || env.replicateApiToken.length <= 6) {
    options.attempts.push('replicate: unconfigured (REPLICATE_API_TOKEN not set)');
    return null;
  }

  const cleanPrompt = sanitizePrompt(options.prompt, 700);
  const ratio = mapDiffusionAspectRatio(options.aspectRatio, ['16:9', '9:16', '1:1']);

  const modelCandidates = options.keyframePath
    ? Array.from(new Set(['minimax/video-01', env.replicateVideoModel, 'wan-video/wan-2.1-t2v-480p']))
    : Array.from(new Set([env.replicateVideoModel, 'wan-video/wan-2.1-t2v-480p', 'minimax/video-01']));

  let keyframeDataUri: string | undefined;
  if (options.keyframePath) {
    keyframeDataUri = await fileToBase64DataUri(options.keyframePath, 1024).catch(() => undefined);
  }

  for (const modelId of modelCandidates) {
    try {
      const cleanModel = modelId.replace(/^\/+|\/+$/g, '');
      const isMinimax = cleanModel.toLowerCase().includes('minimax');
      const input: Record<string, unknown> = isMinimax
        ? {
            prompt: cleanPrompt,
            prompt_optimizer: true,
            ...(keyframeDataUri ? { first_frame_image: keyframeDataUri } : {}),
          }
        : {
            prompt: cleanPrompt,
            aspect_ratio: ratio,
            frames_per_second: 16,
            num_frames: 81,
            sample_steps: 30,
            ...(options.seed !== undefined ? { seed: Math.abs(Math.floor(options.seed)) } : {}),
          };

      const createResp = await fetch(
        `https://api.replicate.com/v1/models/${cleanModel}/predictions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.replicateApiToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ input }),
          signal: AbortSignal.timeout(45_000),
        }
      );

      const createText = await createResp.text();
      if (!createResp.ok) {
        throw new Error(
          `Replicate ${cleanModel} HTTP ${createResp.status}: ${extractErrorDetail(createText)}`
        );
      }

      let pred = JSON.parse(createText) as {
        id?: string;
        status?: string;
        output?: unknown;
        error?: string;
        urls?: { get?: string };
      };

      const pollUrl =
        pred.urls?.get || (pred.id ? `https://api.replicate.com/v1/predictions/${pred.id}` : '');
      const deadline = Date.now() + 360_000;

      while (
        pred.status !== 'succeeded' &&
        pred.status !== 'failed' &&
        pred.status !== 'canceled' &&
        Date.now() < deadline
      ) {
        if (!pollUrl) break;
        await sleepMs(2500);
        const pollResp = await fetch(pollUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${env.replicateApiToken}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(20_000),
        });
        if (!pollResp.ok) continue;
        pred = (await pollResp.json()) as typeof pred;
      }

      if (pred.status !== 'succeeded') {
        throw new Error(
          `Replicate ${cleanModel} ended with status=${pred.status || 'timeout'}: ${pred.error || 'no detail'}`
        );
      }

      let videoUrl = '';
      if (typeof pred.output === 'string') {
        videoUrl = pred.output;
      } else if (Array.isArray(pred.output) && typeof pred.output[0] === 'string') {
        videoUrl = pred.output[0];
      } else if (pred.output && typeof pred.output === 'object') {
        const outObj = pred.output as Record<string, unknown>;
        if (typeof outObj.video === 'string') videoUrl = outObj.video;
        else if (typeof outObj.url === 'string') videoUrl = outObj.url;
      }

      if (!videoUrl || !/^https?:\/\//i.test(videoUrl)) {
        throw new Error(`Replicate ${cleanModel} succeeded without a downloadable video URL`);
      }

      const downloaded = await downloadRemoteVideoToOutputs(
        videoUrl,
        `${options.outputPrefix}_rep`
      );
      const badge = resolveReplicateEngineBadge(cleanModel) as VideoEngineBadge;
      options.attempts.push(`replicate (${cleanModel}): succeeded`);
      return await finalizeDiffusionVideo({
        rawVideoPath: downloaded.filePath,
        renderBackend: badge,
        videoModelAttempted: cleanModel,
        keyframeModel: options.keyframeModel || 'replicate-native',
        existingThumbPath: options.keyframePath,
        existingThumbUrl: options.keyframeUrl,
        restyle: options.restyle,
        audioCue: options.audioCue,
        audioPath: options.audioPath,
        outputPrefix: options.outputPrefix,
        providerAttempts: options.attempts,
      });
    } catch (err: unknown) {
      options.attempts.push(
        `replicate (${modelId}): failed (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  return null;
}

/**
 * 5. Real Multi-Provider Video Diffusion Pipeline:
 *    Priority 1: ComfyUI (COMFYUI_URL — local or Colab T4)
 *    Priority 2: Modal Serverless L4 GPU (MODAL_VIDEO_URL — Lightricks/LTX-Video T2V + I2V)
 *    Priority 3: Fal.ai (FAL_KEY)
 *    Priority 4: Replicate (REPLICATE_API_TOKEN)
 *    Priority 5: Hugging Face ZeroGPU Free Spaces (LTX-Video Distilled / Wan 2.1 — ACTIVE BY DEFAULT)
 *    Priority 6: NVIDIA Hosted Video NIM (NVIDIA_VIDEO_MODEL)
 *    Optional Fallback: Storyboard / Ken Burns Preview Mode (ONLY if allowStaticFallback === true)
 */
export async function generateVideoSegmentFromKeyframe(options: {
  prompt: string;
  keyframePath?: string;
  keyframeUrl?: string;
  keyframeBase64?: string;
  keyframeModel?: string;
  durationSec: number;
  aspectRatio: string;
  resolution: string;
  speedMode?: SpeedMode;
  camera?: CameraMovement;
  motionStrength?: number;
  vfx?: string;
  restyle?: VideoRestyleKey;
  wantAudio?: boolean;
  audioCue?: string;
  audioPath?: string;
  narrationText?: string;
  preferredSpaceId?: string;
  outputPath?: string;
  preferWorldModel?: boolean;
  imageModel?: string;
  seed?: number;
  outputPrefix?: string;
  allowStaticFallback?: boolean;
}): Promise<GeneratedVideoClipResult> {
  const env = getEnv();
  const outputPrefix = options.outputPrefix || 'cinegen';
  const attempts: string[] = [];

  let kfPath = options.keyframePath;
  let kfUrl = options.keyframeUrl;
  let kfBase64 = options.keyframeBase64;
  let kfModel = options.keyframeModel || env.nvidiaImageModel;

  // Priority 1: Local ComfyUI (Wan 2.1 / LTX-Video)
  const comfyResult = await tryComfyUIVideo({
    prompt: options.prompt,
    keyframePath: kfPath,
    keyframeUrl: kfUrl,
    keyframeModel: kfModel,
    durationSec: options.durationSec,
    aspectRatio: options.aspectRatio,
    seed: options.seed,
    restyle: options.restyle,
    audioCue: options.audioCue,
    audioPath: options.audioPath,
    outputPrefix,
    attempts,
  });
  if (comfyResult) return comfyResult;

  // Priority 2: Modal Serverless L4 GPU (Lightricks/LTX-Video T2V + I2V, local ffmpeg/msedge-tts audio)
  const modalResult = await tryModalVideo({
    prompt: options.prompt,
    keyframePath: kfPath,
    keyframeUrl: kfUrl,
    keyframeModel: kfModel,
    durationSec: options.durationSec,
    aspectRatio: options.aspectRatio,
    resolution: options.resolution,
    speedMode: options.speedMode,
    seed: options.seed,
    restyle: options.restyle,
    wantAudio: options.wantAudio,
    audioCue: options.audioCue,
    audioPath: options.audioPath,
    narrationText: options.narrationText,
    outputPath: options.outputPath,
    outputPrefix,
    attempts,
  });
  if (modalResult) return modalResult;

  // Priority 3: Fal.ai (wan-t2v / kling-v1.6 / wan-i2v)
  const falResult = await tryFalVideo({
    prompt: options.prompt,
    keyframePath: kfPath,
    keyframeUrl: kfUrl,
    keyframeModel: kfModel,
    durationSec: options.durationSec,
    aspectRatio: options.aspectRatio,
    resolution: options.resolution,
    seed: options.seed,
    imageModel: options.imageModel,
    restyle: options.restyle,
    audioCue: options.audioCue,
    audioPath: options.audioPath,
    outputPrefix,
    attempts,
  });
  if (falResult) return falResult;

  // Priority 3: Replicate (wan-2.1-t2v-480p / minimax/video-01)
  const replicateResult = await tryReplicateVideo({
    prompt: options.prompt,
    keyframePath: kfPath,
    keyframeUrl: kfUrl,
    keyframeModel: kfModel,
    durationSec: options.durationSec,
    aspectRatio: options.aspectRatio,
    seed: options.seed,
    restyle: options.restyle,
    audioCue: options.audioCue,
    audioPath: options.audioPath,
    outputPrefix,
    attempts,
  });
  if (replicateResult) return replicateResult;

  // Priority 4: Free Hugging Face ZeroGPU Spaces (LTX-2-3 -> ltx-video-distilled -> Fast Wan I2V -> Wan2.1 last resort)
  let hfQuotaError: HfSpacesQuotaError | null = null;
  try {
    const hfResult = await generateVideoViaHfSpaces({
      prompt: sanitizePrompt(options.prompt, 700),
      keyframePath: kfPath,
      keyframeUrl: kfUrl,
      keyframeModel: kfModel,
      durationSec: options.durationSec,
      aspectRatio: options.aspectRatio,
      resolution: options.resolution,
      speedMode: options.speedMode,
      seed: options.seed,
      restyle: options.restyle,
      wantAudio: options.wantAudio,
      audioCue: options.audioCue,
      audioPath: options.audioPath,
      narrationText: options.narrationText,
      preferredSpaceId: options.preferredSpaceId,
      outputPath: options.outputPath,
      outputPrefix,
      attempts,
      ensureKeyframe: async () => {
        if (kfPath && kfUrl) {
          return { filePath: kfPath, url: kfUrl, model: kfModel };
        }
        const img = await generateKeyframeWithHfFallback({
          prompt: options.prompt,
          aspectRatio: options.aspectRatio,
          resolution: options.resolution,
          model: options.imageModel,
          seed: options.seed,
          prefix: 'kf_hf',
          attempts,
        });
        kfPath = img.filePath;
        kfUrl = img.url;
        kfBase64 = img.base64;
        kfModel = img.model;
        return { filePath: img.filePath, url: img.url, model: img.model };
      },
    });
    return {
      filePath: hfResult.filePath,
      url: hfResult.url,
      thumbnailUrl: hfResult.thumbnailUrl,
      thumbnailPath: hfResult.thumbnailPath,
      width: hfResult.width,
      height: hfResult.height,
      duration: hfResult.duration,
      hasAudio: hfResult.hasAudio,
      preservedNativeAudio: hfResult.preservedNativeAudio,
      maxChunkDurationSec: hfResult.maxChunkDurationSec,
      spaceId: hfResult.spaceId,
      renderBackend: hfResult.renderBackend,
      keyframeModel: hfResult.keyframeModel,
      videoModelAttempted: `${hfResult.spaceId}${hfResult.endpoint}`,
      providerAttempts: hfResult.providerAttempts,
    };
  } catch (err: unknown) {
    if (err instanceof HfSpacesQuotaError) {
      hfQuotaError = err;
    } else {
      attempts.push(
        `hf-spaces-free: failed (${err instanceof Error ? err.message : String(err)})`
      );
    }
  }

  // Priority 5: NVIDIA Hosted Video NIM (when enabled on account)
  const videoModel = options.preferWorldModel ? env.nvidiaWorldModel : env.nvidiaVideoModel;
  const allowFallback =
    options.allowStaticFallback !== undefined
      ? options.allowStaticFallback
      : env.allowStaticFfmpegFallback;

  const nvidiaApiKey = getCleanNvidiaApiKey();
  if (nvidiaApiKey.length > 8) {
    if (isNvidiaHostedVideoUnavailable()) {
      attempts.push(
        `nvidia-hosted-video (${videoModel}): skipped (endpoint previously unavailable on account)`
      );
    } else {
      let hasKeyframeReady = Boolean(kfPath);
      if (!kfPath) {
        try {
          const img = await generateKeyframeWithHfFallback({
            prompt: options.prompt,
            aspectRatio: options.aspectRatio,
            resolution: options.resolution,
            model: options.imageModel,
            seed: options.seed,
            prefix: 'kf',
            attempts,
          });
          kfPath = img.filePath;
          kfUrl = img.url;
          kfBase64 = img.base64;
          kfModel = img.model;
          hasKeyframeReady = true;
        } catch (kfErr: unknown) {
          attempts.push(
            `nvidia-hosted-video (${videoModel}): skipped (keyframe synthesis unavailable: ${
              kfErr instanceof Error ? kfErr.message : String(kfErr)
            })`
          );
        }
      } else if (!kfBase64) {
        try {
          const buf = await fsp.readFile(kfPath);
          kfBase64 = buf.toString('base64');
        } catch {
          hasKeyframeReady = false;
        }
      }

      if (hasKeyframeReady && kfBase64) {
        const endpoint = `${env.nvidiaGenaiBaseUrl}/${videoModel}`;
        try {
          const payload: Record<string, unknown> = options.preferWorldModel
            ? {
                prompt: sanitizePrompt(options.prompt, 500),
                image: `data:image/jpeg;base64,${kfBase64.slice(0, 240_000)}`,
              }
            : {
                prompt: sanitizePrompt(options.prompt, 500),
                image: `data:image/jpeg;base64,${kfBase64.slice(0, 240_000)}`,
                seed: options.seed ?? Math.floor(Math.random() * 100000),
              };

          const resp = await fetch(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${nvidiaApiKey}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(25_000),
          });

          if (resp.ok) {
            const ct = resp.headers.get('content-type') || '';
            if (ct.includes('video/mp4')) {
              const buf = Buffer.from(await resp.arrayBuffer());
              const saved = await saveBase64ToOutput(
                `data:video/mp4;base64,${buf.toString('base64')}`,
                `${outputPrefix}_hosted`,
                'mp4'
              );
              recordNvidiaHostedVideoStatus('active');
              attempts.push(`nvidia-hosted-video (${videoModel}): succeeded`);
              return await finalizeDiffusionVideo({
                rawVideoPath: saved.filePath,
                renderBackend: 'nvidia-hosted-video',
                videoModelAttempted: videoModel,
                keyframeModel: kfModel,
                existingThumbPath: kfPath,
                existingThumbUrl: kfUrl,
                restyle: options.restyle,
                audioCue: options.audioCue,
                audioPath: options.audioPath,
                outputPrefix,
                providerAttempts: attempts,
              });
            } else {
              const json = (await resp.json()) as Record<string, unknown>;
              const videoB64 = (json.video as string) || (json.mp4 as string);
              if (typeof videoB64 === 'string' && videoB64.length > 500) {
                const saved = await saveBase64ToOutput(
                  videoB64.startsWith('data:') ? videoB64 : `data:video/mp4;base64,${videoB64}`,
                  `${outputPrefix}_hosted`,
                  'mp4'
                );
                recordNvidiaHostedVideoStatus('active');
                attempts.push(`nvidia-hosted-video (${videoModel}): succeeded`);
                return await finalizeDiffusionVideo({
                  rawVideoPath: saved.filePath,
                  renderBackend: 'nvidia-hosted-video',
                  videoModelAttempted: videoModel,
                  keyframeModel: kfModel,
                  existingThumbPath: kfPath,
                  existingThumbUrl: kfUrl,
                  restyle: options.restyle,
                  audioCue: options.audioCue,
                  audioPath: options.audioPath,
                  outputPrefix,
                  providerAttempts: attempts,
                });
              }
              recordNvidiaHostedVideoStatus('unavailable', 'non-video payload');
              attempts.push(`nvidia-hosted-video (${videoModel}): returned non-video payload`);
            }
          } else {
            const detail = extractErrorDetail(await resp.text());
            recordNvidiaHostedVideoStatus('unavailable', `HTTP ${resp.status}`);
            attempts.push(
              `nvidia-hosted-video (${videoModel}): HTTP ${resp.status}${detail ? ` (${detail})` : ''}`
            );
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'network error';
          recordNvidiaHostedVideoStatus('unavailable', msg);
          attempts.push(`nvidia-hosted-video (${videoModel}): unavailable (${msg})`);
        }
      }
    }
  } else {
    attempts.push('nvidia-hosted-video: unconfigured (NVIDIA_API_KEY not set)');
  }

  // Stop silently faking video with a single frozen image unless explicitly opted into Storyboard Preview Mode
  if (!allowFallback) {
    if (hfQuotaError) {
      throw hfQuotaError;
    }
    throw new VideoDiffusionUnavailableError(attempts, kfUrl);
  }

  // Explicit Storyboard / Ken Burns Preview Mode fallback
  if (!kfPath) {
    const img = await generateKeyframeWithHfFallback({
      prompt: options.prompt,
      aspectRatio: options.aspectRatio,
      resolution: options.resolution,
      model: options.imageModel,
      seed: options.seed,
      prefix: 'kf_sb',
      attempts,
    });
    kfPath = img.filePath;
    kfUrl = img.url;
    kfModel = img.model;
  }

  const synth = await synthesizeMotionClip({
    keyframePath: kfPath,
    durationSec: options.durationSec,
    aspectRatio: options.aspectRatio,
    resolution: options.resolution,
    camera: options.camera || 'slow-push-in',
    motionStrength: options.motionStrength ?? 0.65,
    vfx: options.vfx,
    restyle: options.restyle,
    audioCue: options.audioCue,
    audioPath: options.audioPath,
    outputPrefix,
  });

  return {
    filePath: synth.filePath,
    url: synth.url,
    thumbnailUrl: kfUrl || '',
    thumbnailPath: kfPath,
    width: synth.width,
    height: synth.height,
    duration: synth.duration,
    renderBackend: 'storyboard-preview',
    keyframeModel: kfModel,
    videoModelAttempted: videoModel,
    providerAttempts: attempts,
    fallbackReason: attempts.join(' | '),
  };
}

export interface AgentRenderAction {
  label: string;
  mode: 'video-text' | 'image-generate' | 'world-r2';
  prompt: string;
  model: string;
  aspectRatio: string;
  durationSec: number;
  resolution: string;
  camera: CameraMovement;
  nativeAudio: boolean;
}

/**
 * Conversational Co-Director Agent powered by Nemotron 3.5 + Super VL.
 */
export async function chatWithCoDirector(options: {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  attachments?: ReferenceAttachment[];
  projectMemory?: string;
}): Promise<{
  reply: string;
  model: string;
  renderActions: AgentRenderAction[];
}> {
  const env = getEnv();
  let attachmentContext = '';
  let usedModel = env.nvidiaDirectorModel;

  if (options.attachments && options.attachments.length > 0) {
    const vl = await analyzeReferencesWithSuperVL({
      attachments: options.attachments,
      instruction:
        'Describe the attached reference image(s)/video frame(s) in detail for creative filmmaking direction, lighting, composition, and shot continuity.',
    });
    attachmentContext = vl.summary;
    usedModel = vl.model;
  }

  const systemPrompt = [
    `You are the ${env.appName} Co-Director AI Agent.`,
    'You help filmmakers brainstorm concepts, refine prompts, design multi-shot sequences, plan camera moves, lighting, and sound design.',
    'Always be concise, cinematic, and actionable.',
    'If the user asks for shot ideas, prompts, or concepts they can render, append a JSON block inside ```render-actions ... ``` containing 1 to 3 ready-to-render action objects with keys: label, mode ("video-text"|"image-generate"|"world-r2"), prompt (<= 600 chars), model ("cinegen-v6"|"cinegen-c1"|"cinegen-r2"|"flux.2-klein-4b"), aspectRatio ("16:9"|"9:16"|"21:9"|"1:1"), durationSec (1-15), resolution ("720p"|"1080p"|"4K"), camera ("slow-push-in"|"pull-out"|"handheld-tracking"|"360-orbit"|"aerial-drone"|"low-angle-hero"), nativeAudio (true|false).',
    options.projectMemory ? `Active Project Memory:\n${options.projectMemory}` : '',
    attachmentContext ? `Attached Media Analysis (Super VL):\n${attachmentContext}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const rawReply = await callChatCompletion({
    model: env.nvidiaDirectorModel,
    messages: [
      { role: 'system', content: systemPrompt },
      ...options.messages.slice(-12).map((m) => ({ role: m.role, content: m.content })),
    ],
    temperature: 0.65,
    maxTokens: 1200,
  });

  const renderActions: AgentRenderAction[] = [];
  let cleanReply = rawReply;
  const actionBlock = /```(?:render-actions|json)\s*([\s\S]*?)```/i.exec(rawReply);
  if (actionBlock) {
    try {
      const parsed = JSON.parse(actionBlock[1].trim()) as unknown;
      let list: unknown[] = [];
      if (Array.isArray(parsed)) {
        list = parsed;
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj['render-actions'])) list = obj['render-actions'];
        else if (Array.isArray(obj.renderActions)) list = obj.renderActions;
        else if (typeof obj.prompt === 'string') list = [obj];
      }
      if (list.length > 0) {
        cleanReply = rawReply.replace(actionBlock[0], '').trim();
        for (const item of list.slice(0, 3)) {
          if (item && typeof item === 'object') {
            const o = item as Record<string, unknown>;
            if (typeof o.prompt === 'string' && o.prompt.trim()) {
              renderActions.push({
                label: String(o.label || 'Render Shot'),
                mode: (o.mode as AgentRenderAction['mode']) || 'video-text',
                prompt: sanitizePrompt(o.prompt, 620),
                model: String(o.model || 'cinegen-v6'),
                aspectRatio: String(o.aspectRatio || '16:9'),
                durationSec: Math.max(1, Math.min(15, Number(o.durationSec) || 5)),
                resolution: String(o.resolution || '1080p'),
                camera: (o.camera as CameraMovement) || 'slow-push-in',
                nativeAudio: o.nativeAudio !== false,
              });
            }
          }
        }
      }
    } catch {
      // Ignore malformed action JSON
    }
  }

  return {
    reply: cleanReply || rawReply,
    model: usedModel,
    renderActions,
  };
}
