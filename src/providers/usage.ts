import type { AgentUsageReport } from '../types/providers.js';

/**
 * Running token usage of one AgentSession, reported through `AgentSessionConfig.onUsage`. Model
 * calls are keyed (message id, part id, ...) so a repeated report of the same call replaces it; the
 * totals are the sum over calls. A field no call reported stays out of the report. Without
 * `onUsage` there is no tracker and nothing changes.
 */

type CallField = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens' | 'costUsd';
export type CallUsage = Partial<Record<CallField, unknown>>;

const FIELDS: readonly CallField[] = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'costUsd'];

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export interface UsageTracker {
  /** Usage of one model call (fields as in AgentUsageReport); same key = same call, replaced. */
  call(key: string | undefined, usage: CallUsage | undefined): void;
  model(value: unknown): void;
  context(tokens: unknown, window?: unknown): void;
  /** Session cost when the SDK reports one total instead of a cost per call. */
  cost(value: unknown): void;
  emit(): void;
}

export function createUsageTracker(onUsage: ((usage: AgentUsageReport) => void) | undefined): UsageTracker | null {
  if (typeof onUsage !== 'function') return null;
  const calls = new Map<string, Partial<Record<CallField, number>>>();
  let seq = 0;
  let model: string | undefined;
  let contextTokens: number | undefined;
  let contextWindow: number | undefined;
  let costUsd: number | undefined;
  return {
    call(key, usage) {
      const clean: Partial<Record<CallField, number>> = {};
      for (const field of FIELDS) {
        const value = num(usage?.[field]);
        if (value !== undefined) clean[field] = value;
      }
      calls.set(key ?? `#${seq++}`, clean);
    },
    model(value) {
      if (typeof value === 'string' && value) model = value;
    },
    context(tokens, window) {
      const t = num(tokens);
      if (t !== undefined) contextTokens = t;
      const w = num(window);
      if (w !== undefined && w > 0) contextWindow = w;
    },
    cost(value) {
      const c = num(value);
      if (c !== undefined) costUsd = c;
    },
    emit() {
      const report: AgentUsageReport = {};
      for (const usage of calls.values()) {
        for (const field of FIELDS) {
          const value = usage[field];
          if (value !== undefined) report[field] = (report[field] ?? 0) + value;
        }
      }
      if (costUsd !== undefined) report.costUsd = costUsd;
      if (model) report.model = model;
      if (contextTokens !== undefined) report.contextTokens = contextTokens;
      if (contextWindow !== undefined) report.contextWindow = contextWindow;
      try {
        onUsage(report);
      } catch { /* the caller's problem, never the session's */ }
    },
  };
}

/** Sum of the valid token counts; undefined when none is valid. */
export function sumTokens(...values: unknown[]): number | undefined {
  let total: number | undefined;
  for (const value of values) {
    const n = num(value);
    if (n !== undefined) total = (total ?? 0) + n;
  }
  return total;
}
