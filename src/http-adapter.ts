import http from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { passiveHealthFields } from './orchestrator-mode.js';
import { CallScope, runInCall } from './call-scope.js';
import { VERSION } from './version.js';
import type { ControlStore, AuditEvent } from './control-store.js';
import type { AuthContext, TokenScope } from './scope.js';

export interface HttpAuthConfig {
  store: ControlStore;
  audit?: (event: AuditEvent) => void;
}

export interface HttpLimits {
  maxBodyBytes: number;
  ratePerMinute: number;
  maxConcurrent: number;
}

export const DEFAULT_HTTP_LIMITS: HttpLimits = Object.freeze({
  maxBodyBytes: 1024 * 1024,
  ratePerMinute: 120,
  maxConcurrent: 20,
});

export function parseHttpLimits(env: NodeJS.ProcessEnv = process.env): HttpLimits {
  const int = (name: string, fallback: number): number => {
    const parsed = parseInt(env[name] ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    maxBodyBytes: int('HELA_MAX_BODY_BYTES', DEFAULT_HTTP_LIMITS.maxBodyBytes),
    ratePerMinute: int('HELA_RATE_PER_MINUTE', DEFAULT_HTTP_LIMITS.ratePerMinute),
    maxConcurrent: int('HELA_MAX_CONCURRENT', DEFAULT_HTTP_LIMITS.maxConcurrent),
  };
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized.startsWith('127.');
}

export interface HttpAdapterOptions {
  port?: number;
  host?: string;
  /** Per-request server factory; receives the verified token context when auth is enabled. */
  serverFactory?: (auth?: AuthContext | null) => Server;
  /** Serve MCP only at this exact path (a capability URL); `/` and `/mcp` are then refused. */
  secretPath?: string;
  /** When set, non-loopback/public `/mcp` requires `Authorization: Bearer hlk_…`. */
  auth?: HttpAuthConfig;
  limits?: HttpLimits;
  /** Detailed health payload merged into `/healthz` for authenticated requests. */
  healthProvider?: () => Record<string, unknown>;
}

const UNAUTHORIZED_BODY = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });

function bearerToken(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

/** Last forwarded hop (the one the nearest proxy appended), else the socket peer. Audit only, never authorization. */
function clientAddress(req: http.IncomingMessage): string | undefined {
  const forwarded = req.headers['x-forwarded-for'];
  const hop = typeof forwarded === 'string' ? forwarded.split(',').pop()?.trim().slice(0, 64) : '';
  return hop || req.socket.remoteAddress || undefined;
}

async function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > maxBytes) {
      const error = new Error('Payload too large');
      (error as Error & { code?: string }).code = 'PAYLOAD_TOO_LARGE';
      throw error;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export class HttpAdapter {
  private serverFactory: (auth?: AuthContext | null) => Server;
  private options: HttpAdapterOptions;
  private limits: HttpLimits;
  private httpServer?: http.Server;
  private rateWindows = new Map<string, { windowStart: number; count: number }>();
  private inflight = new Map<string, number>();

  constructor(serverFactory: (auth?: AuthContext | null) => Server, options: HttpAdapterOptions = {}) {
    this.serverFactory = serverFactory;
    this.options = {
      port: options.port ?? 8080,
      host: options.host ?? '127.0.0.1',
      secretPath: options.secretPath,
      auth: options.auth,
      healthProvider: options.healthProvider,
    };
    this.limits = options.limits ?? DEFAULT_HTTP_LIMITS;
  }

  private mcpPath(pathname: string): boolean {
    return this.options.secretPath
      ? pathname === this.options.secretPath
      : pathname === '/' || pathname === '/mcp';
  }

  private checkRate(tokenId: string): { ok: true } | { ok: false; retryAfterSec: number } {
    const now = Date.now();
    const window = this.rateWindows.get(tokenId);
    if (!window || now - window.windowStart >= 60_000) {
      this.rateWindows.set(tokenId, { windowStart: now, count: 1 });
      return { ok: true };
    }
    if (window.count >= this.limits.ratePerMinute) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((window.windowStart + 60_000 - now) / 1000)) };
    }
    window.count += 1;
    return { ok: true };
  }

  private release(tokenId: string): void {
    const next = (this.inflight.get(tokenId) ?? 1) - 1;
    if (next <= 0) this.inflight.delete(tokenId);
    else this.inflight.set(tokenId, next);
  }

  private writeJsonRpcError(res: http.ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }));
  }

  async start(): Promise<void> {
    this.httpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      if (req.method === 'GET' && url.pathname === '/healthz') {
        const auth = this.options.auth;
        let authorized = !auth;
        if (auth) {
          const token = bearerToken(req);
          authorized = Boolean(token && auth.store.verifyToken(token));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!authorized) {
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        const payload = {
          status: 'ok',
          transport: 'http',
          version: VERSION,
          ...passiveHealthFields(),
          ...(this.options.healthProvider?.() ?? {}),
        };
        res.end(JSON.stringify(payload));
        return;
      }

      if (req.method === 'POST' && this.mcpPath(url.pathname)) {
        let authContext: { tokenId: string; scope: TokenScope } | null = null;
        const ip = clientAddress(req);
        if (this.options.auth) {
          const token = bearerToken(req);
          const verified = token ? this.options.auth.store.verifyToken(token) : null;
          if (!verified) {
            this.options.auth.audit?.({
              ts: new Date().toISOString(),
              kind: 'auth',
              ok: false,
              error: 'unauthorized',
              ip,
            });
            res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
            res.end(UNAUTHORIZED_BODY);
            return;
          }
          authContext = verified;
          const rate = this.checkRate(verified.tokenId);
          if (!rate.ok) {
            this.writeJsonRpcError(res, 429, -32029, 'Too Many Requests', { 'Retry-After': String(rate.retryAfterSec) });
            return;
          }
          const concurrent = (this.inflight.get(verified.tokenId) ?? 0) + 1;
          if (concurrent > this.limits.maxConcurrent) {
            this.writeJsonRpcError(res, 429, -32029, 'Too Many Requests');
            return;
          }
          this.inflight.set(verified.tokenId, concurrent);
        }
        const call = new CallScope();
        res.once('close', () => { if (!res.writableFinished) call.cancel('Client disconnected'); });
        try {
          const contentLength = Number(req.headers['content-length'] ?? 0);
          if (Number.isFinite(contentLength) && contentLength > this.limits.maxBodyBytes) {
            req.resume();
            this.writeJsonRpcError(res, 413, -32013, 'Payload too large');
            return;
          }
          let parsedBody: unknown;
          try {
            const raw = await readBody(req, this.limits.maxBodyBytes);
            if (raw.length > 0) {
              try {
                parsedBody = JSON.parse(raw.toString('utf8'));
              } catch {
                this.writeJsonRpcError(res, 400, -32700, 'Parse error');
                return;
              }
            }
          } catch (error) {
            if ((error as Error & { code?: string }).code === 'PAYLOAD_TOO_LARGE') {
              this.writeJsonRpcError(res, 413, -32013, 'Payload too large');
              return;
            }
            throw error;
          }
          // One request is one unit of work for the limits below; MCP dropped batching in 2025-06-18.
          if (Array.isArray(parsedBody)) {
            this.writeJsonRpcError(res, 400, -32600, 'JSON-RPC batches are not supported');
            return;
          }
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          const server = this.serverFactory({ ...(authContext ?? { tokenId: 'anonymous', scope: null }), ip });
          await runInCall(call, async () => {
            await server.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
          });
        } catch (error) {
          if (!res.headersSent) {
            console.error(`[hela-runtime] http request failed: ${error instanceof Error ? error.message : 'request error'}`);
            this.writeJsonRpcError(res, 500, -32603, 'Internal error');
            if (!res.writableEnded) res.end();
          }
        } finally {
          // The slot is for the work, not the connection: a client that leaves early keeps it until the work ends.
          if (authContext) {
            const { tokenId } = authContext;
            void call.drained().then(() => { this.release(tokenId); });
          }
        }
        return;
      }

      if (req.method === 'GET' && this.mcpPath(url.pathname)) {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });
    await new Promise<void>((resolve, reject) => {
      const onStartError = (err: Error) => {
        console.error(`[hela-runtime] http server error: ${err.message}`);
        reject(err);
      };
      this.httpServer!.once('error', onStartError);
      this.httpServer!.listen(this.options.port, this.options.host, () => {
        this.httpServer!.removeListener('error', onStartError);
        this.httpServer!.on('error', (err) => console.error(`[hela-runtime] http server error: ${err.message}`));
        console.error(`[hela-runtime] http on ${this.options.host}:${this.options.port}`);
        resolve();
      });
    });
  }

  /** The port actually bound (useful when started with port 0). */
  get boundPort(): number {
    const address = this.httpServer?.address();
    return typeof address === 'object' && address ? address.port : this.options.port!;
  }

  async close(): Promise<void> {
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
    }
  }
}
