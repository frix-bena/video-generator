import React, { useEffect, useState } from 'react';
import {
  Clapperboard,
  Film,
  Layers,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  Zap,
} from 'lucide-react';
import {
  type StudioJob,
  clearTransfer,
  formatProjectMemoryString,
  setStoryboardPreviewMode,
  submitStudioJob,
  uploadLocalFile,
  useStudioStore,
} from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';
import {
  VideoEngineBadgePill,
  VideoEngineBanner,
  normalizeVideoEngineBadge,
} from '../layout/VideoEngineBanner.tsx';

type VideoMode = 'text' | 'image' | 'first-last' | 'fusion' | 'transition' | 'extend-expand';

const STUDIO_VIDEO_MODELS = [
  { id: 'cinegen-v6', label: 'Cinegen V6 (Flagship • Multi-Shot • 10 Refs • Sync Audio)' },
  { id: 'cinegen-c1', label: 'Cinegen C1 (Film Combat/VFX • Storyboard-to-Video • 7 Refs)' },
  { id: 'cinegen-v5.6-fast', label: 'Cinegen v5.6 Fast (Low-Latency Drafting)' },
  { id: 'cinegen-v5.0-fast', label: 'Cinegen v5.0 Fast (Balanced Drafting)' },
  { id: 'cinegen-v4.5-fast', label: 'Cinegen v4.5 Fast (Rapid Classic)' },
  { id: 'wan2.2-animate', label: 'Multi-Model Hub: Wan 2.2 Animate 14B' },
  { id: 'cosmos-world', label: 'Multi-Model Hub: Cosmos 1.0 Diffusion 7B' },
];

const IMAGE_BACKENDS = [
  { id: 'black-forest-labs/flux.2-klein-4b', label: 'FLUX.2 Klein 4B (Default)' },
  { id: 'black-forest-labs/flux-3-image-klein', label: 'FLUX.3 Image Klein' },
  { id: 'qwen/qwen-image', label: 'Qwen-Image' },
  { id: 'black-forest-labs/flux.1-schnell', label: 'FLUX.1 Schnell' },
];

const ASPECT_RATIOS = ['16:9', '9:16', '4:3', '3:4', '1:1', '2:3', '3:2', '21:9'];
const RESOLUTIONS = ['360p', '540p', '720p', '1080p', '4K'];
const DURATION_PRESETS: Array<{ sec: number; label: string }> = [
  { sec: 5, label: '5s' },
  { sec: 10, label: '10s' },
  { sec: 15, label: '15s' },
  { sec: 30, label: '30s' },
  { sec: 60, label: '60s (1m)' },
  { sec: 120, label: '120s (2m)' },
  { sec: 180, label: '180s (3m)' },
];
const CAMERAS = [
  { id: 'slow-push-in', label: 'Slow Push-In' },
  { id: 'pull-out', label: 'Pull-Out' },
  { id: 'handheld-tracking', label: 'Handheld Tracking' },
  { id: '360-orbit', label: '360° Orbit' },
  { id: 'pan-left', label: 'Pan Left' },
  { id: 'pan-right', label: 'Pan Right' },
  { id: 'tilt-up', label: 'Tilt Up' },
  { id: 'tilt-down', label: 'Tilt Down' },
  { id: 'low-angle-hero', label: 'Low-Angle Hero' },
  { id: 'aerial-drone', label: 'Aerial Drone' },
  { id: 'fpv-pov', label: 'FPV / POV' },
  { id: 'static', label: 'Static Tripod' },
];

const VFX_OPTIONS = [
  { id: 'none', label: 'None (Clean Optics)' },
  { id: 'volumetric-lighting', label: 'Volumetric Lighting' },
  { id: 'particles', label: 'Embers & Particles' },
  { id: 'fluid-glow', label: 'Fluid Atmosphere' },
  { id: 'anamorphic-film', label: 'Anamorphic Cinema' },
];

const TRANSITIONS = ['dissolve', 'cut', 'fade', 'wipeleft', 'wiperight', 'zoomin', 'whip-pan'];

export const VideoStudio: React.FC = () => {
  const store = useStudioStore();
  const [mode, setMode] = useState<VideoMode>('text');
  const [model, setModel] = useState('cinegen-v6');
  const [imageModel, setImageModel] = useState('black-forest-labs/flux.2-klein-4b');
  const [prompt, setPrompt] = useState(
    'A lone espresso bar barista pouring latte art inside a rain-streaked obsidian jazz lounge at midnight, warm tungsten bokeh, 35mm cinema'
  );
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [speedMode, setSpeedMode] = useState<'turbo' | 'quality'>('turbo');
  const [resolution, setResolution] = useState('720p');
  const [durationSec, setDurationSec] = useState(15);
  const [camera, setCamera] = useState('slow-push-in');
  const [motionStrength, setMotionStrength] = useState(0.7);
  const [multiShot, setMultiShot] = useState(false);
  const [nativeAudio, setNativeAudio] = useState(true);
  const [batchCount, setBatchCount] = useState(1);
  const [vfx, setVfx] = useState('none');
  const [storyboardUrl, setStoryboardUrl] = useState('');

  // Mode-specific inputs
  const [i2vImage, setI2vImage] = useState('');
  const [firstFrame, setFirstFrame] = useState('');
  const [lastFrame, setLastFrame] = useState('');
  const [fusionRefs, setFusionRefs] = useState<
    Array<{ role: 'character' | 'outfit' | 'product' | 'prop' | 'environment' | 'video'; label: string; url: string; isVideo: boolean }>
  >([]);
  const [transitionSegs, setTransitionSegs] = useState<
    Array<{ media: string; prompt: string; durationSec: number; camera: string; transition: string }>
  >([
    { media: '', prompt: 'Wide establishing shot of a misty mountain cliff at dawn', durationSec: 3, camera: 'aerial-drone', transition: 'dissolve' },
    { media: '', prompt: 'Close-up of a climber gripping obsidian rock as golden sun breaks through', durationSec: 3, camera: 'slow-push-in', transition: 'whip-pan' },
  ]);
  const [extendExpandAction, setExtendExpandAction] = useState<'extend' | 'expand'>('extend');
  const [sourceVideoUrl, setSourceVideoUrl] = useState('');

  // Active execution state
  const [busy, setBusy] = useState(false);
  const [liveJob, setLiveJob] = useState<StudioJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Consume cross-workspace transfers (Extend, Image-to-Video, Fusion, Agent)
  useEffect(() => {
    const t = store.transfer;
    if (!t || t.targetTab !== 'video') return;
    if (t.action === 'extend' && t.mediaUrl) {
      setMode('extend-expand');
      setExtendExpandAction('extend');
      setSourceVideoUrl(t.mediaUrl);
    } else if (t.action === 'image-to-video' && t.mediaUrl) {
      setMode('image');
      setI2vImage(t.mediaUrl);
    } else if (t.action === 'fusion-ref' && t.mediaUrl) {
      setMode('fusion');
      setFusionRefs((prev) =>
        prev.length >= 10
          ? prev
          : [...prev, { role: 'character', label: 'Studio Asset', url: t.mediaUrl!, isVideo: false }]
      );
    } else if (t.action === 'agent-render') {
      setMode('text');
      if (t.prompt) setPrompt(t.prompt);
      if (t.model) setModel(t.model);
      if (t.aspectRatio) setAspectRatio(t.aspectRatio);
      if (t.durationSec) setDurationSec(t.durationSec);
      if (t.resolution) setResolution(t.resolution);
      if (t.camera) setCamera(t.camera);
      if (t.nativeAudio !== undefined) setNativeAudio(t.nativeAudio);
    }
    clearTransfer();
  }, [store.transfer]);

  const handleFileUpload = async (
    file: File | undefined,
    onDone: (url: string) => void
  ) => {
    if (!file) return;
    try {
      setError(null);
      const up = await uploadLocalFile(file);
      onDone(up.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'File upload failed');
    }
  };

  const handleGenerate = async () => {
    setBusy(true);
    setError(null);
    const projectMemory = formatProjectMemoryString(store.projectMemory);

    try {
      let job: StudioJob;
      if (mode === 'text') {
        job = await submitStudioJob(
          '/api/v2/video/text',
          {
            prompt,
            model,
            imageModel,
            aspectRatio,
            resolution,
            speedMode,
            durationSec,
            camera,
            multiShot,
            nativeAudio,
            batchCount,
            vfx: vfx !== 'none' ? vfx : undefined,
            storyboardImage: storyboardUrl || undefined,
            projectMemory,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      } else if (mode === 'image') {
        if (!i2vImage) throw new Error('Upload or paste a source image for Image-to-Video.');
        job = await submitStudioJob(
          '/api/v2/video/image',
          {
            image: i2vImage,
            prompt,
            model,
            aspectRatio,
            resolution,
            speedMode,
            durationSec,
            camera,
            motionStrength,
            nativeAudio,
            vfx: vfx !== 'none' ? vfx : undefined,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      } else if (mode === 'first-last') {
        if (!firstFrame || !lastFrame) throw new Error('Upload both Start Frame and End Frame.');
        job = await submitStudioJob(
          '/api/v2/video/first-last',
          {
            firstFrame,
            lastFrame,
            prompt,
            model,
            aspectRatio,
            resolution,
            durationSec,
            nativeAudio,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      } else if (mode === 'fusion') {
        job = await submitStudioJob(
          '/api/v2/video/fusion',
          {
            prompt,
            model,
            references: fusionRefs,
            aspectRatio,
            resolution,
            durationSec,
            camera,
            multiShot,
            nativeAudio,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      } else if (mode === 'transition') {
        job = await submitStudioJob(
          '/api/v2/video/transition',
          {
            model,
            segments: transitionSegs,
            aspectRatio,
            resolution,
            nativeAudio,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      } else {
        if (!sourceVideoUrl) throw new Error('Upload or select a source video to Extend or Expand.');
        const endpoint = extendExpandAction === 'extend' ? '/api/v2/video/extend' : '/api/v2/video/expand';
        job = await submitStudioJob(
          endpoint,
          {
            video: sourceVideoUrl,
            prompt,
            aspectRatio,
            resolution,
            durationSec,
            camera,
            model,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      }
      setLiveJob(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Generation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleResumeJob = async (jobId: string) => {
    setBusy(true);
    setError(null);
    try {
      const resumed = await submitStudioJob(
        `/api/v2/jobs/${encodeURIComponent(jobId)}/resume`,
        { allowStaticFallback: store.storyboardPreviewMode },
        setLiveJob
      );
      setLiveJob(resumed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Resume failed');
    } finally {
      setBusy(false);
    }
  };

  const recentVideos = store.jobs.filter(
    (j) => j.status === 'completed' && j.outputUrl && j.outputUrl.endsWith('.mp4')
  );

  const isLiveResumable = Boolean(liveJob?.metadata?.resumable);
  const liveStatusNote =
    typeof liveJob?.metadata?.statusNote === 'string' ? liveJob.metadata.statusNote : '';

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div className="cg-between">
        <div>
          <h1 className="cg-h1">Video Generation &amp; Scene Control</h1>
          <div className="cg-muted">
            Lightricks LTX-2-3 + LTX-Distilled Fast ZeroGPU — 5s–180s (3m) Auto-Chained, 360p–4K Ultra HD, Native Sync Audio, Resumable Checkpoints.
          </div>
        </div>
        <div className="cg-row">
          <span className="cg-badge cg-badge-emerald">Zero Watermarks</span>
          <span className="cg-badge cg-badge-amber">Commercial Ready</span>
        </div>
      </div>

      {/* 6 Video Generation Modes */}
      <div className="cg-tabs">
        {[
          { id: 'text', label: '1. Text-to-Video & Multi-Shot' },
          { id: 'image', label: '2. Image-to-Video' },
          { id: 'first-last', label: '3. First & Last Frame' },
          { id: 'fusion', label: '4. Reference Fusion (10 Img + 2 Vid)' },
          { id: 'transition', label: '5. Multi-Transition (2–8 Segs)' },
          { id: 'extend-expand', label: '6. Endless Extend & Outpaint Expand' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            className={`cg-tab ${mode === t.id ? 'active' : ''}`}
            onClick={() => setMode(t.id as VideoMode)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="cg-grid-2">
        {/* Controls Column */}
        <div className="cg-panel cg-col">
          <div className="cg-field">
            <label className="cg-label">Engine &amp; Multi-Model Selector</label>
            <select className="cg-select" value={model} onChange={(e) => setModel(e.target.value)}>
              {STUDIO_VIDEO_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          <div className="cg-grid-equal">
            <div className="cg-field">
              <label className="cg-label">Keyframe Image Model</label>
              <select
                className="cg-select"
                value={imageModel}
                onChange={(e) => setImageModel(e.target.value)}
              >
                {IMAGE_BACKENDS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="cg-field">
              <label className="cg-label">Camera Movement</label>
              <select className="cg-select" value={camera} onChange={(e) => setCamera(e.target.value)}>
                {CAMERAS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Mode-specific inputs */}
          {mode === 'image' && (
            <div className="cg-card cg-col">
              <label className="cg-label">Start Image (Image-to-Video)</label>
              <div className="cg-row">
                <label className="cg-btn cg-btn-sm">
                  <Upload size={13} /> Upload Image
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={(e) => handleFileUpload(e.target.files?.[0], setI2vImage)}
                  />
                </label>
                <input
                  className="cg-input"
                  style={{ flex: 1 }}
                  placeholder="/outputs/... or https://..."
                  value={i2vImage}
                  onChange={(e) => setI2vImage(e.target.value)}
                />
              </div>
              {i2vImage && (
                <img src={i2vImage} alt="Source" style={{ maxHeight: 140, borderRadius: 6, objectFit: 'contain' }} />
              )}
              <div className="cg-field">
                <div className="cg-between">
                  <label className="cg-label">Motion Strength</label>
                  <span className="cg-small">{motionStrength.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  className="cg-range"
                  min={0.15}
                  max={1.4}
                  step={0.05}
                  value={motionStrength}
                  onChange={(e) => setMotionStrength(Number(e.target.value))}
                />
              </div>
            </div>
          )}

          {mode === 'first-last' && (
            <div className="cg-grid-equal">
              <div className="cg-card cg-col">
                <label className="cg-label">Start Frame</label>
                <label className="cg-dropzone">
                  <Upload size={16} />
                  <div className="cg-small">Upload Start Keyframe</div>
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={(e) => handleFileUpload(e.target.files?.[0], setFirstFrame)}
                  />
                </label>
                {firstFrame && <img src={firstFrame} alt="Start" style={{ maxHeight: 100, borderRadius: 6, objectFit: 'cover' }} />}
              </div>
              <div className="cg-card cg-col">
                <label className="cg-label">End Frame</label>
                <label className="cg-dropzone">
                  <Upload size={16} />
                  <div className="cg-small">Upload End Keyframe</div>
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={(e) => handleFileUpload(e.target.files?.[0], setLastFrame)}
                  />
                </label>
                {lastFrame && <img src={lastFrame} alt="End" style={{ maxHeight: 100, borderRadius: 6, objectFit: 'cover' }} />}
              </div>
            </div>
          )}

          {mode === 'fusion' && (
            <div className="cg-card cg-col">
              <div className="cg-between">
                <label className="cg-label">Reference Slots ({fusionRefs.length}/12 • max 10 Img + 2 Vid)</label>
                <label className="cg-btn cg-btn-sm">
                  <Plus size={13} /> Add Reference
                  <input
                    type="file"
                    accept="image/*,video/*"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const isVideo = f.type.startsWith('video/');
                      handleFileUpload(f, (url) => {
                        setFusionRefs((prev) => [
                          ...prev,
                          {
                            role: isVideo ? 'video' : 'character',
                            label: f.name,
                            url,
                            isVideo,
                          },
                        ]);
                      });
                    }}
                  />
                </label>
              </div>
              {fusionRefs.length === 0 ? (
                <div className="cg-small">
                  Attach up to 10 labeled images (Character, Outfit, Product, Prop, Environment) and up to 2 reference videos for Super VL continuity extraction.
                </div>
              ) : (
                <div className="cg-col" style={{ gap: 6 }}>
                  {fusionRefs.map((ref, idx) => (
                    <div key={idx} className="cg-row" style={{ flexWrap: 'nowrap' }}>
                      <select
                        className="cg-select"
                        style={{ width: 130 }}
                        value={ref.role}
                        onChange={(e) =>
                          setFusionRefs((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, role: e.target.value as typeof r.role } : r))
                          )
                        }
                      >
                        <option value="character">Character</option>
                        <option value="outfit">Outfit</option>
                        <option value="product">Product</option>
                        <option value="prop">Prop</option>
                        <option value="environment">Environment</option>
                        <option value="video">Ref Video</option>
                      </select>
                      <input
                        className="cg-input"
                        value={ref.label}
                        onChange={(e) =>
                          setFusionRefs((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, label: e.target.value } : r))
                          )
                        }
                      />
                      <button
                        type="button"
                        className="cg-btn cg-btn-sm"
                        onClick={() => setFusionRefs((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {mode === 'transition' && (
            <div className="cg-card cg-col">
              <div className="cg-between">
                <label className="cg-label">Ordered Segments ({transitionSegs.length} of 2–8)</label>
                {transitionSegs.length < 8 && (
                  <button
                    type="button"
                    className="cg-btn cg-btn-sm"
                    onClick={() =>
                      setTransitionSegs((prev) => [
                        ...prev,
                        { media: '', prompt: 'Next cinematic beat', durationSec: 3, camera: 'slow-push-in', transition: 'dissolve' },
                      ])
                    }
                  >
                    <Plus size={13} /> Add Segment
                  </button>
                )}
              </div>
              {transitionSegs.map((seg, idx) => (
                <div
                  key={idx}
                  style={{
                    border: '1px solid var(--cg-border)',
                    borderRadius: 8,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div className="cg-between">
                    <span className="cg-badge cg-badge-amber">Segment {idx + 1}</span>
                    <div className="cg-row">
                      <label className="cg-btn cg-btn-sm">
                        <Upload size={12} /> Keyframe/Clip
                        <input
                          type="file"
                          accept="image/*,video/*"
                          style={{ display: 'none' }}
                          onChange={(e) =>
                            handleFileUpload(e.target.files?.[0], (url) =>
                              setTransitionSegs((prev) =>
                                prev.map((s, i) => (i === idx ? { ...s, media: url } : s))
                              )
                            )
                          }
                        />
                      </label>
                      {transitionSegs.length > 2 && (
                        <button
                          type="button"
                          className="cg-btn cg-btn-sm"
                          onClick={() => setTransitionSegs((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    className="cg-input"
                    placeholder="Segment prompt..."
                    value={seg.prompt}
                    onChange={(e) =>
                      setTransitionSegs((prev) =>
                        prev.map((s, i) => (i === idx ? { ...s, prompt: e.target.value } : s))
                      )
                    }
                  />
                  <div className="cg-row">
                    <input
                      type="number"
                      className="cg-input"
                      style={{ width: 80 }}
                      min={1}
                      max={10}
                      value={seg.durationSec}
                      onChange={(e) =>
                        setTransitionSegs((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, durationSec: Number(e.target.value) } : s))
                        )
                      }
                    />
                    <select
                      className="cg-select"
                      style={{ flex: 1 }}
                      value={seg.camera}
                      onChange={(e) =>
                        setTransitionSegs((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, camera: e.target.value } : s))
                        )
                      }
                    >
                      {CAMERAS.map((c) => (
                        <option key={c.id} value={c.id}>{c.label}</option>
                      ))}
                    </select>
                    {idx < transitionSegs.length - 1 && (
                      <select
                        className="cg-select"
                        style={{ flex: 1 }}
                        value={seg.transition}
                        onChange={(e) =>
                          setTransitionSegs((prev) =>
                            prev.map((s, i) => (i === idx ? { ...s, transition: e.target.value } : s))
                          )
                        }
                      >
                        {TRANSITIONS.map((t) => (
                          <option key={t} value={t}>Transition: {t}</option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {mode === 'extend-expand' && (
            <div className="cg-card cg-col">
              <div className="cg-row">
                <button
                  type="button"
                  className={`cg-chip ${extendExpandAction === 'extend' ? 'active' : ''}`}
                  onClick={() => setExtendExpandAction('extend')}
                >
                  Endless Video Extension (+Seconds)
                </button>
                <button
                  type="button"
                  className={`cg-chip ${extendExpandAction === 'expand' ? 'active' : ''}`}
                  onClick={() => setExtendExpandAction('expand')}
                >
                  Video Expand / Outpaint Reframe
                </button>
              </div>
              <div className="cg-row">
                <label className="cg-btn cg-btn-sm">
                  <Upload size={13} /> Upload MP4
                  <input
                    type="file"
                    accept="video/*"
                    style={{ display: 'none' }}
                    onChange={(e) => handleFileUpload(e.target.files?.[0], setSourceVideoUrl)}
                  />
                </label>
                <input
                  className="cg-input"
                  style={{ flex: 1 }}
                  placeholder="Paste /outputs/...mp4 or select from recent renders"
                  value={sourceVideoUrl}
                  onChange={(e) => setSourceVideoUrl(e.target.value)}
                />
              </div>
              {recentVideos.length > 0 && (
                <select
                  className="cg-select"
                  value={sourceVideoUrl}
                  onChange={(e) => setSourceVideoUrl(e.target.value)}
                >
                  <option value="">-- Pick a recent rendered video --</option>
                  {recentVideos.slice(0, 12).map((j) => (
                    <option key={j.id} value={j.outputUrl}>
                      {j.title} ({j.outputUrl})
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {/* Storyboard upload for C1 or Text mode */}
          {mode === 'text' && (
            <div className="cg-grid-equal">
              <div className="cg-field">
                <label className="cg-label">C1 VFX Controls</label>
                <select className="cg-select" value={vfx} onChange={(e) => setVfx(e.target.value)}>
                  {VFX_OPTIONS.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="cg-field">
                <label className="cg-label">Storyboard-to-Video (Optional)</label>
                <label className="cg-btn cg-btn-sm" style={{ width: '100%' }}>
                  <Upload size={13} /> {storyboardUrl ? 'Storyboard Attached' : 'Upload Storyboard Grid'}
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={(e) => handleFileUpload(e.target.files?.[0], setStoryboardUrl)}
                  />
                </label>
              </div>
            </div>
          )}

          {mode !== 'transition' && (
            <div className="cg-field">
              <label className="cg-label">Director Prompt / Script</label>
              <textarea
                className="cg-textarea"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Describe characters, action, lighting, lens, mood, and soundscape..."
              />
            </div>
          )}

          {/* Aspect Ratio */}
          <div className="cg-field">
            <label className="cg-label">Aspect Ratio (All 8 Unlocked)</label>
            <div className="cg-row">
              {ASPECT_RATIOS.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`cg-chip ${aspectRatio === r ? 'active' : ''}`}
                  onClick={() => setAspectRatio(r)}
                >
                  {r}
                </button>
              ))}
            </div>
          </div>

          {/* Speed Mode + Resolution */}
          <div className="cg-grid-equal">
            <div className="cg-field">
              <label className="cg-label">Render Speed Mode</label>
              <div className="cg-row">
                <button
                  type="button"
                  className={`cg-chip ${speedMode === 'turbo' ? 'active' : ''}`}
                  onClick={() => {
                    setSpeedMode('turbo');
                    setResolution('720p');
                  }}
                >
                  <Zap size={12} /> Turbo (720p Fast)
                </button>
                <button
                  type="button"
                  className={`cg-chip ${speedMode === 'quality' ? 'active' : ''}`}
                  onClick={() => {
                    setSpeedMode('quality');
                    setResolution('1080p');
                  }}
                >
                  <Sparkles size={12} /> Quality (1080p+)
                </button>
              </div>
            </div>

            <div className="cg-field">
              <label className="cg-label">Resolution (360p – 4K Unlocked)</label>
              <div className="cg-row">
                {RESOLUTIONS.map((res) => (
                  <button
                    key={res}
                    type="button"
                    className={`cg-chip ${resolution === res ? 'active' : ''}`}
                    onClick={() => setResolution(res)}
                  >
                    {res}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Duration Presets (5s – 180s) + Batch */}
          <div className="cg-field">
            <div className="cg-between">
              <label className="cg-label">Duration Presets (5s – 180s / 3m Auto-Chained)</label>
              <span className="cg-badge cg-badge-amber">
                {durationSec >= 60
                  ? `${durationSec}s (${(durationSec / 60).toFixed(durationSec % 60 === 0 ? 0 : 1)}m)`
                  : `${durationSec}s`}
              </span>
            </div>
            <div className="cg-row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {DURATION_PRESETS.map((p) => (
                <button
                  key={p.sec}
                  type="button"
                  className={`cg-chip ${durationSec === p.sec ? 'active' : ''}`}
                  onClick={() => setDurationSec(p.sec)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <input
              type="range"
              className="cg-range"
              min={5}
              max={180}
              step={5}
              value={Math.max(5, Math.min(180, durationSec))}
              onChange={(e) => setDurationSec(Number(e.target.value))}
            />
          </div>

          {mode === 'text' && (
            <div className="cg-field">
              <label className="cg-label">Batch Count (Unlimited)</label>
              <input
                type="number"
                className="cg-input"
                min={1}
                max={50}
                value={batchCount}
                onChange={(e) => setBatchCount(Math.max(1, Number(e.target.value) || 1))}
              />
            </div>
          )}

          {/* Toggles */}
          <div className="cg-row" style={{ gap: 14 }}>
            <label className="cg-row" style={{ cursor: 'pointer', fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={nativeAudio}
                onChange={(e) => setNativeAudio(e.target.checked)}
              />
              <Volume2 size={14} color="#D98A3C" /> Native Synchronized Audio (Dialogue/SFX/Ambient)
            </label>
            {(mode === 'text' || mode === 'fusion') && (
              <label className="cg-row" style={{ cursor: 'pointer', fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={multiShot}
                  onChange={(e) => setMultiShot(e.target.checked)}
                />
                <Layers size={14} color="#D98A3C" /> Native Multi-Shot Cuts
              </label>
            )}
            <label
              className="cg-row"
              style={{ cursor: 'pointer', fontSize: 12.5 }}
              title="Off by default. Only enable if you explicitly want static keyframe + FFmpeg camera pan previews when no real video diffusion backend is active."
            >
              <input
                type="checkbox"
                checked={store.storyboardPreviewMode}
                onChange={(e) => setStoryboardPreviewMode(e.target.checked)}
              />
              <Film size={14} color="#D98A3C" /> Storyboard / Ken Burns Preview Mode
            </label>
          </div>

          {error && <div className="cg-error-box">{error}</div>}

          <button
            type="button"
            className="cg-btn cg-btn-primary"
            style={{ padding: '11px 16px', fontSize: 14 }}
            disabled={busy}
            onClick={handleGenerate}
          >
            {busy ? <Loader2 size={16} /> : <Sparkles size={16} />}
            {busy
              ? `${liveJob?.stage || 'Rendering...'} (${liveJob?.progress ?? 0}%)`
              : `Render ${resolution} Video${batchCount > 1 && mode === 'text' ? ` (×${batchCount})` : ''}`}
          </button>

          {busy && liveJob && (
            <div className="cg-col" style={{ gap: 6 }}>
              <div className="cg-progress">
                <div className="cg-progress-bar" style={{ width: `${liveJob.progress}%` }} />
              </div>
              <div className="cg-between cg-small">
                <span>{liveJob.stage}</span>
                <span>{liveJob.progress}%</span>
              </div>
            </div>
          )}
        </div>

        {/* Preview & Outputs Column */}
        <div className="cg-col">
          <VideoEngineBanner lastJob={liveJob} errorText={error} />

          {liveJob && liveJob.status === 'completed' && liveJob.assets.length > 0 ? (
            <div className="cg-col">
              <div className="cg-between">
                <span className="cg-h2">Latest Render Output</span>
                <div className="cg-row" style={{ gap: 8 }}>
                  {isLiveResumable && (
                    <button
                      type="button"
                      className="cg-btn cg-btn-primary cg-btn-sm"
                      disabled={busy}
                      onClick={() => handleResumeJob(liveJob.id)}
                    >
                      {busy ? <Loader2 size={13} /> : <Play size={13} />}
                      Resume Remaining
                    </button>
                  )}
                  <VideoEngineBadgePill engine={liveJob.renderBackend || liveJob.model} />
                </div>
              </div>
              {isLiveResumable && liveStatusNote && (
                <div className="cg-warning-banner" role="status" style={{ padding: '10px 12px' }}>
                  <div className="cg-between" style={{ gap: 10, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 12.5, color: '#FDE6C4' }}>{liveStatusNote}</span>
                    <button
                      type="button"
                      className="cg-btn cg-btn-primary cg-btn-sm"
                      disabled={busy}
                      onClick={() => handleResumeJob(liveJob.id)}
                    >
                      <Play size={12} /> Resume
                    </button>
                  </div>
                </div>
              )}
              {liveJob.assets.map((asset, idx) => (
                <MediaCard
                  key={idx}
                  url={asset.url}
                  type={asset.type === 'image' ? 'image' : 'video'}
                  title={asset.label || liveJob.title}
                  subtitle={`${asset.aspectRatio || aspectRatio} • ${asset.resolution || resolution} • ${
                    asset.duration ? `${asset.duration.toFixed(1)}s` : `${durationSec}s`
                  } • ${normalizeVideoEngineBadge(liveJob.renderBackend) || 'video-diffusion'}`}
                  badge={liveJob.model}
                  engineBadge={liveJob.renderBackend}
                  thumbnailUrl={liveJob.thumbnailUrl}
                />
              ))}
            </div>
          ) : (
            <div className="cg-panel cg-col" style={{ alignItems: 'center', padding: 36, textAlign: 'center' }}>
              <Clapperboard size={34} color="#D98A3C" />
              <div className="cg-h2">Ready to Roll</div>
              <div className="cg-muted" style={{ maxWidth: 420 }}>
                Configure any Cinegen V6 / C1 / Fast preset, Reference Fusion slots, or Multi-Transition storyboard and click Render. Real video diffusion MP4s (ComfyUI Wan 2.1/LTX, Fal.ai, Replicate, or NVIDIA Hosted) stream directly here.
              </div>
            </div>
          )}

          {recentVideos.length > 0 && (
            <div className="cg-col">
              <div className="cg-h2">Recent Video Renders</div>
              <div className="cg-grid-equal">
                {recentVideos.slice(0, 4).map((job) => (
                  <div key={job.id} className="cg-col" style={{ gap: 6 }}>
                    <MediaCard
                      url={job.outputUrl!}
                      type="video"
                      title={job.title}
                      subtitle={normalizeVideoEngineBadge(job.renderBackend) || job.model}
                      engineBadge={job.renderBackend}
                      thumbnailUrl={job.thumbnailUrl}
                      compact
                    />
                    {Boolean(job.metadata?.resumable) && (
                      <button
                        type="button"
                        className="cg-btn cg-btn-primary cg-btn-sm"
                        disabled={busy}
                        onClick={() => handleResumeJob(job.id)}
                      >
                        <Play size={12} /> Resume ({Number(job.metadata?.completedDuration || 0).toFixed(1)}s /{' '}
                        {Number(job.metadata?.requestedDuration || 0).toFixed(0)}s)
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
