import React, { useState } from 'react';
import { Check, Copy, Play, Terminal } from 'lucide-react';

interface EndpointPreset {
  label: string;
  method: 'GET' | 'POST';
  path: string;
  body?: string;
}

const ENDPOINTS: EndpointPreset[] = [
  { label: 'GET Providers & Engine Health', method: 'GET', path: '/api/v2/providers' },
  { label: 'GET Templates & VibeMV Styles', method: 'GET', path: '/api/v2/templates' },
  { label: 'GET TTS Speakers', method: 'GET', path: '/api/v2/audio/speakers' },
  { label: 'GET Job History', method: 'GET', path: '/api/v2/jobs?limit=20' },
  {
    label: 'POST Image Generate (FLUX.2)',
    method: 'POST',
    path: '/api/v2/image/generate',
    body: JSON.stringify({ prompt: 'Obsidian coffee roastery in golden morning light, 35mm cinema', aspectRatio: '16:9' }, null, 2),
  },
  {
    label: 'POST Text-to-Video (V6)',
    method: 'POST',
    path: '/api/v2/video/text',
    body: JSON.stringify({ prompt: 'Slow cinematic push-in on a warm glowing cinema projector in a dark studio', model: 'cinegen-v6', aspectRatio: '16:9', durationSec: 4, resolution: '720p', nativeAudio: true }, null, 2),
  },
  {
    label: 'POST Co-Director Agent Chat',
    method: 'POST',
    path: '/api/v2/agent/chat',
    body: JSON.stringify({ message: 'Pitch a 2-shot luxury espresso commercial opening with camera moves.' }, null, 2),
  },
];

export const ApiCliDocs: React.FC = () => {
  const [selected, setSelected] = useState<EndpointPreset>(ENDPOINTS[0]);
  const [bodyText, setBodyText] = useState(ENDPOINTS[0].body || '');
  const [responseText, setResponseText] = useState('');
  const [running, setRunning] = useState(false);

  // CLI Builder state
  const [cliCmd, setCliCmd] = useState<'status' | 'generate' | 'image' | 'vibemv' | 'upscale' | 'world'>('generate');
  const [cliPrompt, setCliPrompt] = useState('Rain-streaked midnight Tokyo espresso lounge, warm tungsten reflections');
  const [cliModel, setCliModel] = useState('cinegen-v6');
  const [cliRatio, setCliRatio] = useState('16:9');
  const [cliDuration, setCliDuration] = useState('6');
  const [cliRes, setCliRes] = useState('4K');
  const [cliAudio, setCliAudio] = useState(true);
  const [cliBatch, setCliBatch] = useState('1');
  const [copied, setCopied] = useState(false);

  const builtCliCommand = (() => {
    if (cliCmd === 'status') return 'npm run cli -- status';
    if (cliCmd === 'image') {
      return `npm run cli -- image --prompt "${cliPrompt}" --ratio ${cliRatio} --batch ${cliBatch} --out ./render.png`;
    }
    if (cliCmd === 'vibemv') {
      return `npm run cli -- vibemv --style cyberpunk --prompt "${cliPrompt}" --ratio ${cliRatio} --resolution ${cliRes} --out ./vibemv.mp4`;
    }
    if (cliCmd === 'upscale') {
      return `npm run cli -- upscale --video ./outputs/sample.mp4 --resolution 4K --out ./upscaled_4k.mp4`;
    }
    if (cliCmd === 'world') {
      return `npm run cli -- world --prompt "${cliPrompt}" --steps 2 --action forward --mutate "start heavy rain" --out ./world.mp4`;
    }
    return `npm run cli -- generate --prompt "${cliPrompt}" --model ${cliModel} --ratio ${cliRatio} --duration ${cliDuration} --resolution ${cliRes} --audio ${cliAudio} --batch ${cliBatch} --out ./cinegen.mp4`;
  })();

  const runLiveTest = async () => {
    setRunning(true);
    setResponseText('Executing live request...');
    try {
      const resp = await fetch(selected.path, {
        method: selected.method,
        headers: selected.method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: selected.method === 'POST' ? bodyText : undefined,
      });
      const text = await resp.text();
      if (!text.trim()) {
        setResponseText(
          `HTTP ${resp.status}\nServer returned an empty response (HTTP ${resp.status}). Check that the backend server on port 3001 is running.`
        );
      } else {
        try {
          setResponseText(`HTTP ${resp.status}\n${JSON.stringify(JSON.parse(text), null, 2)}`);
        } catch {
          setResponseText(`HTTP ${resp.status}\n${text}`);
        }
      }
    } catch (err) {
      setResponseText(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div>
        <h1 className="cg-h1">Unrestricted REST API v2 Playground &amp; Terminal CLI Builder</h1>
        <div className="cg-muted">
          Every endpoint supports JSON &amp; multipart uploads, async job IDs (?async=true), SSE progress streaming (/api/v2/jobs/:id/stream), and optional webhookUrl callbacks.
        </div>
      </div>

      <div className="cg-grid-equal">
        {/* Live REST API Playground */}
        <div className="cg-panel cg-col">
          <div className="cg-h2">Live REST API Tester</div>
          <div className="cg-field">
            <label className="cg-label">Select Endpoint Preset</label>
            <select
              className="cg-select"
              value={selected.label}
              onChange={(e) => {
                const found = ENDPOINTS.find((x) => x.label === e.target.value) || ENDPOINTS[0];
                setSelected(found);
                setBodyText(found.body || '');
              }}
            >
              {ENDPOINTS.map((ep) => (
                <option key={ep.label} value={ep.label}>{ep.label}</option>
              ))}
            </select>
          </div>

          <div className="cg-row">
            <span className="cg-badge cg-badge-amber">{selected.method}</span>
            <code className="cg-mono" style={{ fontSize: 12.5 }}>{selected.path}</code>
          </div>

          {selected.method === 'POST' && (
            <div className="cg-field">
              <label className="cg-label">JSON Request Body</label>
              <textarea
                className="cg-textarea cg-mono"
                rows={6}
                value={bodyText}
                onChange={(e) => setBodyText(e.target.value)}
              />
            </div>
          )}

          <button type="button" className="cg-btn cg-btn-primary" disabled={running} onClick={runLiveTest}>
            <Play size={14} /> {running ? 'Calling Endpoint...' : 'Send Live Request'}
          </button>

          <div className="cg-code-block" style={{ maxHeight: 300, overflowY: 'auto' }}>
            {responseText || '// Click "Send Live Request" to inspect the real JSON response'}
          </div>
        </div>

        {/* Interactive CLI Command Builder */}
        <div className="cg-panel cg-col">
          <div className="cg-row">
            <Terminal size={16} color="#D98A3C" />
            <span className="cg-h2">Terminal CLI Command Builder (bin/cinegen.ts)</span>
          </div>

          <div className="cg-row">
            {(['status', 'generate', 'image', 'vibemv', 'upscale', 'world'] as const).map((c) => (
              <button key={c} type="button" className={`cg-chip ${cliCmd === c ? 'active' : ''}`} onClick={() => setCliCmd(c)}>
                {c}
              </button>
            ))}
          </div>

          {cliCmd !== 'status' && cliCmd !== 'upscale' && (
            <div className="cg-field">
              <label className="cg-label">--prompt</label>
              <input className="cg-input" value={cliPrompt} onChange={(e) => setCliPrompt(e.target.value)} />
            </div>
          )}

          {cliCmd === 'generate' && (
            <div className="cg-grid-equal">
              <div className="cg-field">
                <label className="cg-label">--model</label>
                <select className="cg-select" value={cliModel} onChange={(e) => setCliModel(e.target.value)}>
                  <option value="cinegen-v6">cinegen-v6</option>
                  <option value="cinegen-c1">cinegen-c1</option>
                  <option value="cinegen-v5.6-fast">cinegen-v5.6-fast</option>
                </select>
              </div>
              <div className="cg-field">
                <label className="cg-label">--duration / --batch</label>
                <div className="cg-row" style={{ flexWrap: 'nowrap' }}>
                  <input className="cg-input" value={cliDuration} onChange={(e) => setCliDuration(e.target.value)} />
                  <input className="cg-input" value={cliBatch} onChange={(e) => setCliBatch(e.target.value)} />
                </div>
              </div>
            </div>
          )}

          {cliCmd !== 'status' && cliCmd !== 'upscale' && (
            <div className="cg-grid-equal">
              <div className="cg-field">
                <label className="cg-label">--ratio</label>
                <select className="cg-select" value={cliRatio} onChange={(e) => setCliRatio(e.target.value)}>
                  {['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'].map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </div>
              <div className="cg-field">
                <label className="cg-label">--resolution</label>
                <select className="cg-select" value={cliRes} onChange={(e) => setCliRes(e.target.value)}>
                  {['360p', '540p', '720p', '1080p', '4K'].map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {cliCmd === 'generate' && (
            <label className="cg-row" style={{ fontSize: 12.5 }}>
              <input type="checkbox" checked={cliAudio} onChange={(e) => setCliAudio(e.target.checked)} />
              --audio true (Native Synchronized Audio)
            </label>
          )}

          <div className="cg-code-block">{builtCliCommand}</div>

          <button
            type="button"
            className="cg-btn cg-btn-primary"
            onClick={() => {
              navigator.clipboard?.writeText(builtCliCommand);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? 'Copied CLI Command' : 'Copy CLI Command'}
          </button>

          <div className="cg-small">
            Complete REST API Reference:
            <div className="cg-code-block" style={{ marginTop: 6, fontSize: 11 }}>
{`GET  /api/v2/health | /providers | /templates | /audio/speakers
GET  /api/v2/jobs | /jobs/:id | /jobs/:id/stream (SSE)
POST /api/v2/video/{text,image,first-last,fusion,transition,extend,expand,modify,swap,mimic,restyle,upscale,template}
POST /api/v2/world/r2/{start,:sessionId/step,:sessionId/export}
POST /api/v2/audio/{lipsync,sfx} | /api/v2/mv/vibemv
POST /api/v2/image/{generate,edit}
POST /api/v2/canvas/execute | /api/v2/growth/{catalog-ads,remake} | /api/v2/agent/chat`}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
