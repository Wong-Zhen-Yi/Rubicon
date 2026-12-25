export type MeterChannel = { peak: number; rms: number; maxPeak: number; clipped: boolean };
export type MeterFrame = { channels: [MeterChannel, MeterChannel] };

export function silentMeterFrame(): MeterFrame {
  return {
    channels: [
      { peak: 0, rms: 0, maxPeak: 0, clipped: false },
      { peak: 0, rms: 0, maxPeak: 0, clipped: false },
    ],
  };
}

export function amplitudeToDb(amplitude: number) {
  return amplitude > 0 && Number.isFinite(amplitude) ? 20 * Math.log10(amplitude) : -Infinity;
}

export function meterPercent(amplitude: number) {
  return Math.max(0, Math.min(100, ((amplitudeToDb(amplitude) + 60) / 60) * 100));
}

export function formatDb(amplitude: number) {
  const db = amplitudeToDb(amplitude);
  return Number.isFinite(db) ? `${db > 0 ? '+' : ''}${db.toFixed(1)}` : '−∞';
}
