import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  KeyRound,
  Loader2,
  PlugZap,
  RefreshCw,
  Server,
  Sparkles,
  X,
  AlertTriangle,
} from 'lucide-react';
import {
  refreshProviders,
  saveBackendSettings,
  setBackendsModalOpen,
  useStudioStore,
} from '../../state/studioStore.ts';

export const BackendsModal: React.FC = () => {
  const store = useStudioStore();
  const vd = store.providers?.videoDiffusion;
  const providersList = vd?.providers || [];

  const comfyEntry = providersList.find((p) => p.provider === 'comfyui');
  const modalEntry = providersList.find((p) => p.provider === 'modal');
  const falEntry = providersList.find((p) => p.provider === 'fal');
  const repEntry = providersList.find((p) => p.provider === 'replicate');
  const hfEntry = providersList.find((p) => p.provider === 'hf-spaces-free');
  const nvidiaConfigured = Boolean(store.providers?.nvidia.configured);

  const [comfyuiUrl, setComfyuiUrl] = useState(comfyEntry?.endpoint || '');
  const [modalVideoUrl, setModalVideoUrl] = useState(modalEntry?.endpoint || '');
  const [hfToken, setHfToken] = useState('');
  const [falKey, setFalKey] = useState('');
  const [replicateToken, setReplicateToken] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    setComfyuiUrl(comfyEntry?.endpoint || '');
  }, [comfyEntry?.endpoint]);

  useEffect(() => {
    setModalVideoUrl(modalEntry?.endpoint || '');
  }, [modalEntry?.endpoint]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setBackendsModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const payload: {
        comfyuiUrl?: string;
        modalVideoUrl?: string;
        hfToken?: string;
        falKey?: string;
        replicateToken?: string;
      } = {
        comfyuiUrl: comfyuiUrl.trim(),
        modalVideoUrl: modalVideoUrl.trim(),
      };
      if (hfToken.trim()) payload.hfToken = hfToken.trim();
      if (falKey.trim()) payload.falKey = falKey.trim();
      if (replicateToken.trim()) payload.replicateToken = replicateToken.trim();

      const updated = await saveBackendSettings(payload);
      setHfToken('');
      setFalKey('');
      setReplicateToken('');

      const newComfy = updated.videoDiffusion?.providers.find((p) => p.provider === 'comfyui');
      const newModal = updated.videoDiffusion?.providers.find((p) => p.provider === 'modal');
      const statusDetail =
        comfyuiUrl.trim() && newComfy
          ? newComfy.active
            ? `Connected live to ComfyUI (${newComfy.endpoint}).`
            : `Saved COMFYUI_URL, but /system_stats did not answer yet — verify the tunnel is running.`
          : modalVideoUrl.trim() && newModal?.active
          ? `Connected live to Modal Serverless L4 (${newModal.endpoint}) — active engine: ${
              updated.videoDiffusion?.primaryEngine || 'modal-ltx-video'
            }.`
          : `Saved live (${updated.updatedKeys.join(', ') || 'refreshed'}) — active engine: ${
              updated.videoDiffusion?.primaryEngine || 'ltx-2-3'
            }.`;

      setFeedback({ kind: 'success', text: statusDetail });
    } catch (err: unknown) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to save backend settings',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    setFeedback(null);
    try {
      await refreshProviders();
    } finally {
      setRefreshing(false);
    }
  };

  const statusRows = [
    {
      id: 'comfyui',
      name: 'ComfyUI (Local/Colab)',
      active: Boolean(comfyEntry?.active),
      badge: comfyEntry?.active
        ? 'Connected (P1)'
        : comfyEntry?.configured
        ? 'Unreachable'
        : 'Optional (P1)',
      detail: comfyEntry?.note || 'Connect local GPU or free Google Colab T4 notebook.',
    },
    {
      id: 'modal',
      name: 'Modal Serverless GPU (LTX-Video L4)',
      active: Boolean(modalEntry?.active),
      badge: modalEntry?.active ? 'Active (P2)' : 'Optional (P2)',
      detail:
        modalEntry?.note ||
        'Deploy modal/cinegen_video_api.py for dedicated L4 T2V + I2V with 60s idle scaledown.',
    },
    {
      id: 'fal',
      name: 'Fal.ai',
      active: Boolean(falEntry?.active),
      badge: falEntry?.active ? `Active (${falEntry.keyPreview})` : 'Optional (P3)',
      detail: falEntry?.note || 'Wan 2.1 / Kling v1.6 cloud diffusion.',
    },
    {
      id: 'replicate',
      name: 'Replicate',
      active: Boolean(repEntry?.active),
      badge: repEntry?.active ? `Active (${repEntry.keyPreview})` : 'Optional (P4)',
      detail: repEntry?.note || 'Wan 2.1 / Minimax Video-01 cloud diffusion.',
    },
    {
      id: 'hf-spaces-free',
      name: 'ZeroGPU Free (LTX/Wan)',
      active: Boolean(hfEntry?.active ?? true),
      badge: hfEntry?.keyPreview && hfEntry.keyPreview !== 'free-anonymous'
        ? `Fallback (${hfEntry.keyPreview})`
        : 'Fallback (Free Zero-Key)',
      detail: hfEntry?.note || 'Instant T2V + I2V via Lightricks LTX-Video & Wan 2.1 Spaces.',
    },
    {
      id: 'nvidia',
      name: 'NVIDIA NIM',
      active: nvidiaConfigured,
      badge: nvidiaConfigured
        ? `Active (${store.providers?.nvidia.keyPreview})`
        : 'Missing Key',
      detail: 'Powers Nemotron 3.5 Director, Super VL Critic, Agent Chat & FLUX.2 keyframes.',
    },
  ];

  return (
    <div
      className="cg-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Backends & Keys"
      onClick={() => setBackendsModalOpen(false)}
    >
      <div className="cg-modal" onClick={(e) => e.stopPropagation()}>
        <div className="cg-between" style={{ padding: '14px 18px', borderBottom: '1px solid var(--cg-border)' }}>
          <div className="cg-row" style={{ gap: 10 }}>
            <div className="cg-brand-mark" style={{ width: 30, height: 30 }}>
              <KeyRound size={15} />
            </div>
            <div>
              <div className="cg-h2" style={{ fontSize: 15 }}>
                Backends &amp; Keys
              </div>
              <div className="cg-small">
                Live video diffusion router — persists to <code>outputs/backends.json</code> with zero restart
              </div>
            </div>
          </div>
          <div className="cg-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="cg-btn cg-btn-ghost cg-btn-sm"
              onClick={handleRefresh}
              disabled={refreshing}
              title="Re-check live backend status"
            >
              <RefreshCw size={13} className={refreshing ? 'spin' : ''} />
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-ghost cg-btn-sm"
              onClick={() => setBackendsModalOpen(false)}
              aria-label="Close modal"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="cg-col" style={{ padding: '14px 18px', gap: 14, overflowY: 'auto' }}>
          {/* Live Provider Status Grid */}
          <div className="cg-col" style={{ gap: 6 }}>
            <div className="cg-between">
              <span className="cg-label">Live Engine Status</span>
              <span className="cg-badge cg-badge-emerald" style={{ fontSize: 10.5 }}>
                <Sparkles size={10} /> Primary: {vd?.primaryEngine || 'ltx-2-3'}
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 6 }}>
              {statusRows.map((row) => (
                <div
                  key={row.id}
                  className="cg-card"
                  style={{
                    padding: '9px 11px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                  title={row.detail}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--cg-text)' }}>
                      {row.name}
                    </div>
                    <div
                      className="cg-small"
                      style={{
                        fontSize: 11,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        maxWidth: 340,
                      }}
                    >
                      {row.detail}
                    </div>
                  </div>
                  <span
                    className={`cg-badge ${row.active ? 'cg-badge-emerald' : 'cg-badge-amber'}`}
                    style={{ flexShrink: 0, fontSize: 10.5 }}
                  >
                    {row.active ? <CheckCircle2 size={10} /> : <AlertTriangle size={10} />}
                    {row.badge}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* 1-Click Free Google Colab T4 Notebook CTA */}
          <div
            className="cg-card"
            style={{
              padding: '11px 13px',
              background: 'rgba(217, 138, 60, 0.08)',
              borderColor: 'rgba(217, 138, 60, 0.35)',
            }}
          >
            <div className="cg-between" style={{ gap: 10, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: '#FDE6C4', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Server size={13} /> Free Unlimited Wan 2.1 on Google Colab T4
                </div>
                <div className="cg-small" style={{ marginTop: 2 }}>
                  Upload to Colab, run Cells 1 &amp; 2, then paste the printed{' '}
                  <span className="cg-mono" style={{ color: 'var(--cg-amber-bright)' }}>
                    trycloudflare.com
                  </span>{' '}
                  URL below.
                </div>
              </div>
              <a
                href="/api/v2/colab-notebook"
                download="cinegen_comfyui_wan21.ipynb"
                className="cg-btn cg-btn-sm"
                style={{
                  textDecoration: 'none',
                  borderColor: 'rgba(217, 138, 60, 0.55)',
                  color: 'var(--cg-amber-bright)',
                }}
              >
                <Download size={13} /> Download Colab T4 Notebook (.ipynb)
              </a>
            </div>
          </div>

          {/* Live Connection Form */}
          <form className="cg-col" style={{ gap: 10 }} onSubmit={handleSave}>
            <div className="cg-field">
              <label className="cg-label" htmlFor="cg-comfy-url">
                COMFYUI_URL (Priority 1 — Local or Colab Tunnel)
              </label>
              <input
                id="cg-comfy-url"
                type="url"
                className="cg-input cg-mono"
                value={comfyuiUrl}
                onChange={(e) => setComfyuiUrl(e.target.value)}
                placeholder="https://xxxx.trycloudflare.com or http://127.0.0.1:8188"
              />
            </div>

            <div className="cg-field">
              <label className="cg-label" htmlFor="cg-modal-url">
                MODAL_VIDEO_URL (Priority 2 — Serverless L4 LTX-Video)
              </label>
              <input
                id="cg-modal-url"
                type="url"
                className="cg-input cg-mono"
                value={modalVideoUrl}
                onChange={(e) => setModalVideoUrl(e.target.value)}
                placeholder="https://<workspace>--cinegen-video-api-cinegenvideoengine-generate.modal.run"
              />
            </div>

            <div className="cg-field">
              <label className="cg-label" htmlFor="cg-hf-token">
                HF_TOKEN (Optional — Expands Free ZeroGPU Daily Quota)
              </label>
              <input
                id="cg-hf-token"
                type="password"
                className="cg-input cg-mono"
                value={hfToken}
                onChange={(e) => setHfToken(e.target.value)}
                placeholder={
                  hfEntry?.keyPreview && hfEntry.keyPreview !== 'free-anonymous'
                    ? `Configured (${hfEntry.keyPreview}) — leave blank to keep`
                    : 'hf_... (leave blank for anonymous ZeroGPU)'
                }
              />
            </div>

            <div className="cg-grid-equal" style={{ gap: 10 }}>
              <div className="cg-field">
                <label className="cg-label" htmlFor="cg-fal-key">
                  FAL_KEY (Optional — P3)
                </label>
                <input
                  id="cg-fal-key"
                  type="password"
                  className="cg-input cg-mono"
                  value={falKey}
                  onChange={(e) => setFalKey(e.target.value)}
                  placeholder={
                    falEntry?.configured
                      ? `Set (${falEntry.keyPreview}) — keep`
                      : 'fal key (optional)'
                  }
                />
              </div>

              <div className="cg-field">
                <label className="cg-label" htmlFor="cg-rep-token">
                  REPLICATE_API_TOKEN (Optional — P4)
                </label>
                <input
                  id="cg-rep-token"
                  type="password"
                  className="cg-input cg-mono"
                  value={replicateToken}
                  onChange={(e) => setReplicateToken(e.target.value)}
                  placeholder={
                    repEntry?.configured
                      ? `Set (${repEntry.keyPreview}) — keep`
                      : 'r8_... (optional)'
                  }
                />
              </div>
            </div>

            {feedback && (
              <div
                className={feedback.kind === 'error' ? 'cg-error-box' : 'cg-badge cg-badge-emerald'}
                style={{
                  borderRadius: 'var(--cg-radius-sm)',
                  padding: '9px 11px',
                  fontSize: 12,
                  lineHeight: 1.4,
                  whiteSpace: 'normal',
                }}
              >
                {feedback.text}
              </div>
            )}

            <div className="cg-between" style={{ paddingTop: 4 }}>
              <span className="cg-small">
                NVIDIA_API_KEY is preserved untouched in <code>.env</code>.
              </span>
              <div className="cg-row" style={{ gap: 8 }}>
                <button
                  type="button"
                  className="cg-btn cg-btn-ghost"
                  onClick={() => setBackendsModalOpen(false)}
                >
                  Close
                </button>
                <button type="submit" className="cg-btn cg-btn-primary" disabled={saving}>
                  {saving ? <Loader2 size={14} className="spin" /> : <PlugZap size={14} />}
                  {saving ? 'Connecting...' : 'Save & Connect Live'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
