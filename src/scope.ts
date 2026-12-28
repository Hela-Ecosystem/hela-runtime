import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-token authorization scope. `null` means "everything in the runtime profile". */
export interface TokenScope {
  allowedCells: string[] | null;
  allowedRuntimeTools: string[] | null;
  /** Only tools that observe; see tool-safety.ts. */
  readOnly?: boolean;
}

/** Anything short of a full-access token. */
export function isRestrictedScope(scope: TokenScope): boolean {
  return Boolean(scope.readOnly) || scope.allowedCells !== null || scope.allowedRuntimeTools !== null;
}

/**
 * Cells that receive the runtime's callback URL reach every cell through it, outside the caller's
 * scope, so a restricted token gets only their read-only tools.
 */
export const CALLBACK_CELL = 'hela-mitosis';

/** Who is calling: an HTTP bearer token, the stdio client, or the local admin API. */
export interface AuthContext {
  tokenId: string;
  scope: TokenScope | null;
  /** Client address, for the audit trail. */
  ip?: string;
}

export const DEFAULT_AUTH: AuthContext = Object.freeze({ tokenId: 'stdio', scope: null });

export const RUNTIME_TOOL_NAMES = [
  'hela.pipe',
  'hela.agent.run',
  'hela.agent.plan',
  'hela.catalog.list',
  'hela.catalog.search',
  'hela.update.check',
  'hela.update.apply',
] as const;

const RUNTIME_UPDATE_CELL = '__runtime__';

const authStorage = new AsyncLocalStorage<AuthContext>();

export function runWithAuth<T>(auth: AuthContext, fn: () => T): T {
  return authStorage.run(auth, fn);
}

export function currentAuth(): AuthContext | undefined {
  return authStorage.getStore();
}

/** Canonical runtime-tool name for a cell-local call target (`agent_run` aliases the runtime agent). */
export function normalizeRuntimeToolName(name: string): string | undefined {
  if (name === 'agent_run') return 'hela.agent.run';
  return (RUNTIME_TOOL_NAMES as readonly string[]).includes(name) ? name : undefined;
}

export function normalizeCellId(cell: string): string {
  if (cell === RUNTIME_UPDATE_CELL || cell === 'runtime') return RUNTIME_UPDATE_CELL;
  return cell.startsWith('hela-') ? cell : `hela-${cell}`;
}

export function scopeAllowsCell(scope: TokenScope | null | undefined, cell: string): boolean {
  if (!scope) return true;
  if (scope.allowedCells === null) return true;
  return scope.allowedCells.includes(normalizeCellId(cell));
}

export function scopeAllowsRuntimeTool(scope: TokenScope | null | undefined, canonicalName: string): boolean {
  if (!scope) return true;
  if (scope.allowedRuntimeTools === null) return true;
  return scope.allowedRuntimeTools.includes(canonicalName);
}

export class ScopeDeniedError extends Error {
  readonly code = 'SCOPE_DENIED';
  constructor(scope: 'cell' | 'runtime', name: string) {
    super(scope === 'cell'
      ? `Access to cell ${name} is outside this token's scope`
      : `Runtime tool ${name} is outside this token's scope`);
    this.name = 'ScopeDeniedError';
  }
}

export function isRuntimeUpdateCell(cell: string): boolean {
  return cell === RUNTIME_UPDATE_CELL;
}
