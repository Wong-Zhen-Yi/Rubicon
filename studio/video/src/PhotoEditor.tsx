import { useEffect, useRef, useState, type PointerEvent } from 'react';
import {
  Camera,
  Crop,
  FlipHorizontal2,
  FlipVertical2,
  RotateCw,
  Download,
  Undo2,
  Redo2,
  Check,
} from 'lucide-react';
import type { Media } from '../shared/model';
import {
  photoSchema,
  type PhotoOptions,
  type PhotoPreview,
  type Screenshot,
} from '../shared/photo';
import type { RecordingState } from '../shared/recording';
import { mediaUrl, request } from './api';
import './photo.css';

export async function photoAction<T = { media: Media }>(
  action: 'preview' | 'edit' | 'screenshot',
  input: object
) {
  const { token } = await request<{ token: string }>('/api/connection');
  return request<T>('/api/photos/' + action, input, token);
}

export function ScreenshotDialog({
  capabilities,
  time,
  duration,
  capture,
}: {
  capabilities: RecordingState;
  time: number;
  duration: number;
  capture: (options: Screenshot) => void;
}) {
  const [source, setSource] = useState<Screenshot['source']>(
    duration ? 'timeline' : capabilities.editor ? 'editor' : 'desktop'
  );
  const [delay, setDelay] = useState(0);
  const timeline = source === 'timeline';
  return (
    <>
      <div className="modal-icon">
        <Camera size={23} />
      </div>
      <h2 id="modal-title">Take screenshot</h2>
      <p className="modal-description">
        Save a PNG to the media library and open it in the photo editor.
      </p>
      <label className="select-field">
        Screenshot source
        <select value={source} onChange={(e) => setSource(e.target.value as Screenshot['source'])}>
          <option value="timeline" disabled={!duration}>
            Timeline at {time.toFixed(2)} s
          </option>
          {capabilities.editor && <option value="editor">OpenCutStudio window</option>}
          <option value="desktop">Entire desktop</option>
        </select>
      </label>
      {!timeline && (
        <label className="select-field">
          Capture delay
          <select value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
            {[0, 3, 5, 10].map((n) => (
              <option key={n} value={n}>
                {n ? n + ' seconds' : 'No delay'}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="modal-description">
        {timeline
          ? 'Includes visible layers and titles at the project resolution.'
          : (capabilities.unavailable ??
            (source === 'desktop'
              ? 'All visible windows and notifications may appear.'
              : 'Keep the editor window visible during capture.'))}
      </p>
      <button
        className="primary-button full"
        disabled={!timeline && !!capabilities.unavailable}
        onClick={() =>
          capture(
            timeline ? { source, time: Math.min(time, duration), delay: 0 } : { source, delay }
          )
        }
      >
        <Camera size={15} />
        Capture PNG
      </button>
    </>
  );
}

type Rect = NonNullable<PhotoOptions['crop']>;
export function PhotoEditor({
  media,
  done,
  busy,
  setBusy,
}: {
  media: Media;
  done: (media: Media) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const [initial] = useState(() => photoSchema.parse({ mediaId: media.id }));
  const [history, setHistory] = useState([initial]);
  const [index, setIndex] = useState(0);
  const options = history[index];
  const [original, setOriginal] = useState<PhotoPreview>();
  const [preview, setPreview] = useState<PhotoPreview>();
  const [rendered, setRendered] = useState<PhotoOptions>();
  const [error, setError] = useState('');
  const [compare, setCompare] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [rect, setRect] = useState<Rect>();
  const anchor = useRef<{ x: number; y: number } | null>(null);
  const group = useRef('');
  function change(patch: Partial<PhotoOptions>, key = '') {
    const next = { ...options, ...patch };
    const merge = key && key === group.current;
    group.current = key;
    const items = [...history.slice(0, merge ? index : index + 1), next].slice(-60);
    setHistory(items);
    setIndex(items.length - 1);
    setCompare(false);
  }
  useEffect(() => {
    let current = true;
    setError('');
    const timer = setTimeout(
      () => {
        photoAction<PhotoPreview>('preview', options)
          .then((data) => {
            if (!current) return;
            if (options === initial) setOriginal(data);
            setPreview(data);
            setRendered(options);
          })
          .catch((err) => {
            if (current) setError(err.message);
          });
      },
      options === initial ? 0 : 130
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [options, initial]);
  const view = cropping || compare ? original : preview;
  function point(e: PointerEvent<HTMLImageElement>) {
    const b = e.currentTarget.getBoundingClientRect();
    const fraction = (n: number) => Math.max(0, Math.min(1, n));
    return {
      x: Math.round(fraction((e.clientX - b.left) / b.width) * original!.sourceWidth),
      y: Math.round(fraction((e.clientY - b.top) / b.height) * original!.sourceHeight),
    };
  }
  async function save(download: boolean) {
    setBusy(true);
    try {
      const { media: copy } = await photoAction('edit', options);
      if (download) {
        const a = document.createElement('a');
        a.download = copy.name;
        a.href = mediaUrl(copy.file);
        a.click();
      }
      done(copy);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  const cropStyle =
    original && rect
      ? {
          left: (rect.left / original.sourceWidth) * 100 + '%',
          top: (rect.top / original.sourceHeight) * 100 + '%',
          width: (rect.width / original.sourceWidth) * 100 + '%',
          height: (rect.height / original.sourceHeight) * 100 + '%',
        }
      : undefined;
  return (
    <>
      <h2 id="modal-title">Edit photo</h2>
      <div className="photo-layout">
        <div className="photo-workspace">
          <fieldset disabled={busy || !original} className="photo-tools">
            {cropping ? (
              <>
                <button className="secondary-button" onClick={() => setCropping(false)}>
                  Cancel
                </button>
                <button className="secondary-button" onClick={() => setRect(undefined)}>
                  Clear crop
                </button>
                <button
                  className="primary-button"
                  onClick={() => {
                    change({ crop: rect });
                    setCropping(false);
                  }}
                >
                  <Check size={15} />
                  Apply crop
                </button>
              </>
            ) : (
              <>
                <button
                  className="secondary-button"
                  disabled={!original}
                  onClick={() => {
                    setRect(options.crop);
                    setCompare(false);
                    setCropping(true);
                  }}
                >
                  <Crop size={14} />
                  Crop
                </button>
                <button
                  title="Rotate 90° clockwise"
                  aria-label="Rotate clockwise"
                  onClick={() =>
                    change({ rotate: ((options.rotate + 90) % 360) as PhotoOptions['rotate'] })
                  }
                >
                  <RotateCw size={16} />
                </button>
                <button
                  title="Flip horizontally"
                  aria-label="Flip horizontally"
                  aria-pressed={options.flipX}
                  onClick={() => change({ flipX: !options.flipX })}
                >
                  <FlipHorizontal2 size={17} />
                </button>
                <button
                  title="Flip vertically"
                  aria-label="Flip vertically"
                  aria-pressed={options.flipY}
                  onClick={() => change({ flipY: !options.flipY })}
                >
                  <FlipVertical2 size={17} />
                </button>
                <button
                  title="Undo edit"
                  aria-label="Undo edit"
                  disabled={!index}
                  onClick={() => {
                    group.current = '';
                    setIndex(index - 1);
                    setCompare(false);
                  }}
                >
                  <Undo2 size={16} />
                </button>
                <button
                  title="Redo edit"
                  aria-label="Redo edit"
                  disabled={index === history.length - 1}
                  onClick={() => {
                    group.current = '';
                    setIndex(index + 1);
                    setCompare(false);
                  }}
                >
                  <Redo2 size={16} />
                </button>
                <button
                  className="secondary-button"
                  disabled={!original}
                  aria-pressed={compare}
                  onClick={() => setCompare(!compare)}
                >
                  {compare ? 'Show edits' : 'Show original'}
                </button>
              </>
            )}
          </fieldset>
          <div className="photo-stage" aria-busy={options !== rendered && !error}>
            {view ? (
              <div className={'photo-view' + (cropping ? ' cropping' : '')}>
                <img
                  src={view.url}
                  draggable={false}
                  alt="Photo preview"
                  onPointerDown={(e) => {
                    if (!cropping || e.button !== 0) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    anchor.current = point(e);
                  }}
                  onPointerMove={(e) => {
                    const start = anchor.current;
                    if (!cropping || !start) return;
                    const end = point(e);
                    const width = Math.abs(end.x - start.x),
                      height = Math.abs(end.y - start.y);
                    if (width && height)
                      setRect({
                        left: Math.min(start.x, end.x),
                        top: Math.min(start.y, end.y),
                        width,
                        height,
                      });
                  }}
                  onLostPointerCapture={() => {
                    anchor.current = null;
                  }}
                />
                {cropping && rect && <div className="photo-crop" style={cropStyle} />}
              </div>
            ) : (
              <span>{error ? 'Preview unavailable' : 'Preparing preview…'}</span>
            )}
          </div>
          <div className="photo-caption">
            <span>
              {cropping
                ? 'Drag across the original to select an area.'
                : compare
                  ? 'Original'
                  : media.name}
            </span>
            {view && (
              <strong>
                {cropping && rect ? rect.width : view.width} ×{' '}
                {cropping && rect ? rect.height : view.height} px
              </strong>
            )}
          </div>
        </div>
        <fieldset className="photo-settings" disabled={busy || cropping || !original}>
          <div>
            <strong>Adjustments</strong>
            <button onClick={() => change(initial)}>Reset all</button>
          </div>
          {(['brightness', 'contrast', 'saturation'] as const).map((key) => (
            <label key={key}>
              <span>
                {key[0].toUpperCase() + key.slice(1)}
                <span>{options[key]}</span>
              </span>
              <input
                aria-label={key}
                type="range"
                min={-100}
                max={100}
                value={options[key]}
                onPointerDown={() => {
                  group.current = '';
                }}
                onChange={(e) => change({ [key]: Number(e.target.value) }, key)}
              />
            </label>
          ))}
          <label className="select-field">
            Output width (px)
            <input
              type="number"
              min={1}
              max={16384}
              placeholder="Keep original size"
              value={options.width ?? ''}
              onChange={(e) =>
                change(
                  { width: e.target.value === '' ? undefined : Number(e.target.value) },
                  'width'
                )
              }
            />
          </label>
          <label className="select-field">
            Image format
            <select
              value={options.format}
              onChange={(e) => change({ format: e.target.value as PhotoOptions['format'] })}
            >
              <option value="png">PNG</option>
              <option value="jpeg">JPEG</option>
              <option value="webp">WebP</option>
            </select>
          </label>
          <button
            className="primary-button full"
            disabled={options !== rendered}
            onClick={() => void save(false)}
          >
            {busy ? 'Saving…' : 'Save a copy'}
          </button>
          <button
            className="secondary-button full"
            disabled={options !== rendered}
            onClick={() => void save(true)}
          >
            <Download size={14} /> Save and download
          </button>
          <a href={mediaUrl(media.file)} download={media.name}>
            Download original
          </a>
        </fieldset>
      </div>
      {error && (
        <p className="photo-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
