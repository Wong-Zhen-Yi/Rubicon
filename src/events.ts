import type { Ctx } from './http.ts';
import { ready, watch, type WatchState } from './contracts/events.ts';

const HEARTBEAT_MS = 25_000;
/** A client that stops reading is cut off once this much is waiting for it. It reconnects when it can. */
const MAX_BACKLOG_BYTES = 1 << 20;

/** Tells every open page about watch-state changes as they happen, using server-sent events. */
export class WatchEvents {
  private streams = new Set<Ctx>();
  private heartbeat?: NodeJS.Timeout;
  private stillPaired: (ctx: Ctx) => boolean;
  private heartbeatMs: number;
  private shown: (ctx: Ctx, items: WatchState[]) => WatchState[];

  /**
   * `stillPaired` must not count as the device being used: an open page alone doesn't keep a device paired.
   * `shown` picks the changes a stream's device may hear about (none from folders it hasn't unlocked).
   */
  constructor(stillPaired: (ctx: Ctx) => boolean, heartbeatMs = HEARTBEAT_MS, shown: (ctx: Ctx, items: WatchState[]) => WatchState[] = (_, items) => items) {
    this.stillPaired = stillPaired;
    this.heartbeatMs = heartbeatMs;
    this.shown = shown;
  }

  /**
   * Answers a request with a stream that stays open. `missed` is what changed since the client was last connected.
   * `addJobs`, given only for a client that may see build jobs, starts sending them on the open stream.
   */
  open(ctx: Ctx, at: number, missed: WatchState[], addJobs?: (ctx: Ctx) => void) {
    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no', // Reverse proxies would otherwise hold events back.
    });
    if (ctx.req.method === 'HEAD') return void ctx.res.end();
    ctx.keepOpen();
    this.streams.add(ctx);
    ctx.res.on('close', () => {
      this.streams.delete(ctx);
      if (!this.streams.size) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
      }
    });
    ctx.res.on('error', () => ctx.res.destroy());
    this.heartbeat ??= setInterval(() => this.beat(), this.heartbeatMs).unref();
    ctx.res.write(`retry: 5000\n${message('ready', at, ready.check(addJobs ? { at, jobs: true } : { at }, 'ready'))}`);
    if (missed.length) ctx.res.write(message('watch', at, watch.check({ items: missed }, 'watch')));
    addJobs?.(ctx);
  }

  publish(items: WatchState[], cursor?: number) {
    if (!items.length || !this.streams.size) return;
    const id = cursor ?? items[0].updatedAt;
    const all = message('watch', id, watch.check({ items }, 'watch'));
    for (const ctx of this.streams) {
      const shown = this.shown(ctx, items);
      if (shown.length) this.write(ctx, shown.length === items.length ? all : message('watch', id, watch.check({ items: shown }, 'watch')));
    }
  }

  /** Ends the streams of a device that was just unpaired. */
  closeOwner(token: string) {
    for (const ctx of this.streams) if (ctx.device && ctx.token === token) ctx.res.destroy();
  }

  private beat() {
    for (const ctx of this.streams) if (!this.stillPaired(ctx)) ctx.res.destroy();
    this.send(':\n\n');
  }

  private send(text: string) {
    for (const ctx of this.streams) this.write(ctx, text);
  }

  private write(ctx: Ctx, text: string) {
    if (ctx.res.destroyed) return;
    if (ctx.res.writableLength > MAX_BACKLOG_BYTES) ctx.res.destroy();
    else ctx.res.write(text);
  }
}

function message(event: string, id: number, data: unknown) {
  return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
