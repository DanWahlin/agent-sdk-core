import { v4 as uuid } from 'uuid';
import type { query as claudeQuery, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { AgentType } from '../types/agents.js';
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
    let sawResult = false; // the last query got a `result` message (send rejects without one)
    let resultError: string | undefined; // the last query's `result` was `success` with is_error (send rejects with it)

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
      sawResult = false;
      resultError = undefined;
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
            if ('message' in message && message.message && 'content' in message.message) {
              const content = message.message.content;
              if (Array.isArray(content)) {
                for (const block of content) {
                  if (block.type === 'text' && block.text) {
                    onEvent({
                      id: uuid(), contextId, type: 'output',
                      content: block.text, timestamp: Date.now(),
                    });
                  }
                }
              }
            }
            break;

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

          case 'tool_progress': {
            const toolName = message.tool_name;
            const kind = classifyToolKind(toolName);
            onEvent({
              id: uuid(), contextId, type: kind,
              content: `Tool: ${toolName}`,
              timestamp: Date.now(),
              metadata: { command: toolName },
            });
            break;
          }

          case 'result':
            sawResult = true;
            if ('subtype' in message && message.subtype === 'success') {
              if (message.is_error === true) {
                resultError = typeof message.result === 'string' && message.result.trim() ? message.result : 'claude query failed';
              }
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
        // With `serializeTurns`, send rejects when the query fails or throws (the lock is
        // released either way); without it send resolves after the error event.
        await withLock(async () => {
          // A send queued behind a stopped/timed-out turn opens no query.
          if (config.serializeTurns && aborted) throw new Error('Execution aborted');
          let result: AgentResult | undefined;
          try {
            result = await runQuery(message, attachments, config.onEvent, config.contextId);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const diag = formatDiagnostic(diagnoseError('claude', msg, config.workingDirectory));
            config.onEvent({
              id: uuid(), contextId: config.contextId, type: 'error',
              content: `Claude SDK error: ${diag}`, timestamp: Date.now(),
            });
            if (config.serializeTurns) throw err;
            return;
          }
          if (!config.serializeTurns) return;
          if (result?.status === 'failed') throw new Error(result.error || 'claude query failed');
          if (!sawResult) throw new Error('claude query failed');
          if (resultError !== undefined) throw new Error(resultError);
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
