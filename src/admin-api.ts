import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { HelaRuntime } from './daemon.js';
import type { ControlStore } from './control-store.js';
import type { HttpLimits } from './http-adapter.js';
import { RUNTIME_TOOL_NAMES, runWithAuth, normalizeCellId } from './scope.js';
import { passiveHealthFields } from './orchestrator-mode.js';
import { VERSION } from './version.js';
import { isReadOnlyTool } from './tool-safety.js';

export interface AdminApiOptions {
  runtime: HelaRuntime;
  store: ControlStore;
  port: number;
  host?: string;
  adminToken: string;
  transport: string;
  httpHost: string;
  httpPort: number;
  authEnabled: boolean;
  limits: HttpLimits;
  stateDir: string;
}

interface CatalogEntry {
  name: string;
  cell: string;
  realName: string;
  description: string | null;
  live: boolean;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema?: unknown;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'HttpError';
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sameToken(candidate: string, expected: string): boolean {
  const a = createHash('sha256').update(candidate).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function isLoopbackAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

async function readJsonBody(req: http.IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > maxBytes) throw new HttpError(413, 'Payload too large');
    chunks.push(buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON body'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'JSON object expected');
  return parsed as Record<string, unknown>;
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(parsed)));
}

/** Anything not known to be read-only needs an explicit confirm. */
function requiresConfirmation(runtime: HelaRuntime, tool: string, args: Record<string, unknown>, entries: CatalogEntry[]): boolean {
  if (tool === 'hela.pipe' || tool === 'pipe') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    return steps.some((rawStep) => {
      if (!rawStep || typeof rawStep !== 'object') return true;
      const step = rawStep as { cell?: unknown; tool?: unknown };
      if (typeof step.cell !== 'string' || typeof step.tool !== 'string') return true;
      const cell = normalizeCellId(step.cell);
      const found = entries.find((entry) => entry.cell === cell && (entry.realName === step.tool || entry.name === step.tool));
      return !found || !isReadOnlyTool(cell, found.realName, found.annotations);
    });
  }
  const entry = entries.find((candidate) => candidate.name === tool)
    ?? entries.find((candidate) => candidate.realName === tool);
  if (entry) return !isReadOnlyTool(entry.cell, entry.realName, entry.annotations);
  // Aliases the catalog does not list (bare agent_run) still dispatch; unknown names fall through to 404.
  const runtimeName = runtime.runtimeCanonicalName(tool);
  return runtimeName ? !isReadOnlyTool('__runtime__', runtimeName) : false;
}

export class AdminApi {
  private server?: http.Server;
  private readonly options: AdminApiOptions;

  constructor(options: AdminApiOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    const { options } = this;
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        if (res.writableEnded) return;
        if (error instanceof HttpError) {
          sendJson(res, error.status, { ok: false, error: error.message });
          return;
        }
        console.error(`[hela-runtime] admin api error: ${error instanceof Error ? error.name : 'error'}`);
        sendJson(res, 500, { ok: false, error: 'Internal error' });
      });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server!.once('error', onError);
      this.server!.listen(options.port, options.host ?? '127.0.0.1', () => {
        this.server!.removeListener('error', onError);
        this.server!.on('error', (error) => console.error(`[hela-runtime] admin api error: ${error.message}`));
        console.error(`[hela-runtime] admin api on ${options.host ?? '127.0.0.1'}:${this.boundPort}`);
        resolve();
      });
    });
  }

  get boundPort(): number {
    const address = this.server?.address();
    return typeof address === 'object' && address ? address.port : this.options.port;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
      // An open event stream would otherwise hold shutdown until the service manager kills the process.
      this.server!.closeAllConnections();
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { runtime, store, adminToken, limits } = this.options;
    const boundHost = this.options.host ?? '127.0.0.1';
    const boundLoopback = boundHost === '127.0.0.1' || boundHost === 'localhost' || boundHost === '::1';
    if (boundLoopback && !isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden' });
      return;
    }
    const supplied = req.headers['x-admin-token'];
    if (typeof supplied !== 'string' || !sameToken(supplied, adminToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const now = (): string => new Date().toISOString();

    if (method === 'GET' && pathname === '/admin/v1/status') {
      const health = runtime.healthSnapshot();
      sendJson(res, 200, {
        ok: true,
        version: VERSION,
        profile: runtime.profile ?? 'all',
        namespaced: runtime.namespaced,
        passive: passiveHealthFields(),
        transport: this.options.transport,
        authEnabled: this.options.authEnabled,
        uptimeSec: Math.round(process.uptime()),
        pid: process.pid,
        ready: health.ready === true,
        readiness: health.readiness,
        manifestSources: Object.fromEntries(runtime.manifestSources),
        stateDir: this.options.stateDir,
      });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/health') {
      sendJson(res, 200, { ok: true, ...runtime.healthSnapshot() });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/cells') {
      sendJson(res, 200, { ok: true, cells: runtime.cellsSnapshot() });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/config') {
      sendJson(res, 200, {
        ok: true,
        version: VERSION,
        profile: runtime.profile ?? 'all',
        namespaced: runtime.namespaced,
        passive: passiveHealthFields(),
        transport: this.options.transport,
        http: { host: this.options.httpHost, port: this.options.httpPort, authEnabled: this.options.authEnabled },
        admin: { host: this.options.host ?? '127.0.0.1', port: this.boundPort },
        limits: { ...limits },
        stateDir: this.options.stateDir,
      });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/catalog') {
      const all = runtime.catalogSnapshot() as CatalogEntry[];
      const cellParam = (url.searchParams.get('cell') ?? '').trim();
      const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const limit = clampLimit(url.searchParams.get('limit'), 100, 500);
      const cursorRaw = url.searchParams.get('cursor') ?? '';
      const offset = /^\d+$/.test(cursorRaw) ? parseInt(cursorRaw, 10) : 0;
      const cellCounts = new Map<string, number>();
      for (const entry of all) cellCounts.set(entry.cell, (cellCounts.get(entry.cell) ?? 0) + 1);
      let filtered = all;
      if (cellParam) {
        const wanted = cellParam === '__runtime__' ? '__runtime__' : normalizeCellId(cellParam);
        filtered = filtered.filter((entry) => entry.cell === wanted);
      }
      if (query) {
        const tokens = query.split(/\s+/).filter(Boolean);
        filtered = filtered.filter((entry) => {
          const haystack = `${entry.name} ${entry.realName} ${entry.cell} ${entry.description ?? ''}`.toLowerCase();
          return tokens.every((token) => haystack.includes(token));
        });
      }
      const page = filtered.slice(offset, offset + limit);
      const nextCursor = offset + page.length < filtered.length ? String(offset + page.length) : null;
      sendJson(res, 200, {
        ok: true,
        total: all.length,
        matched: filtered.length,
        count: page.length,
        nextCursor,
        cells: [...cellCounts.entries()].map(([id, tools]) => ({ id, tools })),
        tools: page.map((entry) => ({ ...entry, readOnly: isReadOnlyTool(entry.cell, entry.realName, entry.annotations) })),
      });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/tokens') {
      const tokens = store.listTokens().map((record) => ({
        ...record,
        active: !record.revokedAt && (!record.expiresAt || Date.parse(record.expiresAt) > Date.now()),
      }));
      sendJson(res, 200, { ok: true, tokens });
      return;
    }

    if (method === 'POST' && pathname === '/admin/v1/tokens') {
      const body = await readJsonBody(req, limits.maxBodyBytes);
      const label = typeof body.label === 'string' ? body.label.trim() : '';
      if (!label || label.length > 80) throw new HttpError(400, 'label is required (1-80 characters)');
      const runtimeProfile = runtime.profile ?? 'all';
      if (body.profile !== undefined && body.profile !== null && body.profile !== runtimeProfile) {
        throw new HttpError(400, `Token profile must match the runtime profile (${runtimeProfile})`);
      }
      let allowedCells: string[] | null = null;
      if (body.allowedCells !== undefined && body.allowedCells !== null) {
        if (!Array.isArray(body.allowedCells) || !body.allowedCells.every((value) => typeof value === 'string')) {
          throw new HttpError(400, 'allowedCells must be an array of cell ids or null');
        }
        const normalized = [...new Set(body.allowedCells.map((value) => normalizeCellId(value.trim())))];
        const unknown = normalized.filter((id) => !runtime.specs.has(id));
        if (unknown.length) throw new HttpError(400, `Unknown cell(s): ${unknown.join(', ')}`);
        allowedCells = normalized;
      }
      let allowedRuntimeTools: string[] | null = null;
      if (body.allowedRuntimeTools !== undefined && body.allowedRuntimeTools !== null) {
        if (!Array.isArray(body.allowedRuntimeTools) || !body.allowedRuntimeTools.every((value) => typeof value === 'string')) {
          throw new HttpError(400, 'allowedRuntimeTools must be an array of runtime tool names or null');
        }
        const normalized = [...new Set(body.allowedRuntimeTools.map((value) => value.trim()))];
        const unknown = normalized.filter((name) => !(RUNTIME_TOOL_NAMES as readonly string[]).includes(name));
        if (unknown.length) throw new HttpError(400, `Unknown runtime tool(s): ${unknown.join(', ')}`);
        allowedRuntimeTools = normalized;
      }
      if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean') throw new HttpError(400, 'readOnly must be a boolean');
      let expiresAt: string | null = null;
      if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
        const parsed = typeof body.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN;
        if (!Number.isFinite(parsed) || parsed <= Date.now()) throw new HttpError(400, 'expiresAt must be a future ISO date');
        expiresAt = new Date(parsed).toISOString();
      }
      const created = store.createToken({ label, profile: runtimeProfile, allowedCells, allowedRuntimeTools, readOnly: body.readOnly === true, expiresAt });
      store.recordAudit({ ts: now(), kind: 'token', ok: true, action: 'create', tokenId: created.record.id });
      sendJson(res, 201, { ok: true, token: created.token, record: created.record });
      return;
    }

    if (method === 'DELETE' && pathname.startsWith('/admin/v1/tokens/')) {
      const id = decodeURIComponent(pathname.slice('/admin/v1/tokens/'.length));
      if (!id || id.includes('/')) throw new HttpError(404, 'Token not found');
      if (!store.getToken(id)) throw new HttpError(404, 'Token not found');
      const revoked = store.revokeToken(id);
      if (revoked) store.recordAudit({ ts: now(), kind: 'token', ok: true, action: 'revoke', tokenId: id });
      sendJson(res, 200, { ok: true, revoked });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/audit') {
      const since = url.searchParams.get('since') ?? undefined;
      const tokenId = url.searchParams.get('tokenId') ?? undefined;
      const cell = url.searchParams.get('cell') ?? undefined;
      const limit = clampLimit(url.searchParams.get('limit'), 200, 1000);
      sendJson(res, 200, { ok: true, events: store.queryAudit({ since, tokenId, cell, limit }) });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/logs') {
      const cell = url.searchParams.get('cell') ?? undefined;
      const since = url.searchParams.get('since') ?? undefined;
      const limit = clampLimit(url.searchParams.get('limit'), 200, 1000);
      sendJson(res, 200, { ok: true, events: runtime.recentEvents({ cell, since, limit }) });
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const unsubscribe = runtime.subscribeEvents((event) => {
        if (!res.writableEnded) res.write(`event: runtime\ndata: ${JSON.stringify(event)}\n\n`);
      });
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15_000);
      heartbeat.unref();
      const cleanup = () => { clearInterval(heartbeat); unsubscribe(); };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (method === 'POST' && /^\/admin\/v1\/cells\/[^/]+\/restart$/.test(pathname)) {
      const id = decodeURIComponent(pathname.slice('/admin/v1/cells/'.length, -'/restart'.length));
      const result = await runtime.restartCell(id);
      if (!result.ok) throw new HttpError(404, result.error ?? `Unknown cell: ${id}`);
      store.recordAudit({ ts: now(), kind: 'admin', ok: true, action: 'cell.restart', cell: result.cell });
      sendJson(res, 200, result);
      return;
    }

    if (method === 'POST' && /^\/admin\/v1\/cells\/[^/]+\/start$/.test(pathname)) {
      const id = normalizeCellId(decodeURIComponent(pathname.slice('/admin/v1/cells/'.length, -'/start'.length)));
      if (!runtime.specs.has(id)) throw new HttpError(404, `Unknown cell: ${id}`);
      const cell = await runtime.ensureCell(id);
      store.recordAudit({ ts: now(), kind: 'admin', ok: Boolean(cell), action: 'cell.start', cell: id });
      if (!cell) throw new HttpError(400, `Cell did not start: ${id}`);
      sendJson(res, 200, { ok: true, cell: id });
      return;
    }

    if (method === 'POST' && pathname === '/admin/v1/invoke') {
      const body = await readJsonBody(req, limits.maxBodyBytes);
      const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
      if (!tool) throw new HttpError(400, 'tool is required');
      const args = body.args === undefined ? {} : body.args;
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HttpError(400, 'args must be an object');
      const entries = runtime.catalogSnapshot() as CatalogEntry[];
      if (requiresConfirmation(runtime, tool, args as Record<string, unknown>, entries) && body.confirm !== true) {
        sendJson(res, 409, { ok: false, requiresConfirmation: true, tool, error: 'Confirmation required' });
        return;
      }
      try {
        const result = await runWithAuth({ tokenId: 'admin', scope: null }, () => runtime.callToolRuntime(tool, args as Record<string, unknown>));
        sendJson(res, 200, { ok: true, isError: result.isError === true, result });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Tool invocation failed';
        const code = (error as { code?: unknown }).code;
        if (code === -32601 || /^Unknown tool/.test(message)) throw new HttpError(404, message);
        throw new HttpError(400, message);
      }
      return;
    }

    if (method === 'GET' && pathname === '/admin/v1/updates/check') {
      const result = await this.runRuntimeTool('hela.update.check', {});
      sendJson(res, 200, { ok: true, result });
      return;
    }

    if (method === 'POST' && pathname === '/admin/v1/updates/apply') {
      const body = await readJsonBody(req, limits.maxBodyBytes);
      if (body.confirm !== true) {
        sendJson(res, 409, { ok: false, requiresConfirmation: true, error: 'Confirmation required' });
        return;
      }
      const result = await this.runRuntimeTool('hela.update.apply', { confirm: true });
      const applied = !(result && typeof result === 'object' && (result as { ok?: unknown }).ok === false);
      store.recordAudit({ ts: now(), kind: 'admin', ok: applied, action: 'update.apply' });
      sendJson(res, 200, { ok: true, result });
      return;
    }

    throw new HttpError(404, 'Not found');
  }

  private async runRuntimeTool(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const { runtime } = this.options;
    try {
      const result = await runWithAuth({ tokenId: 'admin', scope: null }, () => runtime.callToolRuntime(tool, args));
      const text = result.content?.find((item) => item.type === 'text')?.text ?? '';
      try { return JSON.parse(text); } catch { return { ok: result.isError !== true, text }; }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Tool invocation failed';
      throw new HttpError(400, message);
    }
  }
}
