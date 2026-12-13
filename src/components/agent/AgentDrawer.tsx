import React, { useState } from 'react';
import { Bot, Film, Paperclip, Send, Sparkles, X, Loader2 } from 'lucide-react';
import {
  dispatchTransfer,
  formatProjectMemoryString,
  setAgentOpen,
  submitStudioJob,
  uploadLocalFile,
  useStudioStore,
} from '../../state/studioStore.ts';

interface RenderAction {
  label: string;
  mode: 'video-text' | 'image-generate' | 'world-r2';
  prompt: string;
  model: string;
  aspectRatio: string;
  durationSec: number;
  resolution: string;
  camera: string;
  nativeAudio: boolean;
}

interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
  attachments?: Array<{ url: string; name: string; isVideo: boolean }>;
  renderActions?: RenderAction[];
  renderedUrl?: string;
}

export const AgentDrawer: React.FC = () => {
  const store = useStudioStore();
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      role: 'assistant',
      content: `Welcome to ${store.appName} Co-Director (powered by NVIDIA Nemotron 3.5 + Super VL). Attach reference images/videos or describe your film concept—I will craft shot lists, camera plans, and 1-click Render cards.`,
    },
  ]);
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<Array<{ url: string; name: string; isVideo: boolean }>>([]);
  const [loading, setLoading] = useState(false);
  const [renderingKey, setRenderingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const up = await uploadLocalFile(file);
      const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|webm)$/i.test(file.name);
      setAttachments((prev) => [...prev, { url: up.url, name: file.name, isVideo }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    }
    e.target.value = '';
  };

  const sendMessage = async () => {
    const trimmed = input.trim();
    if (!trimmed && attachments.length === 0) return;
    setError(null);

    const userMsg: ChatMsg = {
      role: 'user',
      content: trimmed || 'Analyze my attached reference media and propose cinematic shots.',
      attachments: [...attachments],
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setInput('');
    setAttachments([]);
    setLoading(true);

    try {
      const resp = await fetch('/api/v2/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
          attachments: userMsg.attachments?.map((a) => ({ url: a.url, isVideo: a.isVideo })) || [],
          projectMemory: formatProjectMemoryString(store.projectMemory),
        }),
      });
      const data = (await resp.json()) as {
        reply?: string;
        renderActions?: RenderAction[];
        error?: string;
      };
      if (!resp.ok) throw new Error(data.error || 'Agent request failed');

      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: data.reply || '',
          renderActions: data.renderActions || [],
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Agent error');
    } finally {
      setLoading(false);
    }
  };

  const executeRenderAction = async (action: RenderAction, key: string) => {
    if (action.mode === 'world-r2') {
      dispatchTransfer({
        targetTab: 'world',
        action: 'agent-render',
        prompt: action.prompt,
        aspectRatio: action.aspectRatio,
      });
      setAgentOpen(false);
      return;
    }

    setRenderingKey(key);
    setError(null);
    try {
      const endpoint = action.mode === 'image-generate' ? '/api/v2/image/generate' : '/api/v2/video/text';
      const job = await submitStudioJob(endpoint, {
        prompt: action.prompt,
        model: action.model,
        aspectRatio: action.aspectRatio,
        durationSec: action.durationSec,
        resolution: action.resolution,
        camera: action.camera,
        nativeAudio: action.nativeAudio,
        projectMemory: formatProjectMemoryString(store.projectMemory),
      });
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: `Rendered "${action.label}" (${job.renderBackend || job.model}).`,
          renderedUrl: job.outputUrl,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Render failed');
    } finally {
      setRenderingKey(null);
    }
  };

  return (
    <div className="cg-drawer-backdrop" onClick={() => setAgentOpen(false)}>
      <aside className="cg-drawer" onClick={(e) => e.stopPropagation()}>
        <div
          className="cg-between"
          style={{ padding: '14px 16px', borderBottom: '1px solid var(--cg-border)' }}
        >
          <div className="cg-row">
            <Bot size={18} color="#D98A3C" />
            <div>
              <div style={{ fontWeight: 700, fontSize: 14 }}>{store.appName} Co-Director</div>
              <div className="cg-small">Nemotron 3.5 + Super VL • Project Memory Active</div>
            </div>
          </div>
          <button
            type="button"
            className="cg-btn cg-btn-ghost cg-btn-sm"
            onClick={() => setAgentOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {messages.map((m, idx) => (
            <div
              key={idx}
              className="cg-card"
              style={{
                background: m.role === 'user' ? 'var(--cg-amber-soft)' : 'var(--cg-card)',
                borderColor: m.role === 'user' ? 'rgba(217,138,60,0.4)' : 'var(--cg-border)',
                alignSelf: m.role === 'user' ? 'flex-end' : 'stretch',
                maxWidth: m.role === 'user' ? '92%' : '100%',
              }}
            >
              <div className="cg-small" style={{ marginBottom: 4, fontWeight: 600 }}>
                {m.role === 'user' ? 'You' : 'Co-Director'}
              </div>
              <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{m.content}</div>

              {m.attachments && m.attachments.length > 0 && (
                <div className="cg-row" style={{ marginTop: 8 }}>
                  {m.attachments.map((att, aIdx) => (
                    <span key={aIdx} className="cg-badge">
                      <Paperclip size={11} /> {att.name}
                    </span>
                  ))}
                </div>
              )}

              {m.renderedUrl && (
                <div style={{ marginTop: 10 }}>
                  {/\.(png|jpg|jpeg|webp)$/i.test(m.renderedUrl) ? (
                    <img
                      src={m.renderedUrl}
                      alt="Rendered shot"
                      style={{ width: '100%', borderRadius: 6 }}
                    />
                  ) : (
                    <video
                      src={m.renderedUrl}
                      controls
                      playsInline
                      style={{ width: '100%', borderRadius: 6, background: '#000' }}
                    />
                  )}
                </div>
              )}

              {m.renderActions && m.renderActions.length > 0 && (
                <div className="cg-col" style={{ marginTop: 10, gap: 8 }}>
                  {m.renderActions.map((act, rIdx) => {
                    const key = `${idx}_${rIdx}`;
                    return (
                      <div
                        key={key}
                        style={{
                          background: 'var(--cg-canvas)',
                          border: '1px solid var(--cg-border-strong)',
                          borderRadius: 8,
                          padding: 10,
                        }}
                      >
                        <div className="cg-between" style={{ marginBottom: 4 }}>
                          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{act.label}</span>
                          <span className="cg-badge cg-badge-amber">
                            {act.model} • {act.aspectRatio} • {act.durationSec}s
                          </span>
                        </div>
                        <div className="cg-small" style={{ marginBottom: 8 }}>
                          {act.prompt}
                        </div>
                        <div className="cg-row">
                          <button
                            type="button"
                            className="cg-btn cg-btn-primary cg-btn-sm"
                            disabled={renderingKey !== null}
                            onClick={() => executeRenderAction(act, key)}
                          >
                            {renderingKey === key ? (
                              <Loader2 size={13} />
                            ) : (
                              <Sparkles size={13} />
                            )}
                            {renderingKey === key ? 'Rendering...' : 'Render This Shot'}
                          </button>
                          <button
                            type="button"
                            className="cg-btn cg-btn-sm"
                            onClick={() => {
                              dispatchTransfer({
                                targetTab: 'video',
                                action: 'agent-render',
                                prompt: act.prompt,
                                model: act.model,
                                aspectRatio: act.aspectRatio,
                                durationSec: act.durationSec,
                                resolution: act.resolution,
                                camera: act.camera,
                                nativeAudio: act.nativeAudio,
                              });
                              setAgentOpen(false);
                            }}
                          >
                            <Film size={13} /> Load in Studio
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}

          {loading && (
            <div className="cg-badge cg-badge-amber">
              <Loader2 size={12} /> Nemotron Co-Director is thinking...
            </div>
          )}
          {error && <div className="cg-error-box">{error}</div>}
        </div>

        <div style={{ padding: 12, borderTop: '1px solid var(--cg-border)' }} className="cg-col">
          {attachments.length > 0 && (
            <div className="cg-row">
              {attachments.map((att, i) => (
                <span key={i} className="cg-badge cg-badge-amber">
                  {att.name}
                  <button
                    type="button"
                    style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 }}
                    onClick={() => setAttachments((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="cg-row" style={{ flexWrap: 'nowrap' }}>
            <label className="cg-btn cg-btn-sm" title="Attach image or video">
              <Paperclip size={14} />
              <input
                type="file"
                accept="image/*,video/*"
                style={{ display: 'none' }}
                onChange={handleAttach}
              />
            </label>
            <input
              className="cg-input"
              placeholder="Ask Co-Director for a 3-shot scene, camera plan, or critique..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
            />
            <button
              type="button"
              className="cg-btn cg-btn-primary"
              disabled={loading}
              onClick={sendMessage}
            >
              <Send size={14} />
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
};
