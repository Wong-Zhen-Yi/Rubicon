// Print ready-to-use MCP configuration for T3 Code, Claude Code, and generic MCP clients.
// Run via `npm run mcp:config` or `node scripts/mcp-config.ts [--t3]`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_ENTRY = path.join(APP_ROOT, 'src', 'mcp-start.js');

const HELP = `Usage: npm run mcp:config [-- --t3]

Print a ready-to-use Rubicon MCP server configuration with resolved absolute paths.

Options:
  -h, --help  Show this help message
      --t3    Print arguments for T3 Code's t3_mcp_server_update tool
`;

let t3Mode = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '-h' || a === '--help') {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (a === '--t3') {
    t3Mode = true;
    continue;
  }
  console.error(`Unknown argument: ${a}`);
  process.exit(2);
}

const serverConfig = {
  command: process.execPath,
  args: [MCP_ENTRY],
};

const output = t3Mode
  ? {
      name: 'rubicon',
      ...serverConfig,
    }
  : {
      mcpServers: {
        rubicon: serverConfig,
      },
    };

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
