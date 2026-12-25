import { useEffect, useRef } from 'react';
import { animatedClip, renderText } from '../shared/text';
import { blendTransition } from '../shared/transitions';
import {
  clipOpacity,
  type Clip,
  type Media,
  type Project,
  type TransitionEdge,
} from '../shared/model';
import { mediaUrl } from './api';
import type { EmbeddedFont } from '../shared/fonts';

export default function TransitionPreview({
  project,
  edge,
  time,
  frame,
  fonts,
}: {
  project: Project;
  edge: TransitionEdge;
  time: number;
  frame: React.RefObject<HTMLDivElement | null>;
  fonts: EmbeddedFont[];
}) {
  const canvas = useRef<HTMLCanvasElement>(null),
    mask = useRef<HTMLVideoElement>(null),
    scratchA = useRef<HTMLCanvasElement | null>(null),
    scratchB = useRef<HTMLCanvasElement | null>(null),
    scratchMask = useRef<HTMLCanvasElement | null>(null);
  const a = project.clips.find((c) => c.id === edge.fromId)!,
    b = project.clips.find((c) => c.id === edge.toId)!;
  const start = a.start + a.duration - edge.duration;
  const maskMedia = project.media.find((m) => m.id === edge.maskMediaId);
  useEffect(() => {
    let cancelled = false,
      animation = 0;
    const draw = () => {
      const el = canvas.current,
        root = frame.current;
      if (!el || !root || cancelled) return;
      const width = Math.max(2, Math.round(root.clientWidth)),
        height = Math.max(2, Math.round(root.clientHeight));
      el.width = width;
      el.height = height;
      const getBuffer = (slot: React.MutableRefObject<HTMLCanvasElement | null>) => {
        const buffer = (slot.current ??= document.createElement('canvas'));
        if (buffer.width !== width) buffer.width = width;
        if (buffer.height !== height) buffer.height = height;
        const ctx = buffer.getContext('2d', { willReadFrequently: true })!;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.clearRect(0, 0, width, height);
        return ctx;
      };
      const render = (clip: Clip, slot: React.MutableRefObject<HTMLCanvasElement | null>) => {
        const layer = root.querySelector(`[data-clip-id="${clip.id}"]`);
        const source = layer?.querySelector('video, img') as
          HTMLVideoElement | HTMLImageElement | null;
        if (
          !source ||
          (source instanceof HTMLImageElement
            ? !source.complete || !source.naturalWidth
            : source.readyState < 2 || source.seeking)
        )
          return null;
        const ctx = getBuffer(slot);
        const c = animatedClip(clip, time),
          media = project.media.find((m) => m.id === c.mediaId);
        ctx.translate((width * c.x) / 100, (height * c.y) / 100);
        ctx.rotate((c.rotation * Math.PI) / 180);
        ctx.scale(c.scale / 100, c.scale / 100);
        ctx.globalAlpha = clipOpacity(c, time) * c.keyOpacity;
        if (c.kind === 'text') {
          const title = renderText(c, time, project.settings.width, fonts);
          const tw = (title.width / project.settings.width) * width,
            th = (title.height / project.settings.height) * height;
          ctx.drawImage(source, -tw / 2, -th / 2, tw, th);
        } else {
          drawMedia(ctx, source, c, media, width, height);
        }
        const pixels = ctx.getImageData(0, 0, width, height).data;
        if (c.kind !== 'text') {
          const cr = 0.2126,
            cg = 0.7152,
            cb = 0.0722;
          for (let i = 0; i < pixels.length; i += 4) {
            const luminance = pixels[i] * cr + pixels[i + 1] * cg + pixels[i + 2] * cb;
            for (let ch = 0; ch < 3; ch++)
              pixels[i + ch] =
                (luminance + (pixels[i + ch] - luminance) * c.saturation) * c.contrast +
                (0.5 - 0.5 * c.contrast + c.brightness) * 255;
          }
        }
        return pixels;
      };
      const left = render(a, scratchA),
        right = render(b, scratchB);
      if (!left || !right) {
        animation = requestAnimationFrame(draw);
        return;
      }
      let maskPixels: Uint8ClampedArray | undefined;
      if (edge.effect === 'mask' && mask.current) {
        const video = mask.current,
          desired = ((time - start) / edge.duration) * (maskMedia?.duration ?? edge.duration);
        if (Math.abs(video.currentTime - desired) > 0.03 && !video.seeking)
          video.currentTime = desired;
        if (video.readyState < 2 || video.seeking) {
          animation = requestAnimationFrame(draw);
          return;
        }
        const ctx = getBuffer(scratchMask);
        ctx.drawImage(video, 0, 0, width, height);
        maskPixels = ctx.getImageData(0, 0, width, height).data;
      }
      const blended = blendTransition(
        new Uint8Array(left.buffer),
        new Uint8Array(right.buffer),
        width,
        height,
        (time - start) / edge.duration,
        edge.effect,
        maskPixels ? new Uint8Array(maskPixels.buffer) : undefined
      );
      el.getContext('2d')!.putImageData(
        new ImageData(new Uint8ClampedArray(blended.buffer as ArrayBuffer), width, height),
        0,
        0
      );
    };
    animation = requestAnimationFrame(draw);
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(animation);
      animation = requestAnimationFrame(draw);
    });
    if (frame.current) observer.observe(frame.current);
    return () => {
      cancelled = true;
      cancelAnimationFrame(animation);
      observer.disconnect();
    };
  }, [project, edge, time, frame, a, b, start, maskMedia, fonts]);
  return (
    <>
      <canvas
        ref={canvas}
        className="transition-preview"
        aria-label={`${edge.effect} transition preview`}
      />
      {maskMedia && (
        <video
          ref={mask}
          src={mediaUrl(maskMedia.file)}
          muted
          preload="auto"
          style={{ display: 'none' }}
        />
      )}
    </>
  );
}
function drawMedia(
  ctx: CanvasRenderingContext2D,
  source: HTMLImageElement | HTMLVideoElement,
  c: Clip,
  media: Media | undefined,
  width: number,
  height: number
) {
  const sw = source instanceof HTMLImageElement ? source.naturalWidth : source.videoWidth;
  const sh = source instanceof HTMLImageElement ? source.naturalHeight : source.videoHeight;
  const sx = (sw * c.cropLeft) / 100,
    sy = (sh * c.cropTop) / 100;
  const cw = sw * (1 - (c.cropLeft + c.cropRight) / 100),
    ch = sh * (1 - (c.cropTop + c.cropBottom) / 100);
  const aspect =
    ((media?.width || sw) * (1 - (c.cropLeft + c.cropRight) / 100)) /
    ((media?.height || sh) * (1 - (c.cropTop + c.cropBottom) / 100));
  const dw = Math.min(width, height * aspect),
    dh = Math.min(height, width / aspect);
  ctx.drawImage(source, sx, sy, cw, ch, -dw / 2, -dh / 2, dw, dh);
}
