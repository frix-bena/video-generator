import fsp from 'node:fs/promises';
import {
  getEnv,
  resolveNvidiaImageDimensions,
} from '../config/env.ts';
import {
  type CameraMovement,
  type SubtitleSegment,
  type VideoRestyleKey,
  extractVideoFrames,
  fileToBase64DataUri,
  makeOutputPath,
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

export interface GeneratedVideoClipResult {
  filePath: string;
  url: string;
  thumbnailUrl: string;
  thumbnailPath: string;
  width: number;
  height: number;
  duration: number;
  renderBackend: 'nvidia-hosted-video' | 'nvidia-keyframe+ffmpeg-synthesis';
  keyframeModel: string;
  videoModelAttempted: string;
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

function requireApiKey(): string {
  const { nvidiaApiKey } = getEnv();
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
  camera?: CameraMovement;
  styleNotes?: string;
  visualAnchors?: string;
  projectMemory?: string;
  modelPreset?: string;
}): Promise<DirectorPlan> {
  const env = getEnv();
  const totalDur = Math.max(1, Math.min(15, Math.round(params.durationSec || 5)));
  const desiredShots = params.multiShot ? Math.min(4, Math.max(2, Math.round(totalDur / 3))) : 1;

  const systemPrompt = [
    'You are the Cinegen Studio Film Director.',
    'Output ONLY valid JSON matching this schema:',
    '{"title":"short title","styleNotes":"lighting/lens/color notes","ambientAudioCue":"concise ambient SFX cue","shots":[{"shotNumber":1,"shotType":"Wide Establishing|Medium Action|Close-Up Reaction|Transition Cut","durationSec":5,"camera":"slow-push-in|pull-out|handheld-tracking|360-orbit|pan-left|pan-right|tilt-up|tilt-down|low-angle-hero|aerial-drone|fpv-pov","lightingAndLens":"35mm anamorphic...","keyframePrompt":"vivid visual image prompt <= 620 chars","audioCue":"foley/ambient cue","dialogue":"optional short spoken line","transitionToNext":"cut|dissolve|fade|wipeleft|wiperight|zoomin|whip-pan"}]}',
    'CRITICAL RULES:',
    '- Every keyframePrompt MUST be <= 620 characters, concrete visual imagery, zero "data:" substrings.',
    '- Keep character, outfit, product, and environment strictly consistent across all shots.',
    `- Return exactly ${desiredShots} shot(s) whose durationSec sums to ${totalDur}.`,
  ].join('\n');

  const userParts = [
    `Concept: ${params.prompt}`,
    `Total duration: ${totalDur}s | Mode: ${params.multiShot ? 'Multi-Shot Cinematic Sequence' : 'Single-Shot'}`,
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
      maxTokens: 1300,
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
        durationSec: Math.max(1, Math.min(15, Number(s.durationSec) || Math.round(totalDur / desiredShots))),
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
  if (env.nvidiaApiKey.length > 8) {
    try {
      const audioBuf = await fsp.readFile(options.audioPath);
      const form = new FormData();
      form.append('model', env.nvidiaTranscribeModel);
      form.append('response_format', 'verbose_json');
      form.append('file', new Blob([audioBuf], { type: 'audio/wav' }), 'audio.wav');

      const resp = await fetch(`${env.nvidiaIntegrateBaseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.nvidiaApiKey}`,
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

function buildImagePayload(
  modelId: string,
  cleanPrompt: string,
  width: number,
  height: number,
  seed?: number,
  includeSeedForKlein2: boolean = true
): Record<string, unknown> {
  const lower = modelId.toLowerCase();

  if (lower.includes('flux.2-klein')) {
    const payload: Record<string, unknown> = {
      prompt: cleanPrompt,
      width,
      height,
      steps: 4,
    };
    if (includeSeedForKlein2 && typeof seed === 'number' && Number.isFinite(seed)) {
      payload.seed = Math.abs(Math.floor(seed)) % 2147483647;
    }
    return payload;
  }

  if (lower.includes('flux-3-image-klein') || lower.includes('qwen')) {
    return {
      prompt: cleanPrompt,
      width: 1024,
      height: 1024,
      steps: 25,
      cfg_scale: 3.5,
      samples: 1,
    };
  }

  if (lower.includes('flux.1-schnell')) {
    return {
      prompt: cleanPrompt,
      width,
      height,
      steps: 4,
    };
  }

  return {
    prompt: cleanPrompt,
    width,
    height,
    steps: 25,
    cfg_scale: 3.5,
    samples: 1,
  };
}

function extractBase64Image(data: Record<string, unknown>): string | null {
  const artifacts = data.artifacts as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(artifacts) && typeof artifacts[0]?.base64 === 'string') {
    return artifacts[0].base64;
  }
  const arr = data.data as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(arr) && typeof arr[0]?.b64_json === 'string') {
    return arr[0].b64_json;
  }
  if (Array.isArray(arr) && typeof arr[0]?.base64 === 'string') {
    return arr[0].base64;
  }
  if (typeof data.image === 'string') {
    return data.image;
  }
  if (data.image && typeof data.image === 'object') {
    const imgObj = data.image as Record<string, unknown>;
    if (typeof imgObj.base64 === 'string') return imgObj.base64;
    if (typeof imgObj.b64_json === 'string') return imgObj.b64_json;
  }
  const images = data.images as Array<unknown> | undefined;
  if (Array.isArray(images) && typeof images[0] === 'string') {
    return images[0];
  }
  return null;
}

/**
 * 4. Keyframe & Image Generation with strict schema validation + fallback cascade
 */
export async function generateNvidiaImage(options: {
  prompt: string;
  aspectRatio?: string;
  model?: string;
  seed?: number;
  prefix?: string;
}): Promise<GeneratedImageResult> {
  const env = getEnv();
  const apiKey = requireApiKey();
  const sanitizedPrompt = sanitizePrompt(options.prompt, MAX_IMAGE_PROMPT_CHARS);
  const { width, height } = resolveNvidiaImageDimensions(options.aspectRatio || '16:9');

  // Map friendly UI aliases to exact NVIDIA model IDs
  const aliasMap: Record<string, string> = {
    'flux.2-klein-4b': 'black-forest-labs/flux.2-klein-4b',
    'flux-3-image-klein': 'black-forest-labs/flux-3-image-klein',
    'qwen-image': 'qwen/qwen-image',
    'flux.1-schnell': 'black-forest-labs/flux.1-schnell',
  };
  const requested = options.model ? aliasMap[options.model] || options.model : env.nvidiaImageModel;

  const candidates = Array.from(
    new Set([requested, env.nvidiaImageModel, ...env.nvidiaImageFallbackModels].filter(Boolean))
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

      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const rawB64 = extractBase64Image(parsed);
      if (!rawB64) {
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

      // Guarantee real PNG output in outputs/ even when upstream NIM returns JPEG bytes
      if (isJpeg) {
        const pngOut = makeOutputPath(options.prefix || 'img', 'png');
        await runFfmpeg(['-i', savedRaw.filePath, '-frames:v', '1', pngOut.filePath]);
        await fsp.unlink(savedRaw.filePath).catch(() => {});
        finalPath = pngOut.filePath;
        finalUrl = pngOut.url;
        finalMime = 'image/png';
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
 * 5. Hosted Video (Wan 2.2 / Cosmos World) + Resilient Local FFmpeg Synthesis Fallback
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
  camera?: CameraMovement;
  motionStrength?: number;
  vfx?: string;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  preferWorldModel?: boolean;
  imageModel?: string;
  seed?: number;
  outputPrefix?: string;
}): Promise<GeneratedVideoClipResult> {
  const env = getEnv();
  const apiKey = requireApiKey();

  let kfPath = options.keyframePath;
  let kfUrl = options.keyframeUrl;
  let kfBase64 = options.keyframeBase64;
  let kfModel = options.keyframeModel || env.nvidiaImageModel;

  if (!kfPath) {
    const img = await generateNvidiaImage({
      prompt: options.prompt,
      aspectRatio: options.aspectRatio,
      model: options.imageModel,
      seed: options.seed,
      prefix: 'kf',
    });
    kfPath = img.filePath;
    kfUrl = img.url;
    kfBase64 = img.base64;
    kfModel = img.model;
  } else if (!kfBase64) {
    const buf = await fsp.readFile(kfPath);
    kfBase64 = buf.toString('base64');
  }

  const videoModel = options.preferWorldModel ? env.nvidiaWorldModel : env.nvidiaVideoModel;
  const endpoint = `${env.nvidiaGenaiBaseUrl}/${videoModel}`;
  let fallbackReason: string | undefined;

  // Try hosted NVIDIA video model first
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
        Authorization: `Bearer ${apiKey}`,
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
          options.outputPrefix || 'hosted_vid',
          'mp4'
        );
        const info = await probeMedia(saved.filePath);
        return {
          filePath: saved.filePath,
          url: saved.url,
          thumbnailUrl: kfUrl || '',
          thumbnailPath: kfPath,
          width: info.width,
          height: info.height,
          duration: info.duration,
          renderBackend: 'nvidia-hosted-video',
          keyframeModel: kfModel,
          videoModelAttempted: videoModel,
        };
      } else {
        const json = (await resp.json()) as Record<string, unknown>;
        const videoB64 = (json.video as string) || (json.mp4 as string);
        if (typeof videoB64 === 'string' && videoB64.length > 500) {
          const saved = await saveBase64ToOutput(
            videoB64.startsWith('data:') ? videoB64 : `data:video/mp4;base64,${videoB64}`,
            options.outputPrefix || 'hosted_vid',
            'mp4'
          );
          const info = await probeMedia(saved.filePath);
          return {
            filePath: saved.filePath,
            url: saved.url,
            thumbnailUrl: kfUrl || '',
            thumbnailPath: kfPath,
            width: info.width,
            height: info.height,
            duration: info.duration,
            renderBackend: 'nvidia-hosted-video',
            keyframeModel: kfModel,
            videoModelAttempted: videoModel,
          };
        }
        fallbackReason = `${videoModel} returned non-video payload; synthesized via FFmpeg`;
      }
    } else {
      const detail = extractErrorDetail(await resp.text());
      fallbackReason = `${videoModel} HTTP ${resp.status}${detail ? ` (${detail})` : ''}`;
    }
  } catch (err: unknown) {
    fallbackReason = `${videoModel} unavailable (${err instanceof Error ? err.message : 'network'})`;
  }

  // Seamless high-bitrate libx264 FFmpeg synthesis from the real NVIDIA keyframe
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
    outputPrefix: options.outputPrefix || 'cinegen',
  });

  return {
    filePath: synth.filePath,
    url: synth.url,
    thumbnailUrl: kfUrl || '',
    thumbnailPath: kfPath,
    width: synth.width,
    height: synth.height,
    duration: synth.duration,
    renderBackend: 'nvidia-keyframe+ffmpeg-synthesis',
    keyframeModel: kfModel,
    videoModelAttempted: videoModel,
    fallbackReason,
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
