// Starts the MCP server (`mcp.ts`) from compiled code. An agent session keeps its own copy running for as long as it
// lasts, so a lighter process counts once per session. Plain JavaScript on purpose: one TypeScript file here would load
// the converter again. `node src/mcp.ts` still works, without the saving.
import { useCompileCache } from './compile-cache.js';

useCompileCache();
const { startMcpServer } = await import('./mcp.ts');
startMcpServer();
