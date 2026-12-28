import {
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { TokenScope } from './scope.js';

export interface TokenRecord {
  id: string;
  keyId: string;
  hash: string;
  label: string;
  profile: string;
  allowedCells: string[] | null;
  allowedRuntimeTools: string[] | null;
  readOnly?: boolean;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface PublicTokenRecord {
  id: string;
  keyId: string;
  label: string;
  profile: string;
  allowedCells: string[] | null;
  allowedRuntimeTools: string[] | null;
  readOnly?: boolean;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface VerifiedToken {
  tokenId: string;
  scope: TokenScope;
}

export interface AuditEvent {
  ts: string;
  kind: 'tool' | 'denied' | 'auth' | 'admin' | 'token';
  tokenId?: string;
  cell?: string;
  tool?: string;
  ok: boolean;
  durationMs?: number;
  error?: string;
  action?: string;
  ip?: string;
}

const TOKEN_RE = /^hlk_([0-9a-f]{8})_([A-Za-z0-9_-]{43})$/;
const AUDIT_RING_MAX = 2000;
const AUDIT_FILE_MAX_BYTES = 2 * 1024 * 1024;
const LAST_USED_PERSIST_MS = 60_000;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeWriteJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HELA_STATE_DIR) return env.HELA_STATE_DIR;
  const base = env.XDG_STATE_HOME || path.join(env.HOME || '/tmp', '.local', 'state');
  return path.join(base, 'hela-runtime');
}

export class ControlStore {
  readonly dir: string;
  private readonly tokensFile: string;
  private readonly auditFile: string;
  private tokens: TokenRecord[] = [];
  private auditRing: AuditEvent[] = [];
  private readonly lastPersist = new Map<string, number>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* existing directory owned by another user */ }
    this.tokensFile = path.join(dir, 'tokens.json');
    this.auditFile = path.join(dir, 'audit.jsonl');
    this.load();
  }

  private load(): void {
    if (existsSync(this.tokensFile)) {
      try {
        const raw = JSON.parse(readFileSync(this.tokensFile, 'utf8')) as unknown;
        if (Array.isArray(raw)) this.tokens = raw.filter((t): t is TokenRecord => Boolean(t && typeof t === 'object' && typeof (t as TokenRecord).keyId === 'string'));
      } catch {
        this.tokens = [];
      }
    }
    if (existsSync(this.auditFile)) {
      try {
        const lines = readFileSync(this.auditFile, 'utf8').split('\n').filter(Boolean).slice(-AUDIT_RING_MAX);
        const events: AuditEvent[] = [];
        for (const line of lines) {
          try { events.push(JSON.parse(line) as AuditEvent); } catch { /* skip torn line */ }
        }
        this.auditRing = events;
      } catch {
        this.auditRing = [];
      }
    }
  }

  private saveTokens(): void {
    safeWriteJson(this.tokensFile, this.tokens);
  }

  createToken(input: {
    label: string;
    profile: string;
    allowedCells: string[] | null;
    allowedRuntimeTools: string[] | null;
    readOnly?: boolean;
    expiresAt?: string | null;
  }): { token: string; record: PublicTokenRecord } {
    let keyId = '';
    do { keyId = randomBytes(4).toString('hex'); } while (this.tokens.some((t) => t.keyId === keyId));
    const secret = randomBytes(32).toString('base64url');
    const token = `hlk_${keyId}_${secret}`;
    const record: TokenRecord = {
      id: `tok_${randomBytes(8).toString('hex')}`,
      keyId,
      hash: sha256Hex(secret),
      label: input.label,
      profile: input.profile,
      allowedCells: input.allowedCells,
      allowedRuntimeTools: input.allowedRuntimeTools,
      readOnly: input.readOnly === true,
      createdAt: new Date().toISOString(),
      expiresAt: input.expiresAt ?? null,
      lastUsedAt: null,
      revokedAt: null,
    };
    this.tokens.push(record);
    this.saveTokens();
    return { token, record: this.toPublic(record) };
  }

  verifyToken(raw: string): VerifiedToken | null {
    if (typeof raw !== 'string') return null;
    const match = TOKEN_RE.exec(raw);
    if (!match) return null;
    const [, keyId, secret] = match;
    const record = this.tokens.find((t) => t.keyId === keyId);
    if (!record || record.revokedAt) return null;
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return null;
    const candidate = Buffer.from(sha256Hex(secret), 'utf8');
    const expected = Buffer.from(record.hash, 'utf8');
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) return null;
    const now = Date.now();
    const last = this.lastPersist.get(record.id) ?? 0;
    if (now - last > LAST_USED_PERSIST_MS) {
      record.lastUsedAt = new Date(now).toISOString();
      this.lastPersist.set(record.id, now);
      try { this.saveTokens(); } catch { /* last-used timestamp must not fail a request */ }
    }
    return {
      tokenId: record.id,
      scope: {
        allowedCells: record.allowedCells === null ? null : [...record.allowedCells],
        allowedRuntimeTools: record.allowedRuntimeTools === null ? null : [...record.allowedRuntimeTools],
        ...(record.readOnly ? { readOnly: true } : {}),
      },
    };
  }

  listTokens(): PublicTokenRecord[] {
    return this.tokens.map((record) => this.toPublic(record));
  }

  getToken(id: string): PublicTokenRecord | undefined {
    const record = this.tokens.find((t) => t.id === id);
    return record ? this.toPublic(record) : undefined;
  }

  revokeToken(id: string): boolean {
    const record = this.tokens.find((t) => t.id === id);
    if (!record || record.revokedAt) return false;
    record.revokedAt = new Date().toISOString();
    this.saveTokens();
    return true;
  }

  private toPublic(record: TokenRecord): PublicTokenRecord {
    const { hash: _hash, ...pub } = record;
    return {
      ...pub,
      allowedCells: pub.allowedCells === null ? null : [...pub.allowedCells],
      allowedRuntimeTools: pub.allowedRuntimeTools === null ? null : [...pub.allowedRuntimeTools],
    };
  }

  recordAudit(event: AuditEvent): void {
    const entry: AuditEvent = { ...event, ts: event.ts || new Date().toISOString() };
    this.auditRing.push(entry);
    if (this.auditRing.length > AUDIT_RING_MAX) this.auditRing.splice(0, this.auditRing.length - AUDIT_RING_MAX);
    try {
      if (existsSync(this.auditFile) && statSync(this.auditFile).size > AUDIT_FILE_MAX_BYTES) {
        renameSync(this.auditFile, `${this.auditFile}.1`);
      }
      appendFileSync(this.auditFile, JSON.stringify(entry) + '\n', { mode: 0o600 });
      try { chmodSync(this.auditFile, 0o600); } catch { /* ignore */ }
    } catch {
      /* auditing must never break tool dispatch */
    }
  }

  queryAudit(filter: { since?: string; limit?: number; tokenId?: string; cell?: string } = {}): AuditEvent[] {
    let events = this.auditRing;
    if (filter.since) {
      const sinceMs = Date.parse(filter.since);
      if (Number.isFinite(sinceMs)) events = events.filter((e) => Date.parse(e.ts) > sinceMs);
    }
    if (filter.tokenId) events = events.filter((e) => e.tokenId === filter.tokenId);
    if (filter.cell) events = events.filter((e) => e.cell === filter.cell || e.cell === `hela-${filter.cell}`);
    const limit = Math.max(1, Math.min(1000, Math.floor(filter.limit ?? 200)));
    return events.slice(-limit).reverse();
  }
}
