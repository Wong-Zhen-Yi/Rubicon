import { mediaInfo } from '../catalog.ts';
import type { UpscalePreset, UpscaleTarget } from '../config.ts';
import type { ItemRow } from '../db.ts';
import type { EncoderNeeds } from '../encoders.ts';
import type { TranscodeRequest } from '../ffmpeg.ts';
import { HttpError } from '../http.ts';

// How to play an item: as it is, repackaged or converted. Nothing here reads a file or starts ffmpeg.

export const DIRECT_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm' };
const WEBM_VIDEO = new Set(['vp8', 'vp9', 'av1']);
const WEBM_AUDIO = new Set(['opus', 'vorbis']);
/** Codecs Apple's native HLS fMP4 player reliably decodes when stream-copied. */
const HLS_NATIVE_VIDEO = new Set(['h264', 'hevc']);
const HLS_NATIVE_AUDIO = new Set(['aac', 'ac3', 'eac3']);
/**
 * Codecs MSE fMP4 can stream-copy when the browser listed them in `vc`.
 * H.264 is universal; HEVC, VP9 and AV1 are widely supported in modern desktop/mobile browsers.
 * The client still gates copy with its own capability probe, so unsupported browsers keep re-encoding.
 */
const HLS_MSE_VIDEO = new Set(['h264', 'hevc', 'vp9', 'av1']);
const HLS_MSE_AUDIO = new Set(['aac']);

export type PlayTransport = 'direct' | 'hls-native' | 'hls-mse' | 'progressive';
export type PlayWork = 'direct' | 'remux' | 'audioConvert' | 'videoConvert';
export type PlayReason =
  | 'container'
  | 'videoCodec'
  | 'audioCodec'
  | 'maxHeight'
  | 'burnSubtitles'
  | 'upscale'
  | 'hev1Tag'
  | 'nonFirstAudio'
  | 'forced'
  | 'transportStreamSeek'
  | 'audioSync';

const BITRATE_BY_HEIGHT: [number, number][] = [
  [2160, 20000], [1440, 12000], [1080, 8000], [720, 4000], [480, 1800], [360, 1000], [0, 700],
];

export interface UpscaleDecisionOptions {
  enabled: boolean;
  preset?: UpscalePreset;
  target?: UpscaleTarget;
}

/**
 * Decide how a client should play an item. The client describes what it can decode:
 *   format        conversion output, MP4 by default
 *   vc / ac       codecs it plays (e.g. "h264,hevc" / "aac,mp3,opus")
 *   containers    containers it plays directly (e.g. "mp4,webm")
 *   audio / burn  chosen audio stream index / picture subtitle to burn in
 *   maxHeight, start, forceTranscode
 * `upscale` says that upscaling is turned on and this computer can do it (or passes preset/target).
 * The same inputs always give the same decision, so /plan and /transcode agree.
 */
export function decide(
  item: ItemRow,
  q: URLSearchParams,
  hlsMode: 'native' | 'mse',
  upscale: boolean | UpscaleDecisionOptions,
) {
  const upscaleEnabled = typeof upscale === 'boolean' ? upscale : upscale.enabled;
  const upscalePreset: UpscalePreset = typeof upscale === 'boolean' ? 'balanced' : (upscale.preset ?? 'balanced');
  const upscaleTarget: UpscaleTarget = typeof upscale === 'boolean' ? 1080 : (upscale.target ?? 1080);

  const info = mediaInfo(item);
  const start = clamp(Number(q.get('start')) || 0, 0, Math.max(0, (item.duration ?? 0) - 1));
  const rawMaxHeight = Number(q.get('maxHeight'));
  const defaultMaxHeight = upscaleEnabled ? Math.max(1080, upscaleTarget) : 1080;
  const maxHeight = clamp(Math.round(rawMaxHeight || defaultMaxHeight), 144, 4320);
  const list = (k: string, dflt: string) => new Set((q.get(k) ?? dflt).split(',').map((s) => s.trim()).filter(Boolean));
  const videoCodecs = list('vc', 'h264');
  const audioCodecs = list('ac', 'aac,mp3');
  const containers = list('containers', '');
  const force = q.get('forceTranscode') === '1';
  const f = q.get('format');
  const format: TranscodeRequest['format'] = f === 'webm' || f === 'hls' ? f : 'mp4';

  const defaultAudio = info.audio.find((a) => a.default) ?? info.audio[0];
  const audioIdx = q.get('audio') ? Number(q.get('audio')) : null;
  const audio = audioIdx !== null ? info.audio.find((a) => a.index === audioIdx) : defaultAudio;
  if (audioIdx !== null && !audio) throw new HttpError(400, 'That audio track does not exist.');

  const burnKey = q.get('burn');
  const burn = burnKey ? info.subtitles.find((s) => s.key === burnKey && s.kind === 'bitmap' && !s.external) : undefined;
  if (burnKey && !burn) throw new HttpError(400, 'Only embedded picture-based subtitles can be burned in.');

  const v = info.video;
  if (!v) throw new HttpError(415, 'This file has no video stream.', 'UNSUPPORTED_MEDIA');
  const h264UnsupportedPixFmt =
    v.codec === 'h264' &&
    ((!!v.pixFmt && !/^yuvj?420p$/.test(v.pixFmt)) || (!!v.profile && /\b(10|4:2:2|4:4:4|422|444)\b/i.test(v.profile)));
  const videoOk = !!v.codec && videoCodecs.has(v.codec) && (v.height ?? 0) <= maxHeight && !h264UnsupportedPixFmt;
  const audioOk = !audio || (!!audio.codec && audioCodecs.has(audio.codec));

  const boxH = Math.min(upscaleTarget, maxHeight);
  const boxW = Math.round((boxH * 16) / 9);
  const upscaleTo =
    upscaleEnabled &&
    v.width &&
    v.height &&
    v.width < boxW &&
    v.height < boxH
      ? { width: boxW, height: boxH }
      : null;

  // Direct play streams the file untouched. Browsers ignore extra audio tracks, so only the first one qualifies.
  // Apple/mobile browsers also reject HEVC MP4s tagged as hev1 rather than hvc1; remuxing adds the hvc1 tag.
  const container = item.container ?? '';
  const hevcDirectUnsafe = v.codec === 'hevc' && v.codecTag?.toLowerCase() === 'hev1';
  const directContainer =
    (['mp4', 'm4v', 'mov'].includes(container) && containers.has('mp4') && !hevcDirectUnsafe) ||
    (container === 'webm' && containers.has('webm') && WEBM_VIDEO.has(v.codec ?? ''));
  const directAudio = !audio || audio.index === info.audio[0]?.index;
  const direct = !force && !burn && !upscaleTo && directContainer && videoOk && audioOk && directAudio;

  const hlsVideoAllowed = hlsMode === 'mse' ? HLS_MSE_VIDEO : HLS_NATIVE_VIDEO;
  const hlsAudioAllowed = hlsMode === 'mse' ? HLS_MSE_AUDIO : HLS_NATIVE_AUDIO;
  // Transport streams can seek into the middle of a GOP. Video copy then waits for
  // the next keyframe while audio starts at the seek point.
  const transportStreamSeek = start > 0 && ['ts', 'm2ts', 'mts'].includes(container);
  const copyVideo = !force && !burn && !upscaleTo && videoOk && !transportStreamSeek
    && (format !== 'webm' || WEBM_VIDEO.has(v.codec ?? ''))
    && (format !== 'hls' || hlsVideoAllowed.has(v.codec ?? ''));
  // With input seeking, copied audio keeps keyframe preroll that encoded video discards.
  const copyAudio = !force && audioOk && (!audio || !start || copyVideo)
    && (format !== 'webm' || !audio || WEBM_AUDIO.has(audio.codec ?? ''))
    && (format !== 'hls' || !audio || hlsAudioAllowed.has(audio.codec ?? ''));
  const baseTarget = Math.min(maxHeight, v.height ?? maxHeight);
  const baseVideoKbps = BITRATE_BY_HEIGHT.find(([h]) => baseTarget >= h)![1];
  const target = upscaleTo ? boxH : baseTarget;
  const targetKbps = BITRATE_BY_HEIGHT.find(([h]) => target >= h)![1];
  const videoKbps = upscaleTo ? Math.round(targetKbps * 1.15) : targetKbps;
  const hdrTonemap = !copyVideo && !!v.hdr;
  const work: PlayWork = direct ? 'direct' : copyVideo && copyAudio ? 'remux' : copyVideo ? 'audioConvert' : 'videoConvert';
  const reasons: PlayReason[] = [];
  if (!direct) {
    if (force) reasons.push('forced');
    if (burn) reasons.push('burnSubtitles');
    if (upscaleTo) reasons.push('upscale');
    if (hevcDirectUnsafe) reasons.push('hev1Tag');
    else if (!directContainer) reasons.push('container');
    if ((v.height ?? 0) > maxHeight) reasons.push('maxHeight');
    if (!v.codec || !videoCodecs.has(v.codec) || h264UnsupportedPixFmt) reasons.push('videoCodec');
    if (transportStreamSeek) reasons.push('transportStreamSeek');
    if (!copyVideo && videoOk && !force && !burn && !upscaleTo && !transportStreamSeek && !reasons.includes('videoCodec')) {
      reasons.push('videoCodec');
    }
    if (!audioOk) reasons.push('audioCodec');
    if (!directAudio) reasons.push('nonFirstAudio');
    if (audio && !copyAudio && audioOk && !force) {
      if (!copyVideo && start > 0) reasons.push('audioSync');
      else if (!reasons.includes('audioCodec')) reasons.push('audioCodec');
    }
  }
  const needs: EncoderNeeds = {
    codec: format === 'webm' ? 'vp8' : 'h264',
    ...outputSize(v, { maxHeight, upscaleTo }),
    tenBit: is10Bit(v.pixFmt),
    hdrTonemap,
    burnSubtitles: !!burn,
    upscale: !!upscaleTo,
  };
  return {
    needs, direct, work, reasons, format, start, copyVideo, copyAudio, maxHeight, videoKbps, baseVideoKbps,
    upscaleTo, upscalePreset, hdrTonemap,
    videoStream: v.index,
    audioStream: audio?.index ?? null,
    burnSubtitle: burn ? Number(burn.key.slice(1)) : null,
    hevcTag: copyVideo && v.codec === 'hevc',
    aacAdtsToAsc: copyAudio && format !== 'webm' && audio?.codec === 'aac',
    hasAudio: !!audio,
    width: v.width,
    height: v.height,
    videoCodec: v.codec ?? null,
  };
}

export type Decision = ReturnType<typeof decide>;

export interface TranscodeRequestExtra {
  shaderCacheDir?: string | null;
  shadersAvailable?: boolean;
}

/** The conversion a decision calls for, starting at `start` seconds. */
export function transcodeRequest(
  item: ItemRow,
  d: Decision,
  start: number,
  hlsDir?: string,
  extra?: TranscodeRequestExtra,
): TranscodeRequest {
  return {
    input: item.path,
    format: d.format,
    hlsDir,
    start,
    videoStream: d.videoStream,
    audioStream: d.audioStream,
    burnSubtitle: d.burnSubtitle,
    copyVideo: d.copyVideo,
    copyAudio: d.copyAudio,
    maxHeight: d.maxHeight,
    videoKbps: d.videoKbps,
    baseVideoKbps: d.baseVideoKbps,
    hevcTag: d.hevcTag,
    aacAdtsToAsc: d.aacAdtsToAsc,
    upscaleTo: d.upscaleTo,
    upscalePreset: d.upscalePreset,
    shaderCacheDir: extra?.shaderCacheDir,
    shadersAvailable: extra?.shadersAvailable,
    hdrTonemap: d.hdrTonemap,
    needs: d.needs,
  };
}

/** The size a picture has once converted: shrunk to fit `maxHeight`, or enlarged to fit the upscale box. */
export function outputSize(
  v: { width: number | null; height: number | null },
  req: Pick<TranscodeRequest, 'maxHeight' | 'upscaleTo'>,
): { width: number | null; height: number | null } {
  if (!v.width || !v.height) return { width: null, height: null };
  if (req.upscaleTo) {
    const scale = Math.min(req.upscaleTo.width / v.width, req.upscaleTo.height / v.height);
    return { width: Math.max(2, Math.floor((v.width * scale) / 2) * 2), height: Math.max(2, Math.floor((v.height * scale) / 2) * 2) };
  }
  const h = Math.min(v.height, req.maxHeight);
  return { width: Math.max(2, Math.round((v.width * h) / v.height / 2) * 2), height: Math.max(2, Math.floor(h / 2) * 2) };
}

/** Whether an ffmpeg pixel format has more than 8 bits per channel (yuv420p10le, p010le, gbrp12be). */
function is10Bit(pixFmt: string | null): boolean {
  return /(p|gray)0?1[0246](le|be)?$/.test(pixFmt ?? '');
}

function clamp(n: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Fallback MIME for MSE before the init segment is parsed. When video is stream-copied, match the
 * source codec so a failed init parse does not open an H.264 SourceBuffer for AV1/VP9/HEVC.
 * Re-encodes always land on H.264 (or VP8 for WebM).
 */
export function sessionMimeType(d: { format: string; copyVideo: boolean; hasAudio: boolean; videoCodec: string | null }) {
  if (d.format === 'webm') return 'video/webm; codecs="vp8, opus"';
  const video = d.copyVideo
    ? ({ av1: 'av01.0.08M.08', vp9: 'vp09.00.40.08', hevc: 'hvc1.1.6.L120.90' } as Record<string, string>)[d.videoCodec ?? '']
      ?? 'avc1.640029'
    : 'avc1.640029';
  return d.hasAudio ? `video/mp4; codecs="${video}, mp4a.40.2"` : `video/mp4; codecs="${video}"`;
}
