import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const mode = path.basename(process.argv[1], '.mjs');
const logFile = path.join(path.dirname(process.argv[1]), 'events.jsonl');
const log = (event) => appendFileSync(logFile, JSON.stringify({ event, pid: process.pid }) + '\n');
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
process.on('SIGTERM', () => log('SIGTERM'));
setInterval(() => {}, 1000);
log('spawn');

createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method === 'ping') {
    if (mode !== 'ping-hang') send(request.id, {});
    return;
  }
  if (request.method === 'notifications/cancelled') {
    appendFileSync(logFile, JSON.stringify({ event: 'cancelled', pid: process.pid, requestId: request.params?.requestId }) + '\n');
    return;
  }
  if (request.method === 'initialize') {
    log('initialize');
    if (mode === 'boot-hang') return;
    if (mode === 'boot-fail') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'fixture boot failure' } }) + '\n');
      return;
    }
    send(request.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'isolated-fixture', version: '1.0.0' } });
  } else if (request.method === 'tools/list' && mode === 'paged') {
    const later = request.params?.cursor === 'page-2';
    send(request.id, later
      ? { tools: [{ name: 'late_tool', inputSchema: { type: 'object' } }] }
      : { tools: [{ name: 'echo', inputSchema: { type: 'object' } }], nextCursor: 'page-2' });
  } else if (request.method === 'tools/list' && mode === 'paged-loop') {
    send(request.id, { tools: [{ name: 'echo', inputSchema: { type: 'object' } }], nextCursor: 'again' });
  } else if (request.method === 'tools/list') {
    send(request.id, { tools: ['echo', 'hang', 'hold', 'crash', 'agent_run', 'fail', 'summarize', 'degrade', 'truncate', 'status_failed', 'verify_dataset_integrity', ...(mode === 'hints' ? ['malformed_hints'] : [])].map((name) => ({
      name,
      ...(name === 'verify_dataset_integrity' ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : {}),
      ...(name === 'malformed_hints' ? { annotations: { readOnlyHint: 'yes', title: 7 } } : {}),
      inputSchema: name === 'summarize'
        ? { type: 'object', properties: { text: { type: 'string' }, timeout: { type: 'number' }, delayMs: { type: 'number' } } }
        : { type: 'object' },
    })) });
    if (mode === 'crash-loop') setTimeout(() => process.exit(17), 30);
  } else if (request.method === 'tools/call') {
    const { name, arguments: args } = request.params;
    log(name);
    if (name === 'hang' || name === 'hold' || args?.hang) return;
    if (name === 'crash') process.exit(17);
    if (name === 'fail') {
      send(request.id, { content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'boom' }) }] });
      return;
    }
    if (name === 'status_failed') {
      send(request.id, { content: [{ type: 'text', text: JSON.stringify({ status: 'failed', summary: 'payload collapsed' }) }] });
      return;
    }
    if (name === 'degrade') {
      send(request.id, { content: [{ type: 'text', text: JSON.stringify({ ok: true, rows: 3, degraded: { reason: 'two rows dropped: no id field' } }) }] });
      return;
    }
    if (name === 'truncate') {
      send(request.id, { content: [{ type: 'text', text: JSON.stringify({ ok: true, rows: 50, truncated: true }) }] });
      return;
    }
    if (name === 'summarize') {
      const reply = () => send(request.id, { content: [{ type: 'text', text: JSON.stringify({ success: true, got: args?.text ?? null, prev: args?.prev ?? null }) }] });
      if (typeof args?.delayMs === 'number' && args.delayMs > 0) setTimeout(reply, args.delayMs);
      else reply();
      return;
    }
    send(request.id, { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, name }) }] });
  }
});
