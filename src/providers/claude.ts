import { v4 as uuid } from 'uuid';
import type { query as claudeQuery, CanUseTool, PermissionMode, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { AgentType } from '../types/agents.js';
import type {
  AgentProvider,
  AgentSession,
  AgentSessionConfig,
  AgentSessionHooks,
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

/**
 * Absolute paths a shell command names (`/x` or `~/x`), from a small shell scanner: a word counts
 * when, after quote removal, it starts with `/` or `~/` (also right after `=`: `VAR=/x`, `--out=/x`),
 * so redirection targets and quoted paths count, but a `/` inside quoted prose (a commit message,
 * an echo) does not. Heredoc bodies and comments are data and are skipped. Text that is code for
 * another shell or interpreter (`sh -c '...'`, `python -c "..."`, `node -e`, `eval`, an awk program,
 * a here-string, `$(...)` or backticks inside double quotes, an unterminated quote) is scanned loosely: any `/x` after a
 * blank, `=`, a quote, `(` , `,` or a redirection counts (over-flagging is the safe side).
 */
const LOOSE_PATH = /(?:^|[\s=<>'"(,])((?:~\/|\/)[^\s'"`;|&<>(),]*)/g;
const WORD_PATH = /^(?:[^=\s]*=)?((?:~\/|\/)[\s\S]*)$/;
const CODE_FLAG = /^(?:-[A-Za-z]*c|--command|eval|-e|--eval|-p|--print)$/;
const AWK = /^[gmn]?awk$/;
const DELIMITER = /^[A-Za-z_][\w-]*$/;

/** Exported for testing. */
export function shellPaths(command: string): string[] {
  const s = command;
  const out: string[] = [];
  const loose = (text: string): void => { for (const m of text.matchAll(LOOSE_PATH)) out.push(m[1]); };
  let i = 0;
  let word: string | null = null; // current word, quotes removed
  let wordLoose = false;
  let cmd: string | null = null; // command name of the current simple command
  let prev: string | null = null; // previous word of the current simple command
  let wantDelim = false; // after `<<`: the next word is a heredoc delimiter
  let hereString = false; // after `<<<`: the next word is shell input
  const heredocs: string[] = [];
  const codeArg = (): boolean => hereString || (prev !== null && CODE_FLAG.test(prev))
    || (cmd !== null && AWK.test(cmd.split('/').pop()!));
  const finish = (): void => {
    if (word === null) return;
    if (wantDelim) {
      // `$((1<<2))` is arithmetic, not a heredoc.
      if (DELIMITER.test(word)) heredocs.push(word);
      wantDelim = false;
    } else {
      const m = WORD_PATH.exec(word);
      if (m) out.push(m[1]);
      else if (wordLoose) loose(word);
      if (cmd === null) cmd = word;
    }
    prev = word;
    word = null;
    wordLoose = false;
    hereString = false;
  };
  const reset = (): void => { finish(); cmd = null; prev = null; };
  while (i < s.length) {
    const c = s[i];
    if (c === '\n') {
      reset();
      i++;
      // Heredoc bodies start on the next line; skip them up to each terminator.
      while (heredocs.length) {
        const end = s.indexOf('\n', i);
        const line = end === -1 ? s.slice(i) : s.slice(i, end);
        i = end === -1 ? s.length : end + 1;
        if (line.trim() === heredocs[0]) heredocs.shift();
        if (end === -1) break;
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { finish(); i++; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '`') { reset(); i++; continue; }
    if (c === '<' || c === '>') {
      finish();
      if (s.startsWith('<<<', i)) { i += 3; hereString = true; }
      else if (s.startsWith('<<', i)) { i += 2; if (s[i] === '-') i++; wantDelim = true; }
      else i++;
      continue;
    }
    if (c === '#' && word === null) {
      const end = s.indexOf('\n', i);
      i = end === -1 ? s.length : end;
      continue;
    }
    if (c === '\\') {
      if (s[i + 1] === '\n') { i += 2; continue; }
      word = (word ?? '') + (s[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const start = i;
      let text = '';
      let closed = false;
      i++;
      while (i < s.length) {
        const d = s[i];
        if (d === c) { closed = true; i++; break; }
        if (c === '"' && d === '\\' && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== '\n') text += s[i + 1];
          i += 2;
          continue;
        }
        text += d;
        i++;
      }
      if (!closed) {
        loose(s.slice(start));
        word = null;
        return out;
      }
      if (codeArg() || (c === '"' && (text.includes('$(') || text.includes('`')))) wordLoose = true;
      word = (word ?? '') + text;
      continue;
    }
    word = (word ?? '') + c;
    i++;
  }
  finish();
  return out;
}

type PermissionHook = NonNullable<AgentSessionHooks['onPermissionRequest']>;

/**
 * Routes the Claude Code permission prompts (Bash, edits outside the working directory, ...) to
 * `hooks.onPermissionRequest`, in the copilot request shape (`kind` shell/read/write with
 * `fullCommandText`/`possiblePaths`/`path`/`fileName`). Without the hook the prompt is denied. Absolute paths in a shell command become `possiblePaths`.
 * Exported for testing.
 */
export function claudeCanUseTool(hook: PermissionHook | undefined): CanUseTool | undefined {
  if (!hook) return undefined;
  return async (toolName, input, options) => {
    const request: { kind: string; [key: string]: unknown } = { kind: toolName, toolName };
    const filePath = typeof input?.file_path === 'string' ? input.file_path
      : typeof input?.notebook_path === 'string' ? input.notebook_path
        : typeof input?.path === 'string' ? input.path : undefined;
    if (toolName === 'Bash' || toolName === 'BashOutput') {
      const command = typeof input?.command === 'string' ? input.command : '';
      const paths = new Set(shellPaths(command));
      if (options?.blockedPath) paths.add(options.blockedPath);
      Object.assign(request, { kind: 'shell', fullCommandText: command, possiblePaths: [...paths] });
    } else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
      Object.assign(request, { kind: 'write', fileName: filePath ?? options?.blockedPath, path: filePath ?? options?.blockedPath });
    } else if (['Read', 'Glob', 'Grep', 'LS'].includes(toolName)) {
      Object.assign(request, { kind: 'read', path: filePath ?? options?.blockedPath });
    } else if (options?.blockedPath) {
      request.path = options.blockedPath;
    }
    try {
      const answer = await hook(request);
      if (answer?.kind === 'approved') return { behavior: 'allow', updatedInput: input };
    } catch { /* deny below */ }
    return { behavior: 'deny', message: 'Permission denied by the consumer.' };
  };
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
    const model = config.model || this.modelOverride;
    const effort = config.effort;
    const mcpServers = config.mcpServers && Object.keys(config.mcpServers).length ? config.mcpServers : undefined;
    // Per-session permissions: 'bypass' skips every check (the SDK requires the explicit
    // allowDangerouslySkipPermissions flag); 'ask' uses 'default' so edits reach canUseTool too;
    // 'auto' is Claude Code's auto mode (a classifier decides; canUseTool only when it cannot).
    const bypass = config.permissions === 'bypass';
    const permissionMode: PermissionMode = bypass ? 'bypassPermissions'
      : config.permissions === 'ask' ? 'default'
        : config.permissions === 'auto' ? 'auto'
          : this.permissionMode;
    const spawnFn = this.spawnFn;
    const canUseTool = bypass ? undefined : claudeCanUseTool(config.hooks?.onPermissionRequest);
    let sessionId: string | null = config.resumeSessionId || null;
    let aborted = false;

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
          ...(effort ? { effort } : {}),
          ...(mcpServers ? { mcpServers, allowedTools: Object.keys(mcpServers).map(name => `mcp__${name}`) } : {}),
          cwd: config.workingDirectory,
          permissionMode,
          ...(bypass ? { allowDangerouslySkipPermissions: true } : {}),
          systemPrompt: config.systemPrompt,
          ...(sessionId ? { resume: sessionId } : {}),
          ...(spawnFn ? { spawnClaudeCodeProcess: spawnFn } : {}),
          ...(canUseTool ? { canUseTool } : {}),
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
