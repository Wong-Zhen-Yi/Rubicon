import { useEffect, useRef, useState } from 'react';
import TextControls from './TextControls';
import FontImport from './FontImport';
import TransitionControls from './TransitionControls';
import type { Project } from '../shared/model';
import {
  SlidersHorizontal,
  RotateCcw,
  ChevronDown,
  Film,
  Type,
  Music2,
  Volume2,
  VolumeX,
  Unlink,
  Clock3,
  X,
} from 'lucide-react';
import {
  blendModes,
  clipAvailableDuration,
  clipSourceDuration,
  clipSpeed,
  endTransition,
  type BlendMode,
  type Clip,
  type Media,
  type Operation,
} from '../shared/model';
import { request } from './api';

function NumberField({
  label,
  value,
  onCommit,
  min = 0,
  max = 86400,
  step = 0.1,
  suffix,
}: {
  label: string;
  value: number;
  onCommit: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
}) {
  const [local, setLocal] = useState(String(Number(value.toFixed(3))));
  useEffect(() => setLocal(String(Number(value.toFixed(3)))), [value]);
  return (
    <label className="number-field">
      <span>{label}</span>
      <div>
        <input
          aria-label={label}
          type="number"
          min={min}
          max={max}
          step={step}
          value={local}
          onChange={(e) => setLocal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          onBlur={() => {
            const n = Number(local);
            if (Number.isFinite(n) && local !== '' && n >= min && n <= max) {
              if (n !== value) onCommit(n);
            } else setLocal(String(value));
          }}
        />
        {suffix && <span>{suffix}</span>}
      </div>
    </label>
  );
}
function Slider({
  label,
  value,
  onCommit,
  min,
  max,
  step = 0.01,
  format,
  onPreview,
  disabled,
}: {
  label: string;
  value: number;
  onCommit: (v: number) => void;
  min: number;
  max: number;
  step?: number;
  format?: (v: number) => string;
  onPreview?: (v: number | null) => void;
  disabled?: boolean;
}) {
  const [local, setLocal] = useState(value);
  const dirty = useRef(false);
  const commit = (input: HTMLInputElement) => {
    if (!dirty.current) return;
    dirty.current = false;
    onCommit(Number(input.value));
  };
  useEffect(() => setLocal(value), [value]);
  return (
    <label className="slider-field">
      <span>
        {label}
        <b>{format ? format(local) : local.toFixed(2)}</b>
      </span>
      <input
        type="range"
        aria-label={label}
        value={local}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(e) => {
          const next = Number(e.target.value);
          dirty.current = true;
          setLocal(next);
          onPreview?.(next);
        }}
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerUp={(e) => commit(e.currentTarget)}
        onKeyUp={(e) => commit(e.currentTarget)}
        onBlur={(e) => commit(e.currentTarget)}
        onPointerCancel={() => {
          dirty.current = false;
          setLocal(value);
          onPreview?.(null);
        }}
      />
    </label>
  );
}
export default function Inspector({
  clip: c,
  media,
  op,
  close,
  project,
  time,
  onVolumePreview,
  locked,
}: {
  clip?: Clip;
  media?: Media;
  op: (o: Operation) => void | Promise<void>;
  close: () => void;
  project: Project;
  time: number;
  onVolumePreview?: (clipId: string, volume: number | null) => void;
  locked?: boolean;
}) {
  const [tab, setTab] = useState('basic'),
    [crop, setCrop] = useState(false),
    [text, setText] = useState(''),
    [kfProp, setKfProp] = useState<'x' | 'y' | 'scale' | 'rotation' | 'opacity'>('x'),
    [kfInterp, setKfInterp] = useState<'linear' | 'step' | 'bezier'>('linear'),
    [smartBusy, setSmartBusy] = useState('');
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  useEffect(() => {
    setText(c?.text ?? '');
    setSelection({ start: 0, end: 0 });
  }, [c?.text, c?.id]);
  useEffect(() => {
    setTab('basic');
  }, [c?.kind]);
  const patch = (p: Partial<Clip>) => c && op({ type: 'updateClip', clipId: c.id, patch: p });
  useEffect(
    () => () => {
      if (c) onVolumePreview?.(c.id, null);
    },
    [c?.id, locked, onVolumePreview]
  );
  const previewVolume = (volume: number | null) => {
    if (c && !locked) onVolumePreview?.(c.id, volume);
  };
  const commitVolume = async (volume: number) => {
    if (!c || locked) return;
    await patch({ volume });
    onVolumePreview?.(c.id, null);
  };
  const audio = c?.kind === 'audio';
  return (
    <aside className="inspector">
      <div className="panel-heading">
        <span>
          <SlidersHorizontal size={16} />
          Inspector
        </span>
        <button title="Hide inspector" aria-label="Hide inspector" onClick={close}>
          <X size={14} />
        </button>
      </div>
      {!c ? (
        <div className="inspector-empty">
          <SlidersHorizontal size={28} />
          <strong>Make it yours</strong>
          <p>Select a clip on the timeline to adjust its look, sound, and timing.</p>
        </div>
      ) : (
        <>
          <div className="inspector-clip">
            <div className={`clip-type-icon ${c.kind}`}>
              {c.kind === 'text' ? (
                <Type size={18} />
              ) : audio ? (
                <Music2 size={18} />
              ) : (
                <Film size={18} />
              )}
            </div>
            <div>
              <strong title={c.name}>{c.name}</strong>
              <span>
                {c.kind === 'text'
                  ? 'Text & title'
                  : `${media?.width ? `${media.width} × ${media.height} · ` : ''}${c.duration.toFixed(2)}s`}
              </span>
            </div>
          </div>
          <div className="inspector-tabs">
            {(audio
              ? ['basic', 'audio']
              : c.kind === 'text'
                ? ['basic', 'text']
                : ['basic', 'color', 'audio']
            ).map((t) => (
              <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
                {t === 'basic'
                  ? 'Basic'
                  : t === 'color'
                    ? 'Color'
                    : t === 'text'
                      ? 'Text'
                      : 'Audio'}
              </button>
            ))}
          </div>
          <div className="inspector-scroll">
            {tab === 'basic' && (
              <>
                {!audio && (
                  <div className="inspector-section">
                    <div className="section-title">
                      Transform
                      <button
                        title="Reset transform"
                        aria-label="Reset transform"
                        onClick={() =>
                          patch({
                            x: 50,
                            y: 50,
                            scale: 100,
                            rotation: 0,
                            cropLeft: 0,
                            cropRight: 0,
                            cropTop: 0,
                            cropBottom: 0,
                            opacity: 1,
                            blendMode: 'normal',
                          })
                        }
                      >
                        <RotateCcw size={13} />
                      </button>
                    </div>
                    <div className="field-row">
                      <NumberField
                        label="Position X"
                        value={c.x}
                        max={100}
                        suffix="%"
                        onCommit={(x) => patch({ x })}
                      />
                      <NumberField
                        label="Position Y"
                        value={c.y}
                        max={100}
                        suffix="%"
                        onCommit={(y) => patch({ y })}
                      />
                    </div>
                    <div className="field-row">
                      <NumberField
                        label="Scale"
                        value={c.scale}
                        min={10}
                        max={300}
                        suffix="%"
                        step={1}
                        onCommit={(scale) => patch({ scale })}
                      />
                      <NumberField
                        label="Rotation"
                        value={c.rotation}
                        min={-180}
                        max={180}
                        suffix="°"
                        step={1}
                        onCommit={(rotation) => patch({ rotation })}
                      />
                    </div>
                    <Slider
                      label="Opacity"
                      value={c.opacity ?? 1}
                      min={0}
                      max={1}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onCommit={(opacity) => patch({ opacity })}
                    />
                    <label className="select-field">
                      <span>Blend mode</span>
                      <select
                        aria-label="Blend mode"
                        value={c.blendMode ?? 'normal'}
                        onChange={(e) => patch({ blendMode: e.target.value as BlendMode })}
                      >
                        {blendModes.map((mode) => (
                          <option key={mode} value={mode}>
                            {mode[0].toUpperCase() + mode.slice(1)}
                          </option>
                        ))}
                      </select>
                    </label>
                    {c.kind !== 'text' && (
                      <>
                        <div className="section-title" style={{ marginTop: 10 }}>
                          Keyframes
                        </div>
                        <div className="field-row">
                          <label className="select-field">
                            <span>Property</span>
                            <select
                              aria-label="Visual keyframe property"
                              value={kfProp}
                              onChange={(e) => setKfProp(e.target.value as typeof kfProp)}
                            >
                              {(['x', 'y', 'scale', 'rotation', 'opacity'] as const).map((v) => (
                                <option key={v} value={v}>
                                  {v}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="select-field">
                            <span>Easing</span>
                            <select
                              aria-label="Visual keyframe interpolation"
                              value={kfInterp}
                              onChange={(e) => setKfInterp(e.target.value as typeof kfInterp)}
                            >
                              <option value="linear">Linear</option>
                              <option value="bezier">Smooth</option>
                              <option value="step">Step</option>
                            </select>
                          </label>
                        </div>
                        <button
                          className="secondary-button full"
                          disabled={locked || time < c.start || time > c.start + c.duration}
                          onClick={() => {
                            const t = Math.max(0, time - c.start);
                            patch({
                              keyframes: [
                                ...(c.keyframes ?? []).filter(
                                  (k) => k.property !== kfProp || Math.abs(k.time - t) > 0.001
                                ),
                                {
                                  property: kfProp,
                                  time: t,
                                  value: kfProp === 'opacity' ? (c.opacity ?? 1) : c[kfProp],
                                  interpolation: kfInterp,
                                  mode: 'replace',
                                },
                              ],
                            });
                          }}
                        >
                          Add {kfProp} keyframe at playhead
                        </button>
                        {(c.keyframes ?? []).map((key, index) => (
                          <div className="keyframe-row" key={`${key.property}-${key.time}-${index}`}>
                            <span>
                              {key.property} · {key.time.toFixed(2)}s
                            </span>
                            <input
                              aria-label={`Visual keyframe ${index + 1} value`}
                              type="number"
                              value={typeof key.value === 'number' ? key.value : 0}
                              step="0.1"
                              onChange={(e) =>
                                patch({
                                  keyframes: c.keyframes!.map((k, i) =>
                                    i === index ? { ...k, value: Number(e.target.value) } : k
                                  ),
                                })
                              }
                            />
                            <button
                              aria-label={`Remove visual keyframe ${index + 1}`}
                              onClick={() =>
                                patch({ keyframes: c.keyframes!.filter((_, i) => i !== index) })
                              }
                            >
                              ×
                            </button>
                          </div>
                        ))}
                      </>
                    )}
                    {c.kind !== 'text' && (
                      <>
                        <button className="crop-toggle" onClick={() => setCrop(!crop)}>
                          Crop
                          <ChevronDown size={14} className={crop ? 'rotated' : ''} />
                        </button>
                        {crop && (
                          <div className="field-row wrap">
                            {(['cropLeft', 'cropRight', 'cropTop', 'cropBottom'] as const).map(
                              (key) => (
                                <NumberField
                                  key={key}
                                  label={key.replace('crop', '')}
                                  value={c[key]}
                                  max={45}
                                  suffix="%"
                                  step={1}
                                  onCommit={(v) => patch({ [key]: v })}
                                />
                              )
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
                <div className="inspector-section">
                  <div className="section-title">
                    <span>
                      <Clock3 size={13} />
                      Timing
                    </span>
                  </div>
                  <div className="field-row">
                    <NumberField
                      label="Start"
                      value={c.start}
                      suffix="s"
                      onCommit={(start) => patch({ start })}
                    />
                    <NumberField
                      label="Duration"
                      value={c.duration}
                      min={1 / 60}
                      max={Math.min(
                        86400 - c.start,
                        media && (c.kind === 'video' || c.kind === 'audio')
                          ? clipAvailableDuration(c, media)
                          : 86400
                      )}
                      suffix="s"
                      onCommit={(duration) => patch({ duration })}
                    />
                  </div>
                  {c.kind !== 'text' && c.kind !== 'image' && (
                    <>
                      <NumberField
                        label="Source in"
                        value={c.in}
                        max={Math.max(0, (media?.duration ?? 86400) - clipSourceDuration(c))}
                        suffix="s"
                        onCommit={(v) => patch({ in: v })}
                      />
                      <label className="select-field">
                        <span>Playback speed</span>
                        <select
                          aria-label="Playback speed"
                          value={clipSpeed(c)}
                          onChange={(e) =>
                            op({
                              type: 'setClipSpeed',
                              clipId: c.id,
                              speed: Number(e.target.value),
                            })
                          }
                        >
                          {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4].map((speed) => (
                            <option key={speed} value={speed}>
                              {speed}×{speed === 1 ? ' · Normal' : ''}
                            </option>
                          ))}
                          {![0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4].includes(clipSpeed(c)) && (
                            <option value={clipSpeed(c)}>{clipSpeed(c)}× · Custom</option>
                          )}
                        </select>
                      </label>
                      <p className="field-note">
                        Keeps the same source segment and changes this clip’s timeline length.
                        Following clips stay in place. Audio keeps its pitch.
                      </p>
                      <label className="select-field">
                        <span>Reverse playback</span>
                        <input
                          type="checkbox"
                          aria-label="Reverse playback"
                          checked={!!c.reversed}
                          disabled={locked || !!c.freezeFrame}
                          onChange={(e) => patch({ reversed: e.target.checked })}
                        />
                      </label>
                      {c.kind === 'video' && !c.freezeFrame && (
                        <div className="field-row">
                          <button
                            className="secondary-button"
                            disabled={locked || time < c.start || time > c.start + c.duration}
                            onClick={() =>
                              op({ type: 'insertFreezeFrame', clipId: c.id, time, duration: 2 })
                            }
                          >
                            Insert freeze frame
                          </button>
                          <button
                            className="secondary-button"
                            disabled={locked || !!smartBusy}
                            onClick={async () => {
                              setSmartBusy('scenes');
                              try {
                                const res = await request<{ cuts: number[] }>(
                                  '/api/analyze/scenes',
                                  { clipId: c.id }
                                );
                                if (res.cuts.length) {
                                  // Split sequentially from the last cut backwards so clip IDs stay valid
                                  const cuts = [...res.cuts].sort((a, b) => b - a);
                                  await op({
                                    type: 'batch',
                                    operations: cuts.map((cutTime) => ({
                                      type: 'splitClip',
                                      clipId: c.id,
                                      time: cutTime,
                                    })),
                                  });
                                }
                              } finally {
                                setSmartBusy('');
                              }
                            }}
                          >
                            {smartBusy === 'scenes' ? 'Detecting…' : 'Split scenes'}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
                {!audio && (
                  <div className="inspector-section">
                    <div className="section-title">Transition</div>
                    <TransitionControls project={project} clip={c} op={op} />
                    <label className="select-field">
                      <span>Beginning</span>
                      <select
                        aria-label="Beginning transition"
                        value={c.transition}
                        onChange={(e) =>
                          patch({ transition: e.target.value as Clip['transition'] })
                        }
                      >
                        <option value="cut">Cut</option>
                        <option value="fade">Fade from black</option>
                        <option value="dissolve">Cross dissolve</option>
                      </select>
                    </label>
                    {c.transition !== 'cut' && (
                      <NumberField
                        label="Beginning transition length"
                        value={c.transitionDuration}
                        max={5}
                        suffix="s"
                        onCommit={(transitionDuration) => patch({ transitionDuration })}
                      />
                    )}
                    <label className="select-field">
                      <span>End</span>
                      <select
                        aria-label="End transition"
                        value={endTransition(c)}
                        onChange={(e) => patch({ transitionOut: e.target.value as 'cut' | 'fade' })}
                      >
                        <option value="cut">Cut</option>
                        <option value="fade">Fade to black</option>
                      </select>
                    </label>
                    {endTransition(c) === 'fade' && (
                      <NumberField
                        label="End transition length"
                        value={c.transitionOutDuration ?? c.transitionDuration}
                        max={5}
                        suffix="s"
                        onCommit={(transitionOutDuration) => patch({ transitionOutDuration })}
                      />
                    )}
                    <p className="field-note">
                      {c.transition === 'dissolve'
                        ? 'Overlap this clip with the previous clip to blend between them.'
                        : 'Set the beginning and end independently.'}
                    </p>
                  </div>
                )}
                {c.kind === 'text' && (
                  <div className="inspector-section">
                    <div className="section-title">Title</div>
                    <textarea
                      aria-label="Title text"
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      onBlur={() => {
                        if (text !== c.text) patch({ text });
                      }}
                      rows={3}
                    />
                    <p className="field-note">Open the Text tab for font and color controls.</p>
                  </div>
                )}
                {audio && (
                  <div className="inspector-section">
                    <Slider
                      label="Volume"
                      value={c.volume}
                      min={0}
                      max={2}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onCommit={commitVolume}
                      onPreview={previewVolume}
                      disabled={locked}
                    />
                    <button
                      className={`secondary-button full ${c.muted ? 'muted-on' : ''}`}
                      onClick={() => patch({ muted: !c.muted })}
                    >
                      {c.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}{' '}
                      {c.muted ? 'Unmute clip' : 'Mute clip'}
                    </button>
                  </div>
                )}
              </>
            )}
            {tab === 'color' && (
              <div className="inspector-section">
                <div className="section-title">
                  Color adjustments
                  <button
                    title="Reset color"
                    onClick={() =>
                      patch({
                        brightness: 0,
                        contrast: 1,
                        saturation: 1,
                        exposure: 0,
                        temperature: 0,
                        vignette: 0,
                        blur: 0,
                        chromaKey: { enabled: false, color: '#00b140', similarity: 0.18, blend: 0.08 },
                      })
                    }
                  >
                    <RotateCcw size={13} />
                  </button>
                </div>
                <label className="select-field">
                  <span>Color preset</span>
                  <select
                    aria-label="Color preset"
                    value=""
                    onChange={(e) => {
                      const presets = {
                        original: { brightness: 0, contrast: 1, saturation: 1 },
                        monochrome: { brightness: 0, contrast: 1, saturation: 0 },
                        vivid: { brightness: 0.03, contrast: 1.12, saturation: 1.35 },
                        soft: { brightness: 0.04, contrast: 0.9, saturation: 0.85 },
                        dramatic: { brightness: -0.04, contrast: 1.3, saturation: 0.8 },
                      };
                      const preset = presets[e.target.value as keyof typeof presets];
                      if (preset) patch(preset);
                    }}
                  >
                    <option value="" disabled>
                      Choose a look
                    </option>
                    <option value="original">Original</option>
                    <option value="monochrome">Black and white</option>
                    <option value="vivid">Vivid</option>
                    <option value="soft">Soft</option>
                    <option value="dramatic">Dramatic</option>
                  </select>
                </label>
                <Slider
                  label="Brightness"
                  value={c.brightness}
                  min={-1}
                  max={1}
                  format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`}
                  onCommit={(brightness) => patch({ brightness })}
                />
                <Slider
                  label="Contrast"
                  value={c.contrast}
                  min={0}
                  max={3}
                  format={(v) => `${Math.round(v * 100)}%`}
                  onCommit={(contrast) => patch({ contrast })}
                />
                <Slider
                  label="Saturation"
                  value={c.saturation}
                  min={0}
                  max={3}
                  format={(v) => `${Math.round(v * 100)}%`}
                  onCommit={(saturation) => patch({ saturation })}
                />
                <Slider
                  label="Exposure"
                  value={c.exposure ?? 0}
                  min={-1}
                  max={1}
                  format={(v) => `${v > 0 ? '+' : ''}${Math.round(v * 100)}`}
                  onCommit={(exposure) => patch({ exposure })}
                />
                <Slider
                  label="Temperature"
                  value={c.temperature ?? 0}
                  min={-1}
                  max={1}
                  format={(v) => (v === 0 ? 'Neutral' : v > 0 ? `Warm +${Math.round(v * 100)}` : `Cool ${Math.round(v * 100)}`)}
                  onCommit={(temperature) => patch({ temperature })}
                />
                <Slider
                  label="Vignette"
                  value={c.vignette ?? 0}
                  min={0}
                  max={1}
                  format={(v) => `${Math.round(v * 100)}%`}
                  onCommit={(vignette) => patch({ vignette })}
                />
                <Slider
                  label="Blur"
                  value={c.blur ?? 0}
                  min={0}
                  max={20}
                  step={0.5}
                  format={(v) => `${v.toFixed(1)}px`}
                  onCommit={(blur) => patch({ blur })}
                />
                <div className="section-title" style={{ marginTop: 12 }}>
                  Chroma key (Green screen)
                </div>
                <label className="select-field">
                  <span>Enable chroma key</span>
                  <input
                    type="checkbox"
                    aria-label="Enable chroma key"
                    checked={!!c.chromaKey?.enabled}
                    onChange={(e) =>
                      patch({
                        chromaKey: {
                          color: c.chromaKey?.color ?? '#00b140',
                          similarity: c.chromaKey?.similarity ?? 0.18,
                          blend: c.chromaKey?.blend ?? 0.08,
                          enabled: e.target.checked,
                        },
                      })
                    }
                  />
                </label>
                {c.chromaKey?.enabled && (
                  <>
                    <label className="color-field">
                      <span>Key color</span>
                      <input
                        type="color"
                        aria-label="Chroma key color"
                        value={c.chromaKey.color}
                        onChange={(e) =>
                          patch({ chromaKey: { ...c.chromaKey!, color: e.target.value } })
                        }
                      />
                      <span>{c.chromaKey.color.toUpperCase()}</span>
                    </label>
                    <Slider
                      label="Similarity"
                      value={c.chromaKey.similarity}
                      min={0.01}
                      max={1}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onCommit={(similarity) =>
                        patch({ chromaKey: { ...c.chromaKey!, similarity } })
                      }
                    />
                    <Slider
                      label="Edge blend"
                      value={c.chromaKey.blend}
                      min={0}
                      max={1}
                      format={(v) => `${Math.round(v * 100)}%`}
                      onCommit={(blend) => patch({ chromaKey: { ...c.chromaKey!, blend } })}
                    />
                  </>
                )}
                <p className="field-note">
                  Adjustments are applied to the preview and your exported video.
                </p>
              </div>
            )}
            {tab === 'audio' && (
              <>
                <div className="inspector-section">
                  <div className="section-title">Audio controls</div>
                  {!media?.hasAudio && c.kind !== 'audio' ? (
                    <p className="field-note">This clip has no audio.</p>
                  ) : (
                    <>
                      <Slider
                        label="Volume"
                        value={c.volume}
                        min={0}
                        max={2}
                        format={(v) => `${Math.round(v * 100)}%`}
                        onCommit={commitVolume}
                        onPreview={previewVolume}
                        disabled={locked}
                      />
                      <button
                        className={`secondary-button full ${c.muted ? 'muted-on' : ''}`}
                        onClick={() => patch({ muted: !c.muted })}
                      >
                        {c.muted ? <VolumeX size={14} /> : <Volume2 size={14} />}{' '}
                        {c.muted ? 'Unmute clip' : 'Mute clip'}
                      </button>
                      <Slider
                        label="Stereo pan"
                        value={c.pan ?? 0}
                        min={-1}
                        max={1}
                        format={(v) =>
                          Math.abs(v) < 0.02
                            ? 'Center'
                            : v < 0
                              ? `L ${Math.round(-v * 100)}%`
                              : `R ${Math.round(v * 100)}%`
                        }
                        onCommit={(pan) => patch({ pan })}
                        disabled={locked}
                      />
                      <label className="select-field">
                        <span>Noise reduction</span>
                        <input
                          type="checkbox"
                          aria-label="Noise reduction"
                          checked={!!c.noiseReduction}
                          disabled={locked}
                          onChange={(e) => patch({ noiseReduction: e.target.checked })}
                        />
                      </label>
                      <div className="field-row">
                        <NumberField
                          label="Fade in"
                          value={c.fadeIn}
                          max={c.duration}
                          suffix="s"
                          onCommit={(fadeIn) => patch({ fadeIn })}
                        />
                        <NumberField
                          label="Fade out"
                          value={c.fadeOut}
                          max={c.duration}
                          suffix="s"
                          onCommit={(fadeOut) => patch({ fadeOut })}
                        />
                      </div>
                      {c.kind === 'video' && (
                        <button
                          className="secondary-button full"
                          onClick={() => op({ type: 'detachAudio', clipId: c.id })}
                        >
                          <Unlink size={14} />
                          Detach audio
                        </button>
                      )}
                      <button
                        className="secondary-button full"
                        disabled={locked || !!smartBusy}
                        onClick={async () => {
                          setSmartBusy('silence');
                          try {
                            const res = await request<{
                              spans: { start: number; end: number; duration: number }[];
                            }>('/api/analyze/silence', { clipId: c.id });
                            if (!res.spans.length) return;
                            // Split around silent spans from end to start
                            const ops: Operation[] = [];
                            for (const span of [...res.spans].sort((a, b) => b.start - a.start)) {
                              if (span.end < c.start + c.duration - 0.05)
                                ops.push({ type: 'splitClip', clipId: c.id, time: span.end });
                              if (span.start > c.start + 0.05)
                                ops.push({ type: 'splitClip', clipId: c.id, time: span.start });
                            }
                            if (ops.length) await op({ type: 'batch', operations: ops as any });
                          } finally {
                            setSmartBusy('');
                          }
                        }}
                      >
                        {smartBusy === 'silence' ? 'Scanning silence…' : 'Mark & split silences'}
                      </button>
                    </>
                  )}
                </div>
              </>
            )}
            {tab === 'text' && (
              <div className="inspector-section">
                <div className="section-title">Typography</div>
                <textarea
                  aria-label="Title text"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onSelect={(e) =>
                    setSelection({
                      start: e.currentTarget.selectionStart,
                      end: e.currentTarget.selectionEnd,
                    })
                  }
                  onBlur={() => {
                    if (text !== c.text) patch({ text });
                  }}
                  rows={4}
                />
                <label className="select-field">
                  <span>Font</span>
                  <select
                    aria-label="Title font"
                    value={c.fontId ?? c.font}
                    onChange={(e) => {
                      const asset = project.fonts?.find((f) => f.id === e.target.value);
                      patch(asset ? { fontId: asset.id } : { font: e.target.value, fontId: null });
                    }}
                  >
                    {[
                      ...new Set([
                        'Inter',
                        'Georgia',
                        'Arial',
                        'Courier New',
                        'Segoe UI',
                        'Times New Roman',
                        'Verdana',
                        'Tahoma',
                        'Calibri',
                        c.font,
                      ]),
                    ].map((f) => (
                      <option key={f}>{f}</option>
                    ))}
                    {(project.fonts ?? []).map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name} · Embedded
                      </option>
                    ))}
                  </select>
                </label>
                <FontImport clipId={c.id} op={op} />
                <NumberField
                  label="Font size"
                  min={8}
                  max={240}
                  value={c.fontSize}
                  suffix="px"
                  step={1}
                  onCommit={(fontSize) => patch({ fontSize })}
                />
                <label className="color-field">
                  <span>Text color</span>
                  <input
                    aria-label="Text color"
                    type="color"
                    value={c.color}
                    onChange={(e) => patch({ color: e.target.value })}
                  />
                  <span>{c.color.toUpperCase()}</span>
                </label>
                <p className="field-note">
                  Drag your title in the preview, or use the transform controls in Basic.
                </p>
                <TextControls
                  key={c.id}
                  clip={c}
                  time={time}
                  selection={selection}
                  media={project.media}
                  patch={patch}
                />
              </div>
            )}
          </div>
          <div className="inspector-bottom">
            <span className="status-dot" />
            Changes save automatically
          </div>
        </>
      )}
    </aside>
  );
}
