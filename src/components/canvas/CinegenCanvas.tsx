import React, { useEffect, useRef, useState } from 'react';
import {
  Brain,
  Download,
  Loader2,
  Play,
  Plus,
  Trash2,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  clearTransfer,
  submitStudioJob,
  updateProjectMemory,
  useStudioStore,
} from '../../state/studioStore.ts';

type NodeType =
  | 'prompt'
  | 'reference-image'
  | 'motion-control'
  | 'model-arena'
  | 'batch-queue'
  | 'edit-upscale'
  | 'video-output';

interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  x: number;
  y: number;
  data: Record<string, unknown>;
}

interface GraphEdge {
  id: string;
  source: string;
  target: string;
}

interface NodeResult {
  nodeId: string;
  status: 'completed' | 'failed';
  mediaUrl?: string;
  mediaType?: string;
  items?: Array<{ label: string; url: string; mediaType: 'image' | 'video' }>;
  error?: string;
}

const DEFAULT_NODES: GraphNode[] = [
  {
    id: 'n_prompt',
    type: 'prompt',
    label: 'Director Prompt',
    x: 50,
    y: 90,
    data: { prompt: 'A master watchmaker inspecting a glowing brass tourbillon in a dark obsidian workshop, dramatic warm key light' },
  },
  {
    id: 'n_motion',
    type: 'motion-control',
    label: 'Motion Control',
    x: 340,
    y: 60,
    data: { camera: 'slow-push-in', motionStrength: 0.75 },
  },
  {
    id: 'n_arena',
    type: 'model-arena',
    label: 'Model Arena',
    x: 340,
    y: 250,
    data: {
      models: ['black-forest-labs/flux.2-klein-4b', 'black-forest-labs/flux-3-image-klein'],
      aspectRatio: '16:9',
    },
  },
  {
    id: 'n_out',
    type: 'video-output',
    label: 'Video Output',
    x: 650,
    y: 90,
    data: { aspectRatio: '16:9', resolution: '720p', durationSec: 5, nativeAudio: true },
  },
];

const DEFAULT_EDGES: GraphEdge[] = [
  { id: 'e1', source: 'n_prompt', target: 'n_motion' },
  { id: 'e2', source: 'n_prompt', target: 'n_arena' },
  { id: 'e3', source: 'n_motion', target: 'n_out' },
];

export const CinegenCanvas: React.FC = () => {
  const store = useStudioStore();
  const [nodes, setNodes] = useState<GraphNode[]>(DEFAULT_NODES);
  const [edges, setEdges] = useState<GraphEdge[]>(DEFAULT_EDGES);
  const [selectedId, setSelectedId] = useState<string>('n_prompt');
  const [connectSource, setConnectSource] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [nodeOutputs, setNodeOutputs] = useState<Record<string, NodeResult>>({});
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [error, setError] = useState<string | null>(null);

  const dragRef = useRef<{ nodeId: string; startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );
  const panRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  // Receive "Send to Canvas" media transfer
  useEffect(() => {
    const t = store.transfer;
    if (!t || t.targetTab !== 'canvas' || !t.mediaUrl) return;
    const id = `n_ref_${Date.now().toString(36)}`;
    setNodes((prev) => [
      ...prev,
      {
        id,
        type: 'reference-image',
        label: t.mediaType === 'video' ? 'Imported Clip' : 'Imported Reference',
        x: 120,
        y: 340,
        data: { imageUrl: t.mediaUrl },
      },
    ]);
    setSelectedId(id);
    clearTransfer();
  }, [store.transfer]);

  const addNode = (type: NodeType) => {
    const id = `n_${type.replace('-', '_')}_${Date.now().toString(36)}`;
    const defaults: Record<NodeType, { label: string; data: Record<string, unknown> }> = {
      prompt: { label: 'Prompt Node', data: { prompt: 'Cinematic golden hour wide establishing shot' } },
      'reference-image': { label: 'Reference Image', data: { imageUrl: '', aspectRatio: '16:9' } },
      'motion-control': { label: 'Motion Control', data: { camera: '360-orbit', motionStrength: 0.8 } },
      'model-arena': {
        label: 'Model Arena',
        data: { models: ['black-forest-labs/flux.2-klein-4b', 'black-forest-labs/flux-3-image-klein'], aspectRatio: '16:9' },
      },
      'batch-queue': { label: 'Batch Queue', data: { batchCount: 2, aspectRatio: '16:9', resolution: '720p', durationSec: 4 } },
      'edit-upscale': { label: 'Edit / 4K Upscale', data: { operation: 'upscale-4k' } },
      'video-output': { label: 'Video Output', data: { aspectRatio: '16:9', resolution: '1080p', durationSec: 5, nativeAudio: true } },
    };
    const cfg = defaults[type];
    setNodes((prev) => [
      ...prev,
      {
        id,
        type,
        label: cfg.label,
        x: 140 + (prev.length % 4) * 180,
        y: 120 + Math.floor(prev.length / 4) * 160,
        data: cfg.data,
      },
    ]);
    setSelectedId(id);
  };

  const executeGraph = async (targetNodeId?: string) => {
    setBusy(true);
    setError(null);
    setStatusMsg('Running Canvas DAG...');
    try {
      const job = await submitStudioJob(
        '/api/v2/canvas/execute',
        {
          nodes,
          edges,
          targetNodeId,
          projectMemory: store.projectMemory,
          allowStaticFallback: store.storyboardPreviewMode,
        },
        (j) => setStatusMsg(`${j.stage} (${j.progress}%)`)
      );
      const outs = (job.metadata?.nodeOutputs as Record<string, NodeResult>) || {};
      setNodeOutputs((prev) => ({ ...prev, ...outs }));
      setStatusMsg('Canvas execution complete.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Canvas execution failed');
    } finally {
      setBusy(false);
    }
  };

  const exportCanvasJson = () => {
    const blob = new Blob([JSON.stringify({ nodes, edges, projectMemory: store.projectMemory }, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cinegen-canvas.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const importCanvasJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { nodes?: GraphNode[]; edges?: GraphEdge[] };
      if (Array.isArray(parsed.nodes)) setNodes(parsed.nodes);
      if (Array.isArray(parsed.edges)) setEdges(parsed.edges);
    } catch {
      setError('Invalid Canvas JSON file');
    }
    e.target.value = '';
  };

  const selectedNode = nodes.find((n) => n.id === selectedId);

  return (
    <div className="cg-col" style={{ gap: 14 }}>
      <div className="cg-between">
        <div>
          <h1 className="cg-h1">Cinegen Canvas — Infinite Node Graph &amp; Model Arena</h1>
          <div className="cg-muted">
            Pan/zoom DAG pipeline with Model Arena side-by-side comparison, Batch Queue, and auto-injected Project Memory.
          </div>
        </div>
        <div className="cg-row">
          <button type="button" className="cg-btn cg-btn-sm" onClick={exportCanvasJson}>
            <Download size={13} /> Save JSON
          </button>
          <label className="cg-btn cg-btn-sm">
            <Upload size={13} /> Load JSON
            <input type="file" accept="application/json" style={{ display: 'none' }} onChange={importCanvasJson} />
          </label>
          <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={() => executeGraph()}>
            {busy ? <Loader2 size={14} /> : <Play size={14} />}
            {busy ? statusMsg : 'Execute Full DAG'}
          </button>
        </div>
      </div>

      {/* Add Node Palette */}
      <div className="cg-row">
        {(
          [
            ['prompt', 'Prompt Node'],
            ['reference-image', 'Reference Image'],
            ['motion-control', 'Motion Control'],
            ['model-arena', 'Model Arena'],
            ['batch-queue', 'Batch Queue'],
            ['edit-upscale', 'Edit / 4K Upscale'],
            ['video-output', 'Video Output'],
          ] as Array<[NodeType, string]>
        ).map(([t, label]) => (
          <button key={t} type="button" className="cg-btn cg-btn-sm" onClick={() => addNode(t)}>
            <Plus size={12} /> {label}
          </button>
        ))}
        <div style={{ marginLeft: 'auto' }} className="cg-row">
          <button type="button" className="cg-btn cg-btn-sm" onClick={() => setZoom((z) => Math.max(0.5, z - 0.1))}>
            <ZoomOut size={13} />
          </button>
          <span className="cg-small">{Math.round(zoom * 100)}%</span>
          <button type="button" className="cg-btn cg-btn-sm" onClick={() => setZoom((z) => Math.min(1.6, z + 0.1))}>
            <ZoomIn size={13} />
          </button>
        </div>
      </div>

      {error && <div className="cg-error-box">{error}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 310px', gap: 14, alignItems: 'start' }}>
        {/* Infinite Pan/Zoom Graph Surface */}
        <div
          style={{
            position: 'relative',
            height: 540,
            borderRadius: 10,
            border: '1px solid var(--cg-border)',
            background:
              'radial-gradient(circle, rgba(217,138,60,0.14) 1px, transparent 1px) 0 0 / 24px 24px, #070504',
            overflow: 'hidden',
            cursor: panRef.current ? 'grabbing' : 'grab',
          }}
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) {
              panRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
            }
          }}
          onPointerMove={(e) => {
            if (dragRef.current) {
              const d = dragRef.current;
              const dx = (e.clientX - d.startX) / zoom;
              const dy = (e.clientY - d.startY) / zoom;
              setNodes((prev) =>
                prev.map((n) => (n.id === d.nodeId ? { ...n, x: d.origX + dx, y: d.origY + dy } : n))
              );
            } else if (panRef.current) {
              const p = panRef.current;
              setPan({ x: p.origX + (e.clientX - p.startX), y: p.origY + (e.clientY - p.startY) });
            }
          }}
          onPointerUp={() => {
            dragRef.current = null;
            panRef.current = null;
          }}
        >
          <div
            style={{
              position: 'absolute',
              inset: 0,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
            }}
          >
            {/* SVG Bezier Wires */}
            <svg
              style={{ position: 'absolute', inset: 0, width: 3000, height: 2000, pointerEvents: 'none' }}
            >
              {edges.map((edge) => {
                const s = nodes.find((n) => n.id === edge.source);
                const t = nodes.find((n) => n.id === edge.target);
                if (!s || !t) return null;
                const x1 = s.x + 220;
                const y1 = s.y + 42;
                const x2 = t.x;
                const y2 = t.y + 42;
                const cx = (x1 + x2) / 2;
                return (
                  <path
                    key={edge.id}
                    d={`M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`}
                    stroke="#D98A3C"
                    strokeWidth={2.2}
                    fill="none"
                    strokeOpacity={0.8}
                  />
                );
              })}
            </svg>

            {/* Draggable Nodes */}
            {nodes.map((node) => {
              const res = nodeOutputs[node.id];
              const isSelected = node.id === selectedId;
              return (
                <div
                  key={node.id}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    setSelectedId(node.id);
                    dragRef.current = {
                      nodeId: node.id,
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: node.x,
                      origY: node.y,
                    };
                  }}
                  style={{
                    position: 'absolute',
                    left: node.x,
                    top: node.y,
                    width: 220,
                    background: 'var(--cg-card)',
                    border: `1.5px solid ${isSelected ? '#D98A3C' : 'var(--cg-border-strong)'}`,
                    borderRadius: 10,
                    padding: 10,
                    cursor: 'move',
                    boxShadow: isSelected ? '0 0 18px rgba(217,138,60,0.28)' : '0 4px 16px rgba(0,0,0,0.5)',
                  }}
                >
                  <div className="cg-between" style={{ marginBottom: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 700 }}>{node.label}</span>
                    <span className="cg-badge cg-badge-amber" style={{ fontSize: 9.5 }}>
                      {node.type}
                    </span>
                  </div>
                  <div className="cg-small" style={{ marginBottom: 8, maxHeight: 34, overflow: 'hidden' }}>
                    {String(node.data.prompt || node.data.camera || node.data.operation || node.data.resolution || 'Configured')}
                  </div>

                  {res?.mediaUrl && (
                    <div style={{ marginBottom: 6 }}>
                      {res.mediaUrl.endsWith('.mp4') ? (
                        <video src={res.mediaUrl} controls style={{ width: '100%', maxHeight: 110, borderRadius: 6 }} />
                      ) : (
                        <img src={res.mediaUrl} alt={node.label} style={{ width: '100%', maxHeight: 110, objectFit: 'cover', borderRadius: 6 }} />
                      )}
                    </div>
                  )}

                  {res?.items && res.items.length > 1 && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginBottom: 6 }}>
                      {res.items.map((item, idx) => (
                        <a key={idx} href={item.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>
                          {item.mediaType === 'image' ? (
                            <img src={item.url} alt={item.label} style={{ width: '100%', height: 52, objectFit: 'cover', borderRadius: 4 }} />
                          ) : (
                            <div className="cg-badge" style={{ width: '100%', justifyContent: 'center' }}>{item.label}</div>
                          )}
                        </a>
                      ))}
                    </div>
                  )}

                  <div className="cg-between">
                    <button
                      type="button"
                      className="cg-btn cg-btn-sm"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => {
                        if (!connectSource) {
                          setConnectSource(node.id);
                        } else if (connectSource === node.id) {
                          setConnectSource(null);
                        } else {
                          setEdges((prev) => [
                            ...prev,
                            { id: `e_${Date.now()}`, source: connectSource, target: node.id },
                          ]);
                          setConnectSource(null);
                        }
                      }}
                    >
                      {connectSource === node.id ? 'Select Target...' : connectSource ? 'Wire Here' : 'Connect'}
                    </button>
                    <button
                      type="button"
                      className="cg-btn cg-btn-sm cg-btn-primary"
                      disabled={busy}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => executeGraph(node.id)}
                    >
                      <Play size={11} /> Run
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right Sidebar: Selected Node Inspector + Persistent Project Memory */}
        <div className="cg-col">
          {selectedNode && (
            <div className="cg-panel cg-col">
              <div className="cg-between">
                <span className="cg-h2">Inspector: {selectedNode.label}</span>
                <button
                  type="button"
                  className="cg-btn cg-btn-sm"
                  onClick={() => {
                    setNodes((prev) => prev.filter((n) => n.id !== selectedNode.id));
                    setEdges((prev) => prev.filter((e) => e.source !== selectedNode.id && e.target !== selectedNode.id));
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="cg-field">
                <label className="cg-label">Node Title</label>
                <input
                  className="cg-input"
                  value={selectedNode.label}
                  onChange={(e) =>
                    setNodes((prev) =>
                      prev.map((n) => (n.id === selectedNode.id ? { ...n, label: e.target.value } : n))
                    )
                  }
                />
              </div>
              {(selectedNode.type === 'prompt' || selectedNode.type === 'video-output') && (
                <div className="cg-field">
                  <label className="cg-label">Prompt</label>
                  <textarea
                    className="cg-textarea"
                    rows={3}
                    value={String(selectedNode.data.prompt || '')}
                    onChange={(e) =>
                      setNodes((prev) =>
                        prev.map((n) =>
                          n.id === selectedNode.id
                            ? { ...n, data: { ...n.data, prompt: e.target.value } }
                            : n
                        )
                      )
                    }
                  />
                </div>
              )}
              {selectedNode.type === 'motion-control' && (
                <div className="cg-field">
                  <label className="cg-label">Camera Path</label>
                  <select
                    className="cg-select"
                    value={String(selectedNode.data.camera || 'slow-push-in')}
                    onChange={(e) =>
                      setNodes((prev) =>
                        prev.map((n) =>
                          n.id === selectedNode.id
                            ? { ...n, data: { ...n.data, camera: e.target.value } }
                            : n
                        )
                      )
                    }
                  >
                    {['slow-push-in', 'pull-out', 'handheld-tracking', '360-orbit', 'aerial-drone', 'low-angle-hero'].map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
              )}
              {selectedNode.type === 'batch-queue' && (
                <div className="cg-field">
                  <label className="cg-label">Batch Takes</label>
                  <input
                    type="number"
                    className="cg-input"
                    min={1}
                    max={8}
                    value={Number(selectedNode.data.batchCount || 2)}
                    onChange={(e) =>
                      setNodes((prev) =>
                        prev.map((n) =>
                          n.id === selectedNode.id
                            ? { ...n, data: { ...n.data, batchCount: Number(e.target.value) } }
                            : n
                        )
                      )
                    }
                  />
                </div>
              )}
              {selectedNode.type === 'edit-upscale' && (
                <div className="cg-field">
                  <label className="cg-label">Post Operation</label>
                  <select
                    className="cg-select"
                    value={String(selectedNode.data.operation || 'upscale-4k')}
                    onChange={(e) =>
                      setNodes((prev) =>
                        prev.map((n) =>
                          n.id === selectedNode.id
                            ? { ...n, data: { ...n.data, operation: e.target.value } }
                            : n
                        )
                      )
                    }
                  >
                    <option value="upscale-4k">Upscale to 4K Ultra HD</option>
                    <option value="upscale-1080p">Upscale to 1080p</option>
                    <option value="restyle:2d-anime">Restyle: 2D Anime</option>
                    <option value="restyle:cyberpunk-neon">Restyle: Cyberpunk Neon</option>
                    <option value="restyle:35mm-cinema">Restyle: 35mm Cinema</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {/* Persistent Project Memory Sidebar */}
          <div className="cg-panel cg-col">
            <div className="cg-row">
              <Brain size={16} color="#D98A3C" />
              <span className="cg-h2">Project Memory (Auto-Injected)</span>
            </div>
            <div className="cg-field">
              <label className="cg-label">Character Sheets</label>
              <textarea
                className="cg-textarea"
                style={{ minHeight: 54 }}
                placeholder="e.g. Mara: charcoal trench coat, silver watch, warm hazel eyes"
                value={store.projectMemory.characterSheets}
                onChange={(e) => updateProjectMemory({ characterSheets: e.target.value })}
              />
            </div>
            <div className="cg-field">
              <label className="cg-label">Style Rules</label>
              <textarea
                className="cg-textarea"
                style={{ minHeight: 54 }}
                value={store.projectMemory.styleRules}
                onChange={(e) => updateProjectMemory({ styleRules: e.target.value })}
              />
            </div>
            <div className="cg-field">
              <label className="cg-label">Brand Guidelines</label>
              <textarea
                className="cg-textarea"
                style={{ minHeight: 54 }}
                placeholder="e.g. Obsidian & burnished amber palette, zero harsh blue cast"
                value={store.projectMemory.brandGuidelines}
                onChange={(e) => updateProjectMemory({ brandGuidelines: e.target.value })}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
