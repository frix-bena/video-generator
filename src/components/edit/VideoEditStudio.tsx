import React, { useEffect, useRef, useState } from 'react';
import {
  Brush,
  Eraser,
  Loader2,
  Palette,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
  UserCheck,
} from 'lucide-react';
import {
  type StudioJob,
  clearTransfer,
  submitStudioJob,
  uploadLocalFile,
  useStudioStore,
} from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';
import { VideoEngineBanner, normalizeVideoEngineBadge } from '../layout/VideoEngineBanner.tsx';

type EditTab = 'inpaint' | 'swap' | 'mimic' | 'restyle' | 'upscale';

const RESTYLE_OPTIONS = [
  { id: '2d-anime', label: '2D Anime' },
  { id: '3d-animation', label: '3D Animation' },
  { id: 'retro-lofi', label: 'Retro Lo-Fi' },
  { id: 'cyberpunk-neon', label: 'Cyberpunk Neon' },
  { id: 'watercolor', label: 'Watercolor' },
  { id: 'comic-book', label: 'Comic Book' },
  { id: 'pencil-sketch', label: 'Pencil Sketch' },
  { id: '35mm-cinema', label: '35mm Cinema' },
];

export const VideoEditStudio: React.FC = () => {
  const store = useStudioStore();
  const [tab, setTab] = useState<EditTab>('inpaint');
  const [videoUrl, setVideoUrl] = useState('');
  const [prompt, setPrompt] = useState('Replace masked region with glowing burnished bronze holographic lantern');

  // Interactive Mask Brush Canvas state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [brushSize, setBrushSize] = useState(28);
  const [eraseMode, setEraseMode] = useState(false);
  const [isDrawing, setIsDrawing] = useState(false);
  const [hasMaskStrokes, setHasMaskStrokes] = useState(false);

  // Swap / Mimic / Restyle / Upscale state
  const [subjectImage, setSubjectImage] = useState('');
  const [motionVideo, setMotionVideo] = useState('');
  const [characterImage, setCharacterImage] = useState('');
  const [restyleKey, setRestyleKey] = useState('2d-anime');
  const [upscaleRes, setUpscaleRes] = useState<'1080p' | '4K'>('4K');
  const [sharpness, setSharpness] = useState(0.8);
  const [denoise, setDenoise] = useState(2.5);

  const [busy, setBusy] = useState(false);
  const [liveJob, setLiveJob] = useState<StudioJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = store.transfer;
    if (!t || t.targetTab !== 'edit') return;
    if (t.mediaUrl) setVideoUrl(t.mediaUrl);
    if (t.action === 'upscale-4k') {
      setTab('upscale');
      setUpscaleRes('4K');
    } else if (t.action === 'restyle') {
      setTab('restyle');
    }
    clearTransfer();
  }, [store.transfer]);

  const recentVideos = store.jobs.filter(
    (j) => j.status === 'completed' && j.outputUrl && j.outputUrl.endsWith('.mp4')
  );

  const captureVideoFrameToCanvas = () => {
    const vid = videoRef.current;
    const bg = bgCanvasRef.current;
    const mask = maskCanvasRef.current;
    if (!vid || !bg || !mask || vid.videoWidth === 0) return;
    const w = 640;
    const h = Math.max(240, Math.round((vid.videoHeight / vid.videoWidth) * w));
    bg.width = w;
    bg.height = h;
    mask.width = w;
    mask.height = h;
    const ctx = bg.getContext('2d');
    ctx?.drawImage(vid, 0, 0, w, h);
  };

  const drawAtPointer = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mask = maskCanvasRef.current;
    if (!mask) return;
    const rect = mask.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * mask.width;
    const y = ((e.clientY - rect.top) / rect.height) * mask.height;
    const ctx = mask.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.globalCompositeOperation = eraseMode ? 'destination-out' : 'source-over';
    ctx.fillStyle = 'rgba(217, 138, 60, 0.88)';
    ctx.beginPath();
    ctx.arc(x, y, brushSize / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    if (!eraseMode) setHasMaskStrokes(true);
  };

  const exportBinaryMaskDataUrl = (): string | undefined => {
    const mask = maskCanvasRef.current;
    if (!mask || !hasMaskStrokes) return undefined;
    const tmp = document.createElement('canvas');
    tmp.width = mask.width;
    tmp.height = mask.height;
    const tctx = tmp.getContext('2d');
    if (!tctx) return undefined;
    tctx.fillStyle = '#000000';
    tctx.fillRect(0, 0, tmp.width, tmp.height);
    const src = mask.getContext('2d')?.getImageData(0, 0, mask.width, mask.height);
    if (!src) return undefined;
    const out = tctx.getImageData(0, 0, tmp.width, tmp.height);
    for (let i = 0; i < src.data.length; i += 4) {
      if (src.data[i + 3] > 20) {
        out.data[i] = 255;
        out.data[i + 1] = 255;
        out.data[i + 2] = 255;
        out.data[i + 3] = 255;
      }
    }
    tctx.putImageData(out, 0, 0);
    return tmp.toDataURL('image/png');
  };

  const clearMask = () => {
    const mask = maskCanvasRef.current;
    if (!mask) return;
    mask.getContext('2d')?.clearRect(0, 0, mask.width, mask.height);
    setHasMaskStrokes(false);
  };

  const handleRun = async () => {
    setBusy(true);
    setError(null);
    try {
      let job: StudioJob;
      if (tab === 'inpaint') {
        if (!videoUrl) throw new Error('Select or upload a video first.');
        const maskDataUrl = exportBinaryMaskDataUrl();
        job = await submitStudioJob(
          '/api/v2/video/modify',
          { video: videoUrl, prompt, maskDataUrl, allowStaticFallback: store.storyboardPreviewMode },
          setLiveJob
        );
      } else if (tab === 'swap') {
        if (!videoUrl || !subjectImage) throw new Error('Both source video and replacement subject image are required.');
        const maskDataUrl = exportBinaryMaskDataUrl();
        job = await submitStudioJob(
          '/api/v2/video/swap',
          { video: videoUrl, subjectImage, prompt, maskDataUrl, allowStaticFallback: store.storyboardPreviewMode },
          setLiveJob
        );
      } else if (tab === 'mimic') {
        if (!motionVideo || !characterImage) throw new Error('Upload both Reference Motion Video and Target Character Image.');
        job = await submitStudioJob(
          '/api/v2/video/mimic',
          { motionVideo, characterImage, prompt, allowStaticFallback: store.storyboardPreviewMode },
          setLiveJob
        );
      } else if (tab === 'restyle') {
        if (!videoUrl) throw new Error('Select or upload a video to restyle.');
        job = await submitStudioJob(
          '/api/v2/video/restyle',
          { video: videoUrl, style: restyleKey },
          setLiveJob
        );
      } else {
        if (!videoUrl) throw new Error('Select or upload a video to upscale.');
        job = await submitStudioJob(
          '/api/v2/video/upscale',
          { video: videoUrl, resolution: upscaleRes, sharpness, denoise },
          setLiveJob
        );
      }
      setLiveJob(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Edit pipeline failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div>
        <h1 className="cg-h1">Video Editing, Restyling &amp; Uncapped 4K Upscale</h1>
        <div className="cg-muted">
          Interactive Frame Mask Painter, Subject Swap, Motion Control (Mimic), 8 Video Restyles, and 1080p/4K Ultra HD Upscaling.
        </div>
      </div>

      <div className="cg-tabs">
        {[
          { id: 'inpaint', label: 'Selective Mask Inpaint' },
          { id: 'swap', label: 'Subject Replacement (Swap)' },
          { id: 'mimic', label: 'Motion Control (Mimic)' },
          { id: 'restyle', label: 'Video Restyle (8 Styles)' },
          { id: 'upscale', label: '1080p & 4K Upscale' },
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            className={`cg-tab ${tab === t.id ? 'active' : ''}`}
            onClick={() => setTab(t.id as EditTab)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="cg-grid-2">
        <div className="cg-panel cg-col">
          {tab !== 'mimic' && (
            <div className="cg-field">
              <label className="cg-label">Source Video</label>
              <div className="cg-row">
                <label className="cg-btn cg-btn-sm">
                  <Upload size={13} /> Upload Video
                  <input
                    type="file"
                    accept="video/*"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const up = await uploadLocalFile(f);
                      setVideoUrl(up.url);
                    }}
                  />
                </label>
                <input
                  className="cg-input"
                  style={{ flex: 1 }}
                  placeholder="/outputs/...mp4"
                  value={videoUrl}
                  onChange={(e) => setVideoUrl(e.target.value)}
                />
              </div>
              {recentVideos.length > 0 && (
                <select className="cg-select" value={videoUrl} onChange={(e) => setVideoUrl(e.target.value)}>
                  <option value="">-- Or select from Studio History --</option>
                  {recentVideos.slice(0, 14).map((j) => (
                    <option key={j.id} value={j.outputUrl}>
                      {j.title}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}

          {(tab === 'inpaint' || tab === 'swap') && videoUrl && (
            <div className="cg-card cg-col">
              <div className="cg-between">
                <span className="cg-label">1. Scrub Video &amp; Capture Frame to Paint Mask</span>
                <button type="button" className="cg-btn cg-btn-sm" onClick={captureVideoFrameToCanvas}>
                  <RefreshCw size={12} /> Capture Current Frame
                </button>
              </div>
              <video
                ref={videoRef}
                src={videoUrl}
                crossOrigin="anonymous"
                controls
                onLoadedData={captureVideoFrameToCanvas}
                style={{ width: '100%', maxHeight: 170, borderRadius: 6, background: '#000' }}
              />
              <div className="cg-between">
                <div className="cg-row">
                  <button
                    type="button"
                    className={`cg-chip ${!eraseMode ? 'active' : ''}`}
                    onClick={() => setEraseMode(false)}
                  >
                    <Brush size={12} /> Paint Mask
                  </button>
                  <button
                    type="button"
                    className={`cg-chip ${eraseMode ? 'active' : ''}`}
                    onClick={() => setEraseMode(true)}
                  >
                    <Eraser size={12} /> Erase
                  </button>
                  <button type="button" className="cg-chip" onClick={clearMask}>
                    <Trash2 size={12} /> Clear
                  </button>
                </div>
                <div className="cg-row" style={{ width: 130 }}>
                  <span className="cg-small">Size {brushSize}</span>
                  <input
                    type="range"
                    className="cg-range"
                    min={8}
                    max={72}
                    value={brushSize}
                    onChange={(e) => setBrushSize(Number(e.target.value))}
                  />
                </div>
              </div>
              <div style={{ position: 'relative', width: '100%', borderRadius: 6, overflow: 'hidden', border: '1px solid var(--cg-border)' }}>
                <canvas ref={bgCanvasRef} style={{ width: '100%', display: 'block', background: '#050403' }} />
                <canvas
                  ref={maskCanvasRef}
                  style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: 'crosshair' }}
                  onPointerDown={(e) => {
                    setIsDrawing(true);
                    drawAtPointer(e);
                  }}
                  onPointerMove={(e) => {
                    if (isDrawing) drawAtPointer(e);
                  }}
                  onPointerUp={() => setIsDrawing(false)}
                  onPointerLeave={() => setIsDrawing(false)}
                />
              </div>
            </div>
          )}

          {tab === 'swap' && (
            <div className="cg-field">
              <label className="cg-label">Replacement Subject Photo</label>
              <div className="cg-row">
                <label className="cg-btn cg-btn-sm">
                  <UserCheck size={13} /> Upload Subject
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const up = await uploadLocalFile(f);
                      setSubjectImage(up.url);
                    }}
                  />
                </label>
                <input
                  className="cg-input"
                  style={{ flex: 1 }}
                  placeholder="Subject image URL"
                  value={subjectImage}
                  onChange={(e) => setSubjectImage(e.target.value)}
                />
              </div>
            </div>
          )}

          {tab === 'mimic' && (
            <div className="cg-col">
              <div className="cg-field">
                <label className="cg-label">Reference Motion Video (Dance / Action)</label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Motion Video
                    <input
                      type="file"
                      accept="video/*"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const up = await uploadLocalFile(f);
                        setMotionVideo(up.url);
                      }}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="Reference video URL"
                    value={motionVideo}
                    onChange={(e) => setMotionVideo(e.target.value)}
                  />
                </div>
              </div>
              <div className="cg-field">
                <label className="cg-label">Target Character Portrait</label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Character Image
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const up = await uploadLocalFile(f);
                        setCharacterImage(up.url);
                      }}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="Character image URL"
                    value={characterImage}
                    onChange={(e) => setCharacterImage(e.target.value)}
                  />
                </div>
              </div>
            </div>
          )}

          {tab === 'restyle' && (
            <div className="cg-field">
              <label className="cg-label">Select Target Artistic Style (8 Styles)</label>
              <div className="cg-row">
                {RESTYLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`cg-chip ${restyleKey === opt.id ? 'active' : ''}`}
                    onClick={() => setRestyleKey(opt.id)}
                  >
                    <Palette size={12} /> {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {tab === 'upscale' && (
            <div className="cg-col">
              <div className="cg-row">
                {(['1080p', '4K'] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    className={`cg-chip ${upscaleRes === r ? 'active' : ''}`}
                    onClick={() => setUpscaleRes(r)}
                  >
                    {r === '4K' ? '4K Ultra HD (3840×2160)' : 'Full HD 1080p'}
                  </button>
                ))}
              </div>
              <div className="cg-grid-equal">
                <div className="cg-field">
                  <label className="cg-label">Sharpness ({sharpness.toFixed(2)})</label>
                  <input
                    type="range"
                    className="cg-range"
                    min={0}
                    max={1.8}
                    step={0.05}
                    value={sharpness}
                    onChange={(e) => setSharpness(Number(e.target.value))}
                  />
                </div>
                <div className="cg-field">
                  <label className="cg-label">Denoise ({denoise.toFixed(1)})</label>
                  <input
                    type="range"
                    className="cg-range"
                    min={0}
                    max={6}
                    step={0.5}
                    value={denoise}
                    onChange={(e) => setDenoise(Number(e.target.value))}
                  />
                </div>
              </div>
            </div>
          )}

          {(tab === 'inpaint' || tab === 'swap' || tab === 'mimic') && (
            <div className="cg-field">
              <label className="cg-label">Edit / Transfer Instruction</label>
              <textarea
                className="cg-textarea"
                rows={3}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </div>
          )}

          {error && <div className="cg-error-box">{error}</div>}

          <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={handleRun}>
            {busy ? <Loader2 size={15} /> : <Sparkles size={15} />}
            {busy ? `${liveJob?.stage || 'Processing...'} (${liveJob?.progress ?? 0}%)` : `Run ${tab.toUpperCase()}`}
          </button>
        </div>

        <div className="cg-col">
          {(tab === 'mimic' || tab === 'inpaint' || tab === 'swap') && (
            <VideoEngineBanner lastJob={liveJob} errorText={error} />
          )}
          {liveJob?.outputUrl ? (
            <MediaCard
              url={liveJob.outputUrl}
              type="video"
              title={liveJob.title}
              subtitle={normalizeVideoEngineBadge(liveJob.renderBackend) || liveJob.kind}
              badge={tab.toUpperCase()}
              engineBadge={liveJob.renderBackend}
              thumbnailUrl={liveJob.thumbnailUrl}
            />
          ) : (
            <div className="cg-panel cg-col" style={{ alignItems: 'center', padding: 36, textAlign: 'center' }}>
              <Sparkles size={32} color="#D98A3C" />
              <div className="cg-h2">Video Post-Production Suite</div>
              <div className="cg-muted" style={{ maxWidth: 400 }}>
                Paint selective inpaint masks directly on frames, swap subjects, mimic choreography, restyle into 8 film/art looks, or upscale uncapped to 4K Ultra HD.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
