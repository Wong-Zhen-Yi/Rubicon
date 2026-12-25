import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function withEditor(action, output) {
  const url = new URL(process.env.VIDEO_EDITOR_MCP_URL ?? 'http://127.0.0.1:4318/mcp');
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    url.pathname !== '/mcp'
  )
    throw Error('Use the loopback MCP URL from Connect assistant.');
  const token =
    process.env.VIDEO_EDITOR_MCP_TOKEN ??
    (
      await fs.readFile(
        path.join(process.env.VIDEO_EDITOR_DATA_DIR ?? '.data', 'connection-token'),
        'utf8'
      )
    ).trim();
  const client = new Client({ name: 'OpenCutStudio CLI', version: '1.0.0' });
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    if (result.isError) throw Error(text);
    return JSON.parse(text);
  }
  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { redirect: 'error', headers: { Authorization: 'Bearer ' + token } },
      })
    );
    const state = await action(call);
    if (output) {
      await fs.copyFile(state.file, output, constants.COPYFILE_EXCL);
      state.output = path.resolve(output);
    }
    console.log(JSON.stringify(state, null, 2));
  } finally {
    await client.close();
  }
}
