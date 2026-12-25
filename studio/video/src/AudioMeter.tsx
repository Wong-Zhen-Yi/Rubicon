import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { amplitudeToDb, formatDb, meterPercent } from '../shared/decibels';
import { readAudioMeter, resetAudioMeter } from './audio';

export default function AudioMeter({
  playing,
  muted,
  projectKey,
}: {
  playing: boolean;
  muted: boolean;
  projectKey: string;
}) {
  const [reading, setReading] = useState(readAudioMeter);
  useEffect(() => {
    resetAudioMeter();
    setReading(readAudioMeter());
  }, [projectKey]);
  useEffect(() => {
    const timer = setInterval(() => setReading(readAudioMeter()), 50);
    return () => clearInterval(timer);
  }, []);
  const silent = !playing || muted;
  const channels = reading.channels.map((channel) => ({
    ...channel,
    peak: silent ? 0 : channel.peak,
    rms: silent ? 0 : channel.rms,
  }));
  const maxPeak = Math.max(...channels.map((channel) => channel.maxPeak));
  const rms = Math.sqrt(channels.reduce((sum, channel) => sum + channel.rms ** 2, 0) / 2);
  const clipped = channels.some((channel) => channel.clipped);
  return (
    <section
      className="audio-meter"
      aria-label="Live decibel meter"
      title="Digital sample peak and RMS levels of the combined preview output, after clip volumes and fades. 0 dBFS is full scale. Red indicates clipping; reduce volume and reset peaks."
    >
      <div className="audio-meter-heading">
        <span>
          <strong>Output</strong>{' '}
          <small>dBFS · {muted ? 'Muted' : playing ? 'Live' : 'Paused'}</small>
        </span>
        <span className="audio-meter-readings">
          Max <b>{formatDb(maxPeak)}</b>{' '}
          <span>
            RMS <b>{formatDb(rms)}</b>
          </span>
        </span>
        <span className={`audio-meter-clip ${clipped ? 'clipped' : ''}`} role="status">
          {clipped ? 'CLIP' : 'No clipping'}
        </span>
        <button
          className="audio-meter-reset"
          aria-label="Reset audio peaks"
          title="Reset maximum peak and clipping indicators"
          onClick={() => {
            resetAudioMeter();
            setReading(readAudioMeter());
          }}
        >
          <RotateCcw size={12} />
          Reset peaks
        </button>
      </div>
      {!reading.available ? (
        <p className="field-note">Live metering is unavailable in this browser.</p>
      ) : (
        <>
          <div className="audio-meter-channels">
            {channels.map((channel, index) => (
              <div className="audio-meter-channel" key={index}>
                <span>{index ? 'R' : 'L'}</span>
                <div
                  className="audio-meter-track"
                  role="meter"
                  aria-label={`${index ? 'Right' : 'Left'} audio level`}
                  aria-valuemin={-60}
                  aria-valuemax={0}
                  aria-valuenow={Math.max(-60, Math.min(0, amplitudeToDb(channel.peak)))}
                  aria-valuetext={`${formatDb(channel.peak)} dBFS peak, ${formatDb(channel.rms)} dBFS RMS`}
                  data-peak-db={amplitudeToDb(channel.peak)}
                  data-rms-db={amplitudeToDb(channel.rms)}
                >
                  <div
                    className="audio-meter-peak"
                    style={{ clipPath: `inset(0 ${100 - meterPercent(channel.peak)}% 0 0)` }}
                  />
                  <div
                    className="audio-meter-rms"
                    style={{ width: `${meterPercent(channel.rms)}%` }}
                  />
                  {channel.maxPeak > 0 && (
                    <i
                      className="audio-meter-hold"
                      style={{ left: `${Math.min(99.5, meterPercent(channel.maxPeak))}%` }}
                    />
                  )}
                </div>
                <b>{formatDb(channel.peak)}</b>
              </div>
            ))}
          </div>
          <div className="audio-meter-scale" aria-hidden="true">
            {[-60, -48, -36, -24, -12, -6, 0].map((db) => (
              <span key={db} style={{ left: `${((db + 60) / 60) * 100}%` }}>
                {db}
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
