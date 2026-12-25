import { textAnimationSchema, textStyleSchema, type Clip } from './model.js';
import { projectFont, type EmbeddedFont } from './fonts.js';
export const xml = (s: string) =>
  s.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!
  );
export const graphemes = (text: string) =>
  [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(
    (s) => s.segment
  );
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (v: number) => {
  v = clamp(v);
  return v * v * (3 - 2 * v);
};
function bezier(t: number, points = [0.25, 0.1, 0.25, 1]) {
  const cubic = (n: number, a: number, b: number) =>
    3 * (1 - n) ** 2 * n * a + 3 * (1 - n) * n ** 2 * b + n ** 3;
  let low = 0,
    high = 1;
  for (let i = 0; i < 20; i++) {
    const mid = (low + high) / 2;
    if (cubic(mid, points[0], points[2]) < t) low = mid;
    else high = mid;
  }
  return cubic((low + high) / 2, points[1], points[3]);
}
export function animatedClip(clip: Clip, time: number): Clip & { keyOpacity: number } {
  const c = { ...clip, keyOpacity: 1 },
    local = time - c.start;
  for (const property of ['x', 'y', 'scale', 'rotation', 'opacity', 'color'] as const) {
    const keys = (c.keyframes ?? [])
      .filter((k) => k.property === property)
      .sort((a, b) => a.time - b.time);
    if (!keys.length) continue;
    const rightIndex = keys.findIndex((k) => k.time > local);
    const left = keys[rightIndex === -1 ? keys.length - 1 : Math.max(0, rightIndex - 1)],
      right = keys[rightIndex === -1 ? keys.length - 1 : rightIndex];
    let p = left === right ? 0 : clamp((local - left.time) / (right.time - left.time));
    if (left.interpolation === 'step') p = 0;
    if (left.interpolation === 'bezier') p = bezier(p, left.easing);
    if (property === 'color') {
      const channels = [1, 3, 5].map((offset) =>
        Math.round(
          parseInt(String(left.value).slice(offset, offset + 2), 16) * (1 - p) +
            parseInt(String(right.value).slice(offset, offset + 2), 16) * p
        )
          .toString(16)
          .padStart(2, '0')
      );
      c.color = `#${channels.join('')}`;
    } else {
      const value = Number(left.value) * (1 - p) + Number(right.value) * p;
      const base = property === 'opacity' ? 1 : c[property];
      const result =
        left.mode === 'add' ? base + value : left.mode === 'multiply' ? base * value : value;
      if (property === 'opacity') c.keyOpacity = clamp(result);
      else c[property] = result;
    }
  }
  c.scale = Math.max(10, Math.min(300, c.scale));
  return c;
}

/** A self-contained SVG. SVG text retains browser/native font shaping and bidi support. */
export function renderText(
  c: Clip,
  time: number,
  canvasWidth: number,
  fonts: EmbeddedFont[] = [],
  images: Record<string, string> = {}
) {
  const style = textStyleSchema.parse(c.textStyle ?? { weight: c.font === 'Georgia' ? 400 : 600 });
  const animation = textAnimationSchema.parse(c.textAnimation ?? {});
  const chooseFont = (weight: number, italic: boolean) =>
    c.fontId
      ? fonts.find((font) => font.id === c.fontId)
      : fonts
          .filter((font) => font.name === c.font)
          .sort(
            (a, b) =>
              Math.abs((a.weight ?? 400) - weight) +
              (a.italic === italic ? 0 : 10000) -
              Math.abs((b.weight ?? 400) - weight) -
              (b.italic === italic ? 0 : 10000)
          )[0];
  const asset = chooseFont(style.weight, style.italic);
  let embedded: ReturnType<typeof projectFont> | undefined;
  try {
    if (asset) embedded = projectFont(asset, style.weight);
  } catch {
    /* System fallback for an unreadable legacy font. */
  }
  const maxWidth = (canvasWidth * style.width) / 100,
    f = c.fontSize,
    spacing = style.letterSpacing;
  const measure = (s: string) =>
    embedded && [...s].every((ch) => embedded!.hasGlyphForCodePoint(ch.codePointAt(0)!))
      ? embedded
          .layout(s)
          .positions.reduce((sum, p) => sum + (p.xAdvance * f) / embedded!.unitsPerEm + spacing, 0)
      : graphemes(s).reduce(
          (sum, ch) =>
            sum +
            (/\s/u.test(ch)
              ? 0.32
              : /[ilI.,!'|]/u.test(ch)
                ? 0.28
                : /[MW@]/u.test(ch)
                  ? 0.85
                  : /[^\u0000-\u02ff]/u.test(ch)
                    ? 1
                    : 0.57) *
              f +
            spacing,
          0
        );
  const lines: string[] = [];
  for (const paragraph of c.text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/(?<=\s)/u)) {
      if (line && measure(line + word) > maxWidth) {
        lines.push(line.trimEnd());
        line = '';
      }
      if (measure(word) > maxWidth) {
        for (const char of graphemes(word)) {
          if (line && measure(line + char) > maxWidth) {
            lines.push(line);
            line = '';
          }
          line += char;
        }
      } else line += word;
    }
    lines.push(line.trimEnd());
  }
  const pad = Math.max(12, style.outline * 2 + 8),
    width = Math.max(1, Math.min(maxWidth, Math.max(...lines.map(measure), f))) + pad * 2;
  const height = Math.max(1, lines.length * f * style.lineHeight) + pad * 2;
  const local = Math.max(0, time - c.start);
  const groups = lines.map((line) =>
    animation.spread === 'grapheme' || animation.entrance === 'typewriter'
      ? graphemes(line)
      : animation.spread === 'word' || c.wordTimings?.length
        ? [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(line)].map(
            (s) => s.segment
          )
        : [line]
  );
  const count = groups.flat().length;
  const order = Array.from({ length: count }, (_, i) => i);
  if (animation.order === 'reverse') order.reverse();
  if (animation.order === 'random')
    order.sort((a, b) => Math.sin(a * 127 + 13) - Math.sin(b * 127 + 13));
  let segmentIndex = 0,
    textOffset = 0,
    timingOffset = 0;
  const wordRanges = (c.wordTimings ?? []).map((w) => {
    const start = c.text.indexOf(w.text, timingOffset),
      end = start + w.text.length;
    if (start >= 0) timingOffset = end;
    return { ...w, from: start, to: end };
  });
  const body = groups
    .map((segments, lineIndex) => {
      const found = c.text.indexOf(lines[lineIndex], textOffset);
      if (found >= 0) textOffset = found;
      const lineWidth = measure(lines[lineIndex]);
      let x =
        style.align === 'left'
          ? pad
          : style.align === 'right'
            ? width - pad - lineWidth
            : (width - lineWidth) / 2;
      const y = pad + f * (0.85 + lineIndex * style.lineHeight);
      const direction =
        style.direction === 'auto'
          ? /[\u0590-\u08ff]/u.test(lines[lineIndex])
            ? 'rtl'
            : 'ltr'
          : style.direction;
      const lineBody = segments
        .map((segment) => {
          const index = segmentIndex++,
            delay = animation.spread === 'all' ? 0 : order.indexOf(index) * animation.delay;
          const duration = Math.min(animation.duration, c.duration / 2);
          const entry = smooth((local - delay) / duration),
            exit = smooth((c.duration - local - delay) / duration);
          let opacity = 1,
            dx = 0,
            dy = 0,
            scale = 1,
            rotate = 0;
          const apply = (kind: string, p: number) => {
            if (kind === 'none') return;
            opacity *= p;
            if (kind === 'slide-up') dy += (1 - p) * f;
            if (kind === 'slide-left') dx -= (1 - p) * f * 2;
            if (kind === 'zoom') scale *= 0.4 + p * 0.6;
          };
          apply(animation.entrance, entry);
          apply(animation.exit, exit);
          if (animation.entrance === 'typewriter')
            opacity =
              local >=
              (index + 1) *
                Math.min(animation.duration / Math.max(1, count), c.duration / Math.max(1, count))
                ? 1
                : 0;
          if (animation.continuous === 'pulse') scale *= 1 + 0.06 * Math.sin(local * Math.PI * 2);
          if (animation.continuous === 'float') dy += f * 0.08 * Math.sin(local * Math.PI * 2);
          if (animation.continuous === 'spin') rotate = local * 45;
          const word = wordRanges.find((w) => local >= w.start && local < w.end);
          const offset = textOffset;
          const highlighted =
            !!word && word.from >= 0 && offset < word.to && offset + segment.length > word.from;
          const sx = x,
            sw = measure(segment);
          x += sw;
          textOffset += segment.length;
          const anchorX = direction === 'rtl' ? width - sx : sx;
          const fill = highlighted
            ? style.highlight
            : style.patternMediaId && images[style.patternMediaId]
              ? 'url(#media-paint)'
              : style.gradient
                ? 'url(#paint)'
                : c.color;
          let content = '',
            runText = '',
            runKey = '';
          let runStyle: Partial<NonNullable<Clip['textRuns']>[number]> = {};
          let contentX = direction === 'rtl' ? anchorX - sw : anchorX;
          const flush = () => {
            if (!runText) return;
            const run = runStyle;
            const runAsset = chooseFont(run.weight ?? style.weight, run.italic ?? style.italic);
            const font =
              runAsset && embedded ? projectFont(runAsset, run.weight ?? style.weight) : undefined;
            const runColor = highlighted ? style.highlight : (run.color ?? fill);
            if (font && [...runText].every((ch) => font.hasGlyphForCodePoint(ch.codePointAt(0)!))) {
              const layout = font.layout(runText, undefined, undefined, undefined, direction),
                factor = f / font.unitsPerEm;
              const embolden =
                (Math.max(0, (run.weight ?? style.weight) - (font['OS/2']?.usWeightClass ?? 400)) *
                  f) /
                12000;
              let cursor = 0;
              const paths = layout.glyphs
                .map((glyph, i) => {
                  const p = layout.positions[i];
                  const geometry = `d="${glyph.path.toSVG()}" transform="translate(${contentX + cursor + p.xOffset * factor} ${y - p.yOffset * factor}) scale(${factor} ${-factor})"`;
                  const path = `<path ${geometry} stroke-width="${(style.outline + embolden) / factor}"/>${embolden ? `<path ${geometry} stroke="${runColor}" stroke-width="${embolden / factor}"/>` : ''}`;
                  cursor += p.xAdvance * factor + spacing;
                  return path;
                })
                .join('');
              content += `<g fill="${runColor}"${(run.italic ?? style.italic) && !font.italicAngle ? ` transform="translate(0 ${y}) skewX(-12) translate(0 ${-y})"` : ''}>${paths}</g>`;
              contentX += cursor;
            } else if (asset) {
              content += `<text x="${contentX}" y="${y}" fill="${runColor}" font-weight="${run.weight ?? style.weight}" font-style="${(run.italic ?? style.italic) ? 'italic' : 'normal'}">${xml(runText)}</text>`;
              contentX += measure(runText);
            } else
              content += `<tspan${run?.weight ? ` font-weight="${run.weight}"` : ''}${run?.italic !== undefined ? ` font-style="${run.italic ? 'italic' : 'normal'}"` : ''}${run?.color && !highlighted ? ` fill="${run.color}"` : ''}>${xml(runText)}</tspan>`;
            runText = '';
          };
          for (let i = 0; i < segment.length; i++) {
            const next = (c.textRuns ?? []).reduce(
              (s, r) => (offset + i >= r.start && offset + i < r.end ? { ...s, ...r } : s),
              {} as typeof runStyle
            );
            const key = JSON.stringify(next);
            if (key !== runKey) {
              flush();
              runKey = key;
              runStyle = next;
            }
            runText += segment[i];
          }
          flush();
          return `<g opacity="${opacity}" transform="translate(${dx} ${dy}) translate(${anchorX + sw / 2} ${y - f / 2}) rotate(${rotate}) scale(${scale}) translate(${-anchorX - sw / 2} ${-y + f / 2})"><${asset ? 'g' : 'text'} x="${anchorX}" y="${y}" direction="${direction}" unicode-bidi="plaintext" text-anchor="start" fill="${fill}" stroke="${style.outlineColor}" stroke-width="${style.outline}" paint-order="stroke" ${style.shadow ? 'filter="url(#shadow)"' : ''}>${content}</${asset ? 'g' : 'text'}></g>`;
        })
        .join('');
      return lineBody;
    })
    .join('');
  const image = (assetId: string | null) =>
    assetId && images[assetId]
      ? `<image href="${xml(images[assetId])}" width="${width}" height="${height}" preserveAspectRatio="xMidYMid slice"/>`
      : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><linearGradient id="paint" x2="0" y2="1"><stop stop-color="${c.color}"/><stop offset="1" stop-color="${style.gradient ?? c.color}"/></linearGradient><pattern id="media-paint" patternUnits="userSpaceOnUse" width="${width}" height="${height}">${image(style.patternMediaId)}</pattern><mask id="media-mask" maskUnits="userSpaceOnUse" width="${width}" height="${height}">${image(style.maskMediaId)}</mask><filter id="shadow" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-opacity=".35"/></filter></defs>${style.background ? `<rect width="${width}" height="${height}" rx="8" fill="${style.background}" fill-opacity=".85"/>` : ''}<g${style.maskMediaId && images[style.maskMediaId] ? ' mask="url(#media-mask)"' : ''} font-family="${xml(c.font === 'Inter' ? 'Arial' : c.font)}" font-size="${f}" font-weight="${style.weight}" font-style="${style.italic ? 'italic' : 'normal'}" letter-spacing="${spacing}" xml:space="preserve">${body}</g></svg>`;
  return { svg, width, height };
}
export function svgUrl(svg: string) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
