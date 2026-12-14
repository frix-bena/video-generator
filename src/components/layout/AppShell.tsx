import React, { useEffect, useState } from 'react';
import {
  Bot,
  Clapperboard,
  Cpu,
  Film,
  Globe,
  Image as ImageIcon,
  LayoutGrid,
  Megaphone,
  Music,
  Sliders,
  Terminal,
  Workflow,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  AlertCircle,
  KeyRound,
  Loader2,
} from 'lucide-react';
import {
  type WorkspaceTab,
  refreshJobs,
  refreshProviders,
  setActiveTab,
  setBackendsModalOpen,
  toggleAgentDrawer,
  useStudioStore,
} from '../../state/studioStore.ts';
import { AgentDrawer } from '../agent/AgentDrawer.tsx';
import { BackendsModal } from './BackendsModal.tsx';

const NAV_ITEMS: Array<{ id: WorkspaceTab; label: string; icon: React.ReactNode }> = [
  { id: 'video', label: 'Video Studio', icon: <Film size={16} /> },
  { id: 'world', label: 'R2 World', icon: <Globe size={16} /> },
  { id: 'edit', label: 'Edit & 4K', icon: <Sliders size={16} /> },
  { id: 'audio', label: 'Audio & VibeMV', icon: <Music size={16} /> },
  { id: 'image', label: 'Image Studio', icon: <ImageIcon size={16} /> },
  { id: 'canvas', label: 'Canvas', icon: <Workflow size={16} /> },
  { id: 'growth', label: 'Growth Studio', icon: <Megaphone size={16} /> },
  { id: 'templates', label: 'Templates', icon: <LayoutGrid size={16} /> },
  { id: 'docs', label: 'API & CLI', icon: <Terminal size={16} /> },
];

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const store = useStudioStore();
  const [historyOpen, setHistoryOpen] = useState(true);

  useEffect(() => {
    refreshProviders();
    refreshJobs();
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        toggleAgentDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const runningJobs = store.jobs.filter((j) => j.status === 'running' || j.status === 'queued');
  const recentMediaJobs = store.jobs.filter((j) => j.outputUrl).slice(0, 12);

  return (
    <div className="cg-shell">
      <aside className="cg-rail">
        <div className="cg-brand">
          <div className="cg-brand-mark">
            <Clapperboard size={18} />
          </div>
          <div className="cg-brand-meta">
            <div className="cg-brand-title">{store.appName}</div>
            <div className="cg-brand-sub">Unrestricted • 4K</div>
          </div>
        </div>

        <nav className="cg-col" style={{ gap: 4 }}>
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`cg-nav-item ${store.activeTab === item.id ? 'active' : ''}`}
              onClick={() => setActiveTab(item.id)}
            >
              {item.icon}
              <span className="cg-nav-label">{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="cg-rail-footer">
          <button
            type="button"
            className="cg-btn cg-btn-primary"
            style={{ width: '100%' }}
            onClick={toggleAgentDrawer}
          >
            <Bot size={15} />
            <span className="cg-nav-label">Co-Director (Ctrl+/)</span>
          </button>
          <div className="cg-nav-label cg-small" style={{ textAlign: 'center' }}>
            NVIDIA NIM • Zero Watermarks
          </div>
        </div>
      </aside>

      <div className="cg-main-wrap">
        <header className="cg-topbar">
          <div className="cg-topbar-left">
            <span className="cg-h2">
              {NAV_ITEMS.find((n) => n.id === store.activeTab)?.label || store.appName}
            </span>
            <span className="cg-badge cg-badge-amber">1s–15s • 360p–4K • Unlimited Batch</span>
          </div>

          <div className="cg-topbar-right">
            {runningJobs.length > 0 && (
              <span className="cg-badge cg-badge-amber">
                <Loader2 size={12} className="spin" /> {runningJobs.length} Rendering ({runningJobs[0].progress}%)
              </span>
            )}
            <button
              type="button"
              className={`cg-badge ${
                store.providers?.videoDiffusion?.hasRealVideoBackend
                  ? 'cg-badge-emerald'
                  : 'cg-badge-amber'
              }`}
              style={{ cursor: 'pointer' }}
              onClick={() => setBackendsModalOpen(true)}
              title={
                store.providers?.videoDiffusion?.warning ||
                `Active video diffusion: ${store.providers?.videoDiffusion?.activeEngines.join(', ')} — click to configure`
              }
            >
              <Film size={12} />
              Video Diffusion:{' '}
              {store.providers?.videoDiffusion?.hasRealVideoBackend
                ? store.providers.videoDiffusion.primaryEngine
                : store.storyboardPreviewMode
                ? 'storyboard-preview'
                : 'Unconfigured'}
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() => setBackendsModalOpen(true)}
              title="Configure ComfyUI Colab, Hugging Face ZeroGPU, Fal.ai & Replicate live"
            >
              <KeyRound size={13} /> Backends &amp; Keys
            </button>
            <span
              className={`cg-badge ${
                store.providers?.nvidia.configured ? 'cg-badge-emerald' : 'cg-badge-danger'
              }`}
            >
              <Cpu size={12} />
              NVIDIA NIM: {store.providers?.nvidia.configured ? 'Active' : 'Missing Key'}
            </span>
            <span
              className={`cg-badge ${
                store.providers?.engines.ffmpeg.available ? 'cg-badge-emerald' : 'cg-badge-danger'
              }`}
            >
              FFmpeg: {store.providers?.engines.ffmpeg.available ? 'Ready' : 'Missing'}
            </span>
            <button type="button" className="cg-btn cg-btn-sm" onClick={toggleAgentDrawer}>
              <Bot size={14} /> Agent
            </button>
          </div>
        </header>

        <main className="cg-workspace">{children}</main>

        <section className="cg-history-strip">
          <div className="cg-between">
            <div className="cg-row" style={{ gap: 8 }}>
              <span className="cg-label" style={{ margin: 0 }}>
                Studio Render History ({store.jobs.length})
              </span>
              {runningJobs.slice(0, 2).map((j) => (
                <span key={j.id} className="cg-badge cg-badge-amber">
                  {j.title} — {j.progress}% ({j.stage})
                </span>
              ))}
            </div>
            <button
              type="button"
              className="cg-btn cg-btn-ghost cg-btn-sm"
              onClick={() => setHistoryOpen(!historyOpen)}
            >
              {historyOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              {historyOpen ? 'Hide Strip' : 'Show Strip'}
            </button>
          </div>

          {historyOpen && (
            <div
              style={{
                display: 'flex',
                gap: 10,
                overflowX: 'auto',
                paddingTop: 8,
                paddingBottom: 2,
              }}
            >
              {recentMediaJobs.length === 0 ? (
                <div className="cg-small" style={{ padding: '6px 0' }}>
                  Rendered MP4 videos, PNG images, VibeMV clips, and 4K upscales appear here automatically.
                </div>
              ) : (
                recentMediaJobs.map((job) => {
                  const isImg = job.outputUrl && /\.(png|jpg|jpeg|webp)$/i.test(job.outputUrl);
                  return (
                    <a
                      key={job.id}
                      href={job.outputUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="cg-card"
                      style={{
                        minWidth: 210,
                        maxWidth: 210,
                        padding: 8,
                        display: 'flex',
                        gap: 8,
                        alignItems: 'center',
                        textDecoration: 'none',
                        color: 'inherit',
                      }}
                    >
                      <div
                        style={{
                          width: 48,
                          height: 36,
                          borderRadius: 5,
                          overflow: 'hidden',
                          background: '#050403',
                          flexShrink: 0,
                          display: 'grid',
                          placeItems: 'center',
                        }}
                      >
                        {job.thumbnailUrl || isImg ? (
                          <img
                            src={job.thumbnailUrl || job.outputUrl}
                            alt={job.title}
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        ) : (
                          <Film size={16} color="#D98A3C" />
                        )}
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 11.5,
                            fontWeight: 600,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {job.title}
                        </div>
                        <div className="cg-row" style={{ gap: 4, marginTop: 2 }}>
                          {job.status === 'completed' ? (
                            <CheckCircle2 size={11} color="#34D399" />
                          ) : (
                            <AlertCircle size={11} color="#EF5350" />
                          )}
                          <span className="cg-small" style={{ fontSize: 10.5 }}>
                            {job.renderBackend === 'nvidia-keyframe+ffmpeg-synthesis'
                              ? 'storyboard-preview'
                              : job.renderBackend || job.model || job.kind}
                          </span>
                        </div>
                      </div>
                    </a>
                  );
                })
              )}
            </div>
          )}
        </section>
      </div>

      {store.agentOpen && <AgentDrawer />}
      {store.backendsModalOpen && <BackendsModal />}
    </div>
  );
};
