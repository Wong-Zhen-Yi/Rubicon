import { useEffect, useState } from 'react';
import { Circle, Mic, Monitor, Square, Volume2 } from 'lucide-react';
import { audioOnly, recordingActive, type RecordingState } from '../shared/recording';
import { request } from './api';

async function command(action: 'start' | 'stop', body: object) {
  const { token } = await request<{ token: string }>('/api/connection');
  return request<RecordingState>('/api/recording/' + action, body, token);
}

export function RecordingButton({
  state,
  open,
  fail,
}: {
  state: RecordingState;
  open: () => void;
  fail: (err: unknown) => void;
}) {
  const [elapsed, setElapsed] = useState(0);
  const { status, startedAt } = state;
  useEffect(() => {
    if (status !== 'recording' || !startedAt) return;
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [status, startedAt]);
  if (!recordingActive(state))
    return (
      <button className="record-button" onClick={open} title="Record screen or audio">
        <Circle size={11} fill="currentColor" /> Record
      </button>
    );
  const clock = [Math.floor(elapsed / 60), elapsed % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
  return (
    <button
      className="record-button live"
      aria-label="Stop recording"
      title="Stop recording and save to media"
      disabled={status !== 'recording' && status !== 'starting'}
      onClick={() => void command('stop', { id: state.id }).catch(fail)}
    >
      <Square size={11} fill="currentColor" />
      {status === 'recording' ? 'Stop ' + clock : status === 'saving' ? 'Saving…' : 'Starting…'}
    </button>
  );
}

export function RecordingDialog({
  state,
  microphone,
  close,
  fail,
}: {
  state: RecordingState;
  microphone: boolean;
  close: () => void;
  fail: (err: unknown) => void;
}) {
  const [source, setSource] = useState(microphone ? 'microphone' : 'desktop');
  const [fps, setFps] = useState(30);
  const [seconds, setSeconds] = useState(3600);
  const [audio, setAudio] = useState(false);
  const sound = audioOnly(source);
  const mic = source === 'microphone';
  const unavailable = mic
    ? state.microphoneUnavailable ||
      (!state.microphoneInput &&
        'Set VIDEO_EDITOR_MICROPHONE_INPUT to your DirectShow microphone name.')
    : sound
      ? state.audioUnavailable ||
        (!state.audioInput && 'Set VIDEO_EDITOR_AUDIO_INPUT to your DirectShow playback device.')
      : state.unavailable;
  return (
    <>
      <div className="modal-icon">
        {mic ? <Mic size={23} /> : sound ? <Volume2 size={23} /> : <Monitor size={23} />}
      </div>
      <h2 id="modal-title">{sound ? 'Record audio' : 'Record screen'}</h2>
      <p className="modal-description">
        {unavailable ||
          (mic
            ? 'Record a voice-over from ' + state.microphoneInput + '. Only audio will be captured.'
            : sound
              ? 'Capture audio from ' +
                state.audioInput +
                ', including notification sounds. The screen stays private.'
              : source === 'desktop'
                ? 'Capture the entire desktop, including notifications. Switch to your game once recording starts.'
                : 'Capture just OpenCutStudio. Keep the window visible and at its current size while recording.')}
      </p>
      <label className="select-field">
        Capture
        <select value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="desktop">Entire desktop</option>
          {state.editor && <option value="editor">OpenCutStudio window</option>}
          <option value="microphone">Microphone · audio only</option>
          <option value="system">System playback · audio only</option>
        </select>
      </label>
      <div className={sound ? '' : 'record-options'}>
        {!sound && (
          <label className="select-field">
            Frame rate
            <select value={fps} onChange={(e) => setFps(Number(e.target.value))}>
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </label>
        )}
        <label className="select-field">
          Stop after
          <select value={seconds} onChange={(e) => setSeconds(Number(e.target.value))}>
            {[10, 30, 60, 300, 900, 3600, 10800, 21600].map((n) => (
              <option key={n} value={n}>
                {n < 60 ? n + ' seconds' : n < 3600 ? n / 60 + ' min' : n / 3600 + ' hr'}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!sound &&
        (state.audioInput ? (
          <label className="check-field">
            <input type="checkbox" checked={audio} onChange={(e) => setAudio(e.target.checked)} />
            Record audio · {state.audioInput}
          </label>
        ) : (
          <p className="field-note">
            Video only. Set VIDEO_EDITOR_AUDIO_INPUT to a DirectShow device to enable audio.
          </p>
        ))}
      <button
        className="primary-button full export-start"
        disabled={!!unavailable || recordingActive(state)}
        onClick={() => {
          close();
          void command(
            'start',
            sound ? { source, seconds } : { source, fps, seconds, audio }
          ).catch(fail);
        }}
      >
        <Circle size={12} fill="currentColor" /> Start recording
      </button>
      <p className="modal-footnote">
        Stop anytime from the top bar. The {sound ? '48 kHz WAV' : 'MP4'} goes to your media
        library.
      </p>
    </>
  );
}
