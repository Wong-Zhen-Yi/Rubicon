import { startEditorServer } from './app.js';

const backend = await startEditorServer();
async function shutdown() {
  try {
    await backend.close();
    process.exit(0);
  } catch (error) {
    console.error('Could not shut down the editor:', error);
    process.exit(1);
  }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
