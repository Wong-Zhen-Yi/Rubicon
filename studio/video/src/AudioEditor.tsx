import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { AudioLines, Play, RotateCcw, Square } from 'lucide-react';
import type { Job, Media } from '../shared/model';
import {
  audioEditSchema,
  audioPreviewSeconds,
  audioRegion,
  type AudioEdit,
} from '../shared/audioedit';
import { Waveform } from './Waveform';
import { request } from './api';
import './audioedit.css';

const seconds = (value: number) => Number(value.toFixed(3));
export function AudioEditor({ media, queued }: { media: Media; queued: () => void }) {
  const initial = () => audioEditSchema.parse({ mediaId: media.id, end: media.duration });
  const [edit, setEdit] = useState(initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [listening, setListening] = useState<'Original' | 'Edited'>();
  const [position, setPosition] = useState<number>();
  const current = useRef<AbortController | null>(null);
  const handle = useRef<'start' | 'end'>('start');
  const { start, speed } = edit;
  const end = edit.end ?? media.duration;
  const duration = (end - start) / speed;
  const percent = (value: number) => (100 * value) / media.duration + '%';
  let invalid = '';
  try {
    if (!audioEditSchema.safeParse(edit).success)
      throw Error('Enter times between 0 and 86,400 seconds.');
    audioRegion(edit, media.duration);
  } catch (err) {
    invalid = err instanceof Error ? err.message : String(err);
  }

  useEffect(() => () => current.current?.abort(), []);
  function stop() {
    current.current?.abort();
    current.current = null;
    setListening(undefined);
    setPosition(undefined);
  }
  function change(patch: Partial<AudioEdit>) {
    stop();
    setError('');
    setEdit((prev) => ({ ...prev, ...patch }));
  }
  function trim(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const point = Math.min(
      media.duration,
      Math.max(0, seconds(((event.clientX - left) / width) * media.duration))
    );
    if (event.type === 'pointerdown') {
      event.currentTarget.setPointerCapture(event.pointerId);
      handle.current = Math.abs(point - start) < Math.abs(point - end) ? 'start' : 'end';
    }
    if (handle.current === 'start' ? point < end : point > start)
      change({ [handle.current]: point });
  }
  async function preview(mode: 'Original' | 'Edited') {
    stop();
    if (listening === mode) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    setListening(mode);
    setError('');
    try {
      const { token } = await request<{ token: string }>('/api/connection');
      const original = mode === 'Original';
      const response = await fetch('/api/audio/preview', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(original ? { mediaId: media.id, start, end } : edit),
      });
      if (!response.ok) throw Error((await response.json()).error);
      const blob = await response.blob();
      if (signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      signal.addEventListener(
        'abort',
        () => {
          audio.pause();
          audio.ontimeupdate = audio.onended = null;
          URL.revokeObjectURL(url);
        },
        { once: true }
      );
      audio.ontimeupdate = () =>
        setPosition(Math.min(end, start + audio.currentTime * (original ? 1 : speed)));
      audio.onended = stop;
      await audio.play();
    } catch (err) {
      if (signal.aborted) return;
      stop();
      setError(String(err));
    }
  }
  async function save() {
    stop();
    setSaving(true);
    try {
      const { token } = await request<{ token: string }>('/api/connection');
      await request<Job>('/api/audio/edit', edit, token);
      queued();
    } catch (err) {
      setError(String(err));
      setSaving(false);
    }
  }
  const field = (key: 'start' | 'end' | 'fadeIn' | 'fadeOut', label: string) => (
    <label className="select-field">
      {label}
      <input
        type="number"
        min={0}
        max={key === 'start' || key === 'end' ? media.duration : Math.max(0, duration)}
        step="0.01"
        value={key === 'end' ? end : edit[key]}
        onChange={(e) => change({ [key]: Number(e.target.value) })}
      />
    </label>
  );
  const slider = (
    key: 'gainDb' | 'pan' | 'speed',
    label: string,
    min: number,
    max: number,
    step: number,
    value: string
  ) => (
    <label>
      <span>
        {label}
        <strong>{value}</strong>
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={edit[key]}
        onChange={(e) => change({ [key]: Number(e.target.value) })}
      />
    </label>
  );
  return (
    <>
      <h2 id="modal-title">
        <AudioLines size={21} />
        Edit audio
      </h2>
      <div className="sound-heading">
        <span>{media.name}</span>
        <strong>{media.duration.toFixed(2)} s</strong>
      </div>
      <div
        className="sound-wave"
        onPointerDown={trim}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) trim(e);
        }}
      >
        <Waveform values={media.waveform} />
        {!media.waveform?.length && (
          <span>
            Waveform {media.waveformPreparation === 'failed' ? 'unavailable' : 'preparing…'}
          </span>
        )}
        <div
          className="sound-selection"
          style={{
            left: percent(Math.min(start, media.duration)),
            width: percent(Math.max(0, Math.min(end, media.duration) - start)),
          }}
        />
        {position !== undefined && <i style={{ left: percent(position) }} />}
      </div>
      <div className="sound-heading">
        <span>Drag either edge to trim</span>
        <strong>{duration > 0 ? duration.toFixed(2) + ' s edited' : '—'}</strong>
      </div>
      <div className="sound-times">
        {field('start', 'Start (s)')}
        {field('end', 'End (s)')}
        {field('fadeIn', 'Fade in (s)')}
        {field('fadeOut', 'Fade out (s)')}
      </div>
      <div className="sound-sliders">
        {slider('gainDb', 'Gain', -60, 24, 0.5, edit.gainDb + ' dB')}
        {slider('speed', 'Speed', 0.25, 4, 0.05, speed + '×')}
        {slider(
          'pan',
          'Balance',
          -1,
          1,
          0.01,
          edit.pan
            ? Math.round(Math.abs(edit.pan) * 100) + (edit.pan < 0 ? '% L' : '% R')
            : 'Center'
        )}
      </div>
      <div className="sound-effects">
        <label className="check-field">
          <input
            type="checkbox"
            checked={edit.noiseReduction}
            onChange={(e) => change({ noiseReduction: e.target.checked })}
          />
          Noise reduction
        </label>
        <button onClick={() => change(initial())}>
          <RotateCcw size={13} /> Reset
        </button>
      </div>
      <div className="sound-actions">
        {(['Original', 'Edited'] as const).map((mode) => (
          <button
            key={mode}
            disabled={!!invalid || saving}
            onClick={() => void preview(mode)}
            aria-pressed={listening === mode}
          >
            {listening === mode ? (
              <Square size={12} fill="currentColor" />
            ) : (
              <Play size={13} fill="currentColor" />
            )}
            {mode}
          </button>
        ))}
        <label className="select-field">
          <select
            aria-label="Audio format"
            value={edit.format}
            onChange={(e) => change({ format: e.target.value as AudioEdit['format'] })}
          >
            <option value="wav">WAV</option>
            <option value="flac">FLAC</option>
            <option value="mp3">MP3</option>
          </select>
        </label>
        <button
          className="primary-button"
          disabled={!!invalid || saving}
          onClick={() => void save()}
        >
          Save a copy
        </button>
      </div>
      {invalid || error ? (
        <p role="alert">{invalid || error}</p>
      ) : (
        <p className="field-note">
          Preview up to {audioPreviewSeconds} seconds. Save the full selection to your audio
          library.
        </p>
      )}
    </>
  );
}
