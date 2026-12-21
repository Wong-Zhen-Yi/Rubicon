// Removes the PIN locks from Rubicon's folders without their PINs, for anyone who can run Rubicon's own code on the
// computer that runs it. Nothing on disk is touched but the lock rows in library.db, and a running server shows the
// folders again on its next request.
//
//   npm run reset-locks                    every lock
//   npm run reset-locks -- /path/to/folder the lock on that one folder
//
// It uses the same data folder as the server: RUBICON_DATA_DIR when it's set, otherwise the usual place.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defaultDataDir } from '../src/config.ts';
import { resetLocks } from '../src/lock.ts';

const args = process.argv.slice(2);
if (args.some((a) => a === '-h' || a === '--help') || args.length > 1) {
  console.log('Usage: npm run reset-locks [-- FOLDER]\nRemoves every PIN lock, or the one on FOLDER. Set RUBICON_DATA_DIR for another data folder.');
  process.exit(args.length > 1 ? 1 : 0);
}
const dataDir = defaultDataDir();
const file = path.join(dataDir, 'library.db');
if (!fs.existsSync(file)) {
  console.error(`There is no Rubicon library in ${dataDir}. Set RUBICON_DATA_DIR to the data folder the server uses.`);
  process.exit(1);
}
const folder = args[0] === undefined ? undefined : path.resolve(args[0]);
const db = new DatabaseSync(file);
try {
  db.exec('PRAGMA busy_timeout = 5000');
  const removed = resetLocks(db, folder);
  if (folder === undefined) console.log(removed === 1 ? 'Removed 1 lock.' : `Removed ${removed} locks.`);
  else if (removed) console.log('Removed the lock on that folder.');
  else {
    console.error('No folder is locked at that location. Run without a folder to remove every lock.');
    process.exitCode = 1;
  }
} finally {
  db.close();
}
