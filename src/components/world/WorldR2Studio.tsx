import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Download,
  Globe,
  Loader2,
  Play,
  RotateCcw,
  RotateCw,
  Send,
  Upload,
} from 'lucide-react';
import {
  clearTransfer,
  submitStudioJob,
  uploadLocalFile,
  useStudioStore,
} from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';
import { VideoEngineBadgePill, VideoEngineBanner } from '../layout/VideoEngineBanner.tsx';
import { safeFetchJson } from '../../utils/safeFetchJson.ts';

interface WorldStep {
  stepIndex: number;
  action: string;
  mutationPrompt?: string;
  clipUrl: string;
  frameUrl: string;
  durationSec: number;
  renderBackend: string;
}

interface WorldSession {
  sessionId: string;
  worldPrompt: string;
  worldStateSummary: string;
  aspectRatio: string;
  resolution: string;
  steps: WorldStep[];
}

export const WorldR2Studio: React.FC = () => {
  const store = useStudioStore();
  const [prompt, setPrompt] = useState(
    'First-person view entering an ancient lantern-lit Kyoto cobblestone alleyway at twilight, warm amber reflections on wet stone'
  );
  const [seedImage, setSeedImage] = useState('');
  const [aspectRatio, setAspectRatio] = useState('16:9');
  const [resolution, setResolution] = useState('720p');
  const [ambientAudio, setAmbientAudio] = useState(true);
  const [mutationInput, setMutationInput] = useState('');

  const [session, setSession] = useState<WorldSession | null>(null);
  const [activeStepIdx, setActiveStepIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [exportedUrl, setExportedUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = store.transfer;
    if (!t || t.targetTab !== 'world') return;
    if (t.prompt) setPrompt(t.prompt);
    if (t.aspectRatio) setAspectRatio(t.aspectRatio);
    clearTransfer();
  }, [store.transfer]);

  // WASD keyboard navigation when a session is live
  useEffect(() => {
    if (!session) return;
    const onKey = (e: KeyboardEvent) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement)?.tagName)) return;
      if (busy) return;
      const k = e.key.toLowerCase();
      if (k === 'w') stepWorld('forward');
      else if (k === 's') stepWorld('backward');
      else if (k === 'a') stepWorld('left');
      else if (k === 'd') stepWorld('right');
      else if (k === 'q') stepWorld('orbit-left');
      else if (k === 'e') stepWorld('orbit-right');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session, busy]);

  const startWorld = async () => {
    setBusy(true);
    setError(null);
    setExportedUrl(null);
    try {
      const data = await safeFetchJson<WorldSession>('/api/v2/world/r2/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          seedImage: seedImage || undefined,
          aspectRatio,
          resolution,
          ambientAudio,
          allowStaticFallback: store.storyboardPreviewMode,
        }),
      });
      setSession(data);
      setActiveStepIdx(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'World initialization error');
    } finally {
      setBusy(false);
    }
  };

  const stepWorld = async (action: string, mutation?: string) => {
    if (!session || busy) return;
    setBusy(true);
    setError(null);
    try {
      const data = await safeFetchJson<{ session: WorldSession; step: WorldStep }>(
        `/api/v2/world/r2/${session.sessionId}/step`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            mutationPrompt: mutation,
            allowStaticFallback: store.storyboardPreviewMode,
          }),
        }
      );
      setSession(data.session);
      setActiveStepIdx(data.session.steps.length - 1);
      if (mutation) setMutationInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'World step error');
    } finally {
      setBusy(false);
    }
  };

  const exportFullSession = async () => {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      const job = await submitStudioJob(`/api/v2/world/r2/${session.sessionId}/export`, {
        resolution,
      });
      if (job.outputUrl) setExportedUrl(job.outputUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  const activeStep = session?.steps[activeStepIdx] || session?.steps[session.steps.length - 1];

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div className="cg-between">
        <div>
          <h1 className="cg-h1">Cinegen R2 — Interactive Continuous World</h1>
          <div className="cg-muted">
            Powered by NVIDIA Cosmos World + FLUX.2. Explore live with WASD/camera controls, mutate weather or objects mid-session, and export the full continuous MP4.
          </div>
        </div>
        {session && (
          <button
            type="button"
            className="cg-btn cg-btn-primary"
            disabled={busy}
            onClick={exportFullSession}
          >
            <Download size={14} /> Export Continuous MP4 ({session.steps.length} segments)
          </button>
        )}
      </div>

      <div className="cg-grid-2">
        <div className="cg-panel cg-col">
          <div className="cg-field">
            <label className="cg-label">World Environment Seed Prompt</label>
            <textarea
              className="cg-textarea"
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          <div className="cg-row">
            <label className="cg-btn cg-btn-sm">
              <Upload size={13} /> Optional Seed Image
              <input
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  const up = await uploadLocalFile(f);
                  setSeedImage(up.url);
                }}
              />
            </label>
            {seedImage && <span className="cg-badge cg-badge-emerald">Seed Loaded</span>}
          </div>

          <div className="cg-grid-equal">
            <div className="cg-field">
              <label className="cg-label">Aspect Ratio</label>
              <select className="cg-select" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value)}>
                {['16:9', '9:16', '21:9', '1:1'].map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
            <div className="cg-field">
              <label className="cg-label">Stream Resolution</label>
              <select className="cg-select" value={resolution} onChange={(e) => setResolution(e.target.value)}>
                {['540p', '720p', '1080p', '4K'].map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
          </div>

          <label className="cg-row" style={{ fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={ambientAudio}
              onChange={(e) => setAmbientAudio(e.target.checked)}
            />
            Generate live spatial ambient audio
          </label>

          <button
            type="button"
            className="cg-btn cg-btn-primary"
            disabled={busy}
            onClick={startWorld}
          >
            {busy ? <Loader2 size={15} /> : <Play size={15} />}
            {session ? 'Restart New R2 World Session' : 'Launch R2 World Session'}
          </button>

          {session && (
            <>
              <div style={{ borderTop: '1px solid var(--cg-border)', paddingTop: 12 }} className="cg-col">
                <label className="cg-label">Real-Time Camera Steering (Keyboard: W A S D / Q E)</label>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                  <button type="button" className="cg-btn" disabled={busy} onClick={() => stepWorld('orbit-left')}>
                    <RotateCcw size={14} /> Orbit L (Q)
                  </button>
                  <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={() => stepWorld('forward')}>
                    <ArrowUp size={14} /> Forward (W)
                  </button>
                  <button type="button" className="cg-btn" disabled={busy} onClick={() => stepWorld('orbit-right')}>
                    <RotateCw size={14} /> Orbit R (E)
                  </button>
                  <button type="button" className="cg-btn" disabled={busy} onClick={() => stepWorld('left')}>
                    <ArrowLeft size={14} /> Left (A)
                  </button>
                  <button type="button" className="cg-btn" disabled={busy} onClick={() => stepWorld('backward')}>
                    <ArrowDown size={14} /> Back (S)
                  </button>
                  <button type="button" className="cg-btn" disabled={busy} onClick={() => stepWorld('right')}>
                    <ArrowRight size={14} /> Right (D)
                  </button>
                </div>
                <div className="cg-row">
                  <button type="button" className="cg-btn cg-btn-sm" style={{ flex: 1 }} disabled={busy} onClick={() => stepWorld('look-up')}>
                    Look Up
                  </button>
                  <button type="button" className="cg-btn cg-btn-sm" style={{ flex: 1 }} disabled={busy} onClick={() => stepWorld('look-down')}>
                    Look Down
                  </button>
                </div>
              </div>

              <div className="cg-field">
                <label className="cg-label">Mid-Session World Mutation</label>
                <div className="cg-row" style={{ flexWrap: 'nowrap' }}>
                  <input
                    className="cg-input"
                    placeholder='e.g. "start heavy thunderstorm rain" or "open the ancient wooden door"'
                    value={mutationInput}
                    onChange={(e) => setMutationInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && mutationInput.trim()) {
                        stepWorld('mutate', mutationInput.trim());
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="cg-btn cg-btn-primary"
                    disabled={busy || !mutationInput.trim()}
                    onClick={() => stepWorld('mutate', mutationInput.trim())}
                  >
                    <Send size={14} />
                  </button>
                </div>
                <div className="cg-row">
                  {['Start heavy rain & lightning', 'Open the door ahead', 'Shift to golden sunrise', 'Add drifting glowing embers'].map(
                    (preset) => (
                      <button
                        key={preset}
                        type="button"
                        className="cg-chip"
                        disabled={busy}
                        onClick={() => stepWorld('mutate', preset)}
                      >
                        {preset}
                      </button>
                    )
                  )}
                </div>
              </div>
            </>
          )}

          {error && <div className="cg-error-box">{error}</div>}
        </div>

        <div className="cg-col">
          <VideoEngineBanner errorText={error} />
          {activeStep ? (
            <div className="cg-panel cg-col">
              <div className="cg-between">
                <div className="cg-row">
                  <span className="cg-badge cg-badge-emerald">LIVE R2 STREAM</span>
                  <span className="cg-small">
                    Session {session?.sessionId} • Step #{activeStep.stepIndex + 1} ({activeStep.action})
                  </span>
                </div>
                <VideoEngineBadgePill engine={activeStep.renderBackend} />
              </div>

              <video
                key={activeStep.clipUrl}
                src={activeStep.clipUrl}
                poster={activeStep.frameUrl}
                controls
                autoPlay
                loop
                playsInline
                style={{ width: '100%', maxHeight: 420, borderRadius: 8, background: '#000' }}
              />

              <div className="cg-small">
                <strong>World State:</strong> {activeStep.mutationPrompt || session?.worldStateSummary}
              </div>

              <div className="cg-col" style={{ gap: 6 }}>
                <label className="cg-label">Recorded Continuous Timeline ({session?.steps.length} clips)</label>
                <div style={{ display: 'flex', gap: 8, overflowX: 'auto' }}>
                  {session?.steps.map((st, idx) => (
                    <button
                      key={st.stepIndex}
                      type="button"
                      className={`cg-card ${idx === activeStepIdx ? 'active' : ''}`}
                      style={{
                        minWidth: 118,
                        padding: 6,
                        cursor: 'pointer',
                        borderColor: idx === activeStepIdx ? 'var(--cg-amber)' : 'var(--cg-border)',
                        textAlign: 'left',
                      }}
                      onClick={() => setActiveStepIdx(idx)}
                    >
                      <img
                        src={st.frameUrl}
                        alt={`Step ${idx + 1}`}
                        style={{ width: '100%', height: 60, objectFit: 'cover', borderRadius: 4 }}
                      />
                      <div style={{ fontSize: 11, fontWeight: 600, marginTop: 4 }}>
                        #{idx + 1} {st.action}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="cg-panel cg-col" style={{ alignItems: 'center', padding: 40, textAlign: 'center' }}>
              <Globe size={36} color="#D98A3C" />
              <div className="cg-h2">Interactive World Ready</div>
              <div className="cg-muted" style={{ maxWidth: 420 }}>
                Launch a Cinegen R2 session to step freely through a persistent 3D environment with WASD controls and real-time text mutations, then export your journey as one continuous MP4.
              </div>
            </div>
          )}

          {exportedUrl && (
            <MediaCard
              url={exportedUrl}
              type="video"
              title="Exported Continuous R2 World Session"
              subtitle={`${session?.steps.length || 1} stitched segments • ${resolution}`}
              badge="R2 Export"
            />
          )}
        </div>
      </div>
    </div>
  );
};
