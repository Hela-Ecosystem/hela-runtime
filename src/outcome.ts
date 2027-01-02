/**
 * One definition of "did this tool call actually succeed?" for the runtime.
 *
 * Cells report failure in the payload, not by throwing: an MCP `isError`, or a JSON
 * body with `success: false` / `ok: false` / `status: "failed"`. hela_pipe (runtime#3) and the native agent
 * (runtime#4) both need that distinction, so they share this function rather than each
 * keeping a variant (hela-mcp-ecosystem#8).
 */

export interface ToolOutcome {
  ok: boolean;
  /** Structured content, parsed or joined text content, or the raw value. */
  payload: unknown;
  /** Why the call failed; set only when `ok` is false. */
  error?: string;
  /** Reasons the call succeeded only partially (`degraded`, `partial`, `truncated`, warnings). */
  degraded: string[];
}

export function degradationReasons(structured: unknown): string[] {
  if (structured === null || typeof structured !== 'object') return [];
  const record = structured as Record<string, unknown>;
  const reasons: string[] = [];
  for (const key of ['degraded', 'partial', 'truncated'] as const) {
    if (record[key] === true) reasons.push(key);
    const detail = record[key];
    if (detail && typeof detail === 'object' && typeof (detail as { reason?: unknown }).reason === 'string') {
      reasons.push(String((detail as { reason: string }).reason));
    }
  }
  if (record.status === 'degraded') reasons.push('status=degraded');
  if (Array.isArray(record.warnings)) {
    for (const warning of record.warnings) {
      if (typeof warning === 'string' && warning.trim()) reasons.push(warning.trim());
    }
  }
  return [...new Set(reasons)];
}

/** Classify the value a cell (or a runtime-hosted tool) returned. Never throws. */
export function classifyToolResult(res: unknown): ToolOutcome {
  const envelope = res !== null && typeof res === 'object' ? res as Record<string, unknown> : undefined;
  const content = Array.isArray(envelope?.content) ? envelope.content as Array<{ type?: string; text?: string }> : undefined;
  const text = content
    ?.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n') ?? '';

  let payload = res;
  if (envelope?.structuredContent !== undefined) {
    payload = envelope.structuredContent;
  } else if (content) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }

  const record = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : undefined;
  const failed = envelope?.isError === true || record?.success === false || record?.ok === false
    || record?.status === 'failed';
  if (!failed) {
    return { ok: true, payload, degraded: degradationReasons(payload) };
  }
  const reason = record?.error ?? record?.message ?? record?.summary ?? (text ? text.slice(0, 300) : 'step failed');
  return { ok: false, payload, error: String(reason), degraded: [] };
}
