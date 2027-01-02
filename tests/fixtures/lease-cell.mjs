// Logs the id of every call and cancellation, and reacts to cancellation in three ways.
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const logFile = path.join(path.dirname(process.argv[1]), 'events.jsonl');
const log = (event) => appendFileSync(logFile, JSON.stringify(event) + '\n');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const running = new Map();
setInterval(() => {}, 1000);
log({ event: 'spawn' });

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'lease', version: '1.0.0' } });
  else if (method === 'ping') send(id, {});
  else if (method === 'tools/list') send(id, { tools: ['echo', 'honest', 'silent', 'stubborn', 'crash', 'garble'].map((name) => ({ name, inputSchema: { type: 'object' } })) });
  else if (method === 'notifications/cancelled') {
    log({ event: 'cancelled', id: params.requestId });
    if (running.get(params.requestId) === 'honest') send(params.requestId, text({ success: false, error: 'cancelled' }));
  } else if (method === 'tools/call') {
    const { name, arguments: args = {} } = params;
    log({ event: name, id });
    running.set(id, name);
    if (name === 'echo') send(id, text({ ok: true }));
    else if (name === 'stubborn') setTimeout(() => { log({ event: 'finished', id }); send(id, text({ ok: true })); }, args.ms);
    else if (name === 'garble') process.stdout.write('{"jsonrpc":"2.0","id":\n');
    else if (name === 'crash') setTimeout(() => process.exit(17), args.ms);
  }
});
