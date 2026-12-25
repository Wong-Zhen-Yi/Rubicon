import { create, type Font } from 'fontkit';
export type EmbeddedFont = {
  id: string;
  name: string;
  data: string;
  weight?: number;
  italic?: boolean;
};
const cache = new Map<string, { font: Font; data: string }>();
export function decodeFont(data: string): Font {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const parsed = create(bytes as Buffer);
  if (!('layout' in parsed) || !parsed.unitsPerEm || !parsed.numGlyphs)
    throw Error('Choose a single TTF, OTF, WOFF, or WOFF2 font.');
  // Exercise the tables before accepting an asset into persistent project data.
  parsed.layout('Font check');
  return parsed;
}
export function projectFont(asset: EmbeddedFont, weight: number) {
  const key = `${asset.id}:${weight}`;
  const cached = cache.get(key);
  let font = cached?.data === asset.data ? cached.font : undefined;
  if (!font) {
    font = decodeFont(asset.data);
    if (font.variationAxes?.wght) font = font.getVariation({ wght: weight });
    if (cache.size >= 30) cache.delete(cache.keys().next().value!);
    cache.set(key, { font, data: asset.data });
  }
  return font;
}
export function encodeFont(bytes: Uint8Array) {
  let data = '';
  for (let i = 0; i < bytes.length; i += 8192)
    data += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(data);
}
