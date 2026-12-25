import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import {
  Magnet,
  Minus,
  Plus,
  Maximize2,
  MousePointer2,
  Scissors,
  Trash2,
  Copy,
  Undo2,
  Redo2,
  Volume2,
  VolumeX,
  LockKeyhole,
  UnlockKeyhole,
  Film,
  Type,
  Music2,
  ChevronDown,
  ChevronUp,
  Flag,
  Headphones,
  X,
} from 'lucide-react';
import {
  type Clip,
  type Project,
  type Operation,
  type EditorState,
  projectDuration,
  trackGaps,
  timecode,
  formatRulerTime,
  selectedClipIds,
  clipFadeDurations,
  endTransition,
  editingClip,
  canSplitClip,
  clipSpeed,
  clipSourceTime,
  clipAvailableDuration,
  timelineBounds,
} from '../shared/model';
import { mediaUrl } from './api';
import { ClipWaveform } from './Waveform';
import { WaveformCache } from './waveform-cache';

type Props = {
  state: EditorState;
  time: number;
  setTime: (t: number) => void;
  playing: boolean;
  op: (o: Operation) => void;
  action: (url: string, body?: unknown) => void;
  zoom: number;
  setZoom: (z: number) => void;
  snap: boolean;
  setSnap: (s: boolean) => void;
  select: (id: string | null) => void;
};
const frameRound = (v: number, fps: number) => Math.round(v * fps) / fps;
export default function Timeline({
  state,
  time,
  setTime,
  playing,
  op,
  action,
  zoom,
  setZoom,
  snap,
  setSnap,
  select,
}: Props) {
  const p = state.project,
    fps = Number(p.settings.fps),
    duration = projectDuration(p);
  const viewport = useRef<HTMLDivElement>(null);
  const waveformCache = useMemo(() => new WaveformCache(), [state.projectDirectory, p.id]);
  const [visible, setVisible] = useState({ left: 0, width: 0 });
  useEffect(() => () => waveformCache.dispose(), [waveformCache]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        setVisible({ left: element.scrollLeft, width: element.clientWidth })
      );
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    element.addEventListener('scroll', update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      element.removeEventListener('scroll', update);
    };
  }, []);
  const [draft, setDraft] = useState<Clip | null>(null),
    [trackMenu, setTrackMenu] = useState(false),
    [tool, setTool] = useState<'select' | 'razor'>('select'),
    [renamingTrackId, setRenamingTrackId] = useState<string | null>(null),
    [trackNameDraft, setTrackNameDraft] = useState('');
  const selectedIds = useMemo(() => new Set(selectedClipIds(p)), [p.selectedId, p.selectedIds]);
  const drag = useRef<{
    clip: Clip;
    mode: 'move' | 'left' | 'right';
    x: number;
    current: Clip;
  } | null>(null);
  const length = Math.max(24, duration + 6),
    width = Math.max(length * zoom, 600);
  const target = editingClip(p, time);
  const locked = !!target && !!p.tracks.find((t) => t.id === target.trackId)?.locked;
  const editable = !!target && !locked;
  const unavailable = !target
    ? 'Select a clip or move the playhead over one'
    : locked
      ? 'Unlock this track to edit its clips'
      : '';
  // Give overlapping clips their own small lane so every title and dissolve can be selected.
  const layouts = new Map<string, { height: number; lanes: Map<string, number>; unit: number }>();
  for (const track of p.tracks) {
    const hasVideoAudio = p.clips.some((original) => {
      const clip = draft?.id === original.id ? draft : original;
      return (
        clip.trackId === track.id &&
        clip.kind === 'video' &&
        p.media.find((media) => media.id === clip.mediaId)?.hasAudio
      );
    });
    const unit =
      track.kind === 'title' ? 24 : track.kind === 'audio' ? 49 : hasVideoAudio ? 81 : 59;
    const ends: number[] = [],
      lanes = new Map<string, number>();
    for (const c of p.clips
      .map((c) => (draft?.id === c.id ? draft : c))
      .filter((c) => c.trackId === track.id)
      .sort((a, b) => a.start - b.start)) {
      const bounds = timelineBounds(p, c);
      let lane = ends.findIndex((end) => end <= bounds.start + 0.001);
      if (lane < 0) lane = ends.length;
      ends[lane] = bounds.end;
      lanes.set(c.id, lane);
    }
    layouts.set(track.id, {
      height: Math.max(
        track.kind === 'title' ? 51 : track.kind === 'audio' ? 62 : 72,
        14 + Math.max(1, ends.length) * unit
      ),
      lanes,
      unit,
    });
  }
  useEffect(() => {
    if (!playing || !viewport.current) return;
    const el = viewport.current,
      x = time * zoom;
    if (x > el.scrollLeft + el.clientWidth - 50 || x < el.scrollLeft)
      el.scrollLeft = Math.max(0, x - 80);
  }, [time, zoom, playing]);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.deltaX || !event.deltaY) return;
      const body = el.parentElement;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
      // Scroll the shared container so clip lanes and their track headers stay aligned.
      if (!event.shiftKey && body && body.scrollHeight > body.clientHeight + 1) {
        const previous = body.scrollTop;
        body.scrollTop += event.deltaY * (event.deltaMode === 2 ? body.clientHeight : unit);
        if (body.scrollTop !== previous) event.preventDefault();
        return;
      }
      const previous = el.scrollLeft;
      el.scrollLeft += event.deltaY * unit;
      if (el.scrollLeft !== previous) event.preventDefault();
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  function seek(e: PointerEvent<HTMLElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    setTime(Math.max(0, Math.min(duration, frameRound((e.clientX - rect.left) / zoom, fps))));
  }
  function startDrag(e: PointerEvent<HTMLDivElement>, c: Clip, mode: 'move' | 'left' | 'right') {
    e.stopPropagation();
    if (tool === 'razor' && mode === 'move') {
      const lane = e.currentTarget.parentElement;
      if (lane) {
        const rect = lane.getBoundingClientRect();
        const clickTime = frameRound(Math.max(0, (e.clientX - rect.left) / zoom), fps);
        if (canSplitClip(c, clickTime)) {
          op({ type: 'splitClip', clipId: c.id, time: clickTime });
          setTime(clickTime);
          return;
        }
      }
    }
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && mode === 'move') {
      const next = new Set(selectedIds);
      if (next.has(c.id)) next.delete(c.id);
      else next.add(c.id);
      op({ type: 'selectMany', clipIds: [...next] });
      return;
    }
    if (!selectedIds.has(c.id) || selectedIds.size <= 1) select(c.id);
    if (p.tracks.find((t) => t.id === c.trackId)?.locked) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { clip: c, mode, x: e.clientX, current: c };
    setDraft(c);
  }
  function moveDrag(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d) return;
    let delta = frameRound((e.clientX - d.x) / zoom, fps);
    const c = d.clip,
      media = p.media.find((m) => m.id === c.mediaId);
    const points = [
      0,
      time,
      ...p.clips.filter((a) => a.id !== c.id).flatMap((a) => [a.start, a.start + a.duration]),
    ];
    const snapTo = (v: number) =>
      snap
        ? points.reduce(
            (a, b) => (Math.abs(b - v) < 8 / zoom && Math.abs(b - v) < Math.abs(a - v) ? b : a),
            v
          )
        : v;
    let next = { ...c };
    if (d.mode === 'move') {
      const startSnap = snapTo(c.start + delta),
        endSnap = snapTo(c.start + c.duration + delta) - c.duration;
      next.start = Math.max(0, Math.abs(startSnap - c.start - delta) > 0 ? startSnap : endSnap);
      const target = document
        .elementsFromPoint(e.clientX, e.clientY)
        .find((el) => el.hasAttribute('data-track'));
      const track = p.tracks.find((t) => t.id === target?.getAttribute('data-track'));
      if (
        track &&
        !track.locked &&
        (track.kind === 'audio' ? c.kind === 'audio' : c.kind !== 'audio') &&
        (track.kind !== 'title' || c.kind === 'text')
      )
        next.trackId = track.id;
    } else if (d.mode === 'left') {
      delta = snapTo(c.start + delta) - c.start;
      delta = Math.max(
        -c.start,
        c.kind === 'text' || c.kind === 'image' ? -c.start : -c.in / clipSpeed(c),
        Math.min(c.duration - 1 / fps, delta)
      );
      next.start = c.start + delta;
      next.duration = c.duration - delta;
      next.in = c.kind === 'text' || c.kind === 'image' ? 0 : clipSourceTime(c, next.start);
    } else {
      const end = snapTo(c.start + c.duration + delta);
      next.duration = Math.max(
        1 / fps,
        Math.min(
          end - c.start,
          c.kind === 'text' || c.kind === 'image'
            ? 86400 - c.start
            : media
              ? clipAvailableDuration(c, media)
              : c.duration
        )
      );
    }
    next.start = frameRound(next.start, fps);
    next.duration = frameRound(next.duration, fps);
    // Source position follows the timeline trim exactly, including fractional speeds.
    if (d.mode === 'left' && c.kind !== 'text' && c.kind !== 'image') {
      next.start = Math.max(0, c.start - c.in / clipSpeed(c), next.start);
      next.duration = c.start + c.duration - next.start;
      next.in = clipSourceTime(c, next.start);
    }
    if (d.mode === 'right' && media && c.kind !== 'text' && c.kind !== 'image')
      next.duration = Math.min(next.duration, clipAvailableDuration(c, media));
    d.current = next;
    setDraft(next);
  }
  function endDrag() {
    const d = drag.current;
    drag.current = null;
    setDraft(null);
    if (
      d &&
      (d.current.start !== d.clip.start ||
        d.current.duration !== d.clip.duration ||
        d.current.in !== d.clip.in ||
        d.current.trackId !== d.clip.trackId)
    ) {
      if (d.mode === 'move' && selectedIds.size > 1 && selectedIds.has(d.clip.id)) {
        const delta = d.current.start - d.clip.start;
        if (delta !== 0) op({ type: 'moveClips', clipIds: [...selectedIds], delta });
      } else {
        op({
          type: 'updateClip',
          clipId: d.clip.id,
          patch: {
            start: d.current.start,
            duration: d.current.duration,
            in: d.current.in,
            trackId: d.current.trackId,
          },
        });
      }
    }
  }
  const step = zoom >= 80 ? 1 : zoom >= 35 ? 2 : zoom >= 18 ? 5 : 10;
  return (
    <section className="timeline-panel">
      <div className="timeline-toolbar">
        <div className="sequence-label">
          <Film size={15} />
          <span>Sequence 01</span>
          <span className="sequence-dot" />
        </div>
        <div className="timeline-tools">
          <button
            title={state.canUndo ? 'Undo (Ctrl+Z)' : 'No edits to undo'}
            aria-label="Undo"
            disabled={!state.canUndo}
            onClick={() => action('/api/undo', {})}
          >
            <Undo2 size={16} />
          </button>
          <button
            title={state.canRedo ? 'Redo (Ctrl+Shift+Z)' : 'No undone edits to redo'}
            aria-label="Redo"
            disabled={!state.canRedo}
            onClick={() => action('/api/redo', {})}
          >
            <Redo2 size={16} />
          </button>
          <i />
          <button
            className={tool === 'select' ? 'tool-active' : ''}
            title={
              target ? `Select tool (V) · ${target.name}` : 'Selection tool (V)'
            }
            aria-label="Selection tool"
            onClick={() => {
              setTool('select');
              if (target) select(target.id);
            }}
          >
            <MousePointer2 size={16} />
          </button>
          <button
            className={tool === 'razor' ? 'tool-active' : ''}
            title={
              tool === 'razor'
                ? 'Razor mode active: click any clip to split, or click again to return to Select'
                : unavailable ||
                  (target && !canSplitClip(target, time)
                    ? 'Razor tool (C) · Click any clip to split, or move playhead inside a clip'
                    : 'Split at playhead (S) / Toggle Razor tool')
            }
            aria-label="Split clip"
            onClick={() => {
              if (editable && target && canSplitClip(target, time) && tool === 'select')
                op({ type: 'splitClip', clipId: target.id, time });
              else setTool(tool === 'razor' ? 'select' : 'razor');
            }}
          >
            <Scissors size={16} />
          </button>
          <button
            title={unavailable || 'Duplicate (Ctrl+D)'}
            aria-label="Duplicate clip"
            disabled={!editable}
            onClick={() => target && op({ type: 'duplicateClip', clipId: target.id })}
          >
            <Copy size={16} />
          </button>
          <button
            title={
              selectedIds.size > 1
                ? `Delete ${selectedIds.size} selected clips (Delete)`
                : unavailable || 'Delete clip (Delete · Shift+Delete to ripple delete)'
            }
            aria-label="Delete clip"
            disabled={!editable && selectedIds.size === 0}
            onClick={() => {
              if (selectedIds.size > 1) op({ type: 'deleteClips', clipIds: [...selectedIds] });
              else if (target) op({ type: 'deleteClip', clipId: target.id });
            }}
          >
            <Trash2 size={16} />
          </button>
          <i />
          <button
            title="Add marker at playhead (M)"
            aria-label="Add marker"
            onClick={() =>
              op({
                type: 'addMarker',
                time,
                label: `Marker ${(p.markers?.length ?? 0) + 1}`,
              })
            }
          >
            <Flag size={15} />
          </button>
          <i />
          <button
            className={snap ? 'snap-on' : ''}
            title={`Snapping ${snap ? 'on' : 'off'} (N)`}
            aria-label="Toggle snapping"
            aria-pressed={snap}
            onClick={() => setSnap(!snap)}
          >
            <Magnet size={16} />
          </button>
        </div>
        <div className="timeline-zoom">
          <span>{timecode(duration, fps)}</span>
          <button aria-label="Zoom out" onClick={() => setZoom(Math.max(10, zoom - 10))}>
            <Minus size={14} />
          </button>
          <input
            aria-label="Timeline zoom"
            type="range"
            min="10"
            max="160"
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
          />
          <button aria-label="Zoom in" onClick={() => setZoom(Math.min(160, zoom + 10))}>
            <Plus size={14} />
          </button>
          <button
            title="Fit timeline"
            aria-label="Fit timeline"
            onClick={() =>
              setZoom(
                Math.min(
                  160,
                  Math.max(
                    10,
                    ((viewport.current?.clientWidth ?? 800) - 80) / Math.max(duration, 8)
                  )
                )
              )
            }
          >
            <Maximize2 size={14} />
          </button>
        </div>
      </div>
      <div className="timeline-body">
        <aside className="track-headers">
          <div className="track-heading">
            TRACKS
            <button onClick={() => setTrackMenu(!trackMenu)} aria-label="Add track">
              <Plus size={14} />
            </button>
            {trackMenu && (
              <div className="dropdown track-dropdown">
                {(['video', 'audio', 'title'] as const).map((kind) => (
                  <button
                    key={kind}
                    onClick={() => {
                      op({ type: 'addTrack', kind });
                      setTrackMenu(false);
                    }}
                  >
                    Add {kind} track
                  </button>
                ))}
              </div>
            )}
          </div>
          {p.tracks.map((t, i) => (
            <div
              className={`track-header ${t.kind}`}
              style={{ height: layouts.get(t.id)!.height }}
              key={t.id}
            >
              <div
                className="track-name"
                onDoubleClick={() => {
                  setRenamingTrackId(t.id);
                  setTrackNameDraft(t.name);
                }}
                title="Double-click to rename track"
              >
                {t.kind === 'title' ? (
                  <Type size={15} />
                ) : t.kind === 'audio' ? (
                  <Music2 size={15} />
                ) : (
                  <Film size={15} />
                )}
                {renamingTrackId === t.id ? (
                  <input
                    className="track-rename-input"
                    value={trackNameDraft}
                    autoFocus
                    onChange={(e) => setTrackNameDraft(e.target.value)}
                    onBlur={() => {
                      const trimmed = trackNameDraft.trim();
                      if (trimmed && trimmed !== t.name)
                        op({ type: 'updateTrack', trackId: t.id, patch: { name: trimmed } });
                      setRenamingTrackId(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                      if (e.key === 'Escape') setRenamingTrackId(null);
                    }}
                  />
                ) : (
                  <span>{t.name}</span>
                )}
                <span className="track-number">{String(i + 1).padStart(2, '0')}</span>
              </div>
              <div className="track-actions">
                <button
                  title={t.solo ? 'Unsolo track' : 'Solo track'}
                  aria-label={`${t.solo ? 'Unsolo' : 'Solo'} ${t.name}`}
                  className={t.solo ? 'solo-on' : ''}
                  onClick={() =>
                    op({ type: 'updateTrack', trackId: t.id, patch: { solo: !t.solo } })
                  }
                >
                  <Headphones size={12} />
                </button>
                <button
                  title={t.muted ? 'Unmute track' : 'Mute track'}
                  aria-label={`${t.muted ? 'Unmute' : 'Mute'} ${t.name}`}
                  className={t.muted ? 'muted-on' : ''}
                  onClick={() =>
                    op({ type: 'updateTrack', trackId: t.id, patch: { muted: !t.muted } })
                  }
                >
                  {t.muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                </button>
                <button
                  title={t.locked ? 'Unlock track' : 'Lock track'}
                  aria-label={`${t.locked ? 'Unlock' : 'Lock'} ${t.name}`}
                  className={t.locked ? 'muted-on' : ''}
                  onClick={() =>
                    op({ type: 'updateTrack', trackId: t.id, patch: { locked: !t.locked } })
                  }
                >
                  {t.locked ? <LockKeyhole size={12} /> : <UnlockKeyhole size={12} />}
                </button>
                <button
                  title="Move track up"
                  aria-label={`Move ${t.name} up`}
                  disabled={i === 0}
                  onClick={() => op({ type: 'reorderTracks', fromIndex: i, toIndex: i - 1 })}
                >
                  <ChevronUp size={12} />
                </button>
                <button
                  title="Move track down"
                  aria-label={`Move ${t.name} down`}
                  disabled={i === p.tracks.length - 1}
                  onClick={() => op({ type: 'reorderTracks', fromIndex: i, toIndex: i + 1 })}
                >
                  <ChevronDown size={12} />
                </button>
                <button
                  title="Delete track"
                  aria-label={`Delete ${t.name}`}
                  disabled={t.locked || p.tracks.length === 1}
                  onClick={() => op({ type: 'deleteTrack', trackId: t.id })}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          ))}
        </aside>
        <div className="timeline-scroll" ref={viewport} role="region" aria-label="Timeline tracks">
          <div className="timeline-content" style={{ width }}>
            <div
              className="ruler"
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId);
                seek(e);
              }}
              onPointerMove={(e) => {
                if (e.buttons === 1) seek(e);
              }}
            >
              {Array.from({ length: Math.ceil(length / step) + 1 }, (_, i) => (
                <div className="ruler-tick" key={i} style={{ left: i * step * zoom }}>
                  <span>{formatRulerTime(i * step)}</span>
                </div>
              ))}
              {Array.from({ length: Math.ceil(length / step) * 4 }, (_, i) => (
                <i key={i} style={{ left: (i * step * zoom) / 4 }} />
              ))}
              {(p.inPoint != null || p.outPoint != null) && (
                <div
                  className="ruler-range"
                  style={{
                    left: (p.inPoint ?? 0) * zoom,
                    width: Math.max(4, ((p.outPoint ?? duration) - (p.inPoint ?? 0)) * zoom),
                  }}
                  title={`Export/Loop range: ${formatRulerTime(p.inPoint ?? 0)} – ${formatRulerTime(p.outPoint ?? duration)}`}
                />
              )}
              {(p.markers ?? []).map((marker) => (
                <button
                  key={marker.id}
                  className="ruler-marker"
                  style={{ left: marker.time * zoom, background: marker.color }}
                  title={`${marker.label} (${formatRulerTime(marker.time)}) · Click to jump, right-click to delete`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    setTime(marker.time);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    op({ type: 'deleteMarker', markerId: marker.id });
                  }}
                />
              ))}
            </div>
            {p.tracks.map((t) => (
              <div
                className={`track-lane ${t.kind} ${t.locked ? 'locked' : ''}`}
                style={{ height: layouts.get(t.id)!.height }}
                key={t.id}
                data-track={t.id}
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    select(null);
                    const rect = e.currentTarget.getBoundingClientRect();
                    setTime(Math.max(0, Math.min(duration, (e.clientX - rect.left) / zoom)));
                  }
                }}
                onDragOver={(e) => {
                  if (!t.locked) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (t.locked) return;
                  const mediaId = e.dataTransfer.getData('application/opencutstudio-media');
                  if (!mediaId) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  op({
                    type: 'addClip',
                    mediaId,
                    trackId: t.id,
                    start: frameRound(Math.max(0, (e.clientX - rect.left) / zoom), fps),
                  });
                }}
              >
                {trackGaps(p, t.id).map((gap) => (
                  <div
                    key={gap.start}
                    className="timeline-gap"
                    style={{
                      left: gap.start * zoom,
                      width: gap.duration * zoom,
                      height: layouts.get(t.id)!.unit - 2,
                    }}
                  >
                    <button
                      aria-label={`Delete gap on ${t.name} at ${timecode(gap.start, fps)}`}
                      style={{ width: Math.max(20, Math.min(28, gap.duration * zoom)) }}
                      title={`Delete ${gap.duration.toFixed(2)}s of empty space and move following clips on ${t.name} left`}
                      disabled={t.locked || !!draft}
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        op({
                          type: 'deleteGap',
                          trackId: t.id,
                          start: gap.start,
                          duration: gap.duration,
                        });
                        if (time > gap.start)
                          setTime(
                            time >= gap.start + gap.duration ? time - gap.duration : gap.start
                          );
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
                {p.clips
                  .map((original) => (draft?.id === original.id ? draft : original))
                  .filter((c) => c.trackId === t.id)
                  .map((c) => {
                    const m = p.media.find((m) => m.id === c.mediaId),
                      active = selectedIds.has(c.id);
                    const { fi, fo } = clipFadeDurations(c);
                    const bounds = timelineBounds(p, c),
                      connected = p.transitions?.some(
                        (edge) => edge.fromId === c.id || edge.toId === c.id
                      );
                    return (
                      <div
                        key={c.id}
                        className={`timeline-clip ${c.kind} ${c.kind === 'video' && m?.hasAudio ? 'has-waveform' : ''} ${active ? 'selected' : ''} ${draft?.id === c.id ? 'dragging' : ''} ${c.muted ? 'clip-muted' : ''}`}
                        style={{
                          left: bounds.start * zoom,
                          width: Math.max(8, bounds.duration * zoom),
                          top:
                            7 + (layouts.get(t.id)!.lanes.get(c.id) ?? 0) * layouts.get(t.id)!.unit,
                          height:
                            c.kind === 'image' || (c.kind === 'video' && !m?.hasAudio)
                              ? 57
                              : layouts.get(t.id)!.unit - 2,
                          bottom: 'auto',
                        }}
                        onPointerDown={(e) => startDrag(e, c, 'move')}
                        onPointerMove={moveDrag}
                        onPointerUp={endDrag}
                        onPointerCancel={() => {
                          drag.current = null;
                          setDraft(null);
                        }}
                        title={`${c.name}\n${timecode(bounds.start, fps)} · ${bounds.duration.toFixed(2)}s${connected ? '\nRemove its transition before moving or trimming this clip.' : ''}`}
                      >
                        <div className="clip-label">
                          {c.kind === 'text' ? (
                            <Type size={11} />
                          ) : c.kind === 'audio' ? (
                            <Music2 size={11} />
                          ) : (
                            <Film size={11} />
                          )}
                          <span>{c.name}</span>
                          {(connected || c.transition !== 'cut' || endTransition(c) !== 'cut') && (
                            <span className="transition-marker">
                              {c.transition === 'dissolve' ? '◇' : '◩'}
                            </span>
                          )}
                        </div>
                        {c.kind === 'video' || c.kind === 'image' ? (
                          <div
                            className="filmstrip"
                            style={{ backgroundImage: `url("${mediaUrl(m?.thumbnail)}")` }}
                          />
                        ) : c.kind !== 'audio' ? (
                          <div className="title-clip-line" />
                        ) : null}
                        {(c.kind === 'audio' || (c.kind === 'video' && m?.hasAudio)) && (
                          <ClipWaveform
                            clip={c}
                            media={m}
                            cache={waveformCache}
                            zoom={zoom}
                            viewport={visible}
                          />
                        )}
                        {fi > 0 && (
                          <div
                            className="clip-fade in"
                            style={{
                              width: Math.min(c.duration / 2, fi) * zoom,
                            }}
                          />
                        )}
                        {fo > 0 && (
                          <div
                            className="clip-fade out"
                            style={{
                              width: Math.min(c.duration / 2, fo) * zoom,
                            }}
                          />
                        )}
                        {(c.keyframes ?? []).map((k, idx) => (
                          <span
                            key={`${k.property}-${k.time}-${idx}`}
                            className="clip-keyframe-dot"
                            style={{ left: Math.max(4, Math.min(bounds.duration * zoom - 6, k.time * zoom)) }}
                            title={`Keyframe: ${k.property} at ${k.time.toFixed(2)}s`}
                          />
                        ))}
                        <div
                          className="trim-handle left"
                          onPointerDown={(e) => startDrag(e, c, 'left')}
                        />
                        <div
                          className="trim-handle right"
                          onPointerDown={(e) => startDrag(e, c, 'right')}
                        />
                      </div>
                    );
                  })}
                {(p.transitions ?? [])
                  .filter((edge) => p.clips.find((c) => c.id === edge.fromId)?.trackId === t.id)
                  .map((edge) => {
                    const from = p.clips.find((c) => c.id === edge.fromId)!;
                    const boundary = from.start + from.duration - edge.duration / 2;
                    return (
                      <button
                        className="timeline-transition"
                        key={edge.id}
                        aria-label={`${edge.effect} transition`}
                        title={`${edge.effect} · ${edge.duration.toFixed(2)}s. Select to edit or remove.`}
                        style={{
                          left: boundary * zoom - 12,
                          top:
                            7 +
                            (layouts.get(t.id)!.lanes.get(from.id) ?? 0) * layouts.get(t.id)!.unit,
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => {
                          select(from.id);
                          setTime(boundary);
                        }}
                      >
                        ◇
                      </button>
                    );
                  })}
                {!p.clips.some((c) => c.trackId === t.id) && (
                  <span className="lane-hint">
                    {t.locked
                      ? 'Track locked'
                      : `Drop ${t.kind === 'title' ? 'a title' : t.kind === 'video' ? 'video clips or images' : 'audio clips'} here`}
                  </span>
                )}
              </div>
            ))}
            <div className="playhead" style={{ left: time * zoom }}>
              <div className="playhead-head" />
              <div className="playhead-line" />
            </div>
          </div>
        </div>
      </div>
      <div className="timeline-footer">
        <span>
          <span className="status-dot" /> {p.settings.width} × {p.settings.height}
          <span className="footer-dot">·</span>
          {p.settings.fps} fps
        </span>
        <span>
          Drag to arrange<span className="footer-dot">·</span>Pull clip edges to trim
          <span className="footer-dot">·</span>
          <kbd>Space</kbd> to play
        </span>
        <span>
          {p.clips.length} clips
          <ChevronDown size={12} />
        </span>
      </div>
    </section>
  );
}
