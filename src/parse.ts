import path from 'node:path';

export const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.webm', '.ts', '.m2ts', '.mts',
  '.mpg', '.mpeg', '.flv', '.ogv', '.3gp', '.vob', '.divx',
]);
export const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub']);
export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];

// Release-name noise that marks the end of a title.
const JUNK = new RegExp(
  '\\b(' +
    [
      '2160p', '1080p', '1080i', '720p', '576p', '480p', '4k', 'uhd', 'hdr10?', 'dv', 'dolby[ .]?vision',
      'bluray', 'blu-ray', 'bdrip', 'brrip', 'webrip', 'web-?dl', 'web', 'hdtv', 'dvdrip', 'dvd', 'hdrip', 'remux',
      'x264', 'x265', 'h\\.?264', 'h\\.?265', 'hevc', 'avc', 'xvid', 'divx', 'av1', '10bit',
      'aac', 'ac3', 'dts', 'ddp?5\\.1', 'atmos', 'truehd', 'flac',
      'proper', 'repack', 'extended', 'unrated', 'remastered', 'imax', 'multi', 'subbed', 'dubbed',
    ].join('|') +
    ')\\b',
  'i',
);

export interface MovieInfo {
  title: string;
  year: number | null;
}

export interface EpisodeInfo {
  series: string | null;
  season: number | null;
  episode: number | null;
  episodeTitle: string | null;
  year: number | null;
}

/** "The.Matrix.1999.1080p.BluRay.x264" -> "The Matrix 1999 1080p BluRay x264" */
function despace(s: string) {
  return s
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Remove bracketed release-group tags like "[YTS.MX]" and trailing junk; keep "(1999)". */
function stripNoise(s: string) {
  let out = s.replace(/\[((?:19|20)\d{2})\]/g, '($1)').replace(/\[[^\]]*\]/g, ' ').replace(/\{[^}]*\}/g, ' ');
  const junk = JUNK.exec(out);
  if (junk && junk.index > 0) out = out.slice(0, junk.index);
  return despace(out.replace(/[-–\s]+$/, ''));
}

export function cleanTitle(s: string) {
  return despace(s)
    .replace(/\s*[-–:]\s*$/, '')
    .replace(/^\s*[-–:]\s*/, '')
    .trim();
}

export function parseMovieName(name: string): MovieInfo {
  return parseTitleAndYear(stripExt(name));
}

export function parseTitleAndYear(name: string): MovieInfo {
  const base = stripNoise(despace(name));
  // A plausible year that is not the very start of the title ("2001 A Space Odyssey 1968").
  const re = /(?:^|[\s(\[])((?:19|20)\d{2})(?:[\s)\]]|$)/g;
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((match = re.exec(base))) {
    if (match.index > 0) last = match;
    re.lastIndex = match.index + 1;
  }
  if (last) {
    const title = cleanTitle(base.slice(0, last.index).replace(/[(\[]\s*$/, ''));
    if (title) return { title, year: Number(last[1]) };
  }
  return { title: cleanTitle(base.replace(/[()]/g, ' ')) || name, year: null };
}

export function parseEpisodeName(name: string): EpisodeInfo {
  const base = despace(stripExt(name).replace(/\[[^\]]*\]/g, ' '));
  const patterns: RegExp[] = [
    /\bS(\d{1,3})\s?E(\d{1,4})(?:\s?-?\s?E\d{1,4}|-\d{1,4})*\b/i, // S01E02, S01E02E03, S01E02-03
    /\b(\d{1,2})x(\d{1,3})\b/i, // 1x02
    /\bSeason\s?(\d{1,3})\s?Episode\s?(\d{1,4})\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(base);
    if (!m) continue;
    const before = stripNoise(base.slice(0, m.index));
    const after = stripNoise(base.slice(m.index + m[0].length));
    const yearMatch = /\(?((?:19|20)\d{2})\)?\s*$/.exec(before);
    const series = cleanTitle(yearMatch ? before.slice(0, yearMatch.index) : before) || null;
    return {
      series,
      season: Number(m[1]),
      episode: Number(m[2]),
      episodeTitle: cleanTitle(after) || null,
      year: yearMatch ? Number(yearMatch[1]) : null,
    };
  }
  // "Episode 5", "E05", "Ep 5" with no season.
  const ep = /\b(?:Episode|Ep|E)\s?(\d{1,4})\b/i.exec(base);
  if (ep) {
    return {
      series: cleanTitle(stripNoise(base.slice(0, ep.index))) || null,
      season: null,
      episode: Number(ep[1]),
      episodeTitle: cleanTitle(stripNoise(base.slice(ep.index + ep[0].length))) || null,
      year: null,
    };
  }
  // "05 - Title" or "05.mkv"
  const lead = /^(\d{1,3})(?:\s*[-.]\s*|\s+|$)(.*)$/.exec(base);
  if (lead) {
    return { series: null, season: null, episode: Number(lead[1]), episodeTitle: cleanTitle(stripNoise(lead[2])) || null, year: null };
  }
  return { series: null, season: null, episode: null, episodeTitle: cleanTitle(stripNoise(base)) || null, year: null };
}

/** "Season 02", "S2", "Series 3", "Specials" -> season number. */
export function parseSeasonFolder(name: string): number | null {
  if (/^specials?$/i.test(name.trim())) return 0;
  const m = /^(?:season|series|staffel|saison|temporada|s)\s*(\d{1,3})\b/i.exec(name.trim());
  return m ? Number(m[1]) : null;
}

/** Sort key: lowercase, leading article removed, numbers padded so "Part 10" sorts after "Part 9". */
export function sortTitle(title: string) {
  return title
    .toLowerCase()
    .replace(/^(the|a|an)\s+/, '')
    .replace(/\d+/g, (d) => d.padStart(6, '0'))
    .trim();
}

export function stripExt(name: string) {
  const ext = path.extname(name);
  return ext ? name.slice(0, -ext.length) : name;
}

/** Subtitle language from "Movie.en.srt", "Movie.eng.forced.srt" etc. */
export function subtitleLanguage(videoBase: string, subFile: string): { lang: string | null; forced: boolean } {
  const rest = stripExt(subFile).slice(videoBase.length).replace(/^[._\s-]+/, '');
  const parts = rest.split(/[._\s-]+/).filter(Boolean).map((p) => p.toLowerCase());
  const forced = parts.includes('forced');
  const lang = parts.find((p) => /^[a-z]{2,3}$/.test(p) && p !== 'sdh') ?? null;
  return { lang, forced };
}

/** Derive catalog metadata from the filename and its folders within one library. */
export function describeVideo(kind: 'movie' | 'tv', root: string, file: string) {
  const name = path.basename(file);
  const dirs = path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean);
  if (kind === 'movie') {
    let info = parseMovieName(name);
    if (dirs.length) {
      const parent = parseTitleAndYear(dirs[dirs.length - 1]);
      if (parent.year && (!info.year || info.year === parent.year)) info = parent;
    }
    return { ...info, group: null, show: null, season: null, episode: null };
  }

  const info = parseEpisodeName(name);
  const seriesFolder = dirs.find((folder) => parseSeasonFolder(folder) === null);
  const parsed = seriesFolder ? parseTitleAndYear(seriesFolder) : null;
  const show = parsed?.title || info.series || cleanTitle(stripExt(name));
  const year = parsed?.year ?? info.year;
  const seasonFolder = dirs.map(parseSeasonFolder).findLast((n) => n !== null);
  const group = seriesFolder ?? show.toLowerCase() + '|' + (year ?? '');
  const title = info.episodeTitle && sortTitle(info.episodeTitle) !== sortTitle(show) ? info.episodeTitle
    : info.episode === null ? stripExt(name) : 'Episode ' + info.episode;
  return { title, year, group, show, season: info.season ?? seasonFolder ?? 1, episode: info.episode };
}
