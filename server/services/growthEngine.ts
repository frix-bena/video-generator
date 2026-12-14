import fsp from 'node:fs/promises';
import {
  type CameraMovement,
  extractVideoFrames,
  generateTtsAudio,
  makeOutputPath,
  muxAudioOntoVideo,
  probeMedia,
  resolveMediaToLocalFile,
  stitchClipsWithXfade,
  writeSrtFile,
  burnSubtitlesOntoVideo,
} from './ffmpegStudio.ts';
import {
  analyzeReferencesWithSuperVL,
  generateVideoSegmentFromKeyframe,
  planDirectorShots,
  sanitizePrompt,
} from './nvidiaClient.ts';

export interface ProductInfo {
  id: string;
  title: string;
  description: string;
  price?: string;
  brand?: string;
  imageUrl?: string;
  productUrl?: string;
}

export interface RenderedAdVariant {
  aspectRatio: string;
  channel: string;
  hook: string;
  script: string;
  videoUrl: string;
  videoPath: string;
  thumbnailUrl: string;
  duration: number;
  width: number;
  height: number;
}

/**
 * Scrapes OpenGraph/meta product details from a Product URL safely without failing on blocked hosts.
 */
export async function scrapeProductUrl(url: string): Promise<ProductInfo> {
  const cleanUrl = url.trim();
  const fallbackTitle = cleanUrl
    .replace(/^https?:\/\/(www\.)?/, '')
    .split(/[/?#]/)
    .filter(Boolean)
    .slice(-1)[0]
    ?.replace(/[-_]+/g, ' ') || 'Featured Product';

  try {
    const resp = await fetch(cleanUrl, {
      headers: {
        'User-Agent': 'CinegenStudioBot/2.0 (+https://cinegen.studio)',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.ok) {
      const html = await resp.text();
      const getMeta = (prop: string): string => {
        const re = new RegExp(
          `<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`,
          'i'
        );
        return re.exec(html)?.[1]?.trim() || '';
      };
      const titleTag = /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1]?.trim() || '';
      const title = getMeta('og:title') || getMeta('twitter:title') || titleTag || fallbackTitle;
      const description =
        getMeta('og:description') ||
        getMeta('description') ||
        `Premium ${title} crafted for standout performance and modern style.`;
      const imageUrl = getMeta('og:image') || getMeta('twitter:image') || undefined;
      const price = getMeta('product:price:amount') || getMeta('og:price:amount') || undefined;
      const brand = getMeta('og:site_name') || undefined;

      return {
        id: `sku_${Date.now().toString(36)}`,
        title,
        description,
        price,
        brand,
        imageUrl,
        productUrl: cleanUrl,
      };
    }
  } catch {
    // Graceful fallback when URL is offline/unreachable
  }

  return {
    id: `sku_${Date.now().toString(36)}`,
    title: fallbackTitle,
    description: `High-converting commercial showcase for ${fallbackTitle}.`,
    productUrl: cleanUrl,
  };
}

/**
 * Product URL / Catalog Multi-Aspect Batch Ad Generator + Meta Catalog JSON/CSV export.
 */
export async function generateCatalogAdsBatch(params: {
  productUrl?: string;
  product?: Partial<ProductInfo>;
  productImage?: string;
  aspectRatios?: string[];
  resolution?: string;
  durationSec?: number;
  language?: string;
  speakerId?: string;
  brandTone?: string;
  allowStaticFallback?: boolean;
  onProgress?: (progress: number, stage: string) => void;
}): Promise<{
  product: ProductInfo;
  variants: RenderedAdVariant[];
  metaFeedJsonUrl: string;
  metaFeedCsvUrl: string;
  renderBackend: string;
}> {
  const report = params.onProgress || (() => {});
  report(8, 'Extracting product metadata and visual anchors...');

  let product: ProductInfo;
  if (params.productUrl) {
    const scraped = await scrapeProductUrl(params.productUrl);
    product = {
      ...scraped,
      title: params.product?.title || scraped.title,
      description: params.product?.description || scraped.description,
      price: params.product?.price || scraped.price,
      brand: params.product?.brand || scraped.brand,
      imageUrl: params.productImage || params.product?.imageUrl || scraped.imageUrl,
    };
  } else {
    product = {
      id: params.product?.id || `sku_${Date.now().toString(36)}`,
      title: params.product?.title || 'Signature Studio Product',
      description: params.product?.description || 'Engineered for everyday luxury and high performance.',
      price: params.product?.price || '$99',
      brand: params.product?.brand || 'Cinegen Brand',
      imageUrl: params.productImage || params.product?.imageUrl,
      productUrl: params.product?.productUrl,
    };
  }

  let productAnchor = '';
  let localProductImage: string | undefined;
  const imgSource = params.productImage || product.imageUrl;
  if (imgSource) {
    try {
      localProductImage = await resolveMediaToLocalFile(imgSource, 'growth_prod', 'png');
      const vl = await analyzeReferencesWithSuperVL({
        attachments: [{ role: 'product', filePath: localProductImage, label: product.title }],
        instruction: `Describe this product's exact shape, materials, colors, and packaging for high-end commercial ad generation.`,
      });
      productAnchor = vl.summary;
    } catch {
      // Optional image fetch fallback
    }
  }

  const ratios =
    params.aspectRatios && params.aspectRatios.length > 0
      ? params.aspectRatios
      : ['16:9', '9:16', '1:1'];
  const resolution = params.resolution || '720p';
  const durationSec = Math.max(3, Math.min(15, Number(params.durationSec) || 6));

  report(20, 'Drafting high-converting ad hooks and voiceover script...');
  const plan = await planDirectorShots({
    prompt: `Commercial product ad for "${product.title}" (${product.brand || 'Premium Brand'}). ${product.description}. Brand tone: ${params.brandTone || 'luxury cinematic performance'}. Language: ${params.language || 'en-US'}.`,
    durationSec,
    multiShot: true,
    visualAnchors: productAnchor,
  });

  const channelMap: Record<string, string> = {
    '16:9': 'YouTube / Connected TV / Landscape Feed',
    '9:16': 'Instagram Reels / TikTok / YouTube Shorts',
    '1:1': 'Meta Catalog Feed / Square Carousel',
    '4:5': 'Meta Portrait Feed',
  };

  const hookLines = [
    `Meet ${product.title} — designed to elevate every moment.`,
    `Upgrade to ${product.title}${product.price ? ` for ${product.price}` : ''}.`,
    `Crafted with precision. Experience ${product.title} today.`,
  ];

  const voiceText = hookLines.join(' ');
  const tts = await generateTtsAudio(voiceText, params.speakerId || 'elena-commercial');
  const srt = await writeSrtFile(
    [
      { start: 0.2, end: Math.max(1.5, durationSec * 0.45), text: hookLines[0] },
      { start: Math.max(1.5, durationSec * 0.45), end: Math.max(2.5, durationSec * 0.95), text: hookLines[1] },
    ],
    'growth_ad_subs'
  );

  const variants: RenderedAdVariant[] = [];
  let renderBackend = 'storyboard-preview';

  for (let i = 0; i < ratios.length; i++) {
    const ratio = ratios[i];
    const pct = 30 + Math.round((i / ratios.length) * 58);
    report(pct, `Rendering ${ratio} commercial ad (${channelMap[ratio] || ratio})...`);

    const shotClips: string[] = [];
    let thumbUrl = '';

    for (let sIdx = 0; sIdx < Math.min(2, plan.shots.length); sIdx++) {
      const shot = plan.shots[sIdx];
      const clip = await generateVideoSegmentFromKeyframe({
        prompt: sanitizePrompt(
          `High-end commercial product video shot for ${product.title}: ${shot.keyframePrompt}. ${productAnchor}. Clean studio lighting, commercial photography.`,
          720
        ),
        durationSec: Math.max(2, durationSec / Math.min(2, plan.shots.length)),
        aspectRatio: ratio,
        resolution,
        camera: shot.camera || (sIdx === 0 ? 'slow-push-in' : '360-orbit'),
        motionStrength: 0.72,
        outputPrefix: `ad_${ratio.replace(':', 'x')}_s${sIdx}`,
        allowStaticFallback: params.allowStaticFallback,
      });
      shotClips.push(clip.filePath);
      if (!thumbUrl) thumbUrl = clip.thumbnailUrl;
      renderBackend = clip.renderBackend;
    }

    const stitched = await stitchClipsWithXfade(
      shotClips,
      shotClips.slice(1).map(() => 'dissolve'),
      ratio,
      resolution,
      `ad_${ratio.replace(':', 'x')}`
    );

    const voiced = await muxAudioOntoVideo({
      videoPath: stitched.filePath,
      audioPath: tts.filePath,
      mixOriginal: false,
      outputPrefix: `ad_voiced_${ratio.replace(':', 'x')}`,
    });

    const burned = await burnSubtitlesOntoVideo(
      voiced.filePath,
      srt.filePath,
      `ad_final_${ratio.replace(':', 'x')}`
    );

    variants.push({
      aspectRatio: ratio,
      channel: channelMap[ratio] || `Social Ad (${ratio})`,
      hook: hookLines[i % hookLines.length],
      script: voiceText,
      videoUrl: burned.url,
      videoPath: burned.filePath,
      thumbnailUrl: thumbUrl,
      duration: voiced.duration,
      width: voiced.width,
      height: voiced.height,
    });
  }

  report(92, 'Exporting Meta Catalog Product Video JSON & CSV feeds...');
  const metaFeedItems = variants.map((v, idx) => ({
    id: `${product.id}_${v.aspectRatio.replace(':', 'x')}_${idx + 1}`,
    title: product.title,
    description: product.description,
    brand: product.brand || 'Cinegen Brand',
    price: product.price || '99.00 USD',
    availability: 'in stock',
    link: product.productUrl || 'https://cinegen.studio',
    image_link: v.thumbnailUrl,
    video_link: v.videoUrl,
    aspect_ratio: v.aspectRatio,
    channel: v.channel,
    ad_hook: v.hook,
  }));

  const jsonOut = makeOutputPath('meta_catalog_feed', 'json');
  await fsp.writeFile(jsonOut.filePath, JSON.stringify({ product, items: metaFeedItems }, null, 2), 'utf8');

  const csvOut = makeOutputPath('meta_catalog_feed', 'csv');
  const headers = ['id', 'title', 'description', 'brand', 'price', 'availability', 'link', 'image_link', 'video_link', 'aspect_ratio', 'channel'];
  const csvRows = [
    headers.join(','),
    ...metaFeedItems.map((item) =>
      headers
        .map((h) => `"${String((item as Record<string, unknown>)[h] ?? '').replace(/"/g, '""')}"`)
        .join(',')
    ),
  ];
  await fsp.writeFile(csvOut.filePath, csvRows.join('\n'), 'utf8');

  return {
    product,
    variants,
    metaFeedJsonUrl: jsonOut.url,
    metaFeedCsvUrl: csvOut.url,
    renderBackend,
  };
}

/**
 * Video Remake Agent: analyzes reference ad video cuts/pacing via FFmpeg + Super VL,
 * then recreates that exact ad structure for the user's product.
 */
export async function remakeReferenceAdVideo(params: {
  referenceVideo: string;
  productImage?: string;
  productTitle: string;
  instructions?: string;
  aspectRatio?: string;
  resolution?: string;
  allowStaticFallback?: boolean;
  onProgress?: (progress: number, stage: string) => void;
}): Promise<{
  videoUrl: string;
  videoPath: string;
  thumbnailUrl: string;
  adAnalysis: string;
  duration: number;
  width: number;
  height: number;
  renderBackend: string;
}> {
  const report = params.onProgress || (() => {});
  report(10, 'Extracting reference ad keyframes and pacing...');

  const refVideoPath = await resolveMediaToLocalFile(params.referenceVideo, 'remake_ref', 'mp4');
  const refInfo = await probeMedia(refVideoPath);
  const frames = await extractVideoFrames(refVideoPath, 4);

  const attachments: Array<{ role: 'video' | 'product'; filePath: string; isVideo?: boolean; label?: string }> = [
    { role: 'video', filePath: refVideoPath, isVideo: true, label: 'Reference Ad' },
  ];

  let productImagePath: string | undefined;
  if (params.productImage) {
    productImagePath = await resolveMediaToLocalFile(params.productImage, 'remake_prod', 'png');
    attachments.push({ role: 'product', filePath: productImagePath, label: params.productTitle });
  }

  report(28, 'Deconstructing ad pacing, hooks, and camera structure via Super VL...');
  const analysis = await analyzeReferencesWithSuperVL({
    attachments,
    instruction: `Analyze the reference ad video's shot pacing, hook structure, lighting, and camera moves, then map how to recreate that exact winning ad structure showcasing "${params.productTitle}". Extra notes: ${params.instructions || 'Keep punchy commercial energy.'}`,
  });

  // Clean extracted preview frames
  for (const f of frames) {
    await fsp.unlink(f).catch(() => {});
  }

  const targetDur = Math.max(4, Math.min(15, Math.round(refInfo.duration)));
  const ratio = params.aspectRatio || (refInfo.height > refInfo.width ? '9:16' : '16:9');
  const resolution = params.resolution || '720p';

  report(44, 'Planning shot-by-shot remake storyboard...');
  const plan = await planDirectorShots({
    prompt: `Remake commercial ad for "${params.productTitle}". Follow this exact analyzed ad structure and pacing: ${analysis.summary}. ${params.instructions || ''}`,
    durationSec: targetDur,
    multiShot: true,
    visualAnchors: analysis.summary,
  });

  const clips: string[] = [];
  let thumbnailUrl = '';
  let renderBackend = 'storyboard-preview';
  const cameras: CameraMovement[] = ['slow-push-in', 'handheld-tracking', '360-orbit', 'low-angle-hero'];

  for (let i = 0; i < plan.shots.length; i++) {
    const shot = plan.shots[i];
    report(52 + Math.round((i / plan.shots.length) * 35), `Rendering remake shot ${i + 1}/${plan.shots.length}...`);
    const clip = await generateVideoSegmentFromKeyframe({
      prompt: shot.keyframePrompt,
      durationSec: shot.durationSec,
      aspectRatio: ratio,
      resolution,
      camera: shot.camera || cameras[i % cameras.length],
      audioCue: shot.audioCue,
      outputPrefix: `remake_s${i}`,
      allowStaticFallback: params.allowStaticFallback,
    });
    clips.push(clip.filePath);
    if (!thumbnailUrl) thumbnailUrl = clip.thumbnailUrl;
    renderBackend = clip.renderBackend;
  }

  report(90, 'Assembling final remade ad...');
  const stitched = await stitchClipsWithXfade(
    clips,
    plan.shots.slice(0, -1).map((s) => s.transitionToNext),
    ratio,
    resolution,
    'remake_final'
  );

  return {
    videoUrl: stitched.url,
    videoPath: stitched.filePath,
    thumbnailUrl,
    adAnalysis: analysis.summary,
    duration: stitched.duration,
    width: stitched.width,
    height: stitched.height,
    renderBackend,
  };
}
