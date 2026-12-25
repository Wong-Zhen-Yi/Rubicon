import { useState } from 'react';
import { AudioLines, LoaderCircle } from 'lucide-react';
import {
  audibleClips,
  audioSignature,
  clipAudioSignature,
  suggestedAudioVolume,
} from '../shared/audio';
import { timecode, type EditorState } from '../shared/model';

const level = (value: number | null, unit: string) =>
  value === null ? '—' : `${value.toFixed(1)} ${unit}`;

export default function AudioLevels({
  state,
  action,
  locate,
}: {
  state: EditorState;
  action: (url: string, body: unknown) => void;
  locate: (clipId: string, start: number) => void;
}) {
  const [target, setTarget] = useState('-16');
  const project = state.project;
  const active = state.jobs.find(
    (job) => job.kind === 'analysis' && ['queued', 'running'].includes(job.status)
  );
  const completed = [...state.jobs]
    .reverse()
    .find((job) => job.status === 'done' && job.audioAnalysis?.projectId === project.id);
  const analysis = completed?.audioAnalysis;
  const stale = !!analysis && analysis.signature !== audioSignature(project);
  const clips = audibleClips(project).sort((a, b) => a.start - b.start);
  const validTarget =
    target.trim() !== '' &&
    Number.isFinite(Number(target)) &&
    Number(target) >= -36 &&
    Number(target) <= -5;
  return (
    <>
      <div className="modal-icon">
        <AudioLines size={23} />
      </div>
      <h2 id="modal-title">Audio levels</h2>
      <p className="modal-description">
        Measure the whole timeline and compare clips to keep volume consistent.
      </p>
      <div className="audio-level-actions">
        <button
          className="primary-button"
          disabled={!!active || !clips.length || !state.ffmpegAvailable}
          onClick={() => action('/api/audio/analyze', {})}
        >
          {active && <LoaderCircle size={15} className="spin" />}
          {active
            ? `${active.status === 'queued' ? 'Queued' : 'Analyzing'} · ${Math.round(active.progress)}%`
            : analysis
              ? 'Analyze again'
              : 'Analyze timeline'}
        </button>
        {active && (
          <button onClick={() => action(`/api/jobs/${active.id}/cancel`, {})}>
            Cancel analysis
          </button>
        )}
        <label>
          Target loudness{' '}
          <input
            aria-label="Target loudness"
            type="number"
            min="-36"
            max="-5"
            step="1"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          />{' '}
          LUFS
        </label>
      </div>
      {!state.ffmpegAvailable && (
        <p className="audio-level-notice" role="status">
          FFmpeg is required to measure audio.
        </p>
      )}
      {!clips.length && (
        <p className="field-note">Add an unmuted video or audio clip with sound to the timeline.</p>
      )}
      {analysis && (
        <>
          <div
            className={`audio-level-summary ${stale ? 'stale' : ''}`}
            aria-label="Timeline measurements"
          >
            <div>
              <span>Timeline loudness</span>
              <strong>{level(analysis.mix.integrated, 'LUFS')}</strong>
            </div>
            <div>
              <span>True peak</span>
              <strong
                className={
                  analysis.mix.truePeak !== null && analysis.mix.truePeak > -1
                    ? 'audio-level-warning'
                    : ''
                }
              >
                {level(analysis.mix.truePeak, 'dBTP')}
              </strong>
            </div>
            <div>
              <span>Loudness range</span>
              <strong>{level(analysis.mix.range, 'LU')}</strong>
            </div>
          </div>
          {stale && (
            <p className="audio-level-notice" role="status">
              Timeline audio changed. Analyze again to refresh the mix and changed clips.
            </p>
          )}
          {!stale && analysis.mix.truePeak !== null && analysis.mix.truePeak > -1 && (
            <p className="audio-level-notice">
              Low peak headroom. Reduce clip volumes, especially where clips overlap.
            </p>
          )}
          <div className="audio-level-table-wrap">
            <table className="audio-level-table">
              <thead>
                <tr>
                  <th>Clip / timeline start</th>
                  <th>Loudness</th>
                  <th>True peak</th>
                  <th>Gain to target</th>
                  <th>Adjust</th>
                </tr>
              </thead>
              <tbody>
                {clips.map((clip) => {
                  const measurement = analysis.clips.find((result) => result.clipId === clip.id);
                  const fresh = measurement?.signature === clipAudioSignature(project, clip);
                  const suggestion =
                    measurement && fresh && validTarget
                      ? suggestedAudioVolume(clip.volume, measurement, Number(target))
                      : null;
                  const locked = project.tracks.find((track) => track.id === clip.trackId)?.locked;
                  return (
                    <tr key={clip.id}>
                      <td>
                        <button
                          className="audio-level-clip"
                          onClick={() => locate(clip.id, clip.start)}
                        >
                          {clip.name}
                          <small>{timecode(clip.start, Number(project.settings.fps))}</small>
                        </button>
                      </td>
                      <td>
                        {fresh && measurement
                          ? level(measurement.integrated, 'LUFS')
                          : 'Analyze again'}
                      </td>
                      <td>{fresh && measurement ? level(measurement.truePeak, 'dBTP') : '—'}</td>
                      <td>
                        {suggestion ? (
                          <>
                            {suggestion.gainDb > 0 ? '+' : ''}
                            {suggestion.gainDb.toFixed(1)} dB
                            {suggestion.limited && <small>Peak / gain limit</small>}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <button
                          className="audio-level-match"
                          disabled={
                            !suggestion || locked || !!active || Math.abs(suggestion.gainDb) < 0.05
                          }
                          onClick={() =>
                            action('/api/audio/match', {
                              jobId: completed!.id,
                              clipId: clip.id,
                              target: Number(target),
                            })
                          }
                        >
                          {locked ? 'Locked' : 'Match target'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      <p className="modal-footnote audio-level-help">
        LUFS measures perceived loudness; dBTP shows true peaks. Measurements include trims, speed,
        volume, fades, overlaps and track mutes, before the export limiter. Preview mute does not
        affect them.
      </p>
      <p className="modal-footnote audio-level-help">
        Match target adjusts one clip’s volume and supports Undo. A -1 dBTP ceiling and the 200%
        volume limit can prevent reaching the target. Reanalyze after adjustments to check the
        combined mix. “—” means silence or too little audio to measure.
      </p>
    </>
  );
}
