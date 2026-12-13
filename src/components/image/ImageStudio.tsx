import React, { useEffect, useRef, useState } from 'react';
import { Brush, Eraser, Image as ImageIcon, Loader2, Sparkles, Trash2, Upload } from 'lucide-react';
import {
  type StudioJob,
  clearTransfer,
  submitStudioJob,
  uploadLocalFile,
  useStudioStore,
} from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';

type ImageTab = 'generate' | 'edit';
type EditOp = 'upscale-4k' | 'magic-eraser' | 'remove-bg' | 'replace-bg' | 'relight' | 'style-transfer';

const IMAGE_MODELS = [
  { id: 'black-forest-labs/flux.2-klein-4b', label: 'FLUX.2 Klein 4B (4-step fast)' },
  { id: 'black-forest-labs/flux-3-image-klein', label: 'FLUX.3 Image Klein' },
  { id: 'qwen/qwen-image', label: 'Qwen-Image' },
  { id: 'black-forest-labs/flux.1-schnell', label: 'FLUX.1 Schnell' },
];

const IMAGE_TEMPLATES = [
  { id: '', label: 'Freeform Text-to-Image' },
  { id: 'character-sheet', label: 'Character Sheet (Turnaround)' },
  { id: 'storyboard-grid', label: 'Storyboard Grid (4-Panel)' },
  { id: 'background-concept', label: 'Background Concept (21:9 Matte)' },
  { id: 'product-mockup', label: 'Product Mockup (Studio Hero)' },
];

const RELIGHT_PRESETS = [
  { id: 'golden-hour', label: 'Golden Hour' },
  { id: 'studio-soft', label: 'Studio Softbox' },
  { id: 'noir-rim', label: 'Noir Rim Light' },
  { id: 'neon-split', label: 'Neon Split' },
  { id: 'crisp-commercial', label: 'Crisp Commercial' },
];

const STYLE_TRANSFERS = [
  { id: 'fashion-illustration', label: 'Fashion Illustration' },
  { id: 'anime', label: 'Anime' },
  { id: 'pencil-sketch', label: 'Pencil Sketch' },
  { id: 'comic', label: 'Comic' },
  { id: 'watercolor', label: 'Watercolor' },
  { id: '3d-render', label: '3D Render' },
];

export const ImageStudio: React.FC = () => {
  const store = useStudioStore();
  const [tab, setTab] = useState<ImageTab>('generate');

  // Generate state
  const [prompt, setPrompt] = useState(
    'Editorial studio portrait of a futuristic film director holding a vintage brass cinema lens, warm espresso shadows and golden key light'
  );
  const [model, setModel] = useState('black-forest-labs/flux.2-klein-4b');
  const [templateId, setTemplateId] = useState('');
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [batchCount, setBatchCount] = useState(1);

  // Edit Suite state
  const [editImage, setEditImage] = useState('');
  const [operation, setOperation] = useState<EditOp>('upscale-4k');
  const [editPrompt, setEditPrompt] = useState('Minimalist dark travertine architectural studio background');
  const [preset, setPreset] = useState('golden-hour');

  // Brush Magic Eraser canvas
  const imgCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [brushSize, setBrushSize] = useState(28);
  const [eraseBrush, setEraseBrush] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [hasStrokes, setHasStrokes] = useState(false);

  const [busy, setBusy] = useState(false);
  const [liveJob, setLiveJob] = useState<StudioJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = store.transfer;
    if (!t || t.targetTab !== 'image') return;
    if (t.mediaUrl) {
      setTab('edit');
      setEditImage(t.mediaUrl);
      if (t.action === 'upscale-4k') setOperation('upscale-4k');
    }
    clearTransfer();
  }, [store.transfer]);

  useEffect(() => {
    if (operation !== 'magic-eraser' || !editImage) return;
    const bg = imgCanvasRef.current;
    const mask = maskCanvasRef.current;
    if (!bg || !mask) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const w = 580;
      const h = Math.max(220, Math.round((img.height / Math.max(1, img.width)) * w));
      bg.width = w;
      bg.height = h;
      mask.width = w;
      mask.height = h;
      bg.getContext('2d')?.drawImage(img, 0, 0, w, h);
    };
    img.src = editImage;
  }, [operation, editImage]);

  const paintMask = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const mask = maskCanvasRef.current;
    if (!mask) return;
    const rect = mask.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * mask.width;
    const y = ((e.clientY - rect.top) / rect.height) * mask.height;
    const ctx = mask.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.globalCompositeOperation = eraseBrush ? 'destination-out' : 'source-over';
    ctx.fillStyle = 'rgba(217, 138, 60, 0.85)';
    ctx.beginPath();
    ctx.arc(x, y, brushSize / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    if (!eraseBrush) setHasStrokes(true);
  };

  const exportMaskDataUrl = (): string | undefined => {
    const mask = maskCanvasRef.current;
    if (!mask || !hasStrokes) return undefined;
    const tmp = document.createElement('canvas');
    tmp.width = mask.width;
    tmp.height = mask.height;
    const ctx = tmp.getContext('2d');
    if (!ctx) return undefined;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, tmp.width, tmp.height);
    const src = mask.getContext('2d')?.getImageData(0, 0, mask.width, mask.height);
    if (!src) return undefined;
    const out = ctx.getImageData(0, 0, tmp.width, tmp.height);
    for (let i = 0; i < src.data.length; i += 4) {
      if (src.data[i + 3] > 20) {
        out.data[i] = 255;
        out.data[i + 1] = 255;
        out.data[i + 2] = 255;
        out.data[i + 3] = 255;
      }
    }
    ctx.putImageData(out, 0, 0);
    return tmp.toDataURL('image/png');
  };

  const handleGenerate = async () => {
    setBusy(true);
    setError(null);
    try {
      const job = await submitStudioJob(
        '/api/v2/image/generate',
        {
          prompt,
          model,
          templateId: templateId || undefined,
          aspectRatio,
          batchCount,
        },
        setLiveJob
      );
      setLiveJob(job);
      if (job.outputUrl) setEditImage(job.outputUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Image generation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleEdit = async () => {
    if (!editImage) {
      setError('Upload or select an image to edit.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const maskDataUrl = operation === 'magic-eraser' ? exportMaskDataUrl() : undefined;
      const job = await submitStudioJob(
        '/api/v2/image/edit',
        {
          image: editImage,
          operation,
          prompt: editPrompt,
          preset,
          maskDataUrl,
        },
        setLiveJob
      );
      setLiveJob(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Image edit failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div>
        <h1 className="cg-h1">AI Image Studio &amp; 4K Edit Suite</h1>
        <div className="cg-muted">
          FLUX.2 Klein 4B, FLUX.3, Qwen-Image, Image Templates (Character Sheet, Storyboard Grid, Product Mockup), Brush Magic Eraser, BG Remove/Replace, Relight &amp; 6 Style Transfers.
        </div>
      </div>

      <div className="cg-tabs">
        <button type="button" className={`cg-tab ${tab === 'generate' ? 'active' : ''}`} onClick={() => setTab('generate')}>
          Text-to-Image &amp; Templates
        </button>
        <button type="button" className={`cg-tab ${tab === 'edit' ? 'active' : ''}`} onClick={() => setTab('edit')}>
          AI Image Edit Suite (4K / Eraser / BG / Relight / Styles)
        </button>
      </div>

      <div className="cg-grid-2">
        <div className="cg-panel cg-col">
          {tab === 'generate' ? (
            <>
              <div className="cg-grid-equal">
                <div className="cg-field">
                  <label className="cg-label">Image Model</label>
                  <select className="cg-select" value={model} onChange={(e) => setModel(e.target.value)}>
                    {IMAGE_MODELS.map((m) => (
                      <option key={m.id} value={m.id}>{m.label}</option>
                    ))}
                  </select>
                </div>
                <div className="cg-field">
                  <label className="cg-label">Image Template</label>
                  <select className="cg-select" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                    {IMAGE_TEMPLATES.map((t) => (
                      <option key={t.id} value={t.id}>{t.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="cg-field">
                <label className="cg-label">Prompt</label>
                <textarea className="cg-textarea" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
              </div>

              <div className="cg-field">
                <label className="cg-label">Aspect Ratio</label>
                <div className="cg-row">
                  {['16:9', '9:16', '4:3', '3:4', '1:1', '2:3', '3:2', '21:9'].map((r) => (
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

              <div className="cg-field">
                <label className="cg-label">Batch Count (Unlimited)</label>
                <input
                  type="number"
                  className="cg-input"
                  min={1}
                  max={20}
                  value={batchCount}
                  onChange={(e) => setBatchCount(Math.max(1, Number(e.target.value) || 1))}
                />
              </div>

              {error && <div className="cg-error-box">{error}</div>}
              <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={handleGenerate}>
                {busy ? <Loader2 size={15} /> : <Sparkles size={15} />}
                {busy ? `${liveJob?.stage || 'Generating...'} (${liveJob?.progress ?? 0}%)` : `Generate Image${batchCount > 1 ? ` (×${batchCount})` : ''}`}
              </button>
            </>
          ) : (
            <>
              <div className="cg-field">
                <label className="cg-label">Source Image</label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Image
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const up = await uploadLocalFile(f);
                        setEditImage(up.url);
                      }}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="/outputs/...png"
                    value={editImage}
                    onChange={(e) => setEditImage(e.target.value)}
                  />
                </div>
              </div>

              <div className="cg-field">
                <label className="cg-label">Edit Tool</label>
                <div className="cg-row">
                  {[
                    { id: 'upscale-4k', label: '4K Upscale' },
                    { id: 'magic-eraser', label: 'Brush Magic Eraser' },
                    { id: 'remove-bg', label: '1-Tap Remove BG' },
                    { id: 'replace-bg', label: 'Replace BG' },
                    { id: 'relight', label: 'Color & Relight' },
                    { id: 'style-transfer', label: '6 Style Transfers' },
                  ].map((op) => (
                    <button
                      key={op.id}
                      type="button"
                      className={`cg-chip ${operation === op.id ? 'active' : ''}`}
                      onClick={() => {
                        setOperation(op.id as EditOp);
                        if (op.id === 'relight') setPreset('golden-hour');
                        if (op.id === 'style-transfer') setPreset('fashion-illustration');
                      }}
                    >
                      {op.label}
                    </button>
                  ))}
                </div>
              </div>

              {operation === 'magic-eraser' && editImage && (
                <div className="cg-card cg-col">
                  <div className="cg-between">
                    <div className="cg-row">
                      <button type="button" className={`cg-chip ${!eraseBrush ? 'active' : ''}`} onClick={() => setEraseBrush(false)}>
                        <Brush size={12} /> Brush
                      </button>
                      <button type="button" className={`cg-chip ${eraseBrush ? 'active' : ''}`} onClick={() => setEraseBrush(true)}>
                        <Eraser size={12} /> Erase
                      </button>
                      <button
                        type="button"
                        className="cg-chip"
                        onClick={() => {
                          const m = maskCanvasRef.current;
                          m?.getContext('2d')?.clearRect(0, 0, m.width, m.height);
                          setHasStrokes(false);
                        }}
                      >
                        <Trash2 size={12} /> Clear
                      </button>
                    </div>
                    <input
                      type="range"
                      className="cg-range"
                      style={{ width: 100 }}
                      min={10}
                      max={70}
                      value={brushSize}
                      onChange={(e) => setBrushSize(Number(e.target.value))}
                    />
                  </div>
                  <div style={{ position: 'relative', borderRadius: 6, overflow: 'hidden' }}>
                    <canvas ref={imgCanvasRef} style={{ width: '100%', display: 'block' }} />
                    <canvas
                      ref={maskCanvasRef}
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', cursor: 'crosshair' }}
                      onPointerDown={(e) => {
                        setDrawing(true);
                        paintMask(e);
                      }}
                      onPointerMove={(e) => {
                        if (drawing) paintMask(e);
                      }}
                      onPointerUp={() => setDrawing(false)}
                      onPointerLeave={() => setDrawing(false)}
                    />
                  </div>
                </div>
              )}

              {(operation === 'magic-eraser' || operation === 'replace-bg') && (
                <div className="cg-field">
                  <label className="cg-label">
                    {operation === 'magic-eraser' ? 'Inpaint Fill Prompt (Optional)' : 'New Background Prompt'}
                  </label>
                  <textarea className="cg-textarea" rows={2} value={editPrompt} onChange={(e) => setEditPrompt(e.target.value)} />
                </div>
              )}

              {operation === 'relight' && (
                <div className="cg-row">
                  {RELIGHT_PRESETS.map((p) => (
                    <button key={p.id} type="button" className={`cg-chip ${preset === p.id ? 'active' : ''}`} onClick={() => setPreset(p.id)}>
                      {p.label}
                    </button>
                  ))}
                </div>
              )}

              {operation === 'style-transfer' && (
                <div className="cg-row">
                  {STYLE_TRANSFERS.map((p) => (
                    <button key={p.id} type="button" className={`cg-chip ${preset === p.id ? 'active' : ''}`} onClick={() => setPreset(p.id)}>
                      {p.label}
                    </button>
                  ))}
                </div>
              )}

              {error && <div className="cg-error-box">{error}</div>}
              <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={handleEdit}>
                {busy ? <Loader2 size={15} /> : <Sparkles size={15} />}
                {busy ? `${liveJob?.stage || 'Processing...'} (${liveJob?.progress ?? 0}%)` : `Apply ${operation}`}
              </button>
            </>
          )}
        </div>

        <div className="cg-col">
          {liveJob && liveJob.status === 'completed' && liveJob.assets.length > 0 ? (
            <div className="cg-grid-equal">
              {liveJob.assets.map((a, idx) => (
                <MediaCard
                  key={idx}
                  url={a.url}
                  type="image"
                  title={a.label || liveJob.title}
                  subtitle={`${a.width || ''}×${a.height || ''} • ${liveJob.renderBackend || liveJob.model}`}
                  badge={liveJob.model}
                />
              ))}
            </div>
          ) : (
            <div className="cg-panel cg-col" style={{ alignItems: 'center', padding: 36, textAlign: 'center' }}>
              <ImageIcon size={34} color="#D98A3C" />
              <div className="cg-h2">NVIDIA NIM Image Creation &amp; Editing</div>
              <div className="cg-muted" style={{ maxWidth: 400 }}>
                Generate photorealistic stills, Character Sheets, or Storyboard Grids, then send them with 1 click directly into Image-to-Video, Reference Fusion, or Cinegen Canvas.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
