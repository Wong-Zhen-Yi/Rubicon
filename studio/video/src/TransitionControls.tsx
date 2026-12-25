import { useEffect, useState } from 'react';
import type { Clip, Operation, Project } from '../shared/model';
import { transitionCatalog, type TransitionEffect } from '../shared/transitions';
export default function TransitionControls({
  project,
  clip,
  op,
}: {
  project: Project;
  clip?: Clip;
  op: (o: Operation) => void;
}) {
  const [effect, setEffect] = useState<TransitionEffect>('crossfade'),
    [duration, setDuration] = useState(1),
    [mask, setMask] = useState('');
  const neighbors = project.clips
    .filter((c) => c.trackId === clip?.trackId && c.kind !== 'audio')
    .sort((a, b) => a.start - b.start);
  const index = neighbors.findIndex((c) => c.id === clip?.id),
    next = neighbors[index + 1];
  const edges = (project.transitions ?? []).filter(
    (e) => e.fromId === clip?.id || e.toId === clip?.id
  );
  const outgoing = edges.find((e) => e.fromId === clip?.id);
  useEffect(() => {
    setEffect(outgoing?.effect ?? 'crossfade');
    setDuration(outgoing?.duration ?? 1);
    setMask(outgoing?.maskMediaId ?? '');
  }, [clip?.id, outgoing?.id]);
  const locked = project.tracks.find((t) => t.id === clip?.trackId)?.locked;
  return (
    <div className="transition-controls">
      <p className="field-note">
        Select the outgoing clip. The transition joins it to the next clip on the same track and
        creates overlap automatically.
      </p>
      <label className="select-field">
        <span>Effect</span>
        <select
          aria-label="Clip transition effect"
          value={effect}
          onChange={(e) => setEffect(e.target.value as TransitionEffect)}
        >
          {transitionCatalog.map(([id, label]) => (
            <option value={id} key={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="select-field">
        <span>Length (s)</span>
        <input
          aria-label="Clip transition duration"
          type="number"
          min=".25"
          max="5"
          step=".25"
          value={duration}
          onChange={(e) => setDuration(Number(e.target.value))}
        />
      </label>
      {effect === 'mask' && (
        <label className="select-field">
          <span>Mask video</span>
          <select
            aria-label="Transition mask video"
            value={mask}
            onChange={(e) => setMask(e.target.value)}
          >
            <option value="">Choose imported video</option>
            {project.media
              .filter((m) => m.kind === 'video')
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
          </select>
        </label>
      )}
      <button
        className="secondary-button full"
        disabled={
          !clip ||
          clip.kind === 'audio' ||
          !next ||
          locked ||
          duration < 0.25 ||
          duration > 5 ||
          (effect === 'mask' && !mask)
        }
        onClick={() => {
          if (outgoing)
            op({
              type: 'updateTransition',
              transitionId: outgoing.id,
              effect,
              duration,
              ...(effect === 'mask' ? { maskMediaId: mask } : {}),
            });
          else if (clip && next)
            op({
              type: 'addTransition',
              fromId: clip.id,
              toId: next.id,
              effect,
              duration,
              ...(effect === 'mask' ? { maskMediaId: mask } : {}),
            });
        }}
      >
        {outgoing ? 'Update transition' : 'Apply to next clip'}
        {next ? ` · ${next.name}` : ''}
      </button>
      {edges.map((edge) => (
        <div className="transition-edge" key={edge.id}>
          <span>
            {transitionCatalog.find(([id]) => id === edge.effect)?.[1]} · {edge.duration.toFixed(2)}
            s
          </span>
          <button
            className="secondary-button full"
            disabled={locked}
            onClick={() => op({ type: 'removeTransition', transitionId: edge.id })}
          >
            Remove transition
          </button>
        </div>
      ))}
    </div>
  );
}
