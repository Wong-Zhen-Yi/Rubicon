export type CaptionCue = {
  start: number;
  duration: number;
  text: string;
  words?: { text: string; start: number; end: number }[];
};
function timestamp(s: string) {
  const parts = s.trim().replace(',', '.').split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n)) || parts.length < 2 || parts.length > 3)
    throw Error('Invalid caption timestamp.');
  return parts.reduce((seconds, n) => seconds * 60 + n, 0);
}
export function parseCaptions(source: string): CaptionCue[] {
  if (source.trim().startsWith('[')) return JSON.parse(source) as CaptionCue[];
  const cues: CaptionCue[] = [];
  for (const block of source
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    .split(/\n\s*\n/)) {
    const lines = block.split('\n'),
      timing = lines.findIndex((line) => line.includes('-->'));
    if (timing < 0) continue;
    const [from, to] = lines[timing].split('-->');
    const start = timestamp(from),
      end = timestamp(to.trim().split(/\s/)[0]);
    const text = lines
      .slice(timing + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (text && end > start) cues.push({ start, duration: end - start, text });
    else throw Error('Captions must have text and an end after their start.');
  }
  if (!cues.length) throw Error('No captions found. Choose an SRT, WebVTT, or caption JSON file.');
  return cues;
}
const formatTime = (seconds: number) => {
  const ms = Math.round(seconds * 1000);
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};
export function captionsToSrt(cues: CaptionCue[]) {
  return cues
    .sort((a, b) => a.start - b.start)
    .map(
      (cue, i) =>
        `${i + 1}\n${formatTime(cue.start)} --> ${formatTime(cue.start + cue.duration)}\n${cue.text}\n`
    )
    .join('\n');
}
