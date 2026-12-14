import React from 'react';
import {
  Download,
  Expand,
  Film,
  Layers,
  Palette,
  Sparkles,
  Volume2,
  Workflow,
} from 'lucide-react';
import { dispatchTransfer } from '../../state/studioStore.ts';
import { VideoEngineBadgePill, normalizeVideoEngineBadge } from './VideoEngineBanner.tsx';

interface MediaCardProps {
  url: string;
  type: 'video' | 'image' | 'audio';
  title?: string;
  subtitle?: string;
  badge?: string;
  engineBadge?: string;
  thumbnailUrl?: string;
  subtitleUrl?: string;
  compact?: boolean;
}

export const MediaCard: React.FC<MediaCardProps> = ({
  url,
  type,
  title,
  subtitle,
  badge,
  engineBadge,
  thumbnailUrl,
  subtitleUrl,
  compact = false,
}) => {
  const normalizedEngine = normalizeVideoEngineBadge(engineBadge);
  return (
    <div className="cg-card cg-col" style={{ gap: 10 }}>
      <div
        style={{
          position: 'relative',
          borderRadius: 8,
          overflow: 'hidden',
          background: '#050403',
          border: '1px solid var(--cg-border)',
        }}
      >
        {type === 'video' ? (
          <video
            src={url}
            poster={thumbnailUrl}
            controls
            playsInline
            style={{
              width: '100%',
              maxHeight: compact ? 200 : 380,
              display: 'block',
              objectFit: 'contain',
              background: '#000',
            }}
          />
        ) : type === 'image' ? (
          <img
            src={url}
            alt={title || 'Rendered asset'}
            style={{
              width: '100%',
              maxHeight: compact ? 200 : 380,
              display: 'block',
              objectFit: 'contain',
              background: '#050403',
            }}
          />
        ) : (
          <div style={{ padding: 16 }}>
            <audio src={url} controls style={{ width: '100%' }} />
          </div>
        )}
        {badge && (
          <span
            className="cg-badge cg-badge-amber"
            style={{ position: 'absolute', top: 8, left: 8 }}
          >
            {badge}
          </span>
        )}
        {normalizedEngine && (
          <VideoEngineBadgePill
            engine={normalizedEngine}
            style={{
              position: 'absolute',
              top: 8,
              right: 8,
              backdropFilter: 'blur(6px)',
            }}
          />
        )}
      </div>

      {(title || subtitle) && (
        <div className="cg-between" style={{ alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0 }}>
            {title && (
              <div
                style={{
                  fontWeight: 600,
                  fontSize: 13,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {title}
              </div>
            )}
            {subtitle && <div className="cg-small">{subtitle}</div>}
          </div>
        </div>
      )}

      <div className="cg-row" style={{ gap: 6 }}>
        <a
          href={url}
          download
          className="cg-btn cg-btn-sm cg-btn-primary"
          style={{ textDecoration: 'none' }}
        >
          <Download size={13} /> Download
        </a>

        {subtitleUrl && (
          <a
            href={subtitleUrl}
            download
            className="cg-btn cg-btn-sm"
            style={{ textDecoration: 'none' }}
          >
            <Download size={13} /> .SRT
          </a>
        )}

        {type === 'video' && (
          <>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({ targetTab: 'video', action: 'extend', mediaUrl: url, mediaType: 'video' })
              }
            >
              <Expand size={13} /> Extend
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({ targetTab: 'edit', action: 'upscale-4k', mediaUrl: url, mediaType: 'video' })
              }
            >
              <Sparkles size={13} /> Upscale 4K
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({ targetTab: 'edit', action: 'restyle', mediaUrl: url, mediaType: 'video' })
              }
            >
              <Palette size={13} /> Restyle
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({ targetTab: 'audio', action: 'add-sfx', mediaUrl: url, mediaType: 'video' })
              }
            >
              <Volume2 size={13} /> Add SFX
            </button>
          </>
        )}

        {type === 'image' && (
          <>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({
                  targetTab: 'video',
                  action: 'image-to-video',
                  mediaUrl: url,
                  mediaType: 'image',
                })
              }
            >
              <Film size={13} /> Send to I2V
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({
                  targetTab: 'video',
                  action: 'fusion-ref',
                  mediaUrl: url,
                  mediaType: 'image',
                })
              }
            >
              <Layers size={13} /> Send to Fusion
            </button>
            <button
              type="button"
              className="cg-btn cg-btn-sm"
              onClick={() =>
                dispatchTransfer({ targetTab: 'image', action: 'upscale-4k', mediaUrl: url, mediaType: 'image' })
              }
            >
              <Sparkles size={13} /> 4K Upscale
            </button>
          </>
        )}

        {type !== 'audio' && (
          <button
            type="button"
            className="cg-btn cg-btn-sm"
            onClick={() =>
              dispatchTransfer({
                targetTab: 'canvas',
                action: 'send-canvas',
                mediaUrl: url,
                mediaType: type,
              })
            }
          >
            <Workflow size={13} /> Canvas
          </button>
        )}
      </div>
    </div>
  );
};
