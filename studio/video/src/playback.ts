import { useSyncExternalStore } from 'react';

type Listener = () => void;

class PlaybackStore {
  private _time = 1.6;
  private _playing = false;
  private _shuttleRate = 1;
  private timeListeners = new Set<Listener>();
  private stateListeners = new Set<Listener>();

  get time() {
    return this._time;
  }
  get playing() {
    return this._playing;
  }
  get shuttleRate() {
    return this._shuttleRate;
  }

  setTime(next: number) {
    if (!Number.isFinite(next)) return;
    const clamped = Math.max(0, next);
    if (clamped === this._time) return;
    this._time = clamped;
    for (const l of this.timeListeners) l();
  }

  setPlaying(next: boolean) {
    if (next === this._playing) return;
    this._playing = next;
    if (!next) this._shuttleRate = 1;
    for (const l of this.stateListeners) l();
  }

  setShuttleRate(rate: number) {
    if (rate === this._shuttleRate && this._playing === (rate !== 0)) return;
    this._shuttleRate = rate === 0 ? 1 : rate;
    this._playing = rate !== 0;
    for (const l of this.stateListeners) l();
  }

  subscribeTime = (listener: Listener) => {
    this.timeListeners.add(listener);
    return () => {
      this.timeListeners.delete(listener);
    };
  };

  subscribeState = (listener: Listener) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };
}

export const playback = new PlaybackStore();

export function usePlaybackTime() {
  return useSyncExternalStore(playback.subscribeTime, () => playback.time);
}

export function usePlaybackPlaying() {
  return useSyncExternalStore(playback.subscribeState, () => playback.playing);
}

export function useShuttleRate() {
  return useSyncExternalStore(playback.subscribeState, () => playback.shuttleRate);
}

export interface PlaybackStepInput {
  time: number;
  now: number;
  previous: number;
  shuttleRate: number;
  duration: number;
  inPoint?: number | null;
  outPoint?: number | null;
}

export interface PlaybackStepResult {
  time: number;
  playing: boolean;
}

export function stepPlayback({
  time,
  now,
  previous,
  shuttleRate,
  duration,
  inPoint,
  outPoint,
}: PlaybackStepInput): PlaybackStepResult {
  const dt = Math.max(0, (now - previous) / 1000);
  const elapsed = dt * shuttleRate;
  const rangeStart = inPoint ?? 0;
  const rangeEnd = outPoint ?? duration;
  const next = time + elapsed;
  if (shuttleRate >= 0 && next >= rangeEnd) {
    if (inPoint != null || outPoint != null) {
      return { time: rangeStart, playing: true };
    }
    return { time: duration, playing: false };
  }
  if (shuttleRate < 0 && next <= 0) {
    return { time: 0, playing: false };
  }
  return { time: Math.max(0, next), playing: true };
}
