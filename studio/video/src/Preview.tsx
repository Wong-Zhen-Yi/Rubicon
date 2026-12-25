import { useEffect, useRef, useState, type PointerEvent } from 'react';
import {
  clipOpacity,
  clipSpeed,
  clipSourceTime,
  isTrackAudioAudible,
  isTrackVisualVisible,
  type Clip,
  type Media,
  type Project,
} from '../shared/model';
import { mediaUrl } from './api';
import { setMediaVolume } from './audio';
import { animatedClip, renderText, svgUrl } from '../shared/text';
import { encodeFont } from '../shared/fonts';
import type { EmbeddedFont } from '../shared/fonts';
import TransitionPreview from './TransitionPreview';

function Layer({
  clip: c,
  media: m,
  time,
  playing,
  proxy,
  height,
  muted,
  aspect,
  projectHeight,
  projectWidth,
  fonts,
  images,
  selected,
  locked,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  hidden,
  volume,
}: {
  clip: Clip;
  media?: Media;
  time: number;
  playing: boolean;
  proxy: boolean;
  height: number;
  muted: boolean;
  aspect: number;
  projectHeight: number;
  projectWidth: number;
  fonts: Project['fonts'];
  images: Record<string, string>;
  selected: boolean;
  locked: boolean;
  onPointerDown: (e: PointerEvent<HTMLDivElement>, c: Clip) => void;
  onPointerMove: (e: PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: () => void;
  hidden: boolean;
  volume: number;
}) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [imageSize, setImageSize] = useState<{ file: string; width: number; height: number }>();
  const active = time >= c.start && time < c.start + c.duration;
  const audioFade =
    Math.max(0, Math.min(1, c.fadeIn ? (time - c.start) / Math.min(c.duration, c.fadeIn) : 1)) *
    Math.max(
      0,
      Math.min(1, c.fadeOut ? (c.start + c.duration - time) / Math.min(c.duration, c.fadeOut) : 1)
    );
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const desired = Math.max(0, clipSourceTime(c, time));
    el.playbackRate = clipSpeed(c);
    el.preservesPitch = true;
    const manualSeek = !!c.freezeFrame || !!c.reversed;
    if (active && Math.abs(el.currentTime - desired) > (playing && !manualSeek ? 0.18 : 0.02))
      el.currentTime = desired;
    if (c.kind === 'audio' || m?.hasAudio)
      setMediaVolume(el, Math.max(0, volume * audioFade), c.pan ?? 0);
    el.muted = c.muted || muted || !!c.freezeFrame || !!c.reversed;
    if (playing && active && !manualSeek) {
      if (el.paused) el.play().catch(() => {});
    } else if (!el.paused) el.pause();
  }, [
    time,
    playing,
    active,
    c.in,
    c.speed,
    c.start,
    c.muted,
    c.freezeFrame,
    c.reversed,
    c.pan,
    volume,
    audioFade,
    muted,
    c.kind,
    m?.hasAudio,
    m?.proxy,
  ]);
  useEffect(() => {
    const el = ref.current;
    return () => {
      el?.pause();
    };
  }, []);
  c = animatedClip(c, time);
  const position: React.CSSProperties = {
    left: `${c.x}%`,
    top: `${c.y}%`,
    transform: `translate(-50%, -50%) rotate(${c.rotation}deg) scale(${c.scale / 100})`,
    opacity: clipOpacity(c, time) * ('keyOpacity' in c ? Number(c.keyOpacity) : 1),
    mixBlendMode:
      c.blendMode && c.blendMode !== 'normal'
        ? (c.blendMode as React.CSSProperties['mixBlendMode'])
        : undefined,
    display: active ? undefined : 'none',
    visibility: hidden ? ('hidden' as const) : undefined,
  };
  if (c.kind === 'text') {
    const title = renderText(c, time, projectWidth, fonts, images);
    return (
      <div
        className={`preview-text${selected ? ' selected' : ''}${locked ? ' locked' : ''}`}
        data-clip-id={c.id}
        aria-label={`Move title: ${c.text}`}
        onPointerDown={(e) => onPointerDown(e, c)}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        style={
          {
            ...position,
            width: `${(title.width / projectWidth) * 100}%`,
            maxWidth: 'none',
          } as React.CSSProperties
        }
      >
        <img src={svgUrl(title.svg)} alt={c.text} draggable={false} />
      </div>
    );
  }
  if (!m) return null;
  if (m.previewRequired && !m.proxy)
    return active ? (
      <div className="preview-preparing" role="status">
        {m.preparation === 'failed' || m.preparation === 'cancelled'
          ? 'Preview unavailable · Retry in media library'
          : 'Preparing preview'}
      </div>
    ) : null;
  if (c.kind === 'audio')
    return (
      <audio
        ref={ref}
        src={mediaUrl(m.previewRequired && m.proxy ? m.proxy : m.file)}
        preload="auto"
      />
    );
  const cropX = 1 - (c.cropLeft + c.cropRight) / 100,
    cropY = 1 - (c.cropTop + c.cropBottom) / 100;
  // Browser dimensions include image orientation and also cover older imports with missing metadata.
  const sourceSize = c.kind === 'image' && imageSize?.file === m.file ? imageSize : m;
  const croppedAspect = ((sourceSize.width || 16) * cropX) / ((sourceSize.height || 9) * cropY);
  const croppedWidth = Math.min(1, croppedAspect / aspect),
    croppedHeight = Math.min(1, aspect / croppedAspect);
  const blurFilter = c.blur && c.blur > 0 ? ` blur(${c.blur}px)` : '';
  const inner = {
    filter: `url(#color-${c.id})${blurFilter}`,
    width: `${100 / cropX}%`,
    height: `${100 / cropY}%`,
    left: `${-c.cropLeft / cropX}%`,
    top: `${-c.cropTop / cropY}%`,
  };
  const effectiveBrightness = c.brightness + (c.exposure ?? 0) * 0.5;
  const intercept = 0.5 - 0.5 * c.contrast + effectiveBrightness;
  const temp = c.temperature ?? 0;
  const rGain = 1 + temp * 0.25;
  const bGain = 1 - temp * 0.25;
  return (
    <div
      className={`preview-layer ${c.kind}${selected ? ' selected' : ''}${locked ? ' locked' : ''}`}
      data-clip-id={c.id}
      style={position}
      onPointerDown={(e) => onPointerDown(e, c)}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
    >
      <svg width="0" height="0" aria-hidden="true">
        <filter id={`color-${c.id}`} colorInterpolationFilters="sRGB">
          <feColorMatrix type="saturate" values={String(c.saturation)} />
          {temp !== 0 && (
            <feColorMatrix
              type="matrix"
              values={`${rGain} 0 0 0 0  0 1 0 0 0  0 0 ${bGain} 0 0  0 0 0 1 0`}
            />
          )}
          <feComponentTransfer>
            {(['R', 'G', 'B'] as const).map((channel) => {
              const Tag = `feFunc${channel}` as 'feFuncR';
              return <Tag key={channel} type="linear" slope={c.contrast} intercept={intercept} />;
            })}
          </feComponentTransfer>
        </filter>
      </svg>
      <div
        className="preview-crop"
        style={{ width: `${croppedWidth * 100}%`, height: `${croppedHeight * 100}%` }}
      >
        {c.kind === 'image' ? (
          <img
            src={mediaUrl(m.file)}
            style={inner}
            alt={m.name}
            draggable={false}
            onLoad={(e) => {
              const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
              if (width && height) setImageSize({ file: m.file, width, height });
            }}
          />
        ) : (
          <video
            ref={ref}
            src={mediaUrl((proxy || m.previewRequired) && m.proxy ? m.proxy : m.file)}
            poster={mediaUrl(m.thumbnail)}
            style={inner}
            preload="auto"
            playsInline
          />
        )}
        {!!c.vignette && c.vignette > 0 && (
          <div
            className="preview-vignette"
            style={{
              position: 'absolute',
              inset: 0,
              pointerEvents: 'none',
              background: `radial-gradient(circle, transparent ${(1 - c.vignette * 0.65) * 100}%, rgba(0,0,0,${Math.min(0.9, c.vignette * 0.85)}) 100%)`,
            }}
          />
        )}
      </div>
    </div>
  );
}

export default function Preview({
  project,
  time,
  playing,
  proxy,
  muted,
  select,
  moveText,
  transformClip,
  pause,
  volumePreview,
}: {
  project: Project;
  time: number;
  playing: boolean;
  proxy: boolean;
  muted: boolean;
  select: (id: string) => void;
  moveText: (id: string, position: { x: number; y: number }) => void;
  transformClip?: (id: string, patch: Partial<Clip>) => void;
  pause: () => void;
  volumePreview?: { clipId: string; volume: number } | null;
}) {
  const frame = useRef<HTMLDivElement>(null),
    size = useRef(400);
  const [draft, setDraft] = useState<Clip | null>(null);
  const [images, setImages] = useState<Record<string, string>>({});
  const [systemFonts, setSystemFonts] = useState<EmbeddedFont[]>([]);
  const fontNames = [
    ...new Set(project.clips.filter((c) => c.kind === 'text' && !c.fontId).map((c) => c.font)),
  ].join(',');
  useEffect(() => {
    let alive = true;
    void fetch(`/api/text/fonts?names=${encodeURIComponent(fontNames)}`)
      .then((r) => r.json())
      .then((fonts: EmbeddedFont[]) => {
        if (alive) setSystemFonts(Array.isArray(fonts) ? fonts : []);
      })
      .catch(() => {
        if (alive) setSystemFonts([]);
      });
    return () => {
      alive = false;
    };
  }, [fontNames]);
  const fonts = [...(project.fonts ?? []), ...systemFonts];
  const imageIds = [
    ...new Set(
      project.clips
        .flatMap((c) => [c.textStyle?.patternMediaId, c.textStyle?.maskMediaId])
        .filter(Boolean)
    ),
  ].join(',');
  useEffect(() => {
    let alive = true;
    void Promise.all(
      imageIds
        .split(',')
        .filter(Boolean)
        .map(async (id) => {
          const media = project.media.find((m) => m.id === id);
          if (!media) return [id, ''] as const;
          const response = await fetch(mediaUrl(media.file)),
            blob = await response.blob();
          return [
            id,
            `data:${blob.type || 'image/png'};base64,${encodeFont(new Uint8Array(await blob.arrayBuffer()))}`,
          ] as const;
        })
    )
      .then((entries) => {
        if (alive) setImages(Object.fromEntries(entries));
      })
      .catch(() => {
        if (alive) setImages({});
      });
    return () => {
      alive = false;
    };
  }, [project.id, imageIds]);
  const drag = useRef<{
    clip: Clip;
    mode: 'move' | 'scale' | 'rotate';
    pointerId: number;
    clientX: number;
    clientY: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
    startDist: number;
    startAngle: number;
    current: Clip;
  } | null>(null);
  function upsertKeyframes(clip: Clip, updates: Partial<Record<'x' | 'y' | 'scale' | 'rotation', number>>) {
    if (!clip.keyframes?.length) return undefined;
    const localTime = Math.max(0, time - clip.start);
    let next = [...clip.keyframes];
    let touched = false;
    for (const [prop, val] of Object.entries(updates) as [
      'x' | 'y' | 'scale' | 'rotation',
      number,
    ][]) {
      if (val === undefined) continue;
      if (next.some((k) => k.property === prop)) {
        touched = true;
        next = [
          ...next.filter((k) => k.property !== prop || Math.abs(k.time - localTime) > 0.02),
          { property: prop, time: localTime, value: val, interpolation: 'linear', mode: 'replace' },
        ];
      }
    }
    return touched ? next : undefined;
  }
  function startDrag(
    e: PointerEvent<HTMLDivElement>,
    c: Clip,
    mode: 'move' | 'scale' | 'rotate' = 'move'
  ) {
    if (e.button !== 0 || drag.current) return;
    e.preventDefault();
    e.stopPropagation();
    select(c.id);
    if (project.tracks.find((t) => t.id === c.trackId)?.locked) return;
    const rect = frame.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    pause();
    e.currentTarget.setPointerCapture(e.pointerId);
    const centerX = rect.left + (rect.width * c.x) / 100;
    const centerY = rect.top + (rect.height * c.y) / 100;
    const startDist = Math.max(10, Math.hypot(e.clientX - centerX, e.clientY - centerY));
    const startAngle = (Math.atan2(e.clientY - centerY, e.clientX - centerX) * 180) / Math.PI;
    drag.current = {
      clip: c,
      mode,
      pointerId: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      width: rect.width,
      height: rect.height,
      centerX,
      centerY,
      startDist,
      startAngle,
      current: c,
    };
    setDraft(c);
  }
  function moveDrag(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const clamp = (v: number, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
    if (d.mode === 'move') {
      let x = clamp(d.clip.x + ((e.clientX - d.clientX) * 100) / d.width);
      let y = clamp(d.clip.y + ((e.clientY - d.clientY) * 100) / d.height);
      if (Math.abs(x - 50) < 1.5) x = 50;
      if (Math.abs(y - 50) < 1.5) y = 50;
      const keyframes = upsertKeyframes(d.clip, { x, y });
      d.current = { ...d.clip, x, y, ...(keyframes ? { keyframes } : {}) };
    } else if (d.mode === 'scale') {
      const dist = Math.max(10, Math.hypot(e.clientX - d.centerX, e.clientY - d.centerY));
      const scale = Math.round(clamp((d.clip.scale * dist) / d.startDist, 10, 300));
      const keyframes = upsertKeyframes(d.clip, { scale });
      d.current = { ...d.clip, scale, ...(keyframes ? { keyframes } : {}) };
    } else {
      const angle = (Math.atan2(e.clientY - d.centerY, e.clientX - d.centerX) * 180) / Math.PI;
      let rotation = Math.round(d.clip.rotation + (angle - d.startAngle));
      while (rotation > 180) rotation -= 360;
      while (rotation < -180) rotation += 360;
      if (Math.abs(rotation) < 3) rotation = 0;
      const keyframes = upsertKeyframes(d.clip, { rotation });
      d.current = { ...d.clip, rotation, ...(keyframes ? { keyframes } : {}) };
    }
    setDraft(d.current);
  }
  function cancelDrag() {
    drag.current = null;
    setDraft(null);
  }
  function endDrag(e: PointerEvent<HTMLDivElement>) {
    moveDrag(e);
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const changed =
      d.current.x !== d.clip.x ||
      d.current.y !== d.clip.y ||
      d.current.scale !== d.clip.scale ||
      d.current.rotation !== d.clip.rotation;
    if (changed) {
      const patch: Partial<Clip> = {};
      if (d.current.x !== d.clip.x) patch.x = d.current.x;
      if (d.current.y !== d.clip.y) patch.y = d.current.y;
      if (d.current.scale !== d.clip.scale) patch.scale = d.current.scale;
      if (d.current.rotation !== d.clip.rotation) patch.rotation = d.current.rotation;
      if (d.current.keyframes !== d.clip.keyframes) patch.keyframes = d.current.keyframes;
      if (transformClip) transformClip(d.clip.id, patch);
      else moveText(d.clip.id, { x: d.current.x, y: d.current.y });
    }
    cancelDrag();
  }
  // A CSS variable makes the responsive title size match the output canvas.
  const measure = () => {
    if (frame.current) {
      size.current = frame.current.clientHeight;
      frame.current.style.setProperty('--frame-height', `${size.current}px`);
    }
  };
  useEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    if (frame.current) observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);
  const clips = [...project.clips].sort(
    (a, b) =>
      project.tracks.findIndex((t) => t.id === b.trackId) -
        project.tracks.findIndex((t) => t.id === a.trackId) || a.start - b.start
  );
  const activeEdges = (project.transitions ?? []).filter((edge) => {
    const a = project.clips.find((c) => c.id === edge.fromId);
    return (
      a &&
      !project.tracks.find((t) => t.id === a.trackId)?.muted &&
      time >= a.start + a.duration - edge.duration &&
      time < a.start + a.duration
    );
  });
  // Windowed media mounting: keep only active clips and those within ±8s of the playhead mounted
  // so large timelines never exhaust Chromium's hardware video decoder pool.
  const WINDOW_SEC = 8;
  const visibleClips = clips.filter((c) => {
    const trackOk =
      c.kind === 'audio'
        ? isTrackAudioAudible(project, c.trackId)
        : isTrackVisualVisible(project, c.trackId);
    if (!trackOk) return false;
    return c.start <= time + WINDOW_SEC && c.start + c.duration >= time - WINDOW_SEC;
  });
  const selectedActive = visibleClips.find(
    (c) =>
      c.id === project.selectedId &&
      c.kind !== 'audio' &&
      time >= c.start &&
      time < c.start + c.duration &&
      !project.tracks.find((t) => t.id === c.trackId)?.locked
  );
  const gizmoClip = selectedActive
    ? animatedClip(draft?.id === selectedActive.id ? draft : selectedActive, time)
    : null;
  return (
    <div
      ref={frame}
      className="preview-frame"
      style={
        {
          aspectRatio: `${project.settings.width}/${project.settings.height}`,
          '--aspect': project.settings.width / project.settings.height,
        } as React.CSSProperties
      }
    >
      {visibleClips.flatMap((c) => [
        <Layer
          key={c.id}
          clip={draft?.id === c.id ? draft : c}
          hidden={activeEdges.some((e) => e.fromId === c.id || e.toId === c.id)}
          selected={project.selectedId === c.id}
          locked={!!project.tracks.find((t) => t.id === c.trackId)?.locked}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={cancelDrag}
          volume={volumePreview?.clipId === c.id ? volumePreview.volume : c.volume}
          media={project.media.find((m) => m.id === c.mediaId)}
          time={time}
          playing={playing}
          proxy={proxy}
          height={(size.current * 1080) / project.settings.height}
          muted={muted || !isTrackAudioAudible(project, c.trackId)}
          aspect={project.settings.width / project.settings.height}
          projectHeight={project.settings.height}
          projectWidth={project.settings.width}
          fonts={fonts}
          images={images}
        />,
        ...activeEdges
          .filter((edge) => edge.toId === c.id)
          .map((edge) => (
            <TransitionPreview
              key={edge.id}
              project={project}
              fonts={fonts}
              edge={edge}
              time={time}
              frame={frame}
            />
          )),
      ])}
      {gizmoClip && (
        <div
          className="preview-gizmo"
          style={{
            left: `${gizmoClip.x}%`,
            top: `${gizmoClip.y}%`,
            transform: `translate(-50%, -50%) rotate(${gizmoClip.rotation}deg)`,
          }}
        >
          <div
            className="gizmo-handle gizmo-rotate"
            title="Drag to rotate"
            onPointerDown={(e) => startDrag(e, selectedActive!, 'rotate')}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={cancelDrag}
          />
          <div
            className="gizmo-handle gizmo-scale"
            title="Drag to scale"
            onPointerDown={(e) => startDrag(e, selectedActive!, 'scale')}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={cancelDrag}
          />
        </div>
      )}
      {draft && (draft.x === 50 || draft.y === 50) && (
        <>
          {draft.x === 50 && <div className="preview-guide vertical" />}
          {draft.y === 50 && <div className="preview-guide horizontal" />}
        </>
      )}
      {!project.clips.length && (
        <div className="preview-empty">
          <span className="empty-cross">+</span>
          <strong>Your story starts here</strong>
          <span>Import media and drag it onto the timeline.</span>
        </div>
      )}
    </div>
  );
}
