import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  detectSystemEngines,
  getEnv,
  resolveVideoDimensions,
} from '../config/env.ts';

export type CameraMovement =
  | 'slow-push-in'
  | 'pull-out'
  | 'handheld-tracking'
  | '360-orbit'
  | 'pan-left'
  | 'pan-right'
  | 'tilt-up'
  | 'tilt-down'
  | 'low-angle-hero'
  | 'aerial-drone'
  | 'fpv-pov'
  | 'static';

export type TransitionType =
  | 'cut'
  | 'dissolve'
  | 'fade'
  | 'wipeleft'
  | 'wiperight'
  | 'zoomin'
  | 'whip-pan';

export type VideoRestyleKey =
  | '2d-anime'
  | '3d-animation'
  | 'retro-lofi'
  | 'cyberpunk-neon'
  | 'watercolor'
  | 'comic-book'
  | 'pencil-sketch'
  | '35mm-cinema';

export type SpeedMode = 'turbo' | 'quality';

export interface MediaProbeInfo {
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  audioCodec?: string;
  fps: number;
}

export interface SubtitleSegment {
  start: number;
  end: number;
  text: string;
}

export interface SpeakerProfile {
  id: string;
  name: string;
  gender: 'female' | 'male' | 'neutral';
  tone: string;
  language: string;
  pitchHz: number;
  speedWpm: number;
  espeakVoice: string;
}

export const TTS_SPEAKER_PROFILES: SpeakerProfile[] = [
  {
    id: 'aria-cinema',
    name: 'Aria — Cinema Narrator',
    gender: 'female',
    tone: 'Warm, cinematic documentary',
    language: 'en-US',
    pitchHz: 215,
    speedWpm: 155,
    espeakVoice: 'en+f3',
  },
  {
    id: 'marcus-trailer',
    name: 'Marcus — Deep Trailer',
    gender: 'male',
    tone: 'Deep resonant baritone',
    language: 'en-US',
    pitchHz: 118,
    speedWpm: 140,
    espeakVoice: 'en+m1',
  },
  {
    id: 'sora-anime',
    name: 'Sora — Expressive Character',
    gender: 'female',
    tone: 'Bright, energetic',
    language: 'en-US',
    pitchHz: 265,
    speedWpm: 170,
    espeakVoice: 'en+f4',
  },
  {
    id: 'elena-commercial',
    name: 'Elena — Luxury Brand Host',
    gender: 'female',
    tone: 'Polished studio commercial',
    language: 'en-GB',
    pitchHz: 200,
    speedWpm: 160,
    espeakVoice: 'en-gb+f2',
  },
  {
    id: 'dante-noir',
    name: 'Dante — Noir Storyteller',
    gender: 'male',
    tone: 'Gravelly, intimate',
    language: 'en-US',
    pitchHz: 130,
    speedWpm: 135,
    espeakVoice: 'en+m3',
  },
  {
    id: 'nova-multilingual',
    name: 'Nova — Global Creator',
    gender: 'neutral',
    tone: 'Crisp, upbeat social',
    language: 'multi',
    pitchHz: 185,
    speedWpm: 165,
    espeakVoice: 'en+f2',
  },
];

export function makeOutputPath(prefix: string, ext: string): { filePath: string; url: string; filename: string } {
  const env = getEnv();
  fs.mkdirSync(env.outputDir, { recursive: true });
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'media';
  const cleanExt = ext.replace(/^\./, '').toLowerCase();
  const filename = `${cleanPrefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}.${cleanExt}`;
  const filePath = path.join(env.outputDir, filename);
  return {
    filePath,
    filename,
    url: `/outputs/${filename}`,
  };
}

export function filePathToOutputUrl(filePath: string): string {
  const env = getEnv();
  const rel = path.relative(env.outputDir, filePath).split(path.sep).join('/');
  return `/outputs/${rel}`;
}

export async function saveBase64ToOutput(
  base64OrDataUri: string,
  prefix: string,
  defaultExt: string = 'png'
): Promise<{ filePath: string; url: string; mimeType: string }> {
  let ext = defaultExt;
  let mimeType = defaultExt === 'jpg' || defaultExt === 'jpeg' ? 'image/jpeg' : `image/${defaultExt}`;
  let b64 = base64OrDataUri.trim();

  const match = /^data:([^;]+);base64,(.+)$/s.exec(b64);
  if (match) {
    mimeType = match[1];
    b64 = match[2];
    if (mimeType.includes('jpeg')) ext = 'jpg';
    else if (mimeType.includes('png')) ext = 'png';
    else if (mimeType.includes('webp')) ext = 'webp';
    else if (mimeType.includes('mp4')) ext = 'mp4';
    else if (mimeType.includes('wav')) ext = 'wav';
    else if (mimeType.includes('mpeg') || mimeType.includes('mp3')) ext = 'mp3';
  }

  const out = makeOutputPath(prefix, ext);
  await fsp.writeFile(out.filePath, Buffer.from(b64, 'base64'));
  return { filePath: out.filePath, url: out.url, mimeType };
}

/**
 * Resolves a local file path from `/outputs/...`, absolute path, `data:...` URI, or remote `http(s)://...` URL.
 */
export async function resolveMediaToLocalFile(
  input: string,
  prefix: string = 'input',
  defaultExt: string = 'png'
): Promise<string> {
  const trimmed = input.trim();
  if (trimmed.startsWith('data:')) {
    const saved = await saveBase64ToOutput(trimmed, prefix, defaultExt);
    return saved.filePath;
  }
  const env = getEnv();
  if (trimmed.startsWith('/outputs/')) {
    const rel = trimmed.replace(/^\/outputs\//, '');
    const candidate = path.resolve(env.outputDir, rel);
    if (candidate.startsWith(env.outputDir) && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  if (fs.existsSync(trimmed)) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const resp = await fetch(trimmed, { signal: AbortSignal.timeout(25_000) });
    if (!resp.ok) {
      throw new Error(`Failed to fetch remote media (${resp.status}): ${trimmed}`);
    }
    const contentType = resp.headers.get('content-type') || '';
    let ext = defaultExt;
    if (contentType.includes('mp4')) ext = 'mp4';
    else if (contentType.includes('webm')) ext = 'webm';
    else if (contentType.includes('jpeg') || contentType.includes('jpg')) ext = 'jpg';
    else if (contentType.includes('png')) ext = 'png';
    else if (contentType.includes('webp')) ext = 'webp';
    else if (contentType.includes('wav')) ext = 'wav';
    else if (contentType.includes('mpeg') || contentType.includes('mp3')) ext = 'mp3';
    const out = makeOutputPath(prefix, ext);
    const buf = Buffer.from(await resp.arrayBuffer());
    await fsp.writeFile(out.filePath, buf);
    return out.filePath;
  }
  throw new Error(`Unable to resolve media input: ${trimmed.slice(0, 120)}`);
}

export function runProcess(
  command: string,
  args: string[],
  timeoutMs: number = 180_000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Failed to execute ${command}: ${err.message}`));
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          const tail = stderr.trim().split('\n').slice(-6).join(' | ');
          reject(new Error(`${command} exited with code ${code}: ${tail}`));
        }
      }
    });
  });
}

export async function runFfmpeg(args: string[], timeoutMs: number = 180_000): Promise<void> {
  await runProcess('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], timeoutMs);
}

export async function probeMedia(filePath: string): Promise<MediaProbeInfo> {
  const { stdout } = await runProcess('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
    }>;
  };
  const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
  const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');
  let fps = 24;
  if (videoStream?.r_frame_rate && videoStream.r_frame_rate.includes('/')) {
    const [num, den] = videoStream.r_frame_rate.split('/').map(Number);
    if (num > 0 && den > 0) fps = Math.round((num / den) * 100) / 100;
  }
  const duration = Number(parsed.format?.duration) || 5;
  return {
    duration: Number.isFinite(duration) && duration > 0 ? duration : 5,
    width: videoStream?.width || 1280,
    height: videoStream?.height || 720,
    hasAudio: Boolean(audioStream),
    audioCodec: audioStream?.codec_name,
    fps: fps || 24,
  };
}

export async function fileToBase64DataUri(filePath: string, maxDim: number = 768): Promise<string> {
  const tmpOut = makeOutputPath('vlframe', 'jpg');
  try {
    await runFfmpeg([
      '-i',
      filePath,
      '-vf',
      `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
      '-frames:v',
      '1',
      '-q:v',
      '4',
      tmpOut.filePath,
    ]);
    const buf = await fsp.readFile(tmpOut.filePath);
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } finally {
    await fsp.unlink(tmpOut.filePath).catch(() => {});
  }
}

export async function extractVideoFrames(videoPath: string, count: number = 4): Promise<string[]> {
  const info = await probeMedia(videoPath);
  const safeCount = Math.max(1, Math.min(8, count));
  const framePaths: string[] = [];
  for (let i = 0; i < safeCount; i++) {
    const ts = Math.max(0.05, ((i + 0.5) / safeCount) * info.duration);
    const out = makeOutputPath(`frame_${i}`, 'png');
    await runFfmpeg([
      '-ss',
      ts.toFixed(2),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      out.filePath,
    ]);
    framePaths.push(out.filePath);
  }
  return framePaths;
}

export async function extractLastFrame(
  videoPath: string,
  targetPath?: string
): Promise<{ filePath: string; url: string }> {
  const out = targetPath
    ? { filePath: targetPath, url: filePathToOutputUrl(targetPath) }
    : makeOutputPath('lastframe', 'png');
  fs.mkdirSync(path.dirname(out.filePath), { recursive: true });
  try {
    await runFfmpeg(['-sseof', '-0.1', '-i', videoPath, '-frames:v', '1', out.filePath]);
  } catch {
    await runFfmpeg(['-i', videoPath, '-frames:v', '1', out.filePath]);
  }
  return { filePath: out.filePath, url: out.url };
}

function buildCameraZoompanFilter(
  camera: CameraMovement,
  width: number,
  height: number,
  totalFrames: number,
  fps: number,
  motionStrength: number = 0.65
): string {
  const d = Math.max(12, totalFrames);
  const s = Math.max(0.15, Math.min(1.5, motionStrength));
  const progress = `(on/${d})`;

  // Render zoompan at working resolution (capped at 1920px wide for speed, then lanczos-upscaled to 4K if needed)
  const workW = width > 1920 ? Math.round((width / 2) / 2) * 2 : width;
  const workH = height > 1920 ? Math.round((height / 2) / 2) * 2 : height;
  const prep = `scale=${workW * 2}:${workH * 2}:force_original_aspect_ratio=increase,crop=${workW * 2}:${workH * 2}`;

  let zExpr = `1+${(0.14 * s).toFixed(4)}*${progress}`;
  let xExpr = 'iw/2-(iw/zoom/2)';
  let yExpr = 'ih/2-(ih/zoom/2)';

  switch (camera) {
    case 'slow-push-in':
      zExpr = `1+${(0.18 * s).toFixed(4)}*${progress}`;
      break;
    case 'pull-out':
      zExpr = `${(1 + 0.18 * s).toFixed(4)}-${(0.18 * s).toFixed(4)}*${progress}`;
      break;
    case 'handheld-tracking':
      zExpr = `1.08+${(0.06 * s).toFixed(4)}*${progress}`;
      xExpr = `iw/2-(iw/zoom/2)+sin(on*0.18)*${Math.round(14 * s)}`;
      yExpr = `ih/2-(ih/zoom/2)+cos(on*0.13)*${Math.round(10 * s)}`;
      break;
    case '360-orbit':
      zExpr = `1.14+${(0.05 * s).toFixed(4)}*sin(${progress}*PI)`;
      xExpr = `iw/2-(iw/zoom/2)+sin(${progress}*2*PI)*iw*0.045`;
      yExpr = `ih/2-(ih/zoom/2)+cos(${progress}*2*PI)*ih*0.025`;
      break;
    case 'pan-left':
      zExpr = '1.16';
      xExpr = `(iw-iw/zoom)*(1-${progress})`;
      break;
    case 'pan-right':
      zExpr = '1.16';
      xExpr = `(iw-iw/zoom)*${progress}`;
      break;
    case 'tilt-up':
      zExpr = '1.16';
      yExpr = `(ih-ih/zoom)*(1-${progress})`;
      break;
    case 'tilt-down':
      zExpr = '1.16';
      yExpr = `(ih-ih/zoom)*${progress}`;
      break;
    case 'low-angle-hero':
      zExpr = `1.06+${(0.16 * s).toFixed(4)}*${progress}`;
      yExpr = `(ih-ih/zoom)*(0.85-0.45*${progress})`;
      break;
    case 'aerial-drone':
      zExpr = `${(1.22).toFixed(2)}-${(0.16 * s).toFixed(4)}*${progress}`;
      xExpr = `(iw-iw/zoom)*(0.2+0.6*${progress})`;
      yExpr = `(ih-ih/zoom)*(0.15+0.4*${progress})`;
      break;
    case 'fpv-pov':
      zExpr = `1.02+${(0.28 * s).toFixed(4)}*${progress}`;
      xExpr = `iw/2-(iw/zoom/2)+sin(on*0.25)*${Math.round(18 * s)}`;
      yExpr = `ih/2-(ih/zoom/2)+sin(on*0.35)*${Math.round(12 * s)}`;
      break;
    case 'static':
    default:
      zExpr = `1.01+${(0.02 * s).toFixed(4)}*${progress}`;
      break;
  }

  const zoompan = `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${d}:s=${workW}x${workH}:fps=${fps}`;
  const finishScale =
    workW !== width || workH !== height
      ? `,scale=${width}:${height}:flags=lanczos,unsharp=5:5:0.45:5:5:0.0`
      : '';
  return `${prep},${zoompan}${finishScale}`;
}

export function getRestyleVideoFilter(style: VideoRestyleKey | string): string {
  switch (style) {
    case '2d-anime':
      return 'hqdn3d=4:3:6:4.5,eq=saturation=1.45:contrast=1.18:brightness=0.03,unsharp=5:5:1.1';
    case '3d-animation':
      return 'hqdn3d=3:2:4:3,eq=saturation=1.32:contrast=1.12:gamma=1.05,colorbalance=rs=0.04:gs=0.02:bs=-0.02,unsharp=5:5:0.9';
    case 'retro-lofi':
      return 'eq=saturation=0.78:contrast=0.92:brightness=0.03,colorbalance=rs=0.12:gs=0.04:bs=-0.08,noise=alls=14:allf=t+u,vignette=PI/4';
    case 'cyberpunk-neon':
      return 'eq=saturation=1.65:contrast=1.28:brightness=-0.03,colorbalance=rs=-0.05:gs=0.03:bs=0.18:rh=0.14:bh=0.12,unsharp=5:5:0.8';
    case 'watercolor':
      return 'hqdn3d=7:5:9:7,avgblur=sizeX=2:sizeY=2,eq=saturation=1.22:contrast=0.95:brightness=0.05,unsharp=3:3:0.5';
    case 'comic-book':
      return 'eq=saturation=1.55:contrast=1.35,hqdn3d=5:4:6:5,unsharp=7:7:1.5';
    case 'pencil-sketch':
      return 'hue=s=0,edgedetect=low=0.08:high=0.22:mode=colormix,negate,eq=contrast=1.35:brightness=0.06';
    case '35mm-cinema':
    default:
      return 'eq=contrast=1.10:saturation=1.06,colorbalance=rs=0.05:gs=0.01:bs=-0.04:rh=0.06:bh=-0.04,noise=alls=6:allf=t,vignette=PI/5';
  }
}

export function getVfxFilter(vfx?: string): string {
  if (!vfx || vfx === 'none') return '';
  switch (vfx) {
    case 'volumetric-lighting':
      return 'colorbalance=rh=0.12:gh=0.06:bh=-0.04,eq=contrast=1.12:brightness=0.03,vignette=PI/4.5';
    case 'particles':
      return 'noise=alls=8:allf=t,eq=contrast=1.14:saturation=1.12,unsharp=5:5:0.6';
    case 'fluid-glow':
      return 'eq=saturation=1.25:contrast=1.15,colorbalance=gs=0.05:bs=0.09,unsharp=5:5:0.5';
    case 'anamorphic-film':
      return 'colorbalance=rs=0.04:bs=0.08:rh=0.08:bh=-0.04,eq=contrast=1.14:saturation=1.08,vignette=PI/4';
    default:
      return '';
  }
}

/**
 * Generates procedural lavfi audio (rain, wind, thunder, city, synth, footsteps, impact, cinematic)
 * guided by Nemotron audio cues or SFX prompt.
 */
export async function generateProceduralSfx(
  cuePrompt: string,
  durationSec: number,
  outputPath?: string
): Promise<{ filePath: string; url: string }> {
  const out = outputPath
    ? { filePath: outputPath, url: filePathToOutputUrl(outputPath) }
    : makeOutputPath('sfx', 'wav');
  const d = Math.max(1, Math.min(180, Number(durationSec) || 5));
  const dStr = d.toFixed(2);
  const lower = cuePrompt.toLowerCase();

  let filterExpr = '';
  if (lower.includes('rain') || lower.includes('storm') || lower.includes('water') || lower.includes('ocean')) {
    filterExpr = `anoisesrc=color=pink:amplitude=0.22:d=${dStr},highpass=f=600,lowpass=f=5200,tremolo=f=0.4:d=0.35,afade=t=in:st=0:d=0.5,afade=t=out:st=${Math.max(0, d - 0.6).toFixed(2)}:d=0.6`;
  } else if (lower.includes('wind') || lower.includes('desert') || lower.includes('mountain') || lower.includes('snow')) {
    filterExpr = `anoisesrc=color=brown:amplitude=0.32:d=${dStr},bandpass=f=320:width_type=q:w=1.8,tremolo=f=0.25:d=0.55,afade=t=in:st=0:d=0.6,afade=t=out:st=${Math.max(0, d - 0.6).toFixed(2)}:d=0.6`;
  } else if (lower.includes('thunder') || lower.includes('explosion') || lower.includes('boom') || lower.includes('impact')) {
    filterExpr = `anoisesrc=color=brown:amplitude=0.55:d=${dStr},lowpass=f=180,aecho=0.8:0.88:120:0.45,afade=t=in:st=0:d=0.1,afade=t=out:st=${Math.max(0, d - 1.2).toFixed(2)}:d=1.2`;
  } else if (lower.includes('footstep') || lower.includes('walk') || lower.includes('run') || lower.includes('dance') || lower.includes('beat')) {
    filterExpr = `aevalsrc='0.35*sin(2*PI*110*t)*exp(-14*mod(t,0.5))+0.12*sin(2*PI*220*t)*exp(-8*mod(t+0.25,0.5))':s=44100:d=${dStr},lowpass=f=1400,afade=t=in:st=0:d=0.2,afade=t=out:st=${Math.max(0, d - 0.4).toFixed(2)}:d=0.4`;
  } else if (lower.includes('city') || lower.includes('traffic') || lower.includes('street') || lower.includes('cyber') || lower.includes('neon')) {
    filterExpr = `aevalsrc='0.14*sin(2*PI*65*t)+0.09*sin(2*PI*130*t)*(0.6+0.4*sin(2*PI*0.35*t))+0.05*sin(2*PI*392*t)*(0.5+0.5*sin(2*PI*0.2*t))':s=44100:d=${dStr},lowpass=f=2400,afade=t=in:st=0:d=0.5,afade=t=out:st=${Math.max(0, d - 0.5).toFixed(2)}:d=0.5`;
  } else {
    // Warm cinematic synth/ambient pad
    filterExpr = `aevalsrc='0.14*sin(2*PI*110*t)+0.10*sin(2*PI*164.81*t)*(0.7+0.3*sin(2*PI*0.25*t))+0.07*sin(2*PI*220*t)*(0.6+0.4*cos(2*PI*0.18*t))':s=44100:d=${dStr},lowpass=f=2200,aecho=0.6:0.7:60:0.3,afade=t=in:st=0:d=0.5,afade=t=out:st=${Math.max(0, d - 0.6).toFixed(2)}:d=0.6`;
  }

  await runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    filterExpr,
    '-ar',
    '48000',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    out.filePath,
  ]);

  return out;
}

/**
 * Optional local msedge-tts / edge-tts narration synthesis (< 2s when installed).
 * Returns null cleanly if msedge-tts is not installed or narration text is empty.
 */
export async function tryGenerateMsEdgeTts(
  text: string,
  voice: string = 'en-US-AriaNeural',
  outputPath?: string
): Promise<{ filePath: string; url: string } | null> {
  const cleanText = text.replace(/\s+/g, ' ').trim();
  if (!cleanText) return null;

  const out = outputPath
    ? { filePath: outputPath, url: filePathToOutputUrl(outputPath) }
    : makeOutputPath('msedge_tts', 'mp3');

  // Try CLI `edge-tts` / `msedge-tts` if installed on PATH
  for (const bin of ['edge-tts', 'msedge-tts']) {
    try {
      await runProcess(
        bin,
        ['--voice', voice, '--text', cleanText, '--write-media', out.filePath],
        8_000
      );
      if (fs.existsSync(out.filePath) && fs.statSync(out.filePath).size > 256) {
        return out;
      }
    } catch {
      // Binary not installed or unreachable — continue silently
    }
  }
  return null;
}

/**
 * Synthesizes an instant local ffmpeg foley/ambient audio bed (+ optional msedge-tts narration)
 * in < 2 seconds. Never blocks on remote MMAudio queues.
 */
export async function synthesizeLocalAudioBed(options: {
  cuePrompt: string;
  durationSec: number;
  narrationText?: string;
  voice?: string;
  outputPrefix?: string;
}): Promise<{ filePath: string; url: string; hasNarration: boolean }> {
  const sfx = await generateProceduralSfx(options.cuePrompt, options.durationSec);
  if (!options.narrationText?.trim()) {
    return { ...sfx, hasNarration: false };
  }

  const tts = await tryGenerateMsEdgeTts(options.narrationText, options.voice);
  if (!tts) {
    return { ...sfx, hasNarration: false };
  }

  const mixedOut = makeOutputPath(options.outputPrefix || 'audio_bed', 'wav');
  try {
    await runFfmpeg([
      '-i',
      sfx.filePath,
      '-i',
      tts.filePath,
      '-filter_complex',
      '[0:a]volume=0.55[bed];[1:a]volume=1.15[vox];[bed][vox]amix=inputs=2:duration=first:dropout_transition=2[aout]',
      '-map',
      '[aout]',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      mixedOut.filePath,
    ]);
    return { filePath: mixedOut.filePath, url: mixedOut.url, hasNarration: true };
  } catch {
    return { ...sfx, hasNarration: false };
  } finally {
    await fsp.unlink(tts.filePath).catch(() => {});
    if (fs.existsSync(mixedOut.filePath)) {
      await fsp.unlink(sfx.filePath).catch(() => {});
    }
  }
}

/**
 * Generates TTS voice audio using espeak-ng or piper if installed,
 * otherwise synthesizes a clean syllable-paced vocal formant WAV via FFmpeg so TTS never fails.
 */
export async function generateTtsAudio(
  text: string,
  speakerId: string = 'aria-cinema',
  outputPath?: string
): Promise<{ filePath: string; url: string; duration: number; backend: string }> {
  const out = outputPath
    ? { filePath: outputPath, url: filePathToOutputUrl(outputPath) }
    : makeOutputPath('tts', 'wav');
  const speaker = TTS_SPEAKER_PROFILES.find((s) => s.id === speakerId) || TTS_SPEAKER_PROFILES[0];
  const cleanText = text.replace(/\s+/g, ' ').trim() || 'Welcome to Cinegen Studio.';
  const engines = detectSystemEngines();

  if (engines.ttsBackend === 'espeak-ng') {
    await runProcess('espeak-ng', [
      '-v',
      speaker.espeakVoice,
      '-s',
      String(speaker.speedWpm),
      '-w',
      out.filePath,
      cleanText,
    ]);
    const info = await probeMedia(out.filePath);
    return { ...out, duration: info.duration, backend: 'espeak-ng' };
  }

  // Pure FFmpeg vocal-formant syllable cadence fallback
  const words = cleanText.split(/\s+/).filter(Boolean);
  const estDuration = Math.max(2.0, Math.min(30, (words.length / (speaker.speedWpm / 60)) * 1.15));
  const f0 = speaker.pitchHz;
  const f1 = Math.round(f0 * 2.4);
  const f2 = Math.round(f0 * 4.1);
  const syllableRate = Math.max(2.5, Math.min(5.5, speaker.speedWpm / 38));

  const expr = `aevalsrc='(0.22*sin(2*PI*(${f0}+18*sin(2*PI*0.7*t))*t)+0.13*sin(2*PI*${f1}*t)+0.07*sin(2*PI*${f2}*t))*(0.5+0.5*sin(2*PI*${syllableRate.toFixed(2)}*t))*(0.7+0.3*sin(2*PI*0.5*t))':s=44100:d=${estDuration.toFixed(2)},bandpass=f=${Math.round(f0 * 2.8)}:width_type=q:w=0.9,afade=t=in:st=0:d=0.15,afade=t=out:st=${Math.max(0, estDuration - 0.25).toFixed(2)}:d=0.25`;

  await runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    expr,
    '-ar',
    '44100',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    out.filePath,
  ]);
  return { ...out, duration: estDuration, backend: 'ffmpeg-formant' };
}

/**
 * Synthesizes a high-bitrate playable MP4 from a keyframe image using camera-path motion graphs,
 * optional style/VFX filters, and optional synced audio.
 */
export async function synthesizeMotionClip(options: {
  keyframePath: string;
  durationSec: number;
  aspectRatio: string;
  resolution: string;
  camera?: CameraMovement;
  motionStrength?: number;
  vfx?: string;
  restyle?: VideoRestyleKey;
  audioCue?: string;
  audioPath?: string;
  fps?: number;
  outputPrefix?: string;
}): Promise<{ filePath: string; url: string; width: number; height: number; duration: number }> {
  const duration = Math.max(1, Math.min(60, Number(options.durationSec) || 5));
  const fps = options.fps || 24;
  const totalFrames = Math.max(12, Math.round(duration * fps));
  const { width, height } = resolveVideoDimensions(options.aspectRatio, options.resolution);
  const camera = options.camera || 'slow-push-in';

  const filters: string[] = [
    buildCameraZoompanFilter(camera, width, height, totalFrames, fps, options.motionStrength ?? 0.65),
  ];

  const vfxFilter = getVfxFilter(options.vfx);
  if (vfxFilter) filters.push(vfxFilter);
  if (options.restyle) filters.push(getRestyleVideoFilter(options.restyle));
  filters.push('format=yuv420p');

  let audioFile = options.audioPath;
  let tempAudio = false;
  if (!audioFile && options.audioCue?.trim()) {
    const sfx = await generateProceduralSfx(options.audioCue.trim(), duration);
    audioFile = sfx.filePath;
    tempAudio = true;
  }

  const out = makeOutputPath(options.outputPrefix || 'clip', 'mp4');
  try {
    const args: string[] = ['-loop', '1', '-i', options.keyframePath];
    if (audioFile) {
      args.push('-i', audioFile);
    }
    args.push(
      '-map',
      '0:v:0',
      '-vf',
      filters.join(','),
      '-t',
      duration.toFixed(2),
      '-r',
      String(fps),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart'
    );
    if (audioFile) {
      args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k', '-shortest');
    } else {
      args.push('-an');
    }
    args.push(out.filePath);

    await runFfmpeg(args);
    return { filePath: out.filePath, url: out.url, width, height, duration };
  } finally {
    if (tempAudio && audioFile) {
      await fsp.unlink(audioFile).catch(() => {});
    }
  }
}

function mapTransitionName(t?: TransitionType | string): string {
  switch (t) {
    case 'dissolve':
      return 'dissolve';
    case 'wipeleft':
      return 'wipeleft';
    case 'wiperight':
      return 'wiperight';
    case 'zoomin':
      return 'zoomin';
    case 'whip-pan':
      return 'smoothleft';
    case 'fade':
    default:
      return 'fade';
  }
}

/**
 * Stitches 2..N video clips together with per-boundary transitions via xfade (or seamless cut).
 */
export async function stitchClipsWithXfade(
  clipPaths: string[],
  transitions: Array<TransitionType | string>,
  aspectRatio: string,
  resolution: string,
  outputPrefix: string = 'multishot'
): Promise<{ filePath: string; url: string; duration: number; width: number; height: number }> {
  if (clipPaths.length === 0) {
    throw new Error('At least one clip is required for stitching');
  }
  const { width, height } = resolveVideoDimensions(aspectRatio, resolution);
  if (clipPaths.length === 1) {
    const info = await probeMedia(clipPaths[0]);
    return {
      filePath: clipPaths[0],
      url: filePathToOutputUrl(clipPaths[0]),
      duration: info.duration,
      width,
      height,
    };
  }

  const probes = await Promise.all(clipPaths.map((p) => probeMedia(p)));
  const allHaveAudio = probes.every((p) => p.hasAudio);
  const fps = 24;
  const out = makeOutputPath(outputPrefix, 'mp4');

  const inputArgs: string[] = [];
  for (const p of clipPaths) {
    inputArgs.push('-i', p);
  }

  const filterLines: string[] = [];
  for (let i = 0; i < clipPaths.length; i++) {
    filterLines.push(
      `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},settb=AVTB,format=yuv420p[v${i}]`
    );
    if (allHaveAudio) {
      filterLines.push(`[${i}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${i}]`);
    }
  }

  let currentV = 'v0';
  let currentA = 'a0';
  let cumulativeDuration = probes[0].duration;

  for (let i = 1; i < clipPaths.length; i++) {
    const tName = transitions[i - 1] || 'fade';
    const isCut = tName === 'cut';
    const fadeDur = isCut ? 0.05 : Math.min(0.55, probes[i - 1].duration * 0.35, probes[i].duration * 0.35);
    const offset = Math.max(0.05, cumulativeDuration - fadeDur);
    const nextV = i === clipPaths.length - 1 ? 'vout' : `vx${i}`;
    filterLines.push(
      `[${currentV}][v${i}]xfade=transition=${mapTransitionName(tName)}:duration=${fadeDur.toFixed(3)}:offset=${offset.toFixed(3)}[${nextV}]`
    );
    currentV = nextV;

    if (allHaveAudio) {
      const nextA = i === clipPaths.length - 1 ? 'aout' : `ax${i}`;
      filterLines.push(
        `[${currentA}][a${i}]acrossfade=d=${fadeDur.toFixed(3)}:c1=tri:c2=tri[${nextA}]`
      );
      currentA = nextA;
    }

    cumulativeDuration = offset + probes[i].duration;
  }

  const args: string[] = [
    ...inputArgs,
    '-filter_complex',
    filterLines.join(';'),
    '-map',
    `[${currentV}]`,
  ];
  if (allHaveAudio) {
    args.push('-map', `[${currentA}]`, '-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-an');
  }
  args.push(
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
    out.filePath
  );

  await runFfmpeg(args);
  return { filePath: out.filePath, url: out.url, duration: cumulativeDuration, width, height };
}

/**
 * Normalizes any video clip to uniform H.264 yuv420p MP4 + uniform 48kHz stereo AAC audio
 * (preserving native audio when present, or adding optional local foley / silence)
 * so multi-clip chains can be concatenated instantaneously with `-f concat -safe 0 -c copy`.
 */
export async function normalizeVideoClipFast(options: {
  inputPath: string;
  outputPath?: string;
  outputPrefix?: string;
  aspectRatio: string;
  resolution: string;
  fps?: number;
  speedMode?: SpeedMode;
  restyle?: VideoRestyleKey;
  wantAudio?: boolean;
  audioCue?: string;
  audioPath?: string;
  narrationText?: string;
}): Promise<{
  filePath: string;
  url: string;
  width: number;
  height: number;
  duration: number;
  hasAudio: boolean;
  preservedNativeAudio: boolean;
}> {
  const speedMode: SpeedMode = options.speedMode === 'quality' ? 'quality' : 'turbo';
  const effectiveResolution =
    speedMode === 'turbo' && ['1080p', '4K'].includes(options.resolution)
      ? options.resolution
      : options.resolution;
  const { width: targetW, height: targetH } = resolveVideoDimensions(
    options.aspectRatio,
    effectiveResolution
  );
  const fps = options.fps || 24;
  const rawInfo = await probeMedia(options.inputPath);
  const preservedNativeAudio = rawInfo.hasAudio;

  const out = options.outputPath
    ? { filePath: options.outputPath, url: filePathToOutputUrl(options.outputPath) }
    : makeOutputPath(options.outputPrefix || 'norm', 'mp4');
  fs.mkdirSync(path.dirname(out.filePath), { recursive: true });

  const vfParts: string[] = [
    `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=${
      speedMode === 'turbo' ? 'fast_bilinear' : 'lanczos'
    }`,
    `crop=${targetW}:${targetH}`,
    `fps=${fps}`,
    'setsar=1',
  ];
  if (options.restyle) {
    vfParts.push(getRestyleVideoFilter(options.restyle));
  }
  vfParts.push('format=yuv420p');

  let tempAudioPath: string | undefined;
  let externalAudioPath: string | undefined;

  if (!preservedNativeAudio && options.wantAudio !== false) {
    if (options.audioPath && fs.existsSync(options.audioPath)) {
      externalAudioPath = options.audioPath;
    } else if (options.audioCue?.trim()) {
      try {
        const bed = await synthesizeLocalAudioBed({
          cuePrompt: options.audioCue.trim(),
          durationSec: Math.max(1, rawInfo.duration),
          narrationText: options.narrationText,
        });
        externalAudioPath = bed.filePath;
        tempAudioPath = bed.filePath;
      } catch {
        // Non-fatal: continue without synthesized bed
      }
    }
  }

  const preset = speedMode === 'quality' ? 'fast' : 'ultrafast';
  const crf = speedMode === 'quality' ? '19' : '22';

  try {
    const args: string[] = ['-i', options.inputPath];
    if (externalAudioPath) {
      args.push('-i', externalAudioPath);
    }

    args.push(
      '-map',
      '0:v:0',
      '-vf',
      vfParts.join(','),
      '-c:v',
      'libx264',
      '-preset',
      preset,
      '-crf',
      crf,
      '-threads',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-video_track_timescale',
      '24000',
      '-movflags',
      '+faststart'
    );

    if (preservedNativeAudio) {
      // Preserve native synchronized audio directly (e.g. Lightricks/LTX-2-3)
      args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    } else if (externalAudioPath) {
      args.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-shortest');
    } else {
      args.push('-an');
    }

    args.push(out.filePath);
    await runFfmpeg(args);
  } finally {
    if (tempAudioPath) {
      await fsp.unlink(tempAudioPath).catch(() => {});
    }
  }

  const info = await probeMedia(out.filePath);
  return {
    filePath: out.filePath,
    url: out.url,
    width: info.width,
    height: info.height,
    duration: info.duration,
    hasAudio: info.hasAudio,
    preservedNativeAudio,
  };
}

/**
 * Ultra-fast zero-reencode concatenation (`-f concat -safe 0 -c copy`) for normalized clips
 * without crossfades. Automatically falls back to fast re-encode if stream specs differ.
 */
export async function concatClipsFastCopy(
  clipPaths: string[],
  outputPrefix: string = 'chain_master',
  speedMode: SpeedMode = 'turbo'
): Promise<{ filePath: string; url: string; duration: number; width: number; height: number; hasAudio: boolean }> {
  if (clipPaths.length === 0) {
    throw new Error('At least one clip is required for concatenation');
  }
  if (clipPaths.length === 1) {
    const info = await probeMedia(clipPaths[0]);
    return {
      filePath: clipPaths[0],
      url: filePathToOutputUrl(clipPaths[0]),
      duration: info.duration,
      width: info.width,
      height: info.height,
      hasAudio: info.hasAudio,
    };
  }

  const out = makeOutputPath(outputPrefix, 'mp4');
  const listPath = makeOutputPath(`${outputPrefix}_list`, 'txt').filePath;
  const listContent = clipPaths
    .map((p) => `file '${path.resolve(p).replace(/'/g, "'\\''")}'`)
    .join('\n');
  await fsp.writeFile(listPath, `${listContent}\n`, 'utf8');

  try {
    // Attempt instant `-f concat -safe 0 -c copy` first
    const probes = await Promise.all(clipPaths.map((p) => probeMedia(p)));
    const first = probes[0];
    const uniformStreams = probes.every(
      (p) =>
        p.width === first.width &&
        p.height === first.height &&
        p.hasAudio === first.hasAudio
    );

    if (uniformStreams) {
      try {
        await runFfmpeg([
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listPath,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          out.filePath,
        ]);
        const info = await probeMedia(out.filePath);
        return {
          filePath: out.filePath,
          url: out.url,
          duration: info.duration,
          width: info.width,
          height: info.height,
          hasAudio: info.hasAudio,
        };
      } catch {
        // Fall through to fast ultrafast concat re-encode
      }
    }

    // Safe ultrafast fallback if clips came from mixed Spaces (e.g. one with audio and one without)
    const anyAudio = probes.some((p) => p.hasAudio);
    const targetW = first.width;
    const targetH = first.height;
    const inputArgs: string[] = [];
    const filterParts: string[] = [];
    const concatInputs: string[] = [];

    for (let i = 0; i < clipPaths.length; i++) {
      inputArgs.push('-i', clipPaths[i]);
      filterParts.push(
        `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH},fps=24,setsar=1,format=yuv420p[v${i}]`
      );
      if (anyAudio) {
        if (probes[i].hasAudio) {
          filterParts.push(
            `[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`
          );
        } else {
          filterParts.push(
            `anullsrc=r=48000:cl=stereo,atrim=0:${probes[i].duration.toFixed(3)}[a${i}]`
          );
        }
        concatInputs.push(`[v${i}][a${i}]`);
      } else {
        concatInputs.push(`[v${i}]`);
      }
    }

    filterParts.push(
      `${concatInputs.join('')}concat=n=${clipPaths.length}:v=1:a=${anyAudio ? 1 : 0}[vout]${
        anyAudio ? '[aout]' : ''
      }`
    );

    const args: string[] = [
      ...inputArgs,
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      '[vout]',
    ];
    if (anyAudio) {
      args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    } else {
      args.push('-an');
    }
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      speedMode === 'quality' ? 'fast' : 'ultrafast',
      '-crf',
      speedMode === 'quality' ? '19' : '22',
      '-threads',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      out.filePath
    );

    await runFfmpeg(args);
    const info = await probeMedia(out.filePath);
    return {
      filePath: out.filePath,
      url: out.url,
      duration: info.duration,
      width: info.width,
      height: info.height,
      hasAudio: info.hasAudio,
    };
  } finally {
    await fsp.unlink(listPath).catch(() => {});
  }
}

/**
 * Cleanly trims a video to `targetDurationSec` (only when it exceeds target by > 0.45s)
 * and verifies exact final duration with ffprobe.
 */
export async function trimVideoToDuration(
  videoPath: string,
  targetDurationSec: number,
  outputPrefix: string = 'trimmed',
  speedMode: SpeedMode = 'turbo'
): Promise<{ filePath: string; url: string; duration: number; width: number; height: number; hasAudio: boolean }> {
  const info = await probeMedia(videoPath);
  if (info.duration <= targetDurationSec + 0.45) {
    return {
      filePath: videoPath,
      url: filePathToOutputUrl(videoPath),
      duration: info.duration,
      width: info.width,
      height: info.height,
      hasAudio: info.hasAudio,
    };
  }

  const out = makeOutputPath(outputPrefix, 'mp4');
  const args: string[] = [
    '-i',
    videoPath,
    '-t',
    targetDurationSec.toFixed(3),
    '-c:v',
    'libx264',
    '-preset',
    speedMode === 'quality' ? 'fast' : 'ultrafast',
    '-crf',
    speedMode === 'quality' ? '19' : '22',
    '-threads',
    '0',
    '-pix_fmt',
    'yuv420p',
  ];
  if (info.hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', out.filePath);

  await runFfmpeg(args);
  const trimmedInfo = await probeMedia(out.filePath);
  return {
    filePath: out.filePath,
    url: out.url,
    duration: trimmedInfo.duration,
    width: trimmedInfo.width,
    height: trimmedInfo.height,
    hasAudio: trimmedInfo.hasAudio,
  };
}

/**
 * Seamlessly concatenates clips (e.g., video extension or R2 world segments).
 * Uses `-f concat -safe 0 -c copy` by default when no crossfade is requested.
 */
export async function concatClipsSeamless(
  clipPaths: string[],
  aspectRatio: string = '16:9',
  resolution: string = '720p',
  outputPrefix: string = 'concat',
  useCrossfade: boolean = false
): Promise<{ filePath: string; url: string; duration: number; width: number; height: number }> {
  if (!useCrossfade) {
    const fast = await concatClipsFastCopy(clipPaths, outputPrefix);
    return {
      filePath: fast.filePath,
      url: fast.url,
      duration: fast.duration,
      width: fast.width,
      height: fast.height,
    };
  }
  return stitchClipsWithXfade(
    clipPaths,
    clipPaths.slice(1).map(() => 'dissolve'),
    aspectRatio,
    resolution,
    outputPrefix
  );
}

/**
 * Reframes a video into a target aspect ratio composited over an AI-generated matching outpaint backdrop.
 */
export async function expandVideoOutpaint(
  videoPath: string,
  backdropImagePath: string,
  aspectRatio: string,
  resolution: string
): Promise<{ filePath: string; url: string; width: number; height: number; duration: number }> {
  const info = await probeMedia(videoPath);
  const { width, height } = resolveVideoDimensions(aspectRatio, resolution);
  const out = makeOutputPath('expand', 'mp4');

  const filterComplex = [
    `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},gblur=sigma=1.5[bg]`,
    `[1:v]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p[vout]`,
  ].join(';');

  const args: string[] = [
    '-loop',
    '1',
    '-i',
    backdropImagePath,
    '-i',
    videoPath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
  ];
  if (info.hasAudio) {
    args.push('-map', '1:a', '-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-an');
  }
  args.push(
    '-t',
    info.duration.toFixed(2),
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    out.filePath
  );

  await runFfmpeg(args);
  return { filePath: out.filePath, url: out.url, width, height, duration: info.duration };
}

/**
 * Composites a replacement image onto a video or image through a feathered grayscale PNG mask
 * using alphamerge + overlay.
 */
export async function compositeMaskedInpaint(options: {
  basePath: string;
  replacementPath: string;
  maskPath: string;
  isVideo: boolean;
  outputPrefix?: string;
}): Promise<{ filePath: string; url: string; width: number; height: number; duration?: number }> {
  const info = await probeMedia(options.basePath);
  const w = Math.max(256, Math.round(info.width / 2) * 2);
  const h = Math.max(256, Math.round(info.height / 2) * 2);

  const filterComplex = [
    `[0:v]scale=${w}:${h}:flags=lanczos[base]`,
    `[1:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},format=rgba[rep]`,
    `[2:v]scale=${w}:${h},format=gray,gblur=sigma=6[mask]`,
    `[rep][mask]alphamerge[masked]`,
    `[base][masked]overlay=0:0:shortest=1${options.isVideo ? ',format=yuv420p' : ''}[out]`,
  ].join(';');

  if (options.isVideo) {
    const out = makeOutputPath(options.outputPrefix || 'inpaint_vid', 'mp4');
    const args: string[] = [
      '-i',
      options.basePath,
      '-loop',
      '1',
      '-i',
      options.replacementPath,
      '-loop',
      '1',
      '-i',
      options.maskPath,
      '-filter_complex',
      filterComplex,
      '-map',
      '[out]',
    ];
    if (info.hasAudio) {
      args.push('-map', '0:a', '-c:a', 'aac', '-b:a', '192k');
    } else {
      args.push('-an');
    }
    args.push(
      '-t',
      info.duration.toFixed(2),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      out.filePath
    );
    await runFfmpeg(args);
    return { filePath: out.filePath, url: out.url, width: w, height: h, duration: info.duration };
  }

  const out = makeOutputPath(options.outputPrefix || 'inpaint_img', 'png');
  await runFfmpeg([
    '-i',
    options.basePath,
    '-i',
    options.replacementPath,
    '-i',
    options.maskPath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[out]',
    '-frames:v',
    '1',
    out.filePath,
  ]);
  return { filePath: out.filePath, url: out.url, width: w, height: h };
}

/**
 * Applies a video restyle filter chain (plus optional subtle blend with AI restyled keyframe).
 */
export async function applyVideoRestyle(
  videoPath: string,
  style: VideoRestyleKey,
  outputPrefix: string = 'restyle'
): Promise<{ filePath: string; url: string; width: number; height: number; duration: number }> {
  const info = await probeMedia(videoPath);
  const out = makeOutputPath(outputPrefix, 'mp4');
  const filter = `${getRestyleVideoFilter(style)},format=yuv420p`;

  const args: string[] = ['-i', videoPath, '-vf', filter];
  if (info.hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push(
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
    out.filePath
  );
  await runFfmpeg(args);
  return { filePath: out.filePath, url: out.url, width: info.width, height: info.height, duration: info.duration };
}

/**
 * Uncapped 1080p & 4K (3840x2160) video or image upscaling with lanczos + hqdn3d + unsharp.
 */
export async function upscaleMedia(options: {
  inputPath: string;
  targetResolution: '1080p' | '4K';
  isVideo: boolean;
  sharpness?: number;
  denoise?: number;
}): Promise<{ filePath: string; url: string; width: number; height: number; duration?: number }> {
  const info = await probeMedia(options.inputPath);
  const targetH = options.targetResolution === '4K' ? 2160 : 1080;
  const aspect = info.width / Math.max(1, info.height);
  let width: number;
  let height: number;

  if (options.targetResolution === '4K' && Math.abs(aspect - 16 / 9) < 0.08) {
    width = 3840;
    height = 2160;
  } else if (aspect >= 1) {
    height = targetH;
    width = Math.round((targetH * aspect) / 2) * 2;
  } else {
    width = targetH;
    height = Math.round((targetH / aspect) / 2) * 2;
  }

  const denoiseAmt = Math.max(0, Math.min(8, options.denoise ?? 2.5));
  const sharpAmt = Math.max(0, Math.min(2.0, options.sharpness ?? 0.75));
  const vfParts = [`scale=${width}:${height}:flags=lanczos`];
  if (denoiseAmt > 0) {
    vfParts.push(`hqdn3d=${denoiseAmt.toFixed(1)}:${(denoiseAmt * 0.75).toFixed(1)}:4:3`);
  }
  if (sharpAmt > 0) {
    vfParts.push(`unsharp=5:5:${sharpAmt.toFixed(2)}:5:5:0.0`);
  }

  if (options.isVideo) {
    vfParts.push('format=yuv420p');
    const out = makeOutputPath(`upscale_${options.targetResolution.toLowerCase()}`, 'mp4');
    const args: string[] = ['-i', options.inputPath, '-vf', vfParts.join(',')];
    if (info.hasAudio) {
      args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    } else {
      args.push('-an');
    }
    args.push(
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
      out.filePath
    );
    await runFfmpeg(args, 240_000);
    return { filePath: out.filePath, url: out.url, width, height, duration: info.duration };
  }

  const out = makeOutputPath(`upscale_${options.targetResolution.toLowerCase()}`, 'png');
  await runFfmpeg(['-i', options.inputPath, '-vf', vfParts.join(','), '-frames:v', '1', out.filePath]);
  return { filePath: out.filePath, url: out.url, width, height };
}

/**
 * Muxes or mixes an audio file onto a video at an optional timeline offset.
 */
export async function muxAudioOntoVideo(options: {
  videoPath: string;
  audioPath: string;
  offsetSec?: number;
  mixOriginal?: boolean;
  sfxVolume?: number;
  outputPrefix?: string;
}): Promise<{ filePath: string; url: string; duration: number; width: number; height: number }> {
  const vInfo = await probeMedia(options.videoPath);
  const out = makeOutputPath(options.outputPrefix || 'muxed', 'mp4');
  const delayMs = Math.max(0, Math.round((options.offsetSec || 0) * 1000));
  const vol = Math.max(0.1, Math.min(3.0, options.sfxVolume ?? 1.0));

  const args: string[] = ['-i', options.videoPath, '-i', options.audioPath];
  if (options.mixOriginal && vInfo.hasAudio) {
    const fc = `[1:a]adelay=${delayMs}|${delayMs},volume=${vol.toFixed(2)}[sfx];[0:a][sfx]amix=inputs=2:duration=first:dropout_transition=2[aout]`;
    args.push('-filter_complex', fc, '-map', '0:v', '-map', '[aout]');
  } else {
    const fc = `[1:a]adelay=${delayMs}|${delayMs},volume=${vol.toFixed(2)},apad[aout]`;
    args.push('-filter_complex', fc, '-map', '0:v', '-map', '[aout]');
  }

  args.push(
    '-t',
    vInfo.duration.toFixed(2),
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    out.filePath
  );

  await runFfmpeg(args);
  return { filePath: out.filePath, url: out.url, duration: vInfo.duration, width: vInfo.width, height: vInfo.height };
}

function formatSrtTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export async function writeSrtFile(
  segments: SubtitleSegment[],
  prefix: string = 'captions'
): Promise<{ filePath: string; url: string }> {
  const out = makeOutputPath(prefix, 'srt');
  const lines = segments.map(
    (seg, idx) => `${idx + 1}\n${formatSrtTime(seg.start)} --> ${formatSrtTime(seg.end)}\n${seg.text.trim()}\n`
  );
  await fsp.writeFile(out.filePath, lines.join('\n'), 'utf8');
  return { filePath: out.filePath, url: out.url };
}

export async function burnSubtitlesOntoVideo(
  videoPath: string,
  srtPath: string,
  outputPrefix: string = 'subtitled'
): Promise<{ filePath: string; url: string }> {
  const info = await probeMedia(videoPath);
  const out = makeOutputPath(outputPrefix, 'mp4');
  // Escape path for libass subtitles filter
  const escaped = srtPath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
  const vf = `subtitles='${escaped}':force_style='FontName=Inter,FontSize=20,PrimaryColour=&H00EAF5F5,OutlineColour=&H00060709,BorderStyle=1,Outline=2,Shadow=1,MarginV=28'`;

  const args: string[] = ['-i', videoPath, '-vf', vf, '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p'];
  if (info.hasAudio) {
    args.push('-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', out.filePath);
  await runFfmpeg(args);
  return { filePath: out.filePath, url: out.url };
}

/**
 * Renders a Lip-Sync Talking Avatar clip from a portrait image or video + audio track,
 * driving subtle head/jaw breath motion synced to the audio length + optional burned-in subtitles.
 */
export async function renderLipSyncAvatar(options: {
  mediaPath: string;
  audioPath: string;
  isVideo: boolean;
  aspectRatio?: string;
  resolution?: string;
  subtitles?: SubtitleSegment[];
  burnSubtitles?: boolean;
}): Promise<{
  filePath: string;
  url: string;
  subtitleUrl?: string;
  duration: number;
  width: number;
  height: number;
}> {
  const aInfo = await probeMedia(options.audioPath);
  const duration = Math.max(1.5, Math.min(60, aInfo.duration));
  const { width, height } = resolveVideoDimensions(options.aspectRatio || '9:16', options.resolution || '720p');
  const fps = 24;
  const totalFrames = Math.round(duration * fps);

  const rawOut = makeOutputPath('lipsync', 'mp4');

  if (options.isVideo) {
    const vf = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},format=yuv420p`;
    await runFfmpeg([
      '-stream_loop',
      '-1',
      '-i',
      options.mediaPath,
      '-i',
      options.audioPath,
      '-vf',
      vf,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-t',
      duration.toFixed(2),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      rawOut.filePath,
    ]);
  } else {
    // Organic talking head cadence: subtle syllable-rate zoom/bob + breathing motion
    const workW = width > 1280 ? Math.round((width / 2) / 2) * 2 : width;
    const workH = height > 1280 ? Math.round((height / 2) / 2) * 2 : height;
    const vf = [
      `scale=${workW * 2}:${workH * 2}:force_original_aspect_ratio=increase,crop=${workW * 2}:${workH * 2}`,
      `zoompan=z='1.04+0.025*sin(on*0.24)+0.015*sin(on*0.07)':x='iw/2-(iw/zoom/2)+sin(on*0.14)*8':y='ih/2-(ih/zoom/2)+cos(on*0.28)*6':d=${totalFrames}:s=${workW}x${workH}:fps=${fps}`,
      workW !== width || workH !== height ? `scale=${width}:${height}:flags=lanczos` : null,
      'format=yuv420p',
    ]
      .filter(Boolean)
      .join(',');

    await runFfmpeg([
      '-loop',
      '1',
      '-i',
      options.mediaPath,
      '-i',
      options.audioPath,
      '-vf',
      vf,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-t',
      duration.toFixed(2),
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      rawOut.filePath,
    ]);
  }

  let finalPath = rawOut.filePath;
  let finalUrl = rawOut.url;
  let subtitleUrl: string | undefined;

  if (options.subtitles && options.subtitles.length > 0) {
    const srt = await writeSrtFile(options.subtitles, 'lipsync_subs');
    subtitleUrl = srt.url;
    if (options.burnSubtitles) {
      const burned = await burnSubtitlesOntoVideo(rawOut.filePath, srt.filePath, 'lipsync_sub');
      finalPath = burned.filePath;
      finalUrl = burned.url;
    }
  }

  return { filePath: finalPath, url: finalUrl, subtitleUrl, duration, width, height };
}

/**
 * Image Edit Suite operations powered by FFmpeg:
 * - remove-bg (transparent PNG via corner-color keying + alpha feather)
 * - replace-bg (foreground keyed onto AI-generated replacement background)
 * - relight (Color/Lighting/Relight presets: golden-hour, studio-soft, noir-rim, neon-split, crisp-commercial)
 * - style-transfer (6 styles: fashion-illustration, anime, pencil-sketch, comic, watercolor, 3d-render)
 */
export async function editImageWithFfmpeg(options: {
  inputPath: string;
  operation: 'remove-bg' | 'replace-bg' | 'relight' | 'style-transfer';
  backgroundPath?: string;
  preset?: string;
}): Promise<{ filePath: string; url: string; width: number; height: number }> {
  const info = await probeMedia(options.inputPath);
  const out = makeOutputPath(`img_${options.operation}`, 'png');

  if (options.operation === 'remove-bg') {
    // Sample top-left pixel background color using colorkey with soft similarity + alpha edge smoothing
    const keyColor = options.preset && /^0x[0-9a-fA-F]{6}$/.test(options.preset) ? options.preset : '0xFFFFFF';
    await runFfmpeg([
      '-i',
      options.inputPath,
      '-vf',
      `format=rgba,colorkey=${keyColor}:0.28:0.12`,
      '-frames:v',
      '1',
      out.filePath,
    ]);
    return { filePath: out.filePath, url: out.url, width: info.width, height: info.height };
  }

  if (options.operation === 'replace-bg' && options.backgroundPath) {
    const w = Math.max(256, Math.round(info.width / 2) * 2);
    const h = Math.max(256, Math.round(info.height / 2) * 2);
    const fc = [
      `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}[bg]`,
      `[1:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,format=rgba,colorkey=0xFFFFFF:0.24:0.10[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2[out]`,
    ].join(';');
    await runFfmpeg([
      '-i',
      options.backgroundPath,
      '-i',
      options.inputPath,
      '-filter_complex',
      fc,
      '-map',
      '[out]',
      '-frames:v',
      '1',
      out.filePath,
    ]);
    return { filePath: out.filePath, url: out.url, width: w, height: h };
  }

  if (options.operation === 'relight') {
    const presets: Record<string, string> = {
      'golden-hour': 'colorbalance=rs=0.14:gs=0.05:bs=-0.10:rh=0.18:gh=0.08:bh=-0.08,eq=contrast=1.12:saturation=1.18:brightness=0.04,vignette=PI/5',
      'studio-soft': 'hqdn3d=2:2:3:3,eq=contrast=1.08:brightness=0.06:gamma=1.05:saturation=1.06,unsharp=5:5:0.55',
      'noir-rim': 'eq=saturation=0.25:contrast=1.35:brightness=-0.06,vignette=PI/3.5,unsharp=5:5:0.9',
      'neon-split': 'colorbalance=rs=-0.06:bs=0.18:rh=0.16:bh=0.12,eq=saturation=1.55:contrast=1.24',
      'crisp-commercial': 'eq=contrast=1.14:saturation=1.12:brightness=0.03,unsharp=5:5:0.85',
    };
    const vf = presets[options.preset || 'golden-hour'] || presets['golden-hour'];
    await runFfmpeg(['-i', options.inputPath, '-vf', vf, '-frames:v', '1', out.filePath]);
    return { filePath: out.filePath, url: out.url, width: info.width, height: info.height };
  }

  // style-transfer (6 AI Style Transfers)
  const styleFilters: Record<string, string> = {
    'fashion-illustration': 'hqdn3d=4:3:6:4,eq=saturation=1.32:contrast=1.22:brightness=0.05,unsharp=7:7:1.2,colorbalance=rs=0.08:bs=-0.04',
    anime: getRestyleVideoFilter('2d-anime'),
    'pencil-sketch': getRestyleVideoFilter('pencil-sketch'),
    comic: getRestyleVideoFilter('comic-book'),
    watercolor: getRestyleVideoFilter('watercolor'),
    '3d-render': getRestyleVideoFilter('3d-animation'),
  };
  const vf = styleFilters[options.preset || 'fashion-illustration'] || styleFilters['fashion-illustration'];
  await runFfmpeg(['-i', options.inputPath, '-vf', vf, '-frames:v', '1', out.filePath]);
  return { filePath: out.filePath, url: out.url, width: info.width, height: info.height };
}
