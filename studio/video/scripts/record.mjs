import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { withEditor } from './lib/editor.mjs';

const help = `Usage: npm run record -- [start|status|stop] [options]

  --source desktop|editor    Record video of desktop (default) or OpenCutStudio
  --source microphone|system Record only a microphone or system playback to WAV
  --fps 30|60                Target frame rate (default 30)
  --seconds N                Stop after 1–21600 seconds (required without a command)
  --audio                    Include the server's configured audio input
  --id UUID                  Stop only a matching recording
  --output PATH.mp4|PATH.wav Copy the finished take here, without overwriting

Set VIDEO_EDITOR_MCP_URL and VIDEO_EDITOR_MCP_TOKEN from Connect assistant.
Defaults to http://127.0.0.1:4318/mcp and the local workspace connection-token.
Use start for background capture, or --seconds for a timed take that waits for the file.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      source: { type: 'string' },
      fps: { type: 'string' },
      seconds: { type: 'string' },
      audio: { type: 'boolean' },
      id: { type: 'string' },
      output: { type: 'string' },
    },
  });
  if (values.help) return console.log(help);
  const [command = 'timed'] = positionals;
  const sound = ['microphone', 'system'].includes(values.source);
  const extension = sound ? /\.wav$/i : /\.mp4$/i;
  if (
    (sound && (values.audio || values.fps !== undefined)) ||
    positionals.length > 1 ||
    !['start', 'stop', 'status', 'timed'].includes(command) ||
    (command === 'timed' && !values.seconds) ||
    (values.id !== undefined && (command !== 'stop' || !values.id)) ||
    (['status', 'stop'].includes(command) &&
      ['source', 'fps', 'seconds', 'audio'].some((k) => k in values)) ||
    (values.output !== undefined &&
      (!['timed', 'stop'].includes(command) ||
        !(command === 'stop' ? /\.(mp4|wav)$/i : extension).test(values.output)))
  )
    throw Error(help);
  await withEditor(async (call) => {
    let state;
    if (command === 'status') state = await call('get_recording_status');
    else if (command === 'stop') state = await call('stop_recording', { id: values.id });
    else {
      state = await call('start_recording', {
        source: values.source,
        fps: values.fps === undefined ? undefined : Number(values.fps),
        seconds: values.seconds === undefined ? undefined : Number(values.seconds),
        audio: values.audio,
      });
      if (command === 'timed') {
        const id = state.id;
        let interrupted = false;
        const stop = () => {
          interrupted = true;
        };
        process.once('SIGINT', stop);
        try {
          while (!['saved', 'failed'].includes(state.status)) {
            await sleep(500);
            state =
              interrupted && state.status === 'recording'
                ? await call('stop_recording', { id })
                : await call('get_recording_status');
            if (state.id !== id) throw Error('Recording changed. Check the media library.');
          }
        } finally {
          process.off('SIGINT', stop);
        }
        if (state.status === 'failed') throw Error(state.error);
      }
    }
    if (values.output && !values.output.toLowerCase().endsWith(state.file.slice(-4).toLowerCase()))
      throw Error('Output extension does not match the saved recording at ' + state.file);
    return state;
  }, values.output);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
