import {
  type CameraMovement,
  type VideoRestyleKey,
  applyVideoRestyle,
  resolveMediaToLocalFile,
  upscaleMedia,
} from './ffmpegStudio.ts';
import {
  analyzeReferencesWithSuperVL,
  generateNvidiaImage,
  generateVideoSegmentFromKeyframe,
  sanitizePrompt,
} from './nvidiaClient.ts';

export type CanvasNodeType =
  | 'prompt'
  | 'reference-image'
  | 'motion-control'
  | 'model-arena'
  | 'batch-queue'
  | 'edit-upscale'
  | 'video-output';

export interface CanvasNode {
  id: string;
  type: CanvasNodeType;
  label: string;
  x: number;
  y: number;
  data: Record<string, unknown>;
}

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
}

export interface ProjectMemoryContext {
  characterSheets?: string;
  styleRules?: string;
  brandGuidelines?: string;
}

export interface CanvasNodeOutput {
  nodeId: string;
  type: CanvasNodeType;
  status: 'completed' | 'failed';
  prompt?: string;
  referenceSummary?: string;
  mediaUrl?: string;
  mediaPath?: string;
  thumbnailUrl?: string;
  mediaType?: 'image' | 'video' | 'text' | 'arena' | 'batch';
  items?: Array<{
    label: string;
    model?: string;
    url: string;
    thumbnailUrl?: string;
    mediaType: 'image' | 'video';
    renderBackend?: string;
  }>;
  error?: string;
}

function formatProjectMemory(mem?: ProjectMemoryContext): string {
  if (!mem) return '';
  return [
    mem.characterSheets ? `Character Sheets: ${mem.characterSheets}` : '',
    mem.styleRules ? `Style Rules: ${mem.styleRules}` : '',
    mem.brandGuidelines ? `Brand Guidelines: ${mem.brandGuidelines}` : '',
  ]
    .filter(Boolean)
    .join(' | ');
}

function topologicalSort(nodes: CanvasNode[], edges: CanvasEdge[]): CanvasNode[] {
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const byId = new Map<string, CanvasNode>();

  for (const n of nodes) {
    byId.set(n.id, n);
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    if (byId.has(e.source) && byId.has(e.target)) {
      adj.get(e.source)!.push(e.target);
      inDegree.set(e.target, (inDegree.get(e.target) || 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const ordered: CanvasNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = byId.get(id);
    if (node) ordered.push(node);
    for (const next of adj.get(id) || []) {
      const nextDeg = (inDegree.get(next) || 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  // Append any nodes in cycles so execution never silently drops nodes
  for (const n of nodes) {
    if (!ordered.some((o) => o.id === n.id)) {
      ordered.push(n);
    }
  }
  return ordered;
}

export async function executeCanvasGraph(params: {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  targetNodeId?: string;
  projectMemory?: ProjectMemoryContext;
  allowStaticFallback?: boolean;
  onProgress?: (progress: number, stage: string) => void;
}): Promise<{
  outputs: Record<string, CanvasNodeOutput>;
  primaryMediaUrl?: string;
  primaryThumbnailUrl?: string;
  executedOrder: string[];
}> {
  const report = params.onProgress || (() => {});
  const memoryText = formatProjectMemory(params.projectMemory);

  // If targetNodeId is specified, collect its upstream subgraph
  let activeNodes = params.nodes;
  if (params.targetNodeId) {
    const needed = new Set<string>([params.targetNodeId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of params.edges) {
        if (needed.has(e.target) && !needed.has(e.source)) {
          needed.add(e.source);
          changed = true;
        }
      }
    }
    activeNodes = params.nodes.filter((n) => needed.has(n.id));
  }

  const ordered = topologicalSort(activeNodes, params.edges);
  const outputs: Record<string, CanvasNodeOutput> = {};
  let primaryMediaUrl: string | undefined;
  let primaryThumbnailUrl: string | undefined;

  for (let i = 0; i < ordered.length; i++) {
    const node = ordered[i];
    const pct = 10 + Math.round((i / Math.max(1, ordered.length)) * 84);
    report(pct, `Executing node "${node.label}" (${node.type})...`);

    const upstreamIds = params.edges.filter((e) => e.target === node.id).map((e) => e.source);
    const upstream = upstreamIds.map((id) => outputs[id]).filter(Boolean);

    const inheritedPrompt = [
      ...upstream.map((u) => u.prompt).filter(Boolean),
      typeof node.data.prompt === 'string' ? node.data.prompt : '',
    ]
      .filter(Boolean)
      .join('. ');

    const inheritedRefSummary = upstream
      .map((u) => u.referenceSummary)
      .filter(Boolean)
      .join(' ');

    const combinedPrompt = sanitizePrompt(
      [inheritedPrompt, inheritedRefSummary, memoryText].filter(Boolean).join('. '),
      740
    );

    const upstreamVideo = upstream.find((u) => u.mediaType === 'video' && u.mediaPath);
    const upstreamImage = upstream.find((u) => u.mediaType === 'image' && u.mediaPath);

    try {
      if (node.type === 'prompt') {
        outputs[node.id] = {
          nodeId: node.id,
          type: node.type,
          status: 'completed',
          prompt: combinedPrompt || 'Cinematic scene',
          mediaType: 'text',
        };
      } else if (node.type === 'reference-image') {
        const imgInput = String(node.data.imageUrl || node.data.imageData || '');
        if (imgInput) {
          const localPath = await resolveMediaToLocalFile(imgInput, 'canvas_ref', 'png');
          const vl = await analyzeReferencesWithSuperVL({
            attachments: [{ role: 'character', filePath: localPath, label: node.label }],
            instruction: 'Extract concise visual reference anchors for downstream Canvas generation.',
          });
          outputs[node.id] = {
            nodeId: node.id,
            type: node.type,
            status: 'completed',
            referenceSummary: vl.summary,
            mediaUrl: imgInput.startsWith('/outputs/') ? imgInput : undefined,
            mediaPath: localPath,
            mediaType: 'image',
          };
        } else {
          // Generate a reference concept image on the fly if prompt is set
          const img = await generateNvidiaImage({
            prompt: combinedPrompt || 'Cinematic character concept sheet',
            aspectRatio: String(node.data.aspectRatio || '16:9'),
            prefix: 'canvas_ref',
          });
          outputs[node.id] = {
            nodeId: node.id,
            type: node.type,
            status: 'completed',
            referenceSummary: img.sanitizedPrompt,
            mediaUrl: img.url,
            mediaPath: img.filePath,
            thumbnailUrl: img.url,
            mediaType: 'image',
          };
        }
      } else if (node.type === 'motion-control') {
        const camera = (node.data.camera as CameraMovement) || 'handheld-tracking';
        const motionStrength = Number(node.data.motionStrength) || 0.75;
        outputs[node.id] = {
          nodeId: node.id,
          type: node.type,
          status: 'completed',
          prompt: `${combinedPrompt}. Camera motion: ${camera} (intensity ${motionStrength})`,
          mediaPath: upstreamImage?.mediaPath,
          mediaUrl: upstreamImage?.mediaUrl,
          mediaType: upstreamImage ? 'image' : 'text',
        };
      } else if (node.type === 'model-arena') {
        const models = Array.isArray(node.data.models) && node.data.models.length > 0
          ? (node.data.models as string[])
          : ['black-forest-labs/flux.2-klein-4b', 'black-forest-labs/flux-3-image-klein'];
        const aspectRatio = String(node.data.aspectRatio || '16:9');
        const arenaItems: CanvasNodeOutput['items'] = [];
        for (const m of models.slice(0, 4)) {
          const img = await generateNvidiaImage({
            prompt: combinedPrompt || 'Cinematic dark espresso film still',
            aspectRatio,
            model: m,
            prefix: 'arena',
          });
          arenaItems.push({
            label: m,
            model: img.model,
            url: img.url,
            thumbnailUrl: img.url,
            mediaType: 'image',
          });
        }
        outputs[node.id] = {
          nodeId: node.id,
          type: node.type,
          status: 'completed',
          prompt: combinedPrompt,
          mediaUrl: arenaItems[0]?.url,
          thumbnailUrl: arenaItems[0]?.url,
          mediaType: 'arena',
          items: arenaItems,
        };
        if (arenaItems[0]?.url) {
          primaryMediaUrl = arenaItems[0].url;
          primaryThumbnailUrl = arenaItems[0].url;
        }
      } else if (node.type === 'batch-queue') {
        const count = Math.max(1, Math.min(8, Number(node.data.batchCount) || 2));
        const aspectRatio = String(node.data.aspectRatio || '16:9');
        const resolution = String(node.data.resolution || '720p');
        const durationSec = Math.max(1, Math.min(15, Number(node.data.durationSec) || 4));
        const batchItems: CanvasNodeOutput['items'] = [];

        for (let b = 0; b < count; b++) {
          const clip = await generateVideoSegmentFromKeyframe({
            prompt: `${combinedPrompt || 'Cinematic film scene'} — variation ${b + 1}`,
            durationSec,
            aspectRatio,
            resolution,
            seed: Math.floor(Math.random() * 999999),
            audioCue: node.data.nativeAudio !== false ? combinedPrompt : undefined,
            outputPrefix: `canvas_batch_${b}`,
            allowStaticFallback: params.allowStaticFallback,
          });
          batchItems.push({
            label: `Take ${b + 1}`,
            model: clip.keyframeModel,
            url: clip.url,
            thumbnailUrl: clip.thumbnailUrl,
            mediaType: 'video',
            renderBackend: clip.renderBackend,
          });
        }
        outputs[node.id] = {
          nodeId: node.id,
          type: node.type,
          status: 'completed',
          prompt: combinedPrompt,
          mediaUrl: batchItems[0]?.url,
          thumbnailUrl: batchItems[0]?.thumbnailUrl,
          mediaType: 'batch',
          items: batchItems,
        };
        if (batchItems[0]?.url) {
          primaryMediaUrl = batchItems[0].url;
          primaryThumbnailUrl = batchItems[0].thumbnailUrl;
        }
      } else if (node.type === 'edit-upscale') {
        const sourcePath = upstreamVideo?.mediaPath || upstreamImage?.mediaPath;
        const isVideo = Boolean(upstreamVideo);
        if (!sourcePath) {
          throw new Error('Edit/Upscale node requires an upstream Video or Image node.');
        }
        const operation = String(node.data.operation || 'upscale-4k');
        if (operation.startsWith('restyle:') && isVideo) {
          const styleKey = operation.split(':')[1] as VideoRestyleKey;
          const restyled = await applyVideoRestyle(sourcePath, styleKey, 'canvas_restyle');
          outputs[node.id] = {
            nodeId: node.id,
            type: node.type,
            status: 'completed',
            mediaUrl: restyled.url,
            mediaPath: restyled.filePath,
            thumbnailUrl: upstreamVideo?.thumbnailUrl,
            mediaType: 'video',
          };
          primaryMediaUrl = restyled.url;
        } else {
          const targetRes = operation === 'upscale-1080p' ? '1080p' : '4K';
          const up = await upscaleMedia({
            inputPath: sourcePath,
            targetResolution: targetRes,
            isVideo,
          });
          outputs[node.id] = {
            nodeId: node.id,
            type: node.type,
            status: 'completed',
            mediaUrl: up.url,
            mediaPath: up.filePath,
            thumbnailUrl: isVideo ? upstreamVideo?.thumbnailUrl : up.url,
            mediaType: isVideo ? 'video' : 'image',
          };
          primaryMediaUrl = up.url;
        }
      } else {
        // video-output node
        const aspectRatio = String(node.data.aspectRatio || '16:9');
        const resolution = String(node.data.resolution || '1080p');
        const durationSec = Math.max(1, Math.min(15, Number(node.data.durationSec) || 5));
        const camera = (node.data.camera as CameraMovement) || 'slow-push-in';

        if (upstreamVideo) {
          outputs[node.id] = {
            nodeId: node.id,
            type: node.type,
            status: 'completed',
            mediaUrl: upstreamVideo.mediaUrl,
            mediaPath: upstreamVideo.mediaPath,
            thumbnailUrl: upstreamVideo.thumbnailUrl,
            mediaType: 'video',
          };
          primaryMediaUrl = upstreamVideo.mediaUrl;
          primaryThumbnailUrl = upstreamVideo.thumbnailUrl;
        } else {
          const clip = await generateVideoSegmentFromKeyframe({
            prompt: combinedPrompt || 'Cinematic master shot, moody studio lighting',
            keyframePath: upstreamImage?.mediaPath,
            keyframeUrl: upstreamImage?.mediaUrl,
            durationSec,
            aspectRatio,
            resolution,
            camera,
            audioCue: node.data.nativeAudio !== false ? combinedPrompt : undefined,
            outputPrefix: 'canvas_out',
            allowStaticFallback: params.allowStaticFallback,
          });
          outputs[node.id] = {
            nodeId: node.id,
            type: node.type,
            status: 'completed',
            prompt: combinedPrompt,
            mediaUrl: clip.url,
            mediaPath: clip.filePath,
            thumbnailUrl: clip.thumbnailUrl,
            mediaType: 'video',
          };
          primaryMediaUrl = clip.url;
          primaryThumbnailUrl = clip.thumbnailUrl;
        }
      }
    } catch (err: unknown) {
      outputs[node.id] = {
        nodeId: node.id,
        type: node.type,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    outputs,
    primaryMediaUrl,
    primaryThumbnailUrl,
    executedOrder: ordered.map((n) => n.id),
  };
}
