import type { AgentType } from './agents.js';
import type { AgentEvent } from './events.js';

export interface AgentResult {
  status: 'complete' | 'failed';
  error?: string;
}

export interface AgentAttachment {
  type: 'file' | 'base64_image' | 'base64_blob' | 'local_image';
  /** File path (for type 'file' or 'local_image') */
  path?: string;
  /** Display name for the attachment */
  displayName?: string;
  /** Base64-encoded data (for type 'base64_image' or 'base64_blob') */
  data?: string;
  /** MIME type (for type 'base64_image' or 'base64_blob') */
  mediaType?: string;
}

/**
 * Token usage of one session, as the provider's SDK reports it. Every token and cost field is the
 * running total for this AgentSession (all its execute/send calls), so the last report replaces
 * the earlier ones. A field the SDK does not report is left out (never 0).
 * Buckets do not overlap: inputTokens excludes cache reads and writes.
 */
export interface AgentUsageReport {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Reasoning tokens, already counted in outputTokens. */
  reasoningTokens?: number;
  /** Estimated cost in USD (claude, opencode). */
  costUsd?: number;
  /** Tokens in the context window after the latest model call. */
  contextTokens?: number;
  /** Size of the model's context window. */
  contextWindow?: number;
}

export interface AgentSessionHooks {
  /** Intercept tool calls before execution (e.g., worktree path rewriting) */
  onPreToolUse?: (input: unknown) => unknown;
  /** Handle permission requests (e.g., deny-lists) */
  onPermissionRequest?: (request: { kind: string }) => { kind: 'approved' | 'denied-by-rules' };
}

export interface AgentSessionConfig {
  contextId: string;
  workingDirectory: string;
  systemPrompt: string;
  onEvent: (event: AgentEvent) => void;
  /** Original repo path — used for worktree path rewriting */
  repoPath?: string;
  /** Resume a previous session by ID */
  resumeSessionId?: string;
  /** File/image attachments to include with messages */
  attachments?: AgentAttachment[];
  /** Optional hooks for middleware injection */
  hooks?: AgentSessionHooks;
  /** Called with the session's usage totals after each model call that reports usage. */
  onUsage?: (usage: AgentUsageReport) => void;
}

export interface AgentSession {
  execute(prompt: string, attachments?: AgentAttachment[]): Promise<AgentResult>;
  /** Send a follow-up message to a running agent session */
  send(message: string, attachments?: AgentAttachment[]): Promise<void>;
  abort(): Promise<void>;
  destroy(): Promise<void>;
  readonly sessionId: string | null;
}

export interface AgentProvider {
  readonly name: AgentType;
  readonly displayName: string;
  readonly model: string;

  start(): Promise<void>;
  stop(): Promise<void>;
  createSession(config: AgentSessionConfig): Promise<AgentSession>;
}
