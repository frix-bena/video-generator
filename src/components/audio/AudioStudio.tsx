import React, { useEffect, useState } from 'react';
import { Loader2, Mic, Music, Sparkles, Upload, Volume2 } from 'lucide-react';
import {
  type StudioJob,
  clearTransfer,
  submitStudioJob,
  uploadLocalFile,
  useStudioStore,
} from '../../state/studioStore.ts';
import { MediaCard } from '../layout/MediaCard.tsx';
import { VideoEngineBanner, normalizeVideoEngineBadge } from '../layout/VideoEngineBanner.tsx';
import { safeFetchJson } from '../../utils/safeFetchJson.ts';

type AudioTab = 'lipsync' | 'sfx' | 'vibemv';

interface SpeakerItem {
  id: string;
  name: string;
  tone: string;
  language: string;
}

interface VibeStyleItem {
  id: string;
  label: string;
}

export const AudioStudio: React.FC = () => {
  const store = useStudioStore();
  const [tab, setTab] = useState<AudioTab>('vibemv');
  const [speakers, setSpeakers] = useState<SpeakerItem[]>([]);
  const [vibeStyles, setVibeStyles] = useState<VibeStyleItem[]>([]);

  // Lip-Sync state
  const [avatarUrl, setAvatarUrl] = useState('');
  const [voiceMode, setVoiceMode] = useState<'tts' | 'upload'>('tts');
  const [ttsText, setTtsText] = useState(
    'Welcome to Cinegen Studio. Every frame, voice, and soundscape is yours with zero limits.'
  );
  const [speakerId, setSpeakerId] = useState('aria-cinema');
  const [voiceAudioUrl, setVoiceAudioUrl] = useState('');
  const [burnLipSubs, setBurnLipSubs] = useState(true);

  // SFX state
  const [sfxVideoUrl, setSfxVideoUrl] = useState('');
  const [sfxPrompt, setSfxPrompt] = useState('Heavy midnight rain falling on cobblestone with distant rolling thunder');
  const [sfxOffset, setSfxOffset] = useState(0);
  const [sfxDuration, setSfxDuration] = useState(6);
  const [mixOriginal, setMixOriginal] = useState(true);

  // VibeMV state
  const [songUrl, setSongUrl] = useState('');
  const [leadCharUrl, setLeadCharUrl] = useState('');
  const [lyrics, setLyrics] = useState(
    'Midnight neon glowing on the boulevard\nEvery heartbeat echoes through the obsidian night\nShadows dancing under golden amber light\nWe rise together into endless flight'
  );
  const [mvConcept, setMvConcept] = useState('Atmospheric cinema music video performance under golden spotlights');
  const [mvStyle, setMvStyle] = useState('live-action-cinema');
  const [mvRatio, setMvRatio] = useState('16:9');
  const [mvRes, setMvRes] = useState('720p');
  const [burnCaptions, setBurnCaptions] = useState(true);

  const [busy, setBusy] = useState(false);
  const [liveJob, setLiveJob] = useState<StudioJob | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    safeFetchJson<{ speakers?: SpeakerItem[] }>('/api/v2/audio/speakers')
      .then((d) => {
        if (d.speakers) setSpeakers(d.speakers);
      })
      .catch(() => {});

    safeFetchJson<{ styles?: VibeStyleItem[] }>('/api/v2/mv/styles')
      .then((d) => {
        if (d.styles) setVibeStyles(d.styles);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const t = store.transfer;
    if (!t || t.targetTab !== 'audio') return;
    if (t.action === 'add-sfx' && t.mediaUrl) {
      setTab('sfx');
      setSfxVideoUrl(t.mediaUrl);
    }
    clearTransfer();
  }, [store.transfer]);

  const handleUpload = async (file: File | undefined, setter: (url: string) => void) => {
    if (!file) return;
    try {
      const up = await uploadLocalFile(file);
      setter(up.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    }
  };

  const runAction = async () => {
    setBusy(true);
    setError(null);
    try {
      let job: StudioJob;
      if (tab === 'lipsync') {
        if (!avatarUrl) throw new Error('Upload a portrait photo or video for Lip-Sync Avatar.');
        job = await submitStudioJob(
          '/api/v2/audio/lipsync',
          {
            avatar: avatarUrl,
            audio: voiceMode === 'upload' ? voiceAudioUrl : undefined,
            ttsText: voiceMode === 'tts' ? ttsText : undefined,
            speakerId,
            burnSubtitles: burnLipSubs,
          },
          setLiveJob
        );
      } else if (tab === 'sfx') {
        job = await submitStudioJob(
          '/api/v2/audio/sfx',
          {
            video: sfxVideoUrl || undefined,
            prompt: sfxPrompt,
            offsetSec: sfxOffset,
            durationSec: sfxDuration,
            mixOriginal,
          },
          setLiveJob
        );
      } else {
        job = await submitStudioJob(
          '/api/v2/mv/vibemv',
          {
            audio: songUrl || undefined,
            characterImage: leadCharUrl || undefined,
            lyrics,
            prompt: mvConcept,
            styleId: mvStyle,
            aspectRatio: mvRatio,
            resolution: mvRes,
            burnCaptions,
            allowStaticFallback: store.storyboardPreviewMode,
          },
          setLiveJob
        );
      }
      setLiveJob(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Audio studio failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cg-col" style={{ gap: 16 }}>
      <div>
        <h1 className="cg-h1">Audio Studio, Lip-Sync Avatars &amp; One-Click VibeMV</h1>
        <div className="cg-muted">
          Talking Image Avatars (Voice Upload + Built-in TTS), Custom Video SFX Generator, and 15-Style Beat-Synced VibeMV Music Videos with .SRT Captions.
        </div>
      </div>

      <div className="cg-tabs">
        <button type="button" className={`cg-tab ${tab === 'vibemv' ? 'active' : ''}`} onClick={() => setTab('vibemv')}>
          One-Click VibeMV (15 Styles)
        </button>
        <button type="button" className={`cg-tab ${tab === 'lipsync' ? 'active' : ''}`} onClick={() => setTab('lipsync')}>
          Lip-Sync &amp; Talking Avatars
        </button>
        <button type="button" className={`cg-tab ${tab === 'sfx' ? 'active' : ''}`} onClick={() => setTab('sfx')}>
          Sound Effect (SFX) Generator
        </button>
      </div>

      <div className="cg-grid-2">
        <div className="cg-panel cg-col">
          {tab === 'vibemv' && (
            <>
              <div className="cg-grid-equal">
                <div className="cg-field">
                  <label className="cg-label">Song MP3 / WAV (Optional for Quick Demo)</label>
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> {songUrl ? 'Song Attached' : 'Upload Song Audio'}
                    <input
                      type="file"
                      accept="audio/*"
                      style={{ display: 'none' }}
                      onChange={(e) => handleUpload(e.target.files?.[0], setSongUrl)}
                    />
                  </label>
                </div>
                <div className="cg-field">
                  <label className="cg-label">Lead Character Photo (Lip-Sync)</label>
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> {leadCharUrl ? 'Character Ready' : 'Upload Singer Photo'}
                    <input
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={(e) => handleUpload(e.target.files?.[0], setLeadCharUrl)}
                    />
                  </label>
                </div>
              </div>

              <div className="cg-field">
                <label className="cg-label">Select Visual Style (All 15 VibeMV Styles)</label>
                <div className="cg-row">
                  {vibeStyles.map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      className={`cg-chip ${mvStyle === st.id ? 'active' : ''}`}
                      onClick={() => setMvStyle(st.id)}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="cg-field">
                <label className="cg-label">Music Video Visual Direction</label>
                <input className="cg-input" value={mvConcept} onChange={(e) => setMvConcept(e.target.value)} />
              </div>

              <div className="cg-field">
                <label className="cg-label">Multilingual Lyrics (Auto-Aligned if Transcribe Unavailable)</label>
                <textarea className="cg-textarea" rows={4} value={lyrics} onChange={(e) => setLyrics(e.target.value)} />
              </div>

              <div className="cg-grid-equal">
                <select className="cg-select" value={mvRatio} onChange={(e) => setMvRatio(e.target.value)}>
                  {['16:9', '9:16', '21:9', '1:1'].map((r) => (
                    <option key={r} value={r}>Aspect: {r}</option>
                  ))}
                </select>
                <select className="cg-select" value={mvRes} onChange={(e) => setMvRes(e.target.value)}>
                  {['540p', '720p', '1080p', '4K'].map((r) => (
                    <option key={r} value={r}>Resolution: {r}</option>
                  ))}
                </select>
              </div>

              <label className="cg-row" style={{ fontSize: 12.5 }}>
                <input type="checkbox" checked={burnCaptions} onChange={(e) => setBurnCaptions(e.target.checked)} />
                Burn synchronized lyric captions onto video (+ downloadable .SRT)
              </label>
            </>
          )}

          {tab === 'lipsync' && (
            <>
              <div className="cg-field">
                <label className="cg-label">Portrait Photo or Video</label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Portrait / Clip
                    <input
                      type="file"
                      accept="image/*,video/*"
                      style={{ display: 'none' }}
                      onChange={(e) => handleUpload(e.target.files?.[0], setAvatarUrl)}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="Portrait URL or /outputs/..."
                    value={avatarUrl}
                    onChange={(e) => setAvatarUrl(e.target.value)}
                  />
                </div>
              </div>

              <div className="cg-row">
                <button
                  type="button"
                  className={`cg-chip ${voiceMode === 'tts' ? 'active' : ''}`}
                  onClick={() => setVoiceMode('tts')}
                >
                  <Mic size={12} /> Built-in Studio TTS
                </button>
                <button
                  type="button"
                  className={`cg-chip ${voiceMode === 'upload' ? 'active' : ''}`}
                  onClick={() => setVoiceMode('upload')}
                >
                  <Upload size={12} /> Upload Voice / Song
                </button>
              </div>

              {voiceMode === 'tts' ? (
                <>
                  <div className="cg-field">
                    <label className="cg-label">Speaker Profile</label>
                    <select className="cg-select" value={speakerId} onChange={(e) => setSpeakerId(e.target.value)}>
                      {speakers.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.tone})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="cg-field">
                    <label className="cg-label">Spoken Script</label>
                    <textarea className="cg-textarea" rows={3} value={ttsText} onChange={(e) => setTtsText(e.target.value)} />
                  </div>
                </>
              ) : (
                <div className="cg-field">
                  <label className="cg-label">Voiceover / Song Audio File</label>
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> {voiceAudioUrl ? 'Audio Loaded' : 'Upload MP3 / WAV'}
                    <input
                      type="file"
                      accept="audio/*"
                      style={{ display: 'none' }}
                      onChange={(e) => handleUpload(e.target.files?.[0], setVoiceAudioUrl)}
                    />
                  </label>
                </div>
              )}

              <label className="cg-row" style={{ fontSize: 12.5 }}>
                <input type="checkbox" checked={burnLipSubs} onChange={(e) => setBurnLipSubs(e.target.checked)} />
                Burn subtitles onto talking avatar video
              </label>
            </>
          )}

          {tab === 'sfx' && (
            <>
              <div className="cg-field">
                <label className="cg-label">Target Video (Optional — Leave Empty for Standalone SFX WAV)</label>
                <div className="cg-row">
                  <label className="cg-btn cg-btn-sm">
                    <Upload size={13} /> Upload Video
                    <input
                      type="file"
                      accept="video/*"
                      style={{ display: 'none' }}
                      onChange={(e) => handleUpload(e.target.files?.[0], setSfxVideoUrl)}
                    />
                  </label>
                  <input
                    className="cg-input"
                    style={{ flex: 1 }}
                    placeholder="/outputs/...mp4"
                    value={sfxVideoUrl}
                    onChange={(e) => setSfxVideoUrl(e.target.value)}
                  />
                </div>
              </div>
              <div className="cg-field">
                <label className="cg-label">Sound Effect Description</label>
                <textarea className="cg-textarea" rows={3} value={sfxPrompt} onChange={(e) => setSfxPrompt(e.target.value)} />
              </div>
              <div className="cg-grid-equal">
                <div className="cg-field">
                  <label className="cg-label">Timeline Offset (sec)</label>
                  <input
                    type="number"
                    className="cg-input"
                    min={0}
                    max={60}
                    step={0.5}
                    value={sfxOffset}
                    onChange={(e) => setSfxOffset(Number(e.target.value))}
                  />
                </div>
                <div className="cg-field">
                  <label className="cg-label">SFX Duration (sec)</label>
                  <input
                    type="number"
                    className="cg-input"
                    min={1}
                    max={60}
                    value={sfxDuration}
                    onChange={(e) => setSfxDuration(Number(e.target.value))}
                  />
                </div>
              </div>
              <label className="cg-row" style={{ fontSize: 12.5 }}>
                <input type="checkbox" checked={mixOriginal} onChange={(e) => setMixOriginal(e.target.checked)} />
                Mix with original video audio track
              </label>
            </>
          )}

          {error && <div className="cg-error-box">{error}</div>}

          <button type="button" className="cg-btn cg-btn-primary" disabled={busy} onClick={runAction}>
            {busy ? <Loader2 size={15} /> : <Sparkles size={15} />}
            {busy
              ? `${liveJob?.stage || 'Rendering...'} (${liveJob?.progress ?? 0}%)`
              : tab === 'vibemv'
              ? 'Generate One-Click VibeMV'
              : tab === 'lipsync'
              ? 'Render Lip-Sync Avatar'
              : 'Generate & Mux SFX'}
          </button>
        </div>

        <div className="cg-col">
          {tab === 'vibemv' && <VideoEngineBanner lastJob={liveJob} errorText={error} />}
          {liveJob?.outputUrl ? (
            <MediaCard
              url={liveJob.outputUrl}
              type={liveJob.outputUrl.endsWith('.wav') ? 'audio' : 'video'}
              title={liveJob.title}
              subtitle={normalizeVideoEngineBadge(liveJob.renderBackend) || liveJob.kind}
              thumbnailUrl={liveJob.thumbnailUrl}
              subtitleUrl={liveJob.subtitleUrl}
              badge={tab.toUpperCase()}
              engineBadge={liveJob.renderBackend}
            />
          ) : (
            <div className="cg-panel cg-col" style={{ alignItems: 'center', padding: 36, textAlign: 'center' }}>
              {tab === 'vibemv' ? <Music size={34} color="#D98A3C" /> : <Volume2 size={34} color="#D98A3C" />}
              <div className="cg-h2">Cinegen Audio &amp; Music Video Suite</div>
              <div className="cg-muted" style={{ maxWidth: 400 }}>
                Create complete 15-style beat-synced music videos with captions, lip-synced talking avatars, or custom layered foley SFX.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
