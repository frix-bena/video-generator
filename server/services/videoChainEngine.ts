import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getEnv } from '../config/env.ts';
import {
  type CameraMovement,
  type SpeedMode,
  type VideoRestyleKey,
  concatClipsFastCopy,
  extractLastFrame,
  extractVideoFrames,
  filePathToOutputUrl,
  muxAudioOntoVideo,
  normalizeVideoClipFast,
  probeMedia,
  stitchClipsWithXfade,
  synthesizeLocalAudioBed,
  trimVideoToDuration,
} from './ffmpegStudio.ts';
import { HfSpacesQuotaError, getSpaceMaxDurationSec } from './hfSpacesVideo.ts';
import {
  type DirectorPlan,
  type VideoEngineBadge,
  generateVideoSegmentFromKeyframe,
  planDirectorShots,
  sanitizePrompt,
} from './nvidiaClient.ts';

export interface ChainedClipRecord {
  index: number;
  filePath: string;
  url: string;
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  preservedNativeAudio: boolean;
  renderBackend: VideoEngineBadge;
  spaceId?: string;
}

export interface VideoChainCheckpoint {
  jobId: string;
  filmDir: string;
  mode: 'text' | 'image';
  prompt: string;
  requestedDuration: number;
  aspectRatio: string;
  resolution: string;
  speedMode: SpeedMode;
  camera: CameraMovement;
  motionStrength?: number;
  multiShot: boolean;
  nativeAudio: boolean;
  vfx?: string;
  restyle?: VideoRestyleKey;
  styleNotes?: string;
  visualAnchors?: string;
  projectMemory?: string;
  model: string;
  imageModel?: string;
  initialImagePath?: string;
  initialImageUrl?: string;
  allowStaticFallback: boolean;
  plan: DirectorPlan;
  preferredSpaceId?: string;
  renderBackend: VideoEngineBadge;
  spaceMaxSeconds: number;
  clips: ChainedClipRecord[];
  accumulatedDuration: number;
  resumable: boolean;
  partial: boolean;
  statusNote?: string;
  finalOutputPath?: string;
  finalOutputUrl?: string;
  updatedAt: string;
}

export interface VideoChainRequest {
  jobId: string;
  filmSubdir?: string;
  mode: 'text' | 'image';
  prompt: string;
  requestedDuration: number;
  aspectRatio: string;
  resolution: string;
  speedMode: SpeedMode;
  camera: CameraMovement;
  motionStrength?: number;
  multiShot: boolean;
  nativeAudio: boolean;
  vfx?: string;
  restyle?: VideoRestyleKey;
  styleNotes?: string;
  visualAnchors?: string;
  projectMemory?: string;
  model: string;
  imageModel?: string;
  initialImagePath?: string;
  initialImageUrl?: string;
  allowStaticFallback: boolean;
  report: (progress: number, stage: string, extra?: Record<string, unknown>) => void;
  progressStart?: number;
  progressSpan?: number;
}

export interface VideoChainResult {
  filePath: string;
  url: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
  audioCodec?: string;
  renderBackend: VideoEngineBadge;
  spaceId?: string;
  plan: DirectorPlan;
  clips: ChainedClipRecord[];
  filmDir: string;
  partial: boolean;
  resumable: boolean;
  statusNote?: string;
  completedDuration: number;
  requestedDuration: number;
  renderTimeSec: number;
  providerAttempts: string[];
}

export function getFilmDir(jobId: string, subdir?: string): string {
  const env = getEnv();
  const folder = subdir ? `${jobId}_${subdir}` : jobId;
  return path.join(env.outputDir, 'films', folder);
}

export function getCheckpointPath(filmDir: string): string {
  return path.join(filmDir, 'checkpoint.json');
}

export async function loadChainCheckpoint(jobId: string): Promise<VideoChainCheckpoint | null> {
  const filmDir = getFilmDir(jobId);
  const cpPath = getCheckpointPath(filmDir);
  if (!fs.existsSync(cpPath)) return null;
  try {
    const raw = await fsp.readFile(cpPath, 'utf8');
    return JSON.parse(raw) as VideoChainCheckpoint;
  } catch {
    return null;
  }
}

async function saveChainCheckpoint(cp: VideoChainCheckpoint): Promise<void> {
  fs.mkdirSync(cp.filmDir, { recursive: true });
  const cpPath = getCheckpointPath(cp.filmDir);
  cp.updatedAt = new Date().toISOString();
  const tmp = `${cpPath}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(cp, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, cpPath);
}

function isQuotaError(err: unknown): boolean {
  if (err instanceof HfSpacesQuotaError) return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('zerogpu') ||
    msg.includes('gpu quota') ||
    msg.includes('daily quota') ||
    msg.includes('exceeded your') ||
    msg.includes('hf_zerogpu_quota_exceeded')
  );
}

function estimateClipBeatCount(requestedDuration: number, speedMode: SpeedMode = 'turbo'): number {
  const env = getEnv();
  const maxSeg =
    !env.comfyuiUrl && /^https?:\/\//i.test(env.modalVideoUrl)
      ? 5
      : getSpaceMaxDurationSec(undefined, speedMode);
  if (requestedDuration <= maxSeg) return 1;
  return Math.max(2, Math.min(24, Math.ceil(requestedDuration / Math.max(4, maxSeg))));
}

/**
 * Executes a full or resumed chained video generation pipeline:
 * 1. Plans all beats upfront in ONE single Nemotron director call (zero per-clip LLM delays).
 * 2. Loops while `accumulatedDuration < requestedDuration - 0.5`:
 *    - Extracts exact last frame (`ffmpeg -sseof -0.1`) for I2V continuation.
 *    - Renders the next segment on the fastest distilled ZeroGPU Space (`LTX-2-3` -> `ltx-video-distilled` -> fast Wan I2V).
 *    - Saves each clip to `outputs/films/<jobId>/clip_00N.mp4` and checkpoints progress.
 *    - Emits live SSE progress (`Clip X/Y • A.As / B.Bs rendered`).
 *    - If ZeroGPU daily quota hits mid-chain after >= 1 clip, stitches & returns completed clips with `resumable: true`.
 * 3. Concatenates with `-f concat -safe 0 -c copy`, trims cleanly to `requestedDuration` (+/- 0.5s),
 *    and verifies duration + AAC audio via `ffprobe`.
 */
export async function runVideoChain(
  req: VideoChainRequest,
  existingCheckpoint?: VideoChainCheckpoint
): Promise<VideoChainResult> {
  const startedAt = Date.now();
  const filmDir = existingCheckpoint?.filmDir || getFilmDir(req.jobId, req.filmSubdir);
  fs.mkdirSync(filmDir, { recursive: true });

  const progressStart = req.progressStart ?? 5;
  const progressSpan = req.progressSpan ?? 90;
  const mapPct = (frac: number) =>
    Math.min(98, Math.max(progressStart, Math.round(progressStart + frac * progressSpan)));

  const requestedDuration = Math.max(1, Math.min(180, Number(req.requestedDuration) || 5));
  const speedMode: SpeedMode = req.speedMode === 'quality' ? 'quality' : 'turbo';

  // Step 1: Plan ALL beats upfront in ONE single Nemotron 3.5 Lightning director call
  let plan: DirectorPlan;
  if (existingCheckpoint?.plan?.shots?.length) {
    plan = existingCheckpoint.plan;
  } else {
    const desiredBeats = req.multiShot
      ? Math.max(2, estimateClipBeatCount(requestedDuration, speedMode))
      : estimateClipBeatCount(requestedDuration, speedMode);
    req.report(
      mapPct(0.04),
      `Planning ${desiredBeats} cinematic beat${desiredBeats > 1 ? 's' : ''} upfront with Nemotron 3.5 Director...`
    );
    plan = await planDirectorShots({
      prompt: req.prompt,
      durationSec: requestedDuration,
      multiShot: req.multiShot,
      desiredShotCount: desiredBeats,
      camera: req.camera,
      styleNotes: [req.styleNotes, req.vfx ? `VFX: ${req.vfx}` : ''].filter(Boolean).join('. '),
      visualAnchors: req.visualAnchors,
      projectMemory: req.projectMemory,
      modelPreset: req.model,
    });
  }

  // Reload any already-saved clips from checkpoint and verify actual durations via ffprobe
  const completedClips: ChainedClipRecord[] = [];
  if (existingCheckpoint?.clips?.length) {
    for (const c of existingCheckpoint.clips) {
      if (c.filePath && fs.existsSync(c.filePath)) {
        try {
          const info = await probeMedia(c.filePath);
          completedClips.push({
            ...c,
            duration: info.duration,
            width: info.width,
            height: info.height,
            hasAudio: info.hasAudio,
          });
        } catch {
          // Skip unreadable clip
        }
      }
    }
  }

  let accumulatedDuration = completedClips.reduce((sum, c) => sum + c.duration, 0);
  const env = getEnv();
  const modalPrimary = !env.comfyuiUrl && /^https?:\/\//i.test(env.modalVideoUrl);
  let preferredSpaceId = existingCheckpoint?.preferredSpaceId;
  let renderBackend: VideoEngineBadge =
    existingCheckpoint?.renderBackend || (modalPrimary ? 'modal-ltx-video' : 'ltx-2-3');
  let spaceMaxSeconds =
    existingCheckpoint?.spaceMaxSeconds ||
    (modalPrimary ? 5 : getSpaceMaxDurationSec(preferredSpaceId, speedMode));
  const providerAttempts: string[] = [];

  const checkpoint: VideoChainCheckpoint = {
    jobId: req.jobId,
    filmDir,
    mode: req.mode,
    prompt: req.prompt,
    requestedDuration,
    aspectRatio: req.aspectRatio,
    resolution: req.resolution,
    speedMode,
    camera: req.camera,
    motionStrength: req.motionStrength,
    multiShot: req.multiShot,
    nativeAudio: req.nativeAudio,
    vfx: req.vfx,
    restyle: req.restyle,
    styleNotes: req.styleNotes,
    visualAnchors: req.visualAnchors,
    projectMemory: req.projectMemory,
    model: req.model,
    imageModel: req.imageModel,
    initialImagePath: req.initialImagePath,
    initialImageUrl: req.initialImageUrl,
    allowStaticFallback: req.allowStaticFallback,
    plan,
    preferredSpaceId,
    renderBackend,
    spaceMaxSeconds,
    clips: completedClips,
    accumulatedDuration,
    resumable: false,
    partial: false,
    updatedAt: new Date().toISOString(),
  };

  await saveChainCheckpoint(checkpoint);

  let primaryThumbUrl = req.initialImageUrl || '';
  let quotaInterrupted = false;
  let quotaDetail = '';

  const maxClips = Math.max(4, Math.ceil(requestedDuration / 2) + 4);

  // Step 2: Chain clips until accumulatedDuration >= requestedDuration - 0.5
  while (accumulatedDuration < requestedDuration - 0.5 && completedClips.length < maxClips) {
    const clipNumber = completedClips.length + 1;
    const remainingTotal = Math.max(1, requestedDuration - accumulatedDuration);
    const segmentTargetSec = Math.min(spaceMaxSeconds, remainingTotal);
    const estRemainingClips = Math.max(1, Math.ceil(remainingTotal / Math.max(3, spaceMaxSeconds)));
    const estTotalClips = completedClips.length + estRemainingClips;

    const fracBefore = Math.min(0.88, 0.08 + (accumulatedDuration / requestedDuration) * 0.8);
    req.report(
      mapPct(fracBefore),
      `Clip ${clipNumber}/${estTotalClips} • ${accumulatedDuration.toFixed(1)}s / ${requestedDuration.toFixed(
        1
      )}s rendered`,
      {
        filmDir,
        completedClips: completedClips.length,
        estimatedTotalClips: estTotalClips,
        accumulatedDuration: Number(accumulatedDuration.toFixed(2)),
        requestedDuration,
      }
    );

    // Extract exact last frame of the latest clip for I2V continuation
    let keyframePath: string | undefined;
    let keyframeUrl: string | undefined;
    if (completedClips.length > 0) {
      const latestClip = completedClips[completedClips.length - 1];
      const lastFrameDest = path.join(filmDir, `last_frame_${String(clipNumber).padStart(3, '0')}.png`);
      const extracted = await extractLastFrame(latestClip.filePath, lastFrameDest);
      keyframePath = extracted.filePath;
      keyframeUrl = extracted.url;
    } else if (req.mode === 'image' && req.initialImagePath) {
      keyframePath = req.initialImagePath;
      keyframeUrl = req.initialImageUrl;
    }

    const beatIndex = Math.min(clipNumber - 1, Math.max(0, plan.shots.length - 1));
    const beat = plan.shots[beatIndex];
    const beatPrompt =
      clipNumber === 1
        ? beat?.keyframePrompt || req.prompt
        : sanitizePrompt(
            `Smooth seamless continuation from previous frame: ${beat?.keyframePrompt || req.prompt}`,
            680
          );

    const clipFilename = `clip_${String(clipNumber).padStart(3, '0')}.mp4`;
    const clipDestPath = path.join(filmDir, clipFilename);

    try {
      const rendered = await generateVideoSegmentFromKeyframe({
        prompt: beatPrompt,
        keyframePath,
        keyframeUrl,
        durationSec: segmentTargetSec,
        aspectRatio: req.aspectRatio,
        resolution: req.resolution,
        speedMode,
        camera: beat?.camera || req.camera,
        motionStrength: req.motionStrength,
        vfx: req.vfx,
        restyle: req.restyle,
        wantAudio: req.nativeAudio,
        audioCue: req.nativeAudio
          ? beat?.audioCue || plan.ambientAudioCue || req.prompt
          : undefined,
        narrationText: req.nativeAudio ? beat?.dialogue : undefined,
        preferredSpaceId,
        outputPath: clipDestPath,
        imageModel: req.imageModel,
        outputPrefix: `film_${req.jobId}_c${clipNumber}`,
        allowStaticFallback: req.allowStaticFallback,
      });

      if (rendered.providerAttempts?.length) {
        providerAttempts.push(...rendered.providerAttempts);
      }

      // Guarantee clip is normalized & saved at outputs/films/<jobId>/clip_00N.mp4
      let finalClipPath = rendered.filePath;
      if (path.resolve(finalClipPath) !== path.resolve(clipDestPath)) {
        const norm = await normalizeVideoClipFast({
          inputPath: finalClipPath,
          outputPath: clipDestPath,
          aspectRatio: req.aspectRatio,
          resolution: req.resolution,
          speedMode,
          wantAudio: req.nativeAudio,
          audioCue: req.nativeAudio ? beat?.audioCue || plan.ambientAudioCue || req.prompt : undefined,
        });
        finalClipPath = norm.filePath;
      }

      // Measure actual rendered clip duration with ffprobe
      const probed = await probeMedia(finalClipPath);
      const clipRecord: ChainedClipRecord = {
        index: clipNumber,
        filePath: finalClipPath,
        url: filePathToOutputUrl(finalClipPath),
        duration: probed.duration,
        width: probed.width,
        height: probed.height,
        hasAudio: probed.hasAudio,
        preservedNativeAudio: Boolean(rendered.preservedNativeAudio),
        renderBackend: rendered.renderBackend,
        spaceId: rendered.spaceId,
      };

      completedClips.push(clipRecord);
      accumulatedDuration += probed.duration;
      renderBackend = rendered.renderBackend;
      if (rendered.spaceId) {
        preferredSpaceId = rendered.spaceId;
      }
      if (rendered.maxChunkDurationSec && rendered.maxChunkDurationSec > 0) {
        spaceMaxSeconds = rendered.maxChunkDurationSec;
      }
      if (!primaryThumbUrl && rendered.thumbnailUrl) {
        primaryThumbUrl = rendered.thumbnailUrl;
      }

      checkpoint.clips = completedClips;
      checkpoint.accumulatedDuration = accumulatedDuration;
      checkpoint.preferredSpaceId = preferredSpaceId;
      checkpoint.renderBackend = renderBackend;
      checkpoint.spaceMaxSeconds = spaceMaxSeconds;
      await saveChainCheckpoint(checkpoint);

      const newEstTotal =
        accumulatedDuration >= requestedDuration - 0.5
          ? completedClips.length
          : completedClips.length +
            Math.max(1, Math.ceil((requestedDuration - accumulatedDuration) / Math.max(3, spaceMaxSeconds)));

      const fracAfter = Math.min(0.9, 0.08 + (accumulatedDuration / requestedDuration) * 0.82);
      req.report(
        mapPct(fracAfter),
        `Clip ${completedClips.length}/${newEstTotal} • ${accumulatedDuration.toFixed(
          1
        )}s / ${requestedDuration.toFixed(1)}s rendered`,
        {
          filmDir,
          completedClips: completedClips.length,
          estimatedTotalClips: newEstTotal,
          accumulatedDuration: Number(accumulatedDuration.toFixed(2)),
          requestedDuration,
          renderBackend,
          spaceId: preferredSpaceId,
        }
      );
    } catch (err: unknown) {
      if (isQuotaError(err) && completedClips.length >= 1) {
        quotaInterrupted = true;
        quotaDetail = err instanceof Error ? err.message : String(err);
        break;
      }
      throw err;
    }
  }

  if (completedClips.length === 0) {
    throw new Error('No video clips were rendered.');
  }

  // Step 3: Stitch completed clips (using fast `-f concat -safe 0 -c copy` whenever no crossfades are needed)
  req.report(
    mapPct(0.92),
    completedClips.length > 1
      ? `Stitching ${completedClips.length} clips (${accumulatedDuration.toFixed(1)}s) with fast copy concat...`
      : 'Finalizing rendered video...'
  );

  const clipPaths = completedClips.map((c) => c.filePath);
  const useXfade =
    req.multiShot &&
    !quotaInterrupted &&
    clipPaths.length > 1 &&
    clipPaths.length <= 6 &&
    plan.shots.slice(0, clipPaths.length - 1).some((s) => s.transitionToNext && s.transitionToNext !== 'cut');

  let stitchedPath: string;
  if (clipPaths.length === 1) {
    stitchedPath = clipPaths[0];
  } else if (useXfade) {
    const xfade = await stitchClipsWithXfade(
      clipPaths,
      plan.shots.slice(0, clipPaths.length - 1).map((s) => s.transitionToNext),
      req.aspectRatio,
      req.resolution,
      `chain_${req.jobId}`
    );
    stitchedPath = xfade.filePath;
  } else {
    const fast = await concatClipsFastCopy(clipPaths, `chain_${req.jobId}`, speedMode);
    stitchedPath = fast.filePath;
  }

  // Step 4: Trim final stitched video cleanly to requestedDuration (+/- 0.5s) unless partial quota pause
  let finalPath = stitchedPath;
  if (!quotaInterrupted) {
    const trimmed = await trimVideoToDuration(
      stitchedPath,
      requestedDuration,
      `final_${req.jobId}`,
      speedMode
    );
    if (trimmed.filePath !== stitchedPath && stitchedPath !== clipPaths[0]) {
      await fsp.unlink(stitchedPath).catch(() => {});
    }
    finalPath = trimmed.filePath;
  }

  // Step 5: Verify final MP4 with ffprobe & guarantee AAC audio stream when nativeAudio is enabled
  let finalInfo = await probeMedia(finalPath);
  if (req.nativeAudio && !finalInfo.hasAudio) {
    let tempBedPath: string | undefined;
    try {
      const bed = await synthesizeLocalAudioBed({
        cuePrompt: plan.ambientAudioCue || req.prompt,
        durationSec: Math.max(1, finalInfo.duration),
      });
      tempBedPath = bed.filePath;
      const muxed = await muxAudioOntoVideo({
        videoPath: finalPath,
        audioPath: bed.filePath,
        mixOriginal: false,
        outputPrefix: `final_av_${req.jobId}`,
      });
      if (finalPath !== clipPaths[0]) {
        await fsp.unlink(finalPath).catch(() => {});
      }
      finalPath = muxed.filePath;
      finalInfo = await probeMedia(finalPath);
    } catch {
      // Non-fatal
    } finally {
      if (tempBedPath) {
        await fsp.unlink(tempBedPath).catch(() => {});
      }
    }
  }

  if (!primaryThumbUrl) {
    try {
      const frames = await extractVideoFrames(finalPath, 1);
      if (frames[0]) {
        primaryThumbUrl = filePathToOutputUrl(frames[0]);
      }
    } catch {
      // Optional thumbnail
    }
  }

  const finalUrl = filePathToOutputUrl(finalPath);
  const remainingAfterPartial = Math.max(0, requestedDuration - finalInfo.duration);
  const statusNote = quotaInterrupted
    ? `ZeroGPU daily quota reached after ${finalInfo.duration.toFixed(1)}s / ${requestedDuration.toFixed(
        1
      )}s (${completedClips.length} clip${
        completedClips.length === 1 ? '' : 's'
      } saved). Partial stitched video is ready — click Resume to finish the remaining ${remainingAfterPartial.toFixed(
        1
      )}s.`
    : undefined;

  checkpoint.clips = completedClips;
  checkpoint.accumulatedDuration = finalInfo.duration;
  checkpoint.partial = quotaInterrupted;
  checkpoint.resumable = quotaInterrupted;
  checkpoint.statusNote = statusNote;
  checkpoint.finalOutputPath = finalPath;
  checkpoint.finalOutputUrl = finalUrl;
  await saveChainCheckpoint(checkpoint);

  const renderTimeSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));

  return {
    filePath: finalPath,
    url: finalUrl,
    thumbnailUrl: primaryThumbUrl,
    width: finalInfo.width,
    height: finalInfo.height,
    duration: finalInfo.duration,
    hasAudio: finalInfo.hasAudio,
    audioCodec: finalInfo.audioCodec,
    renderBackend,
    spaceId: preferredSpaceId,
    plan,
    clips: completedClips,
    filmDir,
    partial: quotaInterrupted,
    resumable: quotaInterrupted,
    statusNote: statusNote || (quotaDetail ? quotaDetail : undefined),
    completedDuration: finalInfo.duration,
    requestedDuration,
    renderTimeSec,
    providerAttempts,
  };
}
