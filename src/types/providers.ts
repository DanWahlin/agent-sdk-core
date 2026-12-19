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

/** Per-session reasoning effort. Each provider maps it to its SDK's own option. */
export type AgentSessionEffort = 'low' | 'medium' | 'high';

/** Per-session permission handling (see AgentSessionConfig.permissions). */
export type AgentSessionPermissions = 'ask' | 'bypass';

/** Remote (Streamable HTTP) MCP server handed to one session. */
export interface AgentSessionMcpServer {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
  /** Claude only: load this server's tools up front instead of deferring them to tool search. */
  alwaysLoad?: boolean;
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
  /** Model for this session only (Copilot, Claude, Codex, OpenCode). Overrides the provider's constructor/env model. */
  model?: string;
  /** Reasoning effort for this session only (Copilot, Claude, Codex, OpenCode variant). Omitted = provider/SDK default. */
  effort?: AgentSessionEffort;
  /**
   * Remote MCP servers keyed by server name (Copilot, Claude, Codex, OpenCode). OpenCode adds them to
   * its server with `mcp.add`, so they stay available to that server's other sessions.
   */
  mcpServers?: Record<string, AgentSessionMcpServer>;
  /** Claude only: settings sources to load (SDK `settingSources`), e.g. ['project'] to skip user settings. */
  settingSources?: Array<'user' | 'project' | 'local'>;
  /** Claude only: use only the MCP servers given here, ignoring any other MCP configuration (SDK `strictMcpConfig`). */
  strictMcpConfig?: boolean;
  /** Claude only: settings overlay for this session (SDK `settings`), e.g. { autoMemoryEnabled: false }. */
  settings?: Record<string, unknown>;
  /** Claude only: built-in tools the model sees (SDK `tools`); not an approval list. */
  tools?: string[];
  /**
   * Permission handling for this session only (Copilot, Claude, Codex, OpenCode). Omitted = the provider's default (hooks decide).
   * 'ask': the SDK raises every request it can (claude permissionMode 'default', so edits ask too).
   * 'bypass': no prompts; each SDK's own bypass (claude bypassPermissions, codex approval never +
   * danger-full-access sandbox, copilot approves all, opencode answers every request 'once').
   */
  permissions?: AgentSessionPermissions;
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
