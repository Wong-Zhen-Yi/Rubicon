import { useEffect, useState } from 'react';
import { textStyleSchema, textAnimationSchema, type Clip, type Media } from '../shared/model';

export default function TextControls({
  clip: c,
  time,
  selection,
  media,
  patch,
}: {
  clip: Clip;
  time: number;
  selection: { start: number; end: number };
  media: Media[];
  patch: (p: Partial<Clip>) => void;
}) {
  const [style, setStyle] = useState(() =>
    textStyleSchema.parse(c.textStyle ?? { weight: c.font === 'Georgia' ? 400 : 600 })
  );
  const [animation, setAnimation] = useState(() =>
    textAnimationSchema.parse(c.textAnimation ?? {})
  );
  useEffect(
    () =>
      setStyle(textStyleSchema.parse(c.textStyle ?? { weight: c.font === 'Georgia' ? 400 : 600 })),
    [c.textStyle, c.font]
  );
  useEffect(
    () => setAnimation(textAnimationSchema.parse(c.textAnimation ?? {})),
    [c.textAnimation]
  );
  const [property, setProperty] = useState<NonNullable<Clip['keyframes']>[number]['property']>('x');
  const [interpolation, setInterpolation] = useState<'linear' | 'step' | 'bezier'>('linear');
  const [font, setFont] = useState(c.font);
  useEffect(() => setFont(c.font), [c.font]);
  const addRun = (run: Partial<NonNullable<Clip['textRuns']>[number]>) =>
    patch({ textRuns: [...(c.textRuns ?? []), { ...selection, ...run }] });
  const updateStyle = (s: Partial<typeof style>) => {
    const next = { ...style, ...s };
    setStyle(next);
    patch({ textStyle: next });
  };
  const updateAnimation = (s: Partial<typeof animation>) => {
    const next = { ...animation, ...s };
    setAnimation(next);
    patch({ textAnimation: next });
  };
  return (
    <>
      <div className="section-title">Text appearance</div>
      <label className="select-field">
        <span>Installed font name</span>
        <input
          aria-label="Installed font name"
          value={font}
          onChange={(e) => setFont(e.target.value)}
          onBlur={() => {
            if (font && /^[\p{L}\p{N} _-]+$/u.test(font) && font.length <= 100) {
              if (font !== c.font) patch({ font, fontId: null });
            } else setFont(c.font);
          }}
        />
      </label>
      <p className="field-note">
        Installed fonts use the same family in preview and export. Missing families use the system
        fallback.
      </p>
      <div className="section-title">Selected text</div>
      <p className="field-note">Select words in the text box to style them separately.</p>
      <div className="field-row">
        <button
          className="secondary-button"
          disabled={selection.end <= selection.start}
          onClick={() => addRun({ weight: 800 })}
        >
          Bold selection
        </button>
        <button
          className="secondary-button"
          disabled={selection.end <= selection.start}
          onClick={() => addRun({ italic: true })}
        >
          Italic selection
        </button>
      </div>
      <label className="color-field">
        <span>Selection color</span>
        <input
          type="color"
          aria-label="Selected text color"
          disabled={selection.end <= selection.start}
          defaultValue={c.color}
          onChange={(e) => addRun({ color: e.target.value })}
        />
      </label>
      {!!c.textRuns?.length && (
        <button className="secondary-button full" onClick={() => patch({ textRuns: [] })}>
          Reset selection styles
        </button>
      )}
      <label className="select-field">
        <span>Weight</span>
        <select
          aria-label="Text weight"
          value={style.weight}
          onChange={(e) => updateStyle({ weight: Number(e.target.value) })}
        >
          {[100, 200, 300, 400, 500, 600, 700, 800, 900].map((v) => (
            <option key={v} value={v}>
              {v}
              {v === 400 ? ' · Regular' : v === 700 ? ' · Bold' : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="select-field">
        <span>Italic</span>
        <input
          type="checkbox"
          aria-label="Italic text"
          checked={style.italic}
          onChange={(e) => updateStyle({ italic: e.target.checked })}
        />
      </label>
      <label className="select-field">
        <span>Alignment</span>
        <select
          aria-label="Text alignment"
          value={style.align}
          onChange={(e) => updateStyle({ align: e.target.value as typeof style.align })}
        >
          {['left', 'center', 'right'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label className="select-field">
        <span>Direction</span>
        <select
          aria-label="Text direction"
          value={style.direction}
          onChange={(e) => updateStyle({ direction: e.target.value as typeof style.direction })}
        >
          <option value="auto">Automatic</option>
          <option value="ltr">Left to right</option>
          <option value="rtl">Right to left</option>
        </select>
      </label>
      {(
        [
          ['width', 'Wrap width (%)', 10, 100, 1],
          ['lineHeight', 'Line height', 0.5, 3, 0.1],
          ['letterSpacing', 'Letter spacing', -10, 40, 0.5],
          ['outline', 'Outline width', 0, 20, 0.5],
        ] as const
      ).map(([key, label, min, max, step]) => (
        <label className="select-field" key={key}>
          <span>{label}</span>
          <input
            aria-label={label}
            type="number"
            min={min}
            max={max}
            step={step}
            value={style[key]}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (n >= min && n <= max) updateStyle({ [key]: n });
            }}
          />
        </label>
      ))}
      <label className="color-field">
        <span>Outline color</span>
        <input
          type="color"
          aria-label="Outline color"
          value={style.outlineColor}
          onChange={(e) => updateStyle({ outlineColor: e.target.value })}
        />
      </label>
      <label className="select-field">
        <span>Shadow</span>
        <input
          type="checkbox"
          aria-label="Text shadow"
          checked={style.shadow}
          onChange={(e) => updateStyle({ shadow: e.target.checked })}
        />
      </label>
      {(['background', 'gradient'] as const).map((key) => (
        <div key={key}>
          <label className="select-field">
            <span>{key === 'background' ? 'Background' : 'Gradient fill'}</span>
            <input
              type="checkbox"
              aria-label={`Enable text ${key}`}
              checked={!!style[key]}
              onChange={(e) => updateStyle({ [key]: e.target.checked ? '#000000' : null })}
            />
          </label>
          {style[key] && (
            <input
              type="color"
              aria-label={`Text ${key} color`}
              value={style[key]}
              onChange={(e) => updateStyle({ [key]: e.target.value })}
            />
          )}
        </div>
      ))}
      {(['patternMediaId', 'maskMediaId'] as const).map((key) => (
        <label className="select-field" key={key}>
          <span>{key === 'patternMediaId' ? 'Image fill' : 'Image mask'}</span>
          <select
            aria-label={key === 'patternMediaId' ? 'Text image fill' : 'Text image mask'}
            value={style[key] ?? ''}
            onChange={(e) => updateStyle({ [key]: e.target.value || null })}
          >
            <option value="">None</option>
            {media
              .filter((m) => m.kind === 'image')
              .map((m) => (
                <option value={m.id} key={m.id}>
                  {m.name}
                </option>
              ))}
          </select>
        </label>
      ))}
      <div className="section-title">Title motion</div>
      {(['entrance', 'exit', 'continuous'] as const).map((key) => (
        <label className="select-field" key={key}>
          <span>{key}</span>
          <select
            aria-label={`Title ${key} animation`}
            value={animation[key]}
            onChange={(e) => updateAnimation({ [key]: e.target.value })}
          >
            {(key === 'continuous'
              ? ['none', 'pulse', 'float', 'spin']
              : key === 'entrance'
                ? ['none', 'fade', 'slide-up', 'slide-left', 'zoom', 'typewriter']
                : ['none', 'fade', 'slide-up', 'slide-left', 'zoom']
            ).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      ))}
      <label className="select-field">
        <span>Animation length (s)</span>
        <input
          type="number"
          aria-label="Title animation length"
          min=".05"
          max="5"
          step=".05"
          value={animation.duration}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (n >= 0.05 && n <= 5) updateAnimation({ duration: n });
          }}
        />
      </label>
      <label className="select-field">
        <span>Animate by</span>
        <select
          aria-label="Title animation spread"
          value={animation.spread}
          onChange={(e) => updateAnimation({ spread: e.target.value as typeof animation.spread })}
        >
          <option value="all">Whole title</option>
          <option value="line">Line</option>
          <option value="word">Word</option>
          <option value="grapheme">Character</option>
        </select>
      </label>
      <label className="select-field">
        <span>Order</span>
        <select
          aria-label="Title animation order"
          value={animation.order}
          onChange={(e) => updateAnimation({ order: e.target.value as typeof animation.order })}
        >
          {['forward', 'reverse', 'random'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label className="select-field">
        <span>Stagger delay (s)</span>
        <input
          type="number"
          aria-label="Title stagger delay"
          min="0"
          max="1"
          step=".01"
          value={animation.delay}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (n >= 0 && n <= 1) updateAnimation({ delay: n });
          }}
        />
      </label>
      <div className="section-title">Keyframes</div>
      <p className="field-note">
        Set a property, move the playhead, then capture its current value. Key times are relative to
        the clip.
      </p>
      <label className="select-field">
        <span>Property</span>
        <select
          aria-label="Keyframe property"
          value={property}
          onChange={(e) => setProperty(e.target.value as typeof property)}
        >
          {['x', 'y', 'scale', 'rotation', 'opacity', 'color'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label className="select-field">
        <span>Interpolation</span>
        <select
          aria-label="Keyframe interpolation"
          value={interpolation}
          onChange={(e) => setInterpolation(e.target.value as typeof interpolation)}
        >
          <option value="linear">Linear</option>
          <option value="step">Step</option>
          <option value="bezier">Smooth Bézier</option>
        </select>
      </label>
      <button
        className="secondary-button full"
        disabled={time < c.start || time > c.start + c.duration}
        onClick={() => {
          const t = Math.max(0, time - c.start);
          patch({
            keyframes: [
              ...(c.keyframes ?? []).filter(
                (k) => k.property !== property || Math.abs(k.time - t) > 0.001
              ),
              {
                property,
                time: t,
                value: property === 'opacity' ? 1 : c[property],
                interpolation,
                mode: 'replace',
              },
            ],
          });
        }}
      >
        Add keyframe at playhead
      </button>
      {(c.keyframes ?? []).map((key, index) => (
        <div className="keyframe-row" key={`${key.property}-${key.time}-${index}`}>
          <span>
            {key.property} · {key.time.toFixed(2)}s
          </span>
          <input
            aria-label={`Keyframe ${index + 1} value`}
            type={key.property === 'color' ? 'color' : 'number'}
            value={key.value}
            step=".1"
            onChange={(e) =>
              patch({
                keyframes: c.keyframes!.map((k, i) =>
                  i === index
                    ? {
                        ...k,
                        value: key.property === 'color' ? e.target.value : Number(e.target.value),
                      }
                    : k
                ),
              })
            }
          />
          {key.property !== 'color' && (
            <select
              aria-label={`Keyframe ${index + 1} mode`}
              value={key.mode}
              onChange={(e) =>
                patch({
                  keyframes: c.keyframes!.map((k, i) =>
                    i === index ? { ...k, mode: e.target.value as typeof key.mode } : k
                  ),
                })
              }
            >
              <option value="replace">Set</option>
              <option value="add">Add</option>
              <option value="multiply">Multiply</option>
            </select>
          )}
          <button
            aria-label={`Remove keyframe ${index + 1}`}
            onClick={() => patch({ keyframes: c.keyframes!.filter((_, i) => i !== index) })}
          >
            ×
          </button>
        </div>
      ))}
      {!!c.wordTimings?.length && (
        <>
          <div className="section-title">Caption word highlight</div>
          <label className="color-field">
            <span>Highlight</span>
            <input
              type="color"
              aria-label="Caption highlight color"
              value={style.highlight}
              onChange={(e) => updateStyle({ highlight: e.target.value })}
            />
          </label>
          <p className="field-note">
            Word times come from imported caption JSON and are relative to this clip.
          </p>
        </>
      )}
    </>
  );
}
