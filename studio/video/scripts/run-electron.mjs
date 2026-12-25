import { spawn } from 'node:child_process';
import electron from 'electron';

const env = { ...process.env };
// Parent tools and IDEs can set this; a desktop launch needs Electron's normal mode.
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, ['.', ...process.argv.slice(2)], {
  env,
  stdio: 'inherit',
  // Electron is the GUI app: hiding its startup window also hides BrowserWindow on Windows.
  windowsHide: false,
});
child.on('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = code ?? 1;
});
