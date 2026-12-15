import crypto from 'node:crypto';
import {
  type CameraMovement,
  concatClipsSeamless,
  filePathToOutputUrl,
  resolveMediaToLocalFile,
} from './ffmpegStudio.ts';
import {
  analyzeReferencesWithSuperVL,
  generateKeyframeWithHfFallback,
  generateVideoSegmentFromKeyframe,
  sanitizePrompt,
} from './nvidiaClient.ts';

export type WorldActionKey =
  | 'forward'
  | 'backward'
  | 'left'
  | 'right'
  | 'orbit-left'
  | 'orbit-right'
  | 'look-up'
  | 'look-down'
  | 'mutate';

export interface WorldR2StepRecord {
  stepIndex: number;
  action: WorldActionKey;
  mutationPrompt?: string;
  resolvedPrompt: string;
  clipUrl: string;
  clipPath: string;
  frameUrl: string;
  framePath: string;
  durationSec: number;
  renderBackend: string;
  createdAt: string;
}

export interface WorldR2Session {
  sessionId: string;
  worldPrompt: string;
  worldStateSummary: string;
  aspectRatio: string;
  resolution: string;
  ambientAudio: boolean;
  steps: WorldR2StepRecord[];
  createdAt: string;
  updatedAt: string;
}

const ACTION_CAMERA_MAP: Record<WorldActionKey, { camera: CameraMovement; desc: string }> = {
  forward: { camera: 'fpv-pov', desc: 'advancing forward deeper into the environment, new foreground detail revealed' },
  backward: { camera: 'pull-out', desc: 'stepping backward to reveal a wider expanse of the surrounding world' },
  left: { camera: 'pan-left', desc: 'strafing and turning left to uncover the scene to the left' },
  right: { camera: 'pan-right', desc: 'strafing and turning right to uncover the scene to the right' },
  'orbit-left': { camera: '360-orbit', desc: 'orbiting counter-clockwise smoothly around the central focal point' },
  'orbit-right': { camera: '360-orbit', desc: 'orbiting clockwise smoothly around the central focal point' },
  'look-up': { camera: 'tilt-up', desc: 'tilting camera upward toward the sky, ceiling, and towering structures' },
  'look-down': { camera: 'tilt-down', desc: 'tilting camera downward toward the ground textures and pathways' },
  mutate: { camera: 'slow-push-in', desc: 'real-time environmental transformation in the exact same location' },
};

class WorldR2Engine {
  private sessions = new Map<string, WorldR2Session>();

  public getSession(sessionId: string): WorldR2Session | undefined {
    return this.sessions.get(sessionId);
  }

  public listSessions(): WorldR2Session[] {
    return Array.from(this.sessions.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  public async startSession(params: {
    prompt: string;
    seedImage?: string;
    aspectRatio?: string;
    resolution?: string;
    ambientAudio?: boolean;
    stepDurationSec?: number;
    allowStaticFallback?: boolean;
  }): Promise<WorldR2Session> {
    const sessionId = `r2_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const aspectRatio = params.aspectRatio || '16:9';
    const resolution = params.resolution || '720p';
    const ambientAudio = params.ambientAudio !== false;
    const stepDurationSec = Math.max(2, Math.min(8, Number(params.stepDurationSec) || 3));

    let initFramePath: string | undefined;
    let initFrameUrl: string | undefined;
    let worldStateSummary = params.prompt.trim();

    if (params.seedImage) {
      initFramePath = await resolveMediaToLocalFile(params.seedImage, 'r2_seed', 'png');
      initFrameUrl = filePathToOutputUrl(initFramePath);
      try {
        const vl = await analyzeReferencesWithSuperVL({
          attachments: [{ role: 'environment', filePath: initFramePath }],
          instruction: `Describe this starting interactive world scene concisely for real-time spatial exploration. User direction: ${params.prompt}`,
        });
        if (vl.summary) {
          worldStateSummary = `${params.prompt}. Scene anchors: ${vl.summary}`;
        }
      } catch {
        // Continue with user prompt
      }
    } else {
      const img = await generateKeyframeWithHfFallback({
        prompt: sanitizePrompt(
          `First-person interactive 3D world view, rich spatial depth, photorealistic real-time simulation: ${params.prompt}`,
          720
        ),
        aspectRatio,
        resolution,
        prefix: 'r2_frame0',
      });
      initFramePath = img.filePath;
      initFrameUrl = img.url;
    }

    const clip = await generateVideoSegmentFromKeyframe({
      prompt: worldStateSummary,
      keyframePath: initFramePath,
      keyframeUrl: initFrameUrl,
      durationSec: stepDurationSec,
      aspectRatio,
      resolution,
      camera: 'slow-push-in',
      motionStrength: 0.7,
      audioCue: ambientAudio ? worldStateSummary : undefined,
      preferWorldModel: true,
      outputPrefix: `r2_${sessionId}_s0`,
      allowStaticFallback: params.allowStaticFallback,
    });

    const now = new Date().toISOString();
    const session: WorldR2Session = {
      sessionId,
      worldPrompt: params.prompt.trim(),
      worldStateSummary,
      aspectRatio,
      resolution,
      ambientAudio,
      steps: [
        {
          stepIndex: 0,
          action: 'forward',
          resolvedPrompt: worldStateSummary,
          clipUrl: clip.url,
          clipPath: clip.filePath,
          frameUrl: clip.thumbnailUrl || initFrameUrl || '',
          framePath: clip.thumbnailPath,
          durationSec: clip.duration,
          renderBackend: clip.renderBackend,
          createdAt: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  public async stepSession(params: {
    sessionId: string;
    action: WorldActionKey;
    mutationPrompt?: string;
    stepDurationSec?: number;
    allowStaticFallback?: boolean;
  }): Promise<{ session: WorldR2Session; step: WorldR2StepRecord }> {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Cinegen R2 session not found: ${params.sessionId}`);
    }

    const action = params.action || 'forward';
    const meta = ACTION_CAMERA_MAP[action] || ACTION_CAMERA_MAP.forward;
    const stepDurationSec = Math.max(2, Math.min(8, Number(params.stepDurationSec) || 3));
    const stepIndex = session.steps.length;

    if (params.mutationPrompt && params.mutationPrompt.trim()) {
      session.worldStateSummary = sanitizePrompt(
        `${session.worldPrompt}. Active world state: ${params.mutationPrompt.trim()}`,
        520
      );
    }

    const nextPrompt = sanitizePrompt(
      `${session.worldStateSummary}. Camera action: ${meta.desc}. ${
        params.mutationPrompt ? `Immediate live change: ${params.mutationPrompt}.` : ''
      } Photorealistic continuous first-person world simulation, consistent lighting and architecture.`,
      720
    );

    const frame = await generateKeyframeWithHfFallback({
      prompt: nextPrompt,
      aspectRatio: session.aspectRatio,
      resolution: session.resolution,
      prefix: `r2_${session.sessionId}_f${stepIndex}`,
    });

    const clip = await generateVideoSegmentFromKeyframe({
      prompt: nextPrompt,
      keyframePath: frame.filePath,
      keyframeUrl: frame.url,
      keyframeBase64: frame.base64,
      keyframeModel: frame.model,
      durationSec: stepDurationSec,
      aspectRatio: session.aspectRatio,
      resolution: session.resolution,
      camera: meta.camera,
      motionStrength: 0.78,
      audioCue: session.ambientAudio ? nextPrompt : undefined,
      preferWorldModel: true,
      outputPrefix: `r2_${session.sessionId}_s${stepIndex}`,
      allowStaticFallback: params.allowStaticFallback,
    });

    const now = new Date().toISOString();
    const record: WorldR2StepRecord = {
      stepIndex,
      action,
      mutationPrompt: params.mutationPrompt?.trim() || undefined,
      resolvedPrompt: nextPrompt,
      clipUrl: clip.url,
      clipPath: clip.filePath,
      frameUrl: frame.url,
      framePath: frame.filePath,
      durationSec: clip.duration,
      renderBackend: clip.renderBackend,
      createdAt: now,
    };

    session.steps.push(record);
    session.updatedAt = now;
    return { session, step: record };
  }

  public async exportSession(
    sessionId: string,
    resolutionOverride?: string
  ): Promise<{
    filePath: string;
    url: string;
    thumbnailUrl: string;
    duration: number;
    width: number;
    height: number;
    stepCount: number;
  }> {
    const session = this.sessions.get(sessionId);
    if (!session || session.steps.length === 0) {
      throw new Error(`Cinegen R2 session not found or has no recorded steps: ${sessionId}`);
    }

    const clipPaths = session.steps.map((s) => s.clipPath);
    const merged = await concatClipsSeamless(
      clipPaths,
      session.aspectRatio,
      resolutionOverride || session.resolution,
      `r2_export_${sessionId}`
    );

    return {
      filePath: merged.filePath,
      url: merged.url,
      thumbnailUrl: session.steps[0].frameUrl,
      duration: merged.duration,
      width: merged.width,
      height: merged.height,
      stepCount: session.steps.length,
    };
  }
}

export const worldR2Engine = new WorldR2Engine();
