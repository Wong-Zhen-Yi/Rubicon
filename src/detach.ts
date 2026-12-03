import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
if (args[0] === 'restart') {
  args.shift();
  try {
    const { defaultDataDir } = await import('./config.ts');
    const { stopDetachedServer } = await import('./restart.ts');
    await stopDetachedServer(defaultDataDir());
  } catch {
    console.error('Rubicon could not stop the background server.');
    process.exit(1);
  }
}

const child = fork(fileURLToPath(new URL('./main.ts', import.meta.url)), args, {
  detached: true,
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
});

let reported = false;
child.once('message', ({ logs, error }: { logs: string[]; error?: string }) => {
  reported = true;
  for (const line of logs) console.log(line);
  if (error) {
    console.error(error);
    process.exitCode = 1;
  } else {
    console.log(`Rubicon is running in the background (PID ${child.pid}).`);
  }
});

const reportFailure = () => {
  if (reported) return;
  reported = true;
  console.error('Rubicon exited before startup completed. Run ./start.sh to see the error.');
  process.exitCode = 1;
};
child.once('error', reportFailure);
child.once('disconnect', reportFailure);
child.unref(); // The IPC channel keeps this launcher alive until startup finishes.
