import { v4 as uuid } from 'uuid';
import type { query as claudeQuery, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { AgentType } from '../types/agents.js';
import type { AgentEvent } from '../types/events.js';
import type {
  AgentProvider,
  AgentSession,
  AgentSessionConfig,
  AgentResult,
  AgentAttachment,
} from '../types/providers.js';
import { diagnoseError, formatDiagnostic } from './diagnostics.js';
import { importOptionalPeer } from './peer-deps.js';
import { getSafeExtension, isAttachmentSizeValid } from './validation.js';

export interface ClaudeProviderOptions {
  model?: string;
  /** Permission mode for Claude Code (default: 'acceptEdits') */
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk';
  /** Custom spawn function (e.g., to run Claude Code as a non-root user) */
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
}

type ClaudeImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: ClaudeImageMediaType; data: string } };

function normalizeClaudeImageMediaType(mediaType: string): ClaudeImageMediaType | null {
  const normalized = mediaType.toLowerCase().trim().split(';')[0];
  switch (normalized) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/gif':
    case 'image/webp':
      return normalized;
    case 'image/jpg':
      return 'image/jpeg';
    default:
      return null;
  }
}

/** Build Claude SDK content blocks from a prompt and optional image attachments. Exported for testing. */
export function buildContentBlocks(prompt: string, attachments?: AgentAttachment[]): ContentBlock[] {
  const content: ContentBlock[] = [];
  if (attachments) {
    for (const att of attachments) {
      if (att.type === 'base64_image' && att.data && att.mediaType) {
        const mediaType = normalizeClaudeImageMediaType(att.mediaType);
        if (!mediaType || !getSafeExtension(mediaType)) {
          console.warn(`[claude-provider] rejected attachment with unsupported MIME type: ${att.mediaType}`);
          continue;
        }
        if (!isAttachmentSizeValid(att.data)) {
          console.warn(`[claude-provider] rejected oversized attachment (${(att.data.length / 1024 / 1024).toFixed(1)}MB)`);
          continue;
        }
        if (att.displayName) {
          content.push({ type: 'text', text: `[${att.displayName}]` });
        }
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: att.data },
        });
      }
    }
  }
  content.push({ type: 'text', text: prompt });
  return content;
}

/** Tool_use_id → tool name and Bash command, kept across messages. */
export type ClaudeToolUses = ReadonlyMap<string, { name: string; command?: string }>;

/** An event mapped from a Claude message, before the session adds id, contextId and timestamp. */
export type ClaudeMappedEvent = Pick<AgentEvent, 'type' | 'content' | 'metadata'>;

const TOOL_TEXT_LIMIT = 2000;
const TOOL_OUTPUT_LINES = 50;

function cutText(text: string): string {
  return text.length > TOOL_TEXT_LIMIT ? `${text.slice(0, TOOL_TEXT_LIMIT - 1)}…` : text;
}

function cutValues(value: unknown): unknown {
  if (typeof value === 'string') return cutText(value);
  if (Array.isArray(value)) return value.map(cutValues);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutValues(v)]));
  }
  return value;
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function firstString(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/**
 * Pure mapping of one Claude SDK message (`assistant` or `user`) to AgentEvents. `text` blocks
 * become `output`; `tool_use` blocks become `command`/`file_read`/`file_write`/`file_edit`/
 * `tool_call` with `<label>: <JSON input>` content (each string value of the input cut to 2000
 * characters); a Bash `tool_result` becomes `command_output` with the last 50 lines, and any
 * `tool_result` with `is_error` becomes `[tool error] <name>: <text>`. `toolUses` maps
 * tool_use_id → { name, command } across messages: it is never changed; the next state comes back
 * as `toolUses` (filled by `tool_use`, emptied by `tool_result`). `metadata.command`/`metadata.file`
 * come from the original input; only the values in the content JSON are cut. The events carry no
 * id, contextId nor timestamp (the session adds them). No tool event has empty content.
 */
export function mapClaudeMessage(
  message: unknown,
  toolUses: ClaudeToolUses,
): { events: ClaudeMappedEvent[]; toolUses: ClaudeToolUses } {
  const events: ClaudeMappedEvent[] = [];
  const next = new Map(toolUses);
  const push = (type: ClaudeMappedEvent['type'], content: string, metadata?: ClaudeMappedEvent['metadata']): void => {
    if (!content || !content.trim()) return;
    events.push({ type, content, ...(metadata ? { metadata } : {}) });
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const msg = message as any;
  const content: unknown = msg?.message?.content;
  if (!Array.isArray(content)) return { events, toolUses: next };

  if (msg.type === 'assistant') {
    for (const block of content) {
      if (block?.type === 'text' && block.text) {
        events.push({ type: 'output', content: block.text }); // blank text is kept: only tool events drop blank content
      } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
        const name: string = block.name;
        const input: Record<string, unknown> = block.input && typeof block.input === 'object' ? block.input : {};
        const json = JSON.stringify(cutValues(input)) ?? '{}';
        const command = name === 'Bash' && typeof input.command === 'string' ? input.command : undefined;
        if (typeof block.id === 'string') next.set(block.id, { name, command });
        if (name === 'Bash') {
          push('command', `bash: ${json}`, command !== undefined ? { command } : undefined);
        } else if (['Read', 'Glob', 'Grep', 'LS'].includes(name)) {
          const file = firstString(input, ['file_path', 'path', 'pattern']);
          push('file_read', `${name}: ${json}`, file ? { file } : undefined);
        } else if (name === 'Write') {
          const file = firstString(input, ['file_path']);
          push('file_write', `write: ${json}`, file ? { file } : undefined);
        } else if (['Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
          const file = firstString(input, ['file_path', 'notebook_path']);
          push('file_edit', `${name}: ${json}`, file ? { file } : undefined);
        } else {
          push('tool_call', `${name}: ${json}`);
        }
      }
    }
  } else if (msg.type === 'user') {
    for (const block of content) {
      if (block?.type !== 'tool_result') continue;
      const use = typeof block.tool_use_id === 'string' ? next.get(block.tool_use_id) : undefined;
      if (use) next.delete(block.tool_use_id);
      const text = toolResultText(block.content);
      const metadata = use?.command !== undefined ? { command: use.command } : undefined;
      if (block.is_error === true) {
        push('command_output', `[tool error] ${use?.name ?? 'tool'}: ${cutText(text.trim() || 'error')}`, metadata);
      } else if (use?.name === 'Bash') {
        const lines = text.replace(/\s+$/, '').split('\n');
        const tail = lines.slice(-TOOL_OUTPUT_LINES).join('\n');
        push('command_output', tail.trim() ? tail : '[no output]', metadata);
      }
    }
  }
  return { events, toolUses: next };
}

export class ClaudeProvider implements AgentProvider {
  /** The pure Claude message → AgentEvent mapping (mapClaudeMessage), exposed for contract tests. */
  static mapMessage = mapClaudeMessage;

  readonly name: AgentType = 'claude';
  readonly displayName = 'Claude Code';
  readonly model: string;
  private permissionMode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk';
  private spawnFn?: (options: SpawnOptions) => SpawnedProcess;
  private modelOverride?: string;

  constructor(options?: ClaudeProviderOptions) {
    this.modelOverride = options?.model || process.env.CLAUDE_MODEL;
    this.model = this.modelOverride || 'configured default';
    this.permissionMode = options?.permissionMode || 'acceptEdits';
    this.spawnFn = options?.spawnClaudeCodeProcess;
  }

  async start(): Promise<void> {
    console.log(`[claude-provider] ready (model: ${this.model})`);
  }

  async stop(): Promise<void> {
    // Stateless — nothing to clean up
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const model = this.modelOverride;
    const permissionMode = this.permissionMode;
    const spawnFn = this.spawnFn;
    let sessionId: string | null = config.resumeSessionId || null;
    let aborted = false;
    let toolUses: ClaudeToolUses = new Map(); // tool_use_id → { name, command } (state of mapClaudeMessage)

    // Mutex — Claude SDK doesn't support concurrent queries
    let queryLock: Promise<void> = Promise.resolve();
    function withLock<T>(fn: () => Promise<T>): Promise<T> {
      const prev = queryLock;
      let resolve: () => void;
      queryLock = new Promise<void>(r => { resolve = r; });
      return prev.then(fn).finally(() => resolve!());
    }

    async function runQuery(
      prompt: string,
      attachments: AgentAttachment[] | undefined,
      onEvent: AgentSessionConfig['onEvent'],
      contextId: string,
    ): Promise<AgentResult> {
      let result: AgentResult = { status: 'complete' };
      const { query } = await importOptionalPeer<typeof import('@anthropic-ai/claude-agent-sdk')>('Claude Code', '@anthropic-ai/claude-agent-sdk');
      const contentBlocks = buildContentBlocks(prompt, attachments);
      const messageGenerator = createMessageGenerator(contentBlocks) as Parameters<typeof claudeQuery>[0]['prompt'];

      const response = query({
        prompt: messageGenerator,
        options: {
          ...(model ? { model } : {}),
          cwd: config.workingDirectory,
          permissionMode,
          systemPrompt: config.systemPrompt,
          ...(sessionId ? { resume: sessionId } : {}),
          ...(spawnFn ? { spawnClaudeCodeProcess: spawnFn } : {}),
        },
      });

      for await (const message of response) {
        if (aborted) break;

        switch (message.type) {
          case 'system':
            if ('subtype' in message && message.subtype === 'init') {
              sessionId = message.session_id;
            }
            break;

          case 'assistant':
          case 'user': {
            const mapped = mapClaudeMessage(message, toolUses);
            toolUses = mapped.toolUses;
            for (const event of mapped.events) onEvent({ id: uuid(), contextId, timestamp: Date.now(), ...event });
            break;
          }

          case 'stream_event':
            if (message.event?.type === 'content_block_delta') {
              const delta = message.event.delta;
              if (delta && 'text' in delta) {
                onEvent({
                  id: uuid(), contextId, type: 'output',
                  content: delta.text, timestamp: Date.now(),
                });
              }
            }
            break;

          case 'tool_progress':
            // No event; the tool_use/tool_result events show the call.
            break;

          case 'result':
            if ('subtype' in message && message.subtype === 'success') {
              onEvent({
                id: uuid(), contextId, type: 'complete',
                content: 'Claude Code completed the task.',
                timestamp: Date.now(),
              });
              result = { status: 'complete' };
            } else {
              const errors = 'errors' in message && Array.isArray(message.errors)
                ? message.errors.join('; ')
                : `Agent ended with status: ${'subtype' in message ? message.subtype : 'unknown'}`;
              onEvent({
                id: uuid(), contextId, type: 'error',
                content: errors, timestamp: Date.now(),
              });
              result = { status: 'failed', error: errors };
            }
            break;
        }
      }
      if (aborted) {
        return { status: 'failed', error: 'Execution aborted' };
      }
      return result;
    }

    const agentSession: AgentSession = {
      get sessionId() {
        return sessionId;
      },

      async execute(prompt: string, attachments?: AgentAttachment[]): Promise<AgentResult> {
        return withLock(async () => {
          try {
            const merged = [...(config.attachments || []), ...(attachments || [])];
            return await runQuery(prompt, merged.length ? merged : undefined, config.onEvent, config.contextId);
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            const diag = formatDiagnostic(diagnoseError('claude', message, config.workingDirectory));
            config.onEvent({
              id: uuid(), contextId: config.contextId, type: 'error',
              content: `Claude SDK error: ${diag}`, timestamp: Date.now(),
            });
            return { status: 'failed', error: diag };
          }
        });
      },

      async send(message: string, attachments?: AgentAttachment[]): Promise<void> {
        if (!sessionId) {
          throw new Error('Claude session not initialized — execute() must be called first');
        }
        await withLock(async () => {
          try {
            await runQuery(message, attachments, config.onEvent, config.contextId);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const diag = formatDiagnostic(diagnoseError('claude', msg, config.workingDirectory));
            config.onEvent({
              id: uuid(), contextId: config.contextId, type: 'error',
              content: `Claude SDK error: ${diag}`, timestamp: Date.now(),
            });
          }
        });
      },

      async abort(): Promise<void> {
        aborted = true;
      },

      async destroy(): Promise<void> {
        // SDK handles cleanup automatically
      },
    };

    return agentSession;
  }
}

async function* createMessageGenerator(content: ContentBlock[]): AsyncGenerator<unknown> {
  yield {
    type: 'user' as const,
    message: {
      role: 'user' as const,
      content,
    },
    parent_tool_use_id: null,
    session_id: '',
  };
}
