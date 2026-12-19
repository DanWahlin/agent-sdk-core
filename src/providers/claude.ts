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
import { classifyToolKind } from './tool-classification.js';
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

/** Tool use id → tool name and Bash command, kept across messages. */
export type ClaudeToolUses = ReadonlyMap<string, { name: string; command?: string }>;

/** A mapped event without id, contextId and timestamp (the session adds them). */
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
  if (!Array.isArray(content)) return '';
  return content
    .map(part => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

type ClaudeBlock = {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

/**
 * Map one Claude SDK `assistant` or `user` message to AgentEvents: text, tool calls
 * (classified with classifyToolKind) and tool results (Bash output and errors).
 * Returns the next tool use state; the given one is not changed. Exported for testing.
 */
export function mapClaudeMessage(
  message: { type?: string; message?: { content?: unknown } },
  toolUses: ClaudeToolUses,
): { events: ClaudeMappedEvent[]; toolUses: ClaudeToolUses } {
  const events: ClaudeMappedEvent[] = [];
  const next = new Map(toolUses);
  const content = message.message?.content;
  if (!Array.isArray(content)) return { events, toolUses: next };

  for (const block of content as ClaudeBlock[]) {
    if (message.type === 'assistant' && block?.type === 'text' && block.text) {
      events.push({ type: 'output', content: block.text });
    } else if (message.type === 'assistant' && block?.type === 'tool_use' && typeof block.name === 'string') {
      const input = block.input && typeof block.input === 'object' ? block.input : {};
      const command = block.name === 'Bash' && typeof input.command === 'string' ? input.command : undefined;
      const file = [input.file_path, input.notebook_path, input.path].find((v): v is string => typeof v === 'string' && !!v);
      if (typeof block.id === 'string') next.set(block.id, { name: block.name, command });
      events.push({
        type: classifyToolKind(block.name),
        content: `${block.name}: ${JSON.stringify(cutValues(input))}`,
        metadata: { command: command ?? block.name, ...(file ? { file } : {}) },
      });
    } else if (message.type === 'user' && block?.type === 'tool_result') {
      const use = typeof block.tool_use_id === 'string' ? next.get(block.tool_use_id) : undefined;
      if (use) next.delete(block.tool_use_id!);
      const text = toolResultText(block.content).trim();
      const metadata = { command: use?.command ?? use?.name ?? 'tool' };
      if (block.is_error === true) {
        events.push({ type: 'command_output', content: `[tool error] ${use?.name ?? 'tool'}: ${cutText(text || 'error')}`, metadata });
      } else if (use?.name === 'Bash') {
        const tail = text.split('\n').slice(-TOOL_OUTPUT_LINES).join('\n');
        events.push({ type: 'command_output', content: tail || '[no output]', metadata });
      }
    }
  }
  return { events, toolUses: next };
}

export class ClaudeProvider implements AgentProvider {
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
    let toolUses: ClaudeToolUses = new Map();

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
