import { HLS_SEGMENT_SECONDS } from '../ffmpeg.ts';

/**
 * Normalize an ffmpeg HLS playlist for playback. When old watched segments have been pruned on a long
 * stream, strips them from the front, bumps EXT-X-MEDIA-SEQUENCE, and drops PLAYLIST-TYPE:EVENT so
 * the playlist stays valid RFC 8216 across multi-hour playback. Segments after listThrough are left out
 * (and with them EXT-X-ENDLIST) until the player gets closer.
 */
export function formatHlsPlaylist(raw: string, opts: { copyVideo: boolean; prunedThrough: number; listThrough?: number }): string {
  let text = raw.replace(/\r\n/g, '\n');
  if (opts.listThrough !== undefined) text = listSegmentsThrough(text, opts.listThrough);
  if (!text.includes('#EXT-X-ENDLIST')) {
    const minTarget = opts.copyVideo ? 12 : HLS_SEGMENT_SECONDS + 2;
    text = text.replace(/#EXT-X-TARGETDURATION:(\d+)/, (_, n) => `#EXT-X-TARGETDURATION:${Math.max(Number(n), minTarget)}`);
  }
  if (opts.prunedThrough >= 0) {
    const lines = text.split('\n');
    const header: string[] = [];
    const body: string[] = [];
    let pending: string[] = [];
    let inBody = false;
    let firstKeptIdx: number | null = null;
    for (const line of lines) {
      if (line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
        inBody = true;
        pending.push(line);
      } else if (inBody && line && !line.startsWith('#')) {
        const m = /^seg(\d{5})\.m4s$/.exec(line.trim());
        const idx = m ? Number(m[1]) : Infinity;
        if (idx > opts.prunedThrough) {
          if (firstKeptIdx === null && Number.isFinite(idx)) firstKeptIdx = idx;
          body.push(...pending, line);
        }
        pending = [];
      } else if (inBody && line === '#EXT-X-ENDLIST') {
        body.push(line);
      } else if (!inBody) {
        if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) continue;
        header.push(line);
      }
    }
    const seq = firstKeptIdx ?? (opts.prunedThrough + 1);
    const outHeader = header.map((l) => (l.startsWith('#EXT-X-MEDIA-SEQUENCE:') ? `#EXT-X-MEDIA-SEQUENCE:${seq}` : l));
    if (!outHeader.some((l) => l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))) {
      outHeader.push(`#EXT-X-MEDIA-SEQUENCE:${seq}`);
    }
    text = [...outHeader, ...body, ''].join('\n');
  }
  if (!text.includes('#EXT-X-START:')) {
    text = text.replace(/^#EXTM3U\n/, '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0\n');
  }
  return text;
}

/** Drop segments numbered after `last`, with their tags. A playlist cut short is no longer complete, so it loses EXT-X-ENDLIST. */
function listSegmentsThrough(text: string, last: number): string {
  const out: string[] = [];
  let pending: string[] = [];
  let cut = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-DISCONTINUITY') || line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      pending.push(line);
    } else if (pending.length && line && !line.startsWith('#')) {
      const m = /^seg(\d{5})\.m4s$/.exec(line.trim());
      if (cut || (m && Number(m[1]) > last)) cut = true;
      else out.push(...pending, line);
      pending = [];
    } else if (line === '#EXT-X-ENDLIST' && cut) {
      continue;
    } else {
      out.push(...pending, line);
      pending = [];
    }
  }
  return out.join('\n');
}
