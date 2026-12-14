import React, { useEffect, useState } from 'react';
import { Loader2, Sparkles, Upload } from 'lucide-react';
import { type StudioJob, submitStudioJob, uploadLocalFile, useStudioStore } from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';
import { VideoEngineBanner, normalizeVideoEngineBadge } from '../layout/VideoEngineBanner.tsx';
import { safeFetchJson } from '../../utils/safeFetchJson.ts';

interface VideoTemplate {
  id: string;
  name: string;
  category: string;
  badge: string;
  description: string;
  defaultAspectRatio: string;
  defaultDurationSec: number;
  requiresPhoto: boolean;
}

export const TemplatesHub: React.FC = () => {
  const store = useStudioStore();
  const [templates, setTemplates] = useState<VideoTemplate[]>([]);
  const [activeCategory, setActiveCategory] = useState<string>('All');
  const [selected, setSelected] = useState<VideoTemplate | null>(null);
  const [photoUrl, setPhotoUrl] = useState('');
  const [subject, setSubject] = useState('');
  const [resolution, setResolution] = useState('1080p');
  const [busy, setBusy] = useState(false);
  const [liveJob, setLiveJob] = useState<StudioJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    safeFetchJson<{ videoTemplates?: VideoTemplate[] }>('/api/v2/templates')
      .then((d) => {
        if (d.videoTemplates) {
          setTemplates(d.videoTemplates);
          setSelected(d.videoTemplates[0] || null);
        }
      })
      .catch(() => {});
  }, []);

  const categories = ['All', ...Array.from(new Set(templates.map((t) => t.category)))];
  const filtered =
    activeCategory === 'All' ? templates : templates.filter((t) => t.category === activeCategory);

  const runTemplate = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const job = await submitStudioJob(
        '/api/v2/video/template',
        {
          templateId: selected.id,
          photo: photoUrl || undefined,
          subject: subject.trim() || selected.name,
          resolution,
          allowStaticFallback: store.storyboardPreviewMode,
        },
        setLiveJob
      );
      setLiveJob(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Template render failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div>
        <h1 className="cg-h1">AI Video Templates &amp; Commercial Mini-Apps</h1>
        <div className="cg-muted">
          1-click viral dance, character transformations, beauty &amp; glamour, miniature worlds, and commercial promo mini-apps.
        </div>
      </div>

      <div className="cg-tabs">
        {categories.map((cat) => (
          <button
            key={cat}
            type="button"
            className={`cg-tab ${activeCategory === cat ? 'active' : ''}`}
            onClick={() => setActiveCategory(cat)}
          >
            {cat}
          </button>
        ))}
      </div>

      <div className="cg-grid-2">
        {/* Selected Template Launcher */}
        <div className="cg-panel cg-col">
          {selected ? (
            <>
              <div className="cg-between">
                <span className="cg-h2">{selected.name}</span>
                <span className="cg-badge cg-badge-amber">{selected.badge}</span>
              </div>
              <div className="cg-muted">{selected.description}</div>
              <div className="cg-row">
                <span className="cg-badge">{selected.category}</span>
                <span className="cg-badge">{selected.defaultAspectRatio}</span>
                <span className="cg-badge">{selected.defaultDurationSec}s</span>
              </div>

              <div className="cg-field">
                <label className="cg-label">
                  Upload Subject / Product Photo {selected.requiresPhoto ? '(Recommended)' : '(Optional)'}
                </label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Photo
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        const up = await uploadLocalFile(f);
                        setPhotoUrl(up.url);
                      }}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="Optional image URL"
                    value={photoUrl}
                    onChange={(e) => setPhotoUrl(e.target.value)}
                  />
                </div>
                {photoUrl && (
                  <img src={photoUrl} alt="Uploaded" style={{ maxHeight: 120, borderRadius: 6, objectFit: 'contain' }} />
                )}
              </div>

              <div className="cg-field">
                <label className="cg-label">Custom Subject / Scene Note</label>
                <input
                  className="cg-input"
                  placeholder="e.g. cyber-styled dancer in obsidian leather jacket"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>

              <div className="cg-field">
                <label className="cg-label">Output Resolution</label>
                <div className="cg-row">
                  {['720p', '1080p', '4K'].map((r) => (
                    <button key={r} type="button" className={`cg-chip ${resolution === r ? 'active' : ''}`} onClick={() => setResolution(r)}>
                      {r}
                    </button>
                  ))}
                </div>
              </div>

              {error && <div className="cg-error-box">{error}</div>}
              <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={runTemplate}>
                {busy ? <Loader2 size={15} /> : <Sparkles size={15} />}
                {busy ? `${liveJob?.stage || 'Rendering...'} (${liveJob?.progress ?? 0}%)` : `Render "${selected.name}"`}
              </button>

              <VideoEngineBanner lastJob={liveJob} errorText={error} />

              {liveJob?.outputUrl && (
                <MediaCard
                  url={liveJob.outputUrl}
                  type="video"
                  title={liveJob.title}
                  subtitle={normalizeVideoEngineBadge(liveJob.renderBackend)}
                  engineBadge={liveJob.renderBackend}
                  thumbnailUrl={liveJob.thumbnailUrl}
                />
              )}
            </>
          ) : (
            <div className="cg-muted">Select any template card on the right.</div>
          )}
        </div>

        {/* Categorized Template Gallery */}
        <div className="cg-grid-3">
          {filtered.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className="cg-card cg-col"
              style={{
                textAlign: 'left',
                cursor: 'pointer',
                borderColor: selected?.id === tpl.id ? 'var(--cg-amber)' : 'var(--cg-border)',
                gap: 8,
              }}
              onClick={() => setSelected(tpl)}
            >
              <div className="cg-between" style={{ width: '100%' }}>
                <span style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--cg-text)' }}>{tpl.name}</span>
                <span className="cg-badge cg-badge-amber">{tpl.badge}</span>
              </div>
              <div className="cg-small" style={{ lineHeight: 1.4 }}>{tpl.description}</div>
              <div className="cg-row" style={{ marginTop: 'auto' }}>
                <span className="cg-badge">{tpl.defaultAspectRatio}</span>
                <span className="cg-badge">{tpl.defaultDurationSec}s</span>
              </div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
