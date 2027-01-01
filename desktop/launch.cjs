const { spawn } = require('node:child_process');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

try {
  const electron = require('electron');
  const child = spawn(electron, [...process.argv.slice(2), __dirname], { stdio: 'inherit', env });
  child.once('error', () => {
    console.error('Electron could not start. Run npm run desktop:install and try again.');
    process.exitCode = 1;
  });
  child.once('exit', (code) => { process.exitCode = code ?? 1; });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
} catch {
  console.error('Install the desktop runtime with npm run desktop:install.');
  process.exitCode = 1;
}
