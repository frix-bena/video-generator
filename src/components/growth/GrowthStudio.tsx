import React, { useState } from 'react';
import { Download, Loader2, Megaphone, RefreshCw, Sparkles, Upload } from 'lucide-react';
import { type StudioJob, submitStudioJob, uploadLocalFile, useStudioStore } from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';
import { VideoEngineBanner } from '../layout/VideoEngineBanner.tsx';

type GrowthTab = 'catalog' | 'remake';

export const GrowthStudio: React.FC = () => {
  const store = useStudioStore();
  const [tab, setTab] = useState<GrowthTab>('catalog');

  // Catalog Batch Ads state
  const [productUrl, setProductUrl] = useState('');
  const [title, setTitle] = useState('Aurelia Obsidian Espresso Machine');
  const [brand, setBrand] = useState('Aurelia Atelier');
  const [price, setPrice] = useState('$649');
  const [description, setDescription] = useState(
    'Precision dual-boiler matte obsidian espresso machine with brushed bronze accents and whisper-quiet extraction.'
  );
  const [productImage, setProductImage] = useState('');
  const [aspectRatios, setAspectRatios] = useState<string[]>(['16:9', '9:16', '1:1']);
  const [durationSec, setDurationSec] = useState(6);
  const [language, setLanguage] = useState('en-US');

  // Video Remake Agent state
  const [referenceVideo, setReferenceVideo] = useState('');
  const [remakeProductImage, setRemakeProductImage] = useState('');
  const [remakeTitle, setRemakeTitle] = useState('Aurelia Cold Brew Reserve');
  const [remakeInstructions, setRemakeInstructions] = useState(
    'Keep the exact rapid 3-cut hook structure, high-contrast lighting, and energetic ending CTA.'
  );

  const [busy, setBusy] = useState(false);
  const [liveJob, setLiveJob] = useState<StudioJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleRatio = (r: string) => {
    setAspectRatios((prev) => (prev.includes(r) ? prev.filter((x) => x !== r) : [...prev, r]));
  };

  const handleImportCatalogJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const text = await f.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const first = Array.isArray(parsed) ? (parsed[0] as Record<string, unknown>) : parsed;
      if (first.title) setTitle(String(first.title));
      if (first.description) setDescription(String(first.description));
      if (first.brand) setBrand(String(first.brand));
      if (first.price) setPrice(String(first.price));
      if (first.imageUrl || first.image_link) setProductImage(String(first.imageUrl || first.image_link));
    } catch {
      setError('Invalid catalog JSON');
    }
    e.target.value = '';
  };

  const runGrowth = async () => {
    setBusy(true);
    setError(null);
    try {
      if (tab === 'catalog') {
        if (aspectRatios.length === 0) throw new Error('Select at least one aspect ratio.');
        const job = await submitStudioJob(
          '/api/v2/growth/catalog-ads',
          {
            productUrl: productUrl.trim() || undefined,
            product: { title, brand, price, description },
            productImage: productImage || undefined,
            aspectRatios,
            durationSec,
            language,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
        setLiveJob(job);
      } else {
        if (!referenceVideo) throw new Error('Upload or paste a reference ad video URL.');
        const job = await submitStudioJob(
          '/api/v2/growth/remake',
          {
            referenceVideo,
            productImage: remakeProductImage || undefined,
            productTitle: remakeTitle,
            instructions: remakeInstructions,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
        setLiveJob(job);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Growth Studio error');
    } finally {
      setBusy(false);
    }
  };

  const metaJsonUrl = liveJob?.metadata?.metaFeedJsonUrl as string | undefined;
  const metaCsvUrl = liveJob?.metadata?.metaFeedCsvUrl as string | undefined;
  const videoAssets = liveJob?.assets.filter((a) => a.type === 'video') || [];

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div>
        <h1 className="cg-h1">Growth Studio — Performance Ads &amp; Video Remake Agent</h1>
        <div className="cg-muted">
          Scrape Product URLs or import catalog JSON to batch-render 16:9, 9:16, and 1:1 ads + Meta Catalog JSON/CSV feeds, or clone winning ad structures with the Video Remake Agent.
        </div>
      </div>

      <div className="cg-tabs">
        <button type="button" className={`cg-tab ${tab === 'catalog' ? 'active' : ''}`} onClick={() => setTab('catalog')}>
          Product URL / Catalog Batch Ads + Meta Export
        </button>
        <button type="button" className={`cg-tab ${tab === 'remake' ? 'active' : ''}`} onClick={() => setTab('remake')}>
          Video Remake Agent (Clone Winning Ad Pacing)
        </button>
      </div>

      <div className="cg-grid-2">
        <div className="cg-panel cg-col">
          {tab === 'catalog' ? (
            <>
              <div className="cg-between">
                <label className="cg-label">Product URL (Optional Scraper)</label>
                <label className="cg-btn cg-btn-sm">
                  <Upload size={12} /> Import Catalog JSON
                  <input type="file" accept="application/json" style={{ display: 'none' }} onChange={handleImportCatalogJson} />
                </label>
              </div>
              <input
                className="cg-input"
                placeholder="https://yourstore.com/products/flagship-item"
                value={productUrl}
                onChange={(e) => setProductUrl(e.target.value)}
              />

              <div className="cg-grid-equal">
                <div className="cg-field">
                  <label className="cg-label">Product Title</label>
                  <input className="cg-input" value={title} onChange={(e) => setTitle(e.target.value)} />
                </div>
                <div className="cg-field">
                  <label className="cg-label">Brand &amp; Price</label>
                  <div className="cg-row" style={{ flexWrap: 'nowrap' }}>
                    <input className="cg-input" value={brand} onChange={(e) => setBrand(e.target.value)} />
                    <input className="cg-input" style={{ width: 90 }} value={price} onChange={(e) => setPrice(e.target.value)} />
                  </div>
                </div>
              </div>

              <div className="cg-field">
                <label className="cg-label">Product Selling Points</label>
                <textarea className="cg-textarea" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>

              <div className="cg-row">
                <label className="cg-btn cg-btn-sm">
                  <Upload size={13} /> {productImage ? 'Product Photo Ready' : 'Upload Product Photo'}
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const up = await uploadLocalFile(f);
                      setProductImage(up.url);
                    }}
                  />
                </label>
                <select className="cg-select" style={{ width: 140 }} value={language} onChange={(e) => setLanguage(e.target.value)}>
                  <option value="en-US">English (US)</option>
                  <option value="en-GB">English (UK)</option>
                  <option value="es-ES">Spanish</option>
                  <option value="fr-FR">French</option>
                  <option value="ja-JP">Japanese</option>
                </select>
                <input
                  type="number"
                  className="cg-input"
                  style={{ width: 85 }}
                  min={3}
                  max={15}
                  value={durationSec}
                  onChange={(e) => setDurationSec(Number(e.target.value))}
                />
              </div>

              <div className="cg-field">
                <label className="cg-label">Simultaneous Multi-Aspect Channels</label>
                <div className="cg-row">
                  {['16:9', '9:16', '1:1'].map((r) => (
                    <button
                      key={r}
                      type="button"
                      className={`cg-chip ${aspectRatios.includes(r) ? 'active' : ''}`}
                      onClick={() => toggleRatio(r)}
                    >
                      {r} {r === '16:9' ? '(YouTube)' : r === '9:16' ? '(Reels/TikTok)' : '(Meta Feed)'}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="cg-field">
                <label className="cg-label">Reference Ad Video (To Analyze &amp; Recreate)</label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Reference Ad
                    <input
                      type="file"
                      accept="video/*"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const up = await uploadLocalFile(f);
                        setReferenceVideo(up.url);
                      }}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="/outputs/...mp4"
                    value={referenceVideo}
                    onChange={(e) => setReferenceVideo(e.target.value)}
                  />
                </div>
              </div>
              <div className="cg-field">
                <label className="cg-label">Your Product Title &amp; Photo</label>
                <input className="cg-input" value={remakeTitle} onChange={(e) => setRemakeTitle(e.target.value)} />
                <label className="cg-btn cg-btn-sm" style={{ marginTop: 6, width: 'fit-content' }}>
                  <Upload size={13} /> {remakeProductImage ? 'Product Photo Attached' : 'Upload Your Product Photo'}
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const up = await uploadLocalFile(f);
                      setRemakeProductImage(up.url);
                    }}
                  />
                </label>
              </div>
              <div className="cg-field">
                <label className="cg-label">Remake Agent Instructions</label>
                <textarea className="cg-textarea" rows={3} value={remakeInstructions} onChange={(e) => setRemakeInstructions(e.target.value)} />
              </div>
            </>
          )}

          {error && <div className="cg-error-box">{error}</div>}
          <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={runGrowth}>
            {busy ? <Loader2 size={15} /> : tab === 'catalog' ? <Sparkles size={15} /> : <RefreshCw size={15} />}
            {busy
              ? `${liveJob?.stage || 'Rendering Campaign...'} (${liveJob?.progress ?? 0}%)`
              : tab === 'catalog'
              ? `Batch Render ${aspectRatios.length} Channel Ads + Meta Feed`
              : 'Analyze & Remake Reference Ad'}
          </button>
        </div>

        <div className="cg-col">
          <VideoEngineBanner lastJob={liveJob} errorText={error} />
          {(metaJsonUrl || metaCsvUrl) && (
            <div className="cg-panel cg-between">
              <div>
                <div className="cg-h2">Meta Catalog Product Video Feed Ready</div>
                <div className="cg-small">Import directly into Meta Commerce Manager / Ads Manager.</div>
              </div>
              <div className="cg-row">
                {metaJsonUrl && (
                  <a href={metaJsonUrl} download className="cg-btn cg-btn-sm cg-btn-primary" style={{ textDecoration: 'none' }}>
                    <Download size={13} /> Feed JSON
                  </a>
                )}
                {metaCsvUrl && (
                  <a href={metaCsvUrl} download className="cg-btn cg-btn-sm" style={{ textDecoration: 'none' }}>
                    <Download size={13} /> Feed CSV
                  </a>
                )}
              </div>
            </div>
          )}

          {videoAssets.length > 0 ? (
            <div className="cg-grid-equal">
              {videoAssets.map((a, idx) => (
                <MediaCard
                  key={idx}
                  url={a.url}
                  type="video"
                  title={a.label || liveJob?.title}
                  subtitle={`${a.aspectRatio || ''} • ${a.duration ? `${a.duration.toFixed(1)}s` : ''}`}
                  badge={a.aspectRatio || 'AD'}
                  engineBadge={liveJob?.renderBackend}
                />
              ))}
            </div>
          ) : (
            <div className="cg-panel cg-col" style={{ alignItems: 'center', padding: 36, textAlign: 'center' }}>
              <Megaphone size={34} color="#D98A3C" />
              <div className="cg-h2">Multi-Channel Ad Production Engine</div>
              <div className="cg-muted" style={{ maxWidth: 420 }}>
                Generate synchronized landscape, vertical Reels/TikTok, and square Meta feed ads in one pass, or deconstruct and remake any reference ad video via Nemotron Super VL.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
