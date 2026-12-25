import fs from 'node:fs';
import path from 'node:path';
import type { EmbeddedFont } from '../shared/fonts.js';
const families: Record<string, string[]> = {
  Inter: ['arial', 'arialbd', 'ariali', 'arialbi'],
  Arial: ['arial', 'arialbd', 'ariali', 'arialbi'],
  Georgia: ['georgia', 'georgiab', 'georgiai', 'georgiaz'],
  'Courier New': ['cour', 'courbd', 'couri', 'courbi'],
  'Segoe UI': ['segoeui', 'segoeuib', 'segoeuii', 'segoeuiz'],
  'Times New Roman': ['times', 'timesbd', 'timesi', 'timesbi'],
  Verdana: ['verdana', 'verdanab', 'verdanai', 'verdanaz'],
  Tahoma: ['tahoma', 'tahomabd'],
  Calibri: ['calibri', 'calibrib', 'calibrii', 'calibriz'],
};
const cache = new Map<string, EmbeddedFont[]>();
/** Fixed system font paths, never a caller-supplied filesystem path. */
export function systemFonts(names: string[]): EmbeddedFont[] {
  return [...new Set(names)].flatMap((name) => {
    if (!Object.hasOwn(families, name)) return [];
    if (cache.has(name)) return cache.get(name)!;
    const assets: EmbeddedFont[] = [];
    for (let variant = 0; variant < families[name].length; variant++) {
      const serif = name === 'Georgia' || name === 'Times New Roman',
        mono = name === 'Courier New';
      const base = serif ? 'DejaVuSerif' : mono ? 'DejaVuSansMono' : 'DejaVuSans';
      const style =
        variant === 0
          ? ''
          : variant === 1
            ? '-Bold'
            : variant === 2
              ? serif
                ? '-Italic'
                : '-Oblique'
              : serif
                ? '-BoldItalic'
                : '-BoldOblique';
      const file = [
        path.join(process.env.WINDIR ?? 'C:/Windows', 'Fonts', `${families[name][variant]}.ttf`),
        `/usr/share/fonts/truetype/dejavu/${base}${style}.ttf`,
        `/System/Library/Fonts/Supplemental/${name === 'Inter' ? 'Arial' : name}${variant === 1 ? ' Bold' : variant === 2 ? ' Italic' : variant === 3 ? ' Bold Italic' : ''}.ttf`,
      ].find((f) => fs.existsSync(f));
      if (file)
        assets.push({
          id: `system-${name.replace(/ /g, '-')}-${variant}`,
          name,
          weight: variant % 2 ? 700 : 400,
          italic: variant >= 2,
          data: fs.readFileSync(file).toString('base64'),
        });
    }
    cache.set(name, assets);
    return assets;
  });
}
