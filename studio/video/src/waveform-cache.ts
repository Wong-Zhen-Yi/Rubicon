import type { Media } from '../shared/model';
import { mediaUrl } from './api';

type Detail = NonNullable<Media['waveformDetail']>;

// Keep buffers out of React state. Clips retain only their small, visible SVG paths.
export class WaveformCache {
  private buffers = new Map<string, Uint8Array>();
  private pending = new Map<string, Promise<Uint8Array>>();
  private controller = new AbortController();
  private bytes = 0;

  constructor(
    private limit = 64 * 1024 * 1024,
    private fetcher: typeof fetch = (...args) => fetch(...args)
  ) {}

  load(detail: Detail): Promise<Uint8Array> {
    // React can reconnect an effect immediately after cleaning it up in StrictMode.
    if (this.controller.signal.aborted) this.controller = new AbortController();
    const signal = this.controller.signal;
    const key = detail.file;
    const cached = this.buffers.get(key);
    if (cached) {
      this.buffers.delete(key);
      this.buffers.set(key, cached);
      return Promise.resolve(cached);
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request = this.fetcher(mediaUrl(key), { signal })
      .then(async (response) => {
        if (!response.ok) throw Error('Waveform unavailable');
        const values = new Uint8Array(await response.arrayBuffer());
        if (values.length !== detail.samples) throw Error('Incomplete waveform');
        if (signal.aborted) throw Error('Waveform cache closed');
        if (values.byteLength <= this.limit) {
          while (this.bytes + values.byteLength > this.limit) {
            const oldest = this.buffers.keys().next().value!;
            this.bytes -= this.buffers.get(oldest)!.byteLength;
            this.buffers.delete(oldest);
          }
          this.buffers.set(key, values);
          this.bytes += values.byteLength;
        }
        return values;
      })
      .finally(() => {
        if (this.pending.get(key) === request) this.pending.delete(key);
      });
    this.pending.set(key, request);
    return request;
  }

  dispose() {
    this.controller.abort();
    this.buffers.clear();
    this.pending.clear();
    this.bytes = 0;
  }
}
