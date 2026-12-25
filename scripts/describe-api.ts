// Machine-readable manifest of all contracted Rubicon HTTP API routes from src/contracts/.
import { api, type Contract } from '../src/contracts/index.ts';
import type { SchemaDesc } from '../src/contracts/schema.ts';

const HELP_TEXT = `Usage: node scripts/describe-api.ts [--md]

Print a machine-readable JSON manifest (or Markdown table with --md) of all
contracted API routes and their request/response schema descriptors.

Options:
  -h, --help   Show this help message and exit
      --md     Render as a Markdown table instead of JSON
`;

let markdown = false;
for (const arg of process.argv.slice(2)) {
  if (arg === '-h' || arg === '--help') {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (arg === '--md') {
    markdown = true;
    continue;
  }
  console.error(`Unknown argument: ${arg}\nRun with --help for usage.`);
  process.exit(2);
}

function summarize(desc: SchemaDesc | null | undefined, depth = 0): string {
  if (!desc) return '—';
  switch (desc.kind) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'anything':
    case 'flag':
    case 'numeric':
    case 'looseNumber':
      return desc.kind;
    case 'oneOf':
      return desc.values.map((v) => JSON.stringify(v)).join(' \\| ');
    case 'known':
      return desc.values.map((v) => JSON.stringify(v)).join(' \\| ');
    case 'nullable':
      return `${summarize(desc.inner, depth)} \\| null`;
    case 'optional':
    case 'maybe':
      return `${summarize(desc.inner, depth)}?`;
    case 'array':
      return `array<${summarize(desc.inner, depth + 1)}>`;
    case 'union':
      return desc.options.map((o) => summarize(o, depth + 1)).join(' \\| ');
    case 'object': {
      const keys = Object.entries(desc.fields).map(([k, v]) => (
        v.kind === 'optional' || v.kind === 'maybe' ? `${k}?` : k
      ));
      if (keys.length === 0) return '{}';
      if (depth > 0 && keys.length > 5) return `{ ${keys.slice(0, 5).join(', ')}, … }`;
      return `{ ${keys.join(', ')} }`;
    }
  }
}

const routes = Object.entries(api).map(([key, contract]) => {
  const c = contract as Contract;
  const space = key.indexOf(' ');
  const method = key.slice(0, space);
  const routePath = key.slice(space + 1);
  return {
    method,
    path: routePath,
    key,
    request: c.request?.desc ?? null,
    response: c.response.desc ?? null,
  };
});

process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
  throw err;
});

if (markdown) {
  const lines = [
    '# Rubicon Contracted API',
    '',
    `Total contracted routes: **${routes.length}**`,
    '',
    '| Method | Path | Request | Response |',
    '| --- | --- | --- | --- |',
    ...routes.map((r) => `| \`${r.method}\` | \`${r.path}\` | ${summarize(r.request)} | ${summarize(r.response)} |`),
    '',
  ];
  process.stdout.write(lines.join('\n'));
} else {
  process.stdout.write(`${JSON.stringify({ count: routes.length, routes }, null, 2)}\n`);
}
