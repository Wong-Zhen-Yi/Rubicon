import { useEffect, useState } from 'react';
import type { Clip, Media } from '../shared/model';
import { waveformColumns, waveformPath } from '../shared/waveform';
import type { WaveformCache } from './waveform-cache';

export function Waveform({ values, className = '' }: { values?: number[]; className?: string }) {
  return (
    <svg
      className={`waveform ${className}`}
      viewBox="0 0 600 40"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d="M0 20H600" stroke="currentColor" opacity="0.3" />
      {values?.map(
        (value, i) =>
          value > 0 && (
            <line
              key={i}
              x1={(i * 600) / values.length + 1}
              x2={(i * 600) / values.length + 1}
              y1={20 - value * 19}
              y2={20 + value * 19}
              stroke="currentColor"
              strokeWidth="2"
            />
          )
      )}
    </svg>
  );
}

export function ClipWaveform({
  clip,
  media,
  cache,
  zoom,
  viewport,
}: {
  clip: Clip;
  media?: Media;
  cache: WaveformCache;
  zoom: number;
  viewport: { left: number; width: number };
}) {
  const left = Math.max(0, viewport.left - clip.start * zoom);
  const width = Math.max(
    0,
    Math.min(clip.duration * zoom, viewport.left + viewport.width - clip.start * zoom) - left
  );
  const detail = media?.waveformDetail;
  const [drawing, setDrawing] = useState<{
    cache: WaveformCache;
    key: string;
    path?: string;
    error?: boolean;
  }>();
  const key = JSON.stringify([detail, clip.in, clip.speed, zoom, left, width]);
  useEffect(() => {
    if (!detail || width <= 0) return;
    let active = true;
    void cache
      .load(detail)
      .then((values) => {
        if (active)
          setDrawing({
            cache,
            key,
            path: waveformPath(
              waveformColumns(values, detail.samplesPerSecond, clip, zoom, left, width),
              22
            ),
          });
      })
      .catch(() => {
        if (active) setDrawing({ cache, key, error: true });
      });
    return () => {
      active = false;
    };
  }, [cache, key]);
  const current = drawing?.cache === cache && drawing.key === key ? drawing : undefined;
  const unavailable =
    current?.error ||
    (!detail &&
      (['failed', 'cancelled'].includes(media?.waveformPreparation ?? '') ||
        ['failed', 'cancelled'].includes(media?.preparation ?? '')));
  const pending = !detail || !current || current.path === undefined;
  return (
    <div
      className="clip-waveform"
      role="img"
      aria-label={`Audio waveform for ${clip.name}`}
      data-state={unavailable ? 'unavailable' : pending ? 'loading' : 'ready'}
    >
      {width > 0 && (
        <div className="clip-waveform-visible" style={{ left, width }}>
          {pending ? (
            <span className="waveform-status">
              {unavailable ? 'Waveform unavailable' : 'Loading waveform…'}
            </span>
          ) : (
            <svg width={width} height="22" viewBox={`0 0 ${width} 22`} aria-hidden="true">
              <path d={`M0 11H${width}`} stroke="currentColor" opacity="0.3" />
              <path
                className="waveform-peaks"
                d={current.path}
                stroke="currentColor"
                fill="none"
                strokeWidth="1"
              />
            </svg>
          )}
        </div>
      )}
    </div>
  );
}
