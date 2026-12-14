#!/usr/bin/env tsx
/**
 * Cinegen Studio Terminal CLI
 * Usage: npm run cli -- <command> [options]
 * Commands: status, generate, image, vibemv, upscale, world
 */

import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import path from 'node:path';

dotenv.config();

const PORT = process.env.PORT || '3001';
const BASE_URL = (process.env.CINEGEN_API_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const APP_NAME = process.env.APP_NAME || 'Cinegen Studio';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean | string[]>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const command = argv[0] || 'help';
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    let val: string | boolean = true;
    if (next !== undefined && !next.startsWith('--')) {
      val = next;
      i++;
    }
    if (flags[key] !== undefined) {
      const existing = flags[key];
      flags[key] = Array.isArray(existing) ? [...existing, String(val)] : [String(existing), String(val)];
    } else {
      flags[key] = val;
    }
  }
  return { command, flags };
}

function flagStr(flags: ParsedArgs['flags'], key: string, fallback?: string): string | undefined {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0];
  return fallback;
}

function flagList(flags: ParsedArgs['flags'], key: string): string[] {
  const v = flags[key];
  if (!v || typeof v === 'boolean') return [];
  return Array.isArray(v) ? v : [v];
}

function flagBool(flags: ParsedArgs['flags'], key: string, fallback: boolean): boolean {
  const v = flags[key];
  if (v === undefined) return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return !['false', '0', 'no'].includes(v.toLowerCase());
  return fallback;
}

async function apiJson<T>(endpoint: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${BASE_URL}${endpoint}`, init);
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${endpoint}: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text) as T;
}

async function downloadOutputIfRequested(outputUrl: string | undefined, outPath: string | undefined): Promise<void> {
  if (!outputUrl || !outPath) return;
  const fullUrl = outputUrl.startsWith('http') ? outputUrl : `${BASE_URL}${outputUrl}`;
  const resp = await fetch(fullUrl);
  if (!resp.ok) throw new Error(`Failed to download output (${resp.status}) from ${fullUrl}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  const abs = path.resolve(process.cwd(), outPath);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, buf);
  console.log(`Saved output to: ${abs}`);
}

function printHelp(): void {
  console.log(`${APP_NAME} CLI (connected to ${BASE_URL})`);
  console.log('\nCommands:');
  console.log('  status                                  Check NVIDIA NIM, FFmpeg & engine readiness');
  console.log('  generate --prompt "..." [options]       Generate video (--model, --ratio, --duration, --resolution, --audio, --batch, --ref, --out)');
  console.log('  image    --prompt "..." [options]       Generate AI image (--model, --ratio, --batch, --out)');
  console.log('  vibemv   --style cyberpunk [options]    Generate One-Click VibeMV (--audio, --character, --lyrics, --prompt, --ratio, --resolution, --out)');
  console.log('  upscale  --video <path|url> [options]   Upscale video to 1080p or 4K (--resolution 4K, --out)');
  console.log('  world    --prompt "..." [options]       Start R2 World, step, and export MP4 (--steps 2, --action forward, --mutate "...", --out)');
}

async function main(): Promise<void> {
  const { command, flags } = parseCliArgs(process.argv.slice(2));

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'status') {
    const data = await apiJson<Record<string, unknown>>('/api/v2/providers');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (command === 'generate') {
    const prompt = flagStr(flags, 'prompt');
    if (!prompt) throw new Error('Missing --prompt');
    const refs = flagList(flags, 'ref');
    const endpoint = refs.length > 0 ? '/api/v2/video/fusion' : '/api/v2/video/text';

    const payload: Record<string, unknown> = {
      prompt,
      model: flagStr(flags, 'model', 'cinegen-v6'),
      aspectRatio: flagStr(flags, 'ratio', '16:9'),
      durationSec: Number(flagStr(flags, 'duration', '5')),
      resolution: flagStr(flags, 'resolution', '1080p'),
      nativeAudio: flagBool(flags, 'audio', true),
      batchCount: Number(flagStr(flags, 'batch', '1')),
      multiShot: flagBool(flags, 'multishot', false),
      camera: flagStr(flags, 'camera', 'slow-push-in'),
      ...(flags['storyboard-preview'] !== undefined
        ? { allowStaticFallback: flagBool(flags, 'storyboard-preview', false) }
        : {}),
    };
    if (refs.length > 0) {
      payload.references = refs.map((r) => ({ role: 'character', url: r }));
    }

    console.log(`[${APP_NAME}] Submitting video generation to ${endpoint}...`);
    const job = await apiJson<{ id: string; status: string; outputUrl?: string; renderBackend?: string; error?: string }>(
      endpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    console.log(JSON.stringify(job, null, 2));
    await downloadOutputIfRequested(job.outputUrl, flagStr(flags, 'out'));
    return;
  }

  if (command === 'image') {
    const prompt = flagStr(flags, 'prompt');
    if (!prompt) throw new Error('Missing --prompt');
    console.log(`[${APP_NAME}] Generating image via NVIDIA NIM...`);
    const job = await apiJson<{ id: string; status: string; outputUrl?: string; model?: string }>(
      '/api/v2/image/generate',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          model: flagStr(flags, 'model'),
          aspectRatio: flagStr(flags, 'ratio', '16:9'),
          batchCount: Number(flagStr(flags, 'batch', '1')),
        }),
      }
    );
    console.log(JSON.stringify(job, null, 2));
    await downloadOutputIfRequested(job.outputUrl, flagStr(flags, 'out'));
    return;
  }

  if (command === 'vibemv') {
    console.log(`[${APP_NAME}] Rendering One-Click VibeMV...`);
    const job = await apiJson<{ id: string; status: string; outputUrl?: string; subtitleUrl?: string }>(
      '/api/v2/mv/vibemv',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audio: flagStr(flags, 'audio'),
          characterImage: flagStr(flags, 'character'),
          lyrics: flagStr(flags, 'lyrics'),
          prompt: flagStr(flags, 'prompt'),
          styleId: flagStr(flags, 'style', 'live-action-cinema'),
          aspectRatio: flagStr(flags, 'ratio', '16:9'),
          resolution: flagStr(flags, 'resolution', '720p'),
          burnCaptions: flagBool(flags, 'captions', true),
        }),
      }
    );
    console.log(JSON.stringify(job, null, 2));
    await downloadOutputIfRequested(job.outputUrl, flagStr(flags, 'out'));
    return;
  }

  if (command === 'upscale') {
    const video = flagStr(flags, 'video');
    if (!video) throw new Error('Missing --video <path|url>');
    const resolution = flagStr(flags, 'resolution', '4K');
    console.log(`[${APP_NAME}] Upscaling video to ${resolution}...`);
    const job = await apiJson<{ id: string; status: string; outputUrl?: string }>(
      '/api/v2/video/upscale',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ video, resolution }),
      }
    );
    console.log(JSON.stringify(job, null, 2));
    await downloadOutputIfRequested(job.outputUrl, flagStr(flags, 'out'));
    return;
  }

  if (command === 'world') {
    const prompt = flagStr(flags, 'prompt');
    if (!prompt) throw new Error('Missing --prompt');
    const stepCount = Math.max(0, Number(flagStr(flags, 'steps', '1')));
    const action = flagStr(flags, 'action', 'forward');
    const mutationPrompt = flagStr(flags, 'mutate');

    console.log(`[${APP_NAME}] Starting Cinegen R2 interactive world...`);
    const session = await apiJson<{ sessionId: string }>('/api/v2/world/r2/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt,
        aspectRatio: flagStr(flags, 'ratio', '16:9'),
        resolution: flagStr(flags, 'resolution', '720p'),
      }),
    });

    for (let i = 0; i < stepCount; i++) {
      console.log(`[${APP_NAME}] Stepping world (${i + 1}/${stepCount}: ${action})...`);
      await apiJson(`/api/v2/world/r2/${session.sessionId}/step`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, mutationPrompt }),
      });
    }

    console.log(`[${APP_NAME}] Exporting continuous R2 World MP4...`);
    const exported = await apiJson<{ id: string; outputUrl?: string }>(
      `/api/v2/world/r2/${session.sessionId}/export`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
    );
    console.log(JSON.stringify(exported, null, 2));
    await downloadOutputIfRequested(exported.outputUrl, flagStr(flags, 'out'));
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`[${APP_NAME} CLI Error]`, err instanceof Error ? err.message : String(err));
  process.exit(1);
});
