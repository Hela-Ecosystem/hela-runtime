#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HelaRuntime } from './daemon.js';
import { HttpAdapter, isLoopbackHost, parseHttpLimits } from './http-adapter.js';
import { ControlStore, defaultStateDir } from './control-store.js';
import { AdminApi } from './admin-api.js';

interface CliOptions {
  transport: 'stdio' | 'http';
  port: number;
  host: string;
  auth: boolean;
  allowInsecureNoAuth: boolean;
  adminPort: number;
  adminHost: string;
  stateDir: string;
}

function envFlagOff(value: string | undefined): boolean {
  return /^(0|false|off|no)$/i.test((value ?? '').trim());
}

function parsePort(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`${label} must be an integer between 0 and 65535`);
  }
  return parsed;
}

function parseArgs(args: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const opts: CliOptions = {
    transport: (env.HELA_TRANSPORT || 'stdio') === 'http' ? 'http' : 'stdio',
    port: parsePort(env.HELA_HTTP_PORT || '8080', 'HELA_HTTP_PORT'),
    host: (env.HELA_HTTP_HOST || '127.0.0.1').trim(),
    auth: !envFlagOff(env.HELA_AUTH),
    allowInsecureNoAuth: /^(1|true|yes|on)$/i.test((env.HELA_ALLOW_INSECURE_NO_AUTH ?? '').trim()),
    adminPort: parsePort(env.HELA_ADMIN_PORT || '8091', 'HELA_ADMIN_PORT'),
    adminHost: (env.HELA_ADMIN_HOST || '127.0.0.1').trim(),
    stateDir: env.HELA_STATE_DIR || defaultStateDir(env),
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--transport' && args[i + 1]) opts.transport = args[++i] as CliOptions['transport'];
    else if (arg.startsWith('--transport=')) opts.transport = arg.split('=')[1] as CliOptions['transport'];
    else if (arg === '--port' && args[i + 1]) opts.port = parsePort(args[++i], '--port');
    else if (arg.startsWith('--port=')) opts.port = parsePort(arg.slice('--port='.length), '--port');
    else if (arg === '--host' && args[i + 1]) opts.host = args[++i].trim();
    else if (arg.startsWith('--host=')) opts.host = arg.slice('--host='.length).trim();
    else if (arg === '--no-auth') opts.auth = false;
    else if (arg === '--auth') opts.auth = true;
    else if (arg.startsWith('--auth=')) opts.auth = !envFlagOff(arg.slice('--auth='.length));
    else if (arg === '--allow-insecure-no-auth') opts.allowInsecureNoAuth = true;
    else if (arg === '--admin-port' && args[i + 1]) opts.adminPort = parsePort(args[++i], '--admin-port');
    else if (arg.startsWith('--admin-port=')) opts.adminPort = parsePort(arg.slice('--admin-port='.length), '--admin-port');
    else if (arg === '--admin-host' && args[i + 1]) opts.adminHost = args[++i].trim();
    else if (arg.startsWith('--admin-host=')) opts.adminHost = arg.slice('--admin-host='.length).trim();
    else if (arg === '--state-dir' && args[i + 1]) opts.stateDir = args[++i];
    else if (arg.startsWith('--state-dir=')) opts.stateDir = arg.slice('--state-dir='.length);
    else if (arg === '--help' || arg === '-h') {
      console.error([
        'Usage: hela-runtime [options]',
        '  --transport stdio|http       Transport (default stdio)',
        '  --host <addr>                HTTP bind address (default 127.0.0.1)',
        '  --port <n>                   HTTP port (default 8080)',
        '  --auth | --no-auth           Bearer-token auth on /mcp (default on for http; --no-auth on a non-loopback host needs the flag below)',
        '  --allow-insecure-no-auth     Explicit opt-in for --no-auth on a non-loopback host (not recommended; /mcp is then open)',
        '  --admin-port <n>             Admin API port for the console (default 8091, 0 disables)',
        '  --admin-host <addr>          Admin API bind address (default 127.0.0.1; only use 0.0.0.0 on a private network)',
        '  --state-dir <dir>            Control store directory (default ~/.local/state/hela-runtime)',
      ].join('\n'));
      process.exit(0);
    }
  }
  if (opts.transport !== 'stdio' && opts.transport !== 'http') throw new Error('--transport must be stdio or http');
  if (opts.transport === 'stdio') opts.auth = false;
  return opts;
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[hela-runtime] ${error instanceof Error ? error.message : 'invalid arguments'}`);
    process.exit(2);
  }
  if (opts.transport === 'http' && !opts.auth && !isLoopbackHost(opts.host)) {
    if (!opts.allowInsecureNoAuth) {
      console.error(`[hela-runtime] refusing to start: --no-auth requires a loopback host (got ${opts.host}); enable auth, bind 127.0.0.1, or pass --allow-insecure-no-auth explicitly`);
      process.exit(1);
    }
    console.error(`[hela-runtime] WARNING: serving unauthenticated MCP on ${opts.host} because --allow-insecure-no-auth was given; anyone who can reach the port can invoke tools`);
  }

  const stateDir = path.resolve(opts.stateDir);
  const store = opts.transport === 'http' ? new ControlStore(stateDir) : undefined;
  // With --transport http the adapter owns the port and serves /healthz itself;
  // starting the daemon health server on the same HELA_HTTP_PORT made both bind
  // the same port and left /mcp answering 404 behind the health server.
  const rt = new HelaRuntime({
    httpHealthPort: opts.transport === 'http' ? 0 : undefined,
    audit: store ? (event) => store.recordAudit(event) : undefined,
  });

  let adapter: HttpAdapter | undefined;
  let adminApi: AdminApi | undefined;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.error('[hela-runtime] shutting down...');
    await Promise.allSettled([adminApi?.close(), adapter?.close()]);
    await rt.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (opts.transport !== 'http') {
    // A stdio client that exits closes the pipe; shut down instead of idling as an orphan.
    process.stdin.once('end', shutdown);
    process.stdin.once('close', shutdown);
  }

  try {
    await rt.boot();
    if (opts.transport === 'http') {
      const limits = parseHttpLimits(process.env);
      adapter = new HttpAdapter(
        (auth) => {
          const server = rt.createServer();
          rt.attachHandlers(server, auth ?? null);
          return server;
        },
        {
          port: opts.port,
          host: opts.host,
          ...(opts.auth && store ? { auth: { store, audit: (event) => store.recordAudit(event) } } : {}),
          limits,
          healthProvider: () => rt.healthSnapshot(),
        },
      );
      await adapter.start();
      console.error(`[hela-runtime] http transport on ${opts.host}:${adapter.boundPort} auth=${opts.auth ? 'on' : 'off'}`);

      if (opts.adminPort > 0 && store) {
        const adminToken = process.env.HELA_ADMIN_TOKEN || randomBytes(32).toString('hex');
        const tokenFile = path.join(store.dir, 'admin.token');
        fs.writeFileSync(tokenFile, adminToken + '\n', { mode: 0o600 });
        fs.chmodSync(tokenFile, 0o600);
        adminApi = new AdminApi({
          runtime: rt,
          store,
          port: opts.adminPort,
          host: opts.adminHost,
          adminToken,
          transport: 'http',
          httpHost: opts.host,
          httpPort: adapter.boundPort,
          authEnabled: opts.auth,
          limits,
          stateDir: store.dir,
        });
        try {
          await adminApi.start();
          console.error(`[hela-runtime] admin api on ${opts.adminHost}:${adminApi.boundPort}; token file ${tokenFile}`);
        } catch (adminError) {
          adminApi = undefined;
          console.error(`[hela-runtime] admin api unavailable on ${opts.adminHost}:${opts.adminPort}: ${adminError instanceof Error ? adminError.message : 'bind failed'} (continuing without admin api)`);
        }
      }
    } else {
      await rt.serveStdio();
    }
  } catch (e) {
    console.error('[hela-runtime] fatal:', e);
    process.exit(1);
  }
}

main();
