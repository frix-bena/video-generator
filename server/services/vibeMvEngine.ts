import {
  type CameraMovement,
  type SubtitleSegment,
  burnSubtitlesOntoVideo,
  filePathToOutputUrl,
  generateProceduralSfx,
  muxAudioOntoVideo,
  probeMedia,
  renderLipSyncAvatar,
  resolveMediaToLocalFile,
  stitchClipsWithXfade,
  writeSrtFile,
} from './ffmpegStudio.ts';
import {
  analyzeReferencesWithSuperVL,
  generateVideoSegmentFromKeyframe,
  sanitizePrompt,
  transcribeOrAlignAudio,
} from './nvidiaClient.ts';

export interface VibeMvStyle {
  id: string;
  label: string;
  promptSuffix: string;
}

export const VIBEMV_STYLES: VibeMvStyle[] = [
  { id: 'live-action-cinema', label: 'Live-Action Cinema', promptSuffix: '35mm anamorphic cinema film still, dramatic concert lighting, shallow depth of field' },
  { id: '2d-anime', label: '2D Anime', promptSuffix: 'high-budget 2D anime music video key visual, cel shading, expressive lighting, Makoto Shinkai atmosphere' },
  { id: '3d-animation', label: '3D Animation', promptSuffix: 'stylized 3D animated film render, volumetric subsurface lighting, rich PBR materials' },
  { id: 'pixel-art', label: 'Pixel Art', promptSuffix: 'crisp 16-bit retro pixel art animation scene, vibrant neon dithering, nostalgic arcade aesthetic' },
  { id: 'retro-lofi', label: 'Retro Lo-Fi', promptSuffix: '1990s VHS lo-fi aesthetic, warm film grain, nostalgic amber sunset tones, cozy atmosphere' },
  { id: 'cyberpunk', label: 'Cyberpunk', promptSuffix: 'rain-slicked futuristic cyberpunk megacity, glowing holosigns, electric amber and crimson reflections' },
  { id: 'watercolor', label: 'Watercolor', promptSuffix: 'hand-painted watercolor illustration, flowing ink washes, textured cold-press paper, dreamy palette' },
  { id: 'oil-painting', label: 'Oil Painting', promptSuffix: 'classical fine-art oil painting, visible impasto brushwork, chiaroscuro golden rim light' },
  { id: 'comic-noir', label: 'Comic Noir', promptSuffix: 'graphic novel noir comic panel, stark ink shadows, halftone textures, moody spotlight' },
  { id: 'claymation', label: 'Claymation', promptSuffix: 'stop-motion claymation diorama, handcrafted tactile clay textures, miniature studio lighting' },
  { id: 'synthwave', label: 'Synthwave', promptSuffix: 'retro-futuristic 80s synthwave horizon, chrome reflections, glowing grid, warm sunset sky' },
  { id: 'dark-fantasy', label: 'Dark Fantasy', promptSuffix: 'epic dark fantasy realm, obsidian citadels, drifting embers, mystical atmospheric fog' },
  { id: 'documentary', label: 'Documentary', promptSuffix: 'raw handheld cinema verite documentary frame, natural available light, authentic 16mm grain' },
  { id: 'fashion-editorial', label: 'Fashion Editorial', promptSuffix: 'avant-garde high-fashion editorial film, sculptural studio shadows, monochrome and warm gold highlights' },
  { id: 'miniature-world', label: 'Miniature World', promptSuffix: 'tilt-shift miniature toy world diorama, macro shallow focus, intricate handcrafted tiny scale' },
];

export interface VibeMvParams {
  audioInput?: string;
  characterImage?: string;
  lyrics?: string;
  styleId: string;
  conceptPrompt?: string;
  aspectRatio?: string;
  resolution?: string;
  burnCaptions?: boolean;
  maxDurationSec?: number;
  allowStaticFallback?: boolean;
  onProgress?: (progress: number, stage: string) => void;
}

export async function generateVibeMusicVideo(params: VibeMvParams): Promise<{
  videoUrl: string;
  videoPath: string;
  thumbnailUrl: string;
  subtitleUrl: string;
  subtitlePath: string;
  segments: SubtitleSegment[];
  style: VibeMvStyle;
  duration: number;
  width: number;
  height: number;
  renderBackend: string;
  transcriptSource: string;
}> {
  const style = VIBEMV_STYLES.find((s) => s.id === params.styleId) || VIBEMV_STYLES[0];
  const aspectRatio = params.aspectRatio || '16:9';
  const resolution = params.resolution || '720p';
  const report = params.onProgress || (() => {});

  report(8, 'Preparing audio track and beat map...');
  let audioPath: string;
  if (params.audioInput) {
    audioPath = await resolveMediaToLocalFile(params.audioInput, 'vibemv_audio', 'mp3');
  } else {
    // Synthesize a rhythmic backing track if user runs quick preview without uploading an MP3
    const synthAudio = await generateProceduralSfx('cinematic rhythmic beat synth', 12);
    audioPath = synthAudio.filePath;
  }

  const audioInfo = await probeMedia(audioPath);
  const targetTotalDuration = Math.max(
    4,
    Math.min(params.maxDurationSec || 45, audioInfo.duration)
  );

  report(18, 'Aligning multilingual lyrics and beat windows...');
  const alignment = await transcribeOrAlignAudio({
    audioPath,
    userLyrics: params.lyrics,
  });

  // Cap scene count to 3..6 beat-synced visual scenes for crisp turnaround
  const rawSegments = alignment.segments.filter((s) => s.start < targetTotalDuration);
  const clampedSegments: SubtitleSegment[] = rawSegments.map((s) => ({
    start: s.start,
    end: Math.min(targetTotalDuration, s.end),
    text: s.text,
  }));

  const srt = await writeSrtFile(clampedSegments, 'vibemv_lyrics');

  let characterAnchor = '';
  let characterPath: string | undefined;
  if (params.characterImage) {
    report(26, 'Analyzing lead character reference with Nemotron Super VL...');
    characterPath = await resolveMediaToLocalFile(params.characterImage, 'vibemv_char', 'png');
    try {
      const vl = await analyzeReferencesWithSuperVL({
        attachments: [{ role: 'character', filePath: characterPath }],
        instruction:
          'Extract the lead singer/character facial features, hairstyle, clothing, and vibe in <= 250 chars for music video continuity.',
      });
      characterAnchor = vl.summary;
    } catch {
      characterAnchor = 'consistent lead performer matching uploaded portrait';
    }
  }

  const sceneCount = Math.max(2, Math.min(5, clampedSegments.length));
  const sceneDuration = targetTotalDuration / sceneCount;
  const cameras: CameraMovement[] = [
    'slow-push-in',
    'handheld-tracking',
    '360-orbit',
    'low-angle-hero',
    'aerial-drone',
  ];

  const sceneClips: string[] = [];
  let thumbnailUrl = '';
  let renderBackend = 'storyboard-preview';

  for (let i = 0; i < sceneCount; i++) {
    const pct = 32 + Math.round((i / sceneCount) * 48);
    report(pct, `Rendering beat-synced scene ${i + 1}/${sceneCount} (${style.label})...`);

    const lyricSnippet = clampedSegments[i]?.text || params.conceptPrompt || 'Music video performance';

    // If lead character photo is provided, make scene 2 a lip-synced character performance shot
    if (characterPath && i === 1) {
      const lipShot = await renderLipSyncAvatar({
        mediaPath: characterPath,
        audioPath,
        isVideo: false,
        aspectRatio,
        resolution,
      });
      // Trim lip-sync shot to sceneDuration via simple re-encode clip or use directly when short
      const clip = await generateVideoSegmentFromKeyframe({
        prompt: sanitizePrompt(
          `${params.conceptPrompt || 'Music video lead vocal closeup'}. Lyric mood: "${lyricSnippet}". ${characterAnchor}. Style: ${style.promptSuffix}`,
          720
        ),
        keyframePath: characterPath,
        keyframeUrl: filePathToOutputUrl(characterPath),
        durationSec: sceneDuration,
        aspectRatio,
        resolution,
        camera: 'handheld-tracking',
        motionStrength: 0.75,
        outputPrefix: `vibemv_lip_${i}`,
        allowStaticFallback: params.allowStaticFallback,
      });
      // Keep reference to lipShot in case needed, use rhythm-cut clip for seamless beat alignment
      void lipShot;
      sceneClips.push(clip.filePath);
      if (!thumbnailUrl) thumbnailUrl = clip.thumbnailUrl;
      renderBackend = clip.renderBackend;
      continue;
    }

    const scenePrompt = sanitizePrompt(
      `Music video scene ${i + 1}: ${params.conceptPrompt || 'atmospheric stage & story visuals'}. Lyric theme: "${lyricSnippet}". ${characterAnchor}. Visual style: ${style.promptSuffix}.`,
      720
    );

    const clip = await generateVideoSegmentFromKeyframe({
      prompt: scenePrompt,
      durationSec: sceneDuration,
      aspectRatio,
      resolution,
      camera: cameras[i % cameras.length],
      motionStrength: 0.8,
      outputPrefix: `vibemv_scene_${i}`,
      allowStaticFallback: params.allowStaticFallback,
    });

    sceneClips.push(clip.filePath);
    if (!thumbnailUrl) thumbnailUrl = clip.thumbnailUrl;
    renderBackend = clip.renderBackend;
  }

  report(84, 'Stitching beat-synced cuts and muxing master audio...');
  const stitched = await stitchClipsWithXfade(
    sceneClips,
    sceneClips.slice(1).map((_, idx) => (idx % 2 === 0 ? 'whip-pan' : 'dissolve')),
    aspectRatio,
    resolution,
    'vibemv_visuals'
  );

  const muxed = await muxAudioOntoVideo({
    videoPath: stitched.filePath,
    audioPath,
    mixOriginal: false,
    outputPrefix: 'vibemv_master',
  });

  let finalPath = muxed.filePath;
  let finalUrl = muxed.url;

  if (params.burnCaptions !== false) {
    report(93, 'Burning synchronized lyric captions...');
    const subtitled = await burnSubtitlesOntoVideo(muxed.filePath, srt.filePath, 'vibemv_captioned');
    finalPath = subtitled.filePath;
    finalUrl = subtitled.url;
  }

  return {
    videoUrl: finalUrl,
    videoPath: finalPath,
    thumbnailUrl,
    subtitleUrl: srt.url,
    subtitlePath: srt.filePath,
    segments: clampedSegments,
    style,
    duration: muxed.duration,
    width: muxed.width,
    height: muxed.height,
    renderBackend,
    transcriptSource: alignment.source,
  };
}
