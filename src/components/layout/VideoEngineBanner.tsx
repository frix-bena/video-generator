import React from 'react';
import { AlertTriangle, CheckCircle2, Film, KeyRound } from 'lucide-react';
import {
  type StudioJob,
  setBackendsModalOpen,
  setStoryboardPreviewMode,
  useStudioStore,
} from '../../state/studioStore.ts';

export function normalizeVideoEngineBadge(renderBackend?: string): string | undefined {
  if (!renderBackend) return undefined;
  if (renderBackend === 'nvidia-keyframe+ffmpeg-synthesis') return 'storyboard-preview';
  return renderBackend;
}

export function isStoryboardBadge(renderBackend?: string): boolean {
  const normalized = normalizeVideoEngineBadge(renderBackend);
  return normalized === 'storyboard-preview';
}

export const VideoEngineBadgePill: React.FC<{ engine?: string; style?: React.CSSProperties }> = ({
  engine,
  style,
}) => {
  const normalized = normalizeVideoEngineBadge(engine);
  if (!normalized) return null;
  const isStoryboard = isStoryboardBadge(normalized);
  const isRealDiffusion = [
    'modal-ltx-video',
    'ltx-2-3',
    'ltx-video-distilled',
    'wan-2.2-fast',
    'wan-2.1-fast',
    'wan-2.1-t2v',
    'wan-2.1-i2v',
    'wan-2.1',
    'kling-v1.6',
    'minimax/video-01',
    'comfyui-local',
    'nvidia-hosted-video',
  ].includes(normalized);

  const badgeClass = isStoryboard
    ? 'cg-badge cg-badge-amber'
    : isRealDiffusion
    ? 'cg-badge cg-badge-emerald'
    : 'cg-badge';

  return (
    <span className={badgeClass} style={style} title={`Active video engine: ${normalized}`}>
      <Film size={11} />
      {normalized}
    </span>
  );
};

export const VideoEngineBanner: React.FC<{
  lastJob?: StudioJob | null;
  errorText?: string | null;
}> = ({ lastJob, errorText }) => {
  const store = useStudioStore();
  const vd = store.providers?.videoDiffusion;
  const hasRealBackend = vd?.hasRealVideoBackend ?? false;
  const hfProvider = vd?.providers.find((p) => p.provider === 'hf-spaces-free');
  const hasHfToken = Boolean(
    hfProvider?.keyPreview && hfProvider.keyPreview !== 'free-anonymous'
  );
  const quotaMessage = (errorText || lastJob?.error || '').trim();
  const isQuotaError =
    lastJob?.metadata?.errorCode === 'HF_ZEROGPU_QUOTA_EXCEEDED' ||
    Boolean(quotaMessage && quotaMessage.toLowerCase().includes('zerogpu'));
  const isBackendError =
    isQuotaError ||
    lastJob?.metadata?.errorCode === 'NO_VIDEO_DIFFUSION_BACKEND' ||
    Boolean(errorText && errorText.includes('active video diffusion backend'));
  const isStoryboardRender = isStoryboardBadge(lastJob?.renderBackend);

  // Don't show warning if a real video diffusion backend is active and last render wasn't a fallback/error
  if (hasRealBackend && !isBackendError && !isStoryboardRender) {
    return null;
  }

  // Wait until provider health has loaded unless we already have an explicit backend error
  if (!vd && !isBackendError && !isStoryboardRender) {
    return null;
  }

  return (
    <div className="cg-warning-banner" role="alert">
      <div className="cg-row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap', gap: 10 }}>
        <AlertTriangle size={18} color="#E5A357" style={{ flexShrink: 0, marginTop: 1 }} />
        <div className="cg-col" style={{ gap: 6, flex: 1 }}>
          <div style={{ fontWeight: 700, color: '#FDE6C4' }}>
            {isStoryboardRender
              ? 'Storyboard / Ken Burns Preview Mode Active (Static Keyframe Motion)'
              : isQuotaError
              ? hasHfToken
                ? 'Hugging Face ZeroGPU Quota Reached (HF_TOKEN Active)'
                : 'Hugging Face ZeroGPU Free Quota Reached'
              : 'Real Video Diffusion Backend Not Active'}
          </div>
          <div>
            {isQuotaError ? (
              quotaMessage ? (
                <span>{quotaMessage}</span>
              ) : hasHfToken ? (
                <>
                  Your active <code>HF_TOKEN</code> has reached its current ZeroGPU quota. Try a
                  shorter clip, wait for the quota reset, upgrade to Hugging Face PRO, or connect
                  Colab <code>COMFYUI_URL</code>, <code>MODAL_VIDEO_URL</code>, <code>FAL_KEY</code>, or{' '}
                  <code>REPLICATE_API_TOKEN</code> in <strong>Backends &amp; Keys</strong> (live, no
                  restart required).
                </>
              ) : (
                <>
                  Add a free <code>HF_TOKEN</code> or paste a free Google Colab T4{' '}
                  <code>COMFYUI_URL</code>, <code>MODAL_VIDEO_URL</code>, <code>FAL_KEY</code>, or{' '}
                  <code>REPLICATE_API_TOKEN</code> in <strong>Backends &amp; Keys</strong> (live, no
                  restart required).
                </>
              )
            ) : (
              <>
                Real video motion requires an active video diffusion backend (connect{' '}
                <code>COMFYUI_URL</code>, <code>MODAL_VIDEO_URL</code>, <code>HF_TOKEN</code>, <code>FAL_KEY</code>, or{' '}
                <code>REPLICATE_API_TOKEN</code> in <strong>Backends &amp; Keys</strong>, or enable
                Storyboard Preview Mode).
              </>
            )}
          </div>

          {vd && (
            <div className="cg-row" style={{ gap: 6, marginTop: 2 }}>
              {vd.providers.map((p) => (
                <span
                  key={p.provider}
                  className={`cg-badge ${p.active ? 'cg-badge-emerald' : ''}`}
                  style={{ fontSize: 10.5 }}
                  title={p.note}
                >
                  {p.active && <CheckCircle2 size={10} />}
                  P{p.priority} {p.provider}: {p.status}
                </span>
              ))}
            </div>
          )}

          <div className="cg-row" style={{ gap: 10, marginTop: 2 }}>
            <button
              type="button"
              className="cg-btn cg-btn-primary cg-btn-sm"
              onClick={() => setBackendsModalOpen(true)}
            >
              <KeyRound size={12} /> Open Backends &amp; Keys
            </button>
            <label
              className="cg-row"
              style={{
                cursor: 'pointer',
                fontSize: 12,
                fontWeight: 600,
                color: '#F5EFEA',
              }}
            >
              <input
                type="checkbox"
                checked={store.storyboardPreviewMode}
                onChange={(e) => setStoryboardPreviewMode(e.target.checked)}
              />
              Enable Storyboard / Ken Burns Preview Mode (static keyframe fallback)
            </label>
          </div>
        </div>
      </div>
    </div>
  );
};
