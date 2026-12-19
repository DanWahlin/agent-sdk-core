import { v4 as uuid } from 'uuid';
import type {
  CopilotClient,
  CopilotSession,
  MessageOptions,
  PermissionRequest,
  PermissionRequestResult,
  SessionConfig,
  SessionEvent,
} from '@github/copilot-sdk';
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
import { getSafeExtension, isAttachmentSizeValid, isPathWithinBoundary } from './validation.js';

export interface CopilotProviderOptions {
  model?: string;
  /** Comma-separated tool kinds to deny (e.g., "dangerous_tool,rm_rf") */
  deniedTools?: string;
}

type CopilotAttachment = NonNullable<MessageOptions['attachments']>[number];
type CopilotSdkPermissionResult = PermissionRequestResult;
type LegacyPermissionResult =
  | { kind: 'approved' }
  | { kind: 'denied-by-rules'; rules?: unknown[] }
  | { kind: string };
type NormalizedPermissionResult = CopilotSdkPermissionResult | LegacyPermissionResult;

const COPILOT_APPROVED = { kind: 'approve-once' } as CopilotSdkPermissionResult;
const COPILOT_DENIED = { kind: 'reject' } as CopilotSdkPermissionResult;

function toCopilotPermissionResult(result: NormalizedPermissionResult): CopilotSdkPermissionResult {
  switch (result.kind) {
    case 'approved':
    case 'approve-once':
    case 'approve-for-session':
    case 'approve-for-location':
    case 'approve-permanently':
      return result.kind === 'approved' ? COPILOT_APPROVED : result as CopilotSdkPermissionResult;
    case 'no-result':
      return { kind: 'no-result' };
    case 'denied-by-rules':
      return COPILOT_DENIED;
    default:
      return result.kind === 'reject' || result.kind === 'user-not-available'
        ? result as CopilotSdkPermissionResult
        : COPILOT_DENIED;
  }
}

function normalizeMimeType(mediaType: string): string | null {
  const normalized = mediaType.toLowerCase().trim().split(';')[0];
  return normalized.includes('/') ? normalized : null;
}

export class CopilotProvider implements AgentProvider {
  readonly name: AgentType = 'copilot';
  readonly displayName = 'GitHub Copilot';
  readonly model: string;

  private client: CopilotClient | null = null;
  private deniedTools: Set<string>;
  private modelOverride?: string;

  constructor(options?: CopilotProviderOptions) {
    this.modelOverride = options?.model || process.env.COPILOT_MODEL;
    this.model = this.modelOverride || 'configured default';
    this.deniedTools = new Set(
      (options?.deniedTools || process.env.COPILOT_DENIED_TOOLS || '')
        .split(',').map(s => s.trim()).filter(Boolean)
    );
  }

  async start(): Promise<void> {
    const { CopilotClient } = await importOptionalPeer<typeof import('@github/copilot-sdk')>('Copilot', '@github/copilot-sdk');
    this.client = new CopilotClient({
      logLevel: 'info',
    });
    await this.client.start();
    console.log(`[copilot-provider] SDK client started (model: ${this.model})`);
  }

  async stop(): Promise<void> {
    if (this.client) {
      await this.client.stop();
      this.client = null;
    }
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    if (!this.client) {
      throw new Error('Copilot client not initialized — call start() first');
    }

    const deniedTools = this.deniedTools;
    const repoPath = config.repoPath;
    const worktreePath = repoPath && config.workingDirectory !== repoPath
      ? config.workingDirectory
      : undefined;

    // Build hooks: merge worktree path rewriting with consumer-provided hooks
    const consumerHooks = config.hooks;
    const hooks = worktreePath && repoPath
      ? {
          onPreToolUse: ((input) => {
            const workingDirectory = isObject(input) && typeof input.workingDirectory === 'string'
              ? input.workingDirectory
              : config.workingDirectory;
            const hookInput = { ...input, cwd: workingDirectory } as Record<string, unknown> & { toolArgs?: unknown; cwd: string };

            // Consumer hook first
            if (consumerHooks?.onPreToolUse) {
              const result = consumerHooks.onPreToolUse(hookInput);
              if (result && typeof result === 'object') {
                Object.assign(hookInput, result);
              }
            }
            // Then worktree path rewriting
            if (!hookInput.toolArgs || typeof hookInput.toolArgs !== 'object') return {};
            const args = hookInput.toolArgs as Record<string, unknown>;
            let changed = false;

            function rewriteValue(val: unknown): unknown {
              if (typeof val === 'string' && val.includes(repoPath!)) {
                const rewritten = val.replaceAll(repoPath!, worktreePath!);
                // Validate rewritten path stays within worktree boundary
                if (rewritten.includes('..') && !isPathWithinBoundary(rewritten, worktreePath!)) {
                  console.warn(`[copilot-provider] blocked path traversal: ${rewritten}`);
                  return val; // Return original, don't rewrite
                }
                changed = true;
                return rewritten;
              }
              if (Array.isArray(val)) return val.map(rewriteValue);
              if (val && typeof val === 'object') {
                const obj: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
                  obj[k] = rewriteValue(v);
                }
                return obj;
              }
              return val;
            }

            const modifiedArgs: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(args)) {
              modifiedArgs[key] = rewriteValue(value);
            }
            return changed ? { modifiedArgs } : {};
          }) satisfies NonNullable<SessionConfig['hooks']>['onPreToolUse'],
        }
      : undefined;

    // Build permission handler: merge deny-list with consumer-provided hook
    // The consumer hook may answer later (a Promise): the Copilot SDK awaits the handler.
    const onPermissionRequest = async (req: PermissionRequest): Promise<PermissionRequestResult> => {
      if (deniedTools.size > 0 && deniedTools.has(req.kind)) {
        return COPILOT_DENIED;
      }
      // Per-session 'bypass': every request is approved without asking the hook.
      if (config.permissions === 'bypass') {
        return COPILOT_APPROVED;
      }
      if (consumerHooks?.onPermissionRequest) {
        return toCopilotPermissionResult(await consumerHooks.onPermissionRequest({ ...req }));
      }
      return COPILOT_APPROVED;
    };

    const sessionModel = config.model || this.modelOverride;
    const sessionMcpServers = config.mcpServers && Object.keys(config.mcpServers).length
      ? Object.fromEntries(Object.entries(config.mcpServers).map(([name, server]) => [name, {
          type: 'http' as const,
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
          tools: ['*'],
        }]))
      : undefined;
    const sessionConfig: SessionConfig = {
      ...(sessionModel ? { model: sessionModel } : {}),
      ...(config.effort ? { reasoningEffort: config.effort } : {}),
      ...(sessionMcpServers ? { mcpServers: sessionMcpServers } : {}),
      streaming: true,
      workingDirectory: config.workingDirectory,
      systemMessage: {
        mode: 'append' as const,
        content: config.systemPrompt,
      },
      onPermissionRequest,
      ...(hooks ? { hooks } : {}),
    };

    const client = this.client;
    // Models without reasoning-effort support reject the field: retry once without it.
    async function openSession(open: (c: SessionConfig) => Promise<CopilotSession>): Promise<CopilotSession> {
      try {
        return await open(sessionConfig);
      } catch (err: unknown) {
        if (!sessionConfig.reasoningEffort) throw err;
        console.warn(`[copilot-provider] reasoningEffort '${sessionConfig.reasoningEffort}' rejected, retrying without it: ${err instanceof Error ? err.message : String(err)}`);
        delete sessionConfig.reasoningEffort;
        return await open(sessionConfig);
      }
    }

    let session: CopilotSession;
    if (config.resumeSessionId) {
      try {
        session = await openSession(c => client.resumeSession(config.resumeSessionId!, c));
      } catch {
        // Session expired or not found — fall back to new session
        console.log('[copilot-provider] resume failed, creating new session');
        session = await openSession(c => client.createSession(c));
      }
    } else {
      session = await openSession(c => client.createSession(c));
    }

    let unsubscribe: (() => void) | null = null;
    let lastSessionError: string | undefined;

    /** Convert AgentAttachments to Copilot SDK attachments, using native blobs for inline data. */
    function toCopilotAttachments(
      attachments: AgentAttachment[] | undefined,
    ): CopilotAttachment[] {
      if (!attachments?.length) return [];
      const sdkAttachments: CopilotAttachment[] = [];

      for (const att of attachments) {
        if (att.type === 'file' && att.path) {
          if (!isPathWithinBoundary(att.path, config.workingDirectory)) {
            console.warn(`[copilot-provider] blocked attachment outside working directory: ${att.path}`);
            continue;
          }
          sdkAttachments.push({ type: 'file', path: att.path, displayName: att.displayName });
        } else if ((att.type === 'base64_image' || att.type === 'base64_blob') && att.data && att.mediaType) {
          if (att.type === 'base64_image' && !getSafeExtension(att.mediaType)) {
            console.warn(`[copilot-provider] rejected attachment with unsupported MIME type: ${att.mediaType}`);
            continue;
          }
          const mimeType = normalizeMimeType(att.mediaType);
          if (!mimeType) {
            console.warn(`[copilot-provider] rejected attachment with malformed MIME type: ${att.mediaType}`);
            continue;
          }
          if (!isAttachmentSizeValid(att.data)) {
            console.warn(`[copilot-provider] rejected oversized attachment (${(att.data.length / 1024 / 1024).toFixed(1)}MB)`);
            continue;
          }
          sdkAttachments.push({
            type: 'blob',
            data: att.data,
            mimeType,
            displayName: att.displayName,
          });
        } else if (att.type === 'local_image' && att.path) {
          if (!isPathWithinBoundary(att.path, config.workingDirectory)) {
            console.warn(`[copilot-provider] blocked attachment outside working directory: ${att.path}`);
            continue;
          }
          sdkAttachments.push({ type: 'file', path: att.path, displayName: att.displayName });
        }
      }

      return sdkAttachments;
    }

    const agentSession: AgentSession = {
      get sessionId() {
        return session.sessionId ?? null;
      },

      async execute(prompt: string, attachments?: AgentAttachment[]): Promise<AgentResult> {
        lastSessionError = undefined;

        unsubscribe = session.on((event: SessionEvent) => {
          mapSessionEvent(config.contextId, event, config.onEvent);
          if (event.type === 'session.error') {
            lastSessionError = event.data?.message || 'Unknown session error';
          }
        });

        // Merge config-level attachments with per-call attachments
        const merged = [...(config.attachments || []), ...(attachments || [])];
        const copilotAttachments = toCopilotAttachments(merged);
        try {
          await session.sendAndWait({
            prompt,
            ...(copilotAttachments.length ? { attachments: copilotAttachments } : {}),
          }, 2_147_483_647); // no timeout — agent-manager handles its own AGENT_TIMEOUT_MS
          if (lastSessionError) {
            const diag = formatDiagnostic(diagnoseError('copilot', lastSessionError, config.workingDirectory));
            return { status: 'failed', error: diag };
          }
          return { status: 'complete' };
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          const diag = formatDiagnostic(diagnoseError('copilot', message, config.workingDirectory));
          config.onEvent({
            id: uuid(), contextId: config.contextId, type: 'error',
            content: `Copilot SDK error: ${diag}`, timestamp: Date.now(),
          });
          return { status: 'failed', error: diag };
        }
      },

      async send(message: string, attachments?: AgentAttachment[]): Promise<void> {
        const copilotAttachments = toCopilotAttachments(attachments);
        try {
          await session.sendAndWait({
            prompt: message,
            ...(copilotAttachments.length ? { attachments: copilotAttachments } : {}),
          }, 2_147_483_647); // no timeout
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const diag = formatDiagnostic(diagnoseError('copilot', msg, config.workingDirectory));
          config.onEvent({
            id: uuid(), contextId: config.contextId, type: 'error',
            content: `Copilot SDK error: ${diag}`, timestamp: Date.now(),
          });
        }
      },

      async abort(): Promise<void> {
        try { await session.abort(); } catch { /* ignore */ }
      },

      async destroy(): Promise<void> {
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        try { await session.disconnect(); } catch { /* ignore */ }
      },
    };

    return agentSession;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function mapSessionEvent(
  contextId: string,
  event: SessionEvent,
  onEvent: AgentSessionConfig['onEvent'],
): void {
  switch (event.type) {
    case 'assistant.turn_start':
      onEvent({ id: uuid(), contextId, type: 'thinking', content: 'Starting a new turn...', timestamp: Date.now() });
      break;

    case 'assistant.intent':
      onEvent({ id: uuid(), contextId, type: 'thinking', content: event.data.intent, timestamp: Date.now() });
      break;

    case 'assistant.reasoning_delta':
      onEvent({ id: uuid(), contextId, type: 'thinking', content: event.data.deltaContent, timestamp: Date.now() });
      break;

    case 'assistant.message':
      onEvent({ id: uuid(), contextId, type: 'output', content: event.data.content, timestamp: Date.now() });
      break;

    case 'assistant.message_delta':
      onEvent({ id: uuid(), contextId, type: 'output', content: event.data.deltaContent, timestamp: Date.now() });
      break;

    case 'tool.execution_start': {
      const toolName = event.data.toolName;
      const kind = classifyToolKind(toolName);
      onEvent({
        id: uuid(), contextId, type: kind,
        content: `${toolName}: ${JSON.stringify(event.data.arguments ?? '')}`,
        timestamp: Date.now(),
        metadata: { command: toolName },
      });
      break;
    }

    case 'tool.execution_complete':
      onEvent({
        id: uuid(), contextId, type: 'command_output',
        content: event.data.result?.content ?? event.data.error?.message ?? '',
        timestamp: Date.now(),
      });
      break;

    case 'tool.execution_partial_result': {
      // Filter out CLI spinner frames (Braille patterns U+2800-U+28FF)
      const partial = event.data.partialOutput?.replace(/[\u2800-\u28FF]/g, '').trim();
      if (partial) {
        onEvent({ id: uuid(), contextId, type: 'output', content: partial, timestamp: Date.now() });
      }
      break;
    }

    case 'session.idle':
      onEvent({ id: uuid(), contextId, type: 'complete', content: 'Session idle.', timestamp: Date.now() });
      break;

    case 'session.error':
      onEvent({ id: uuid(), contextId, type: 'error', content: event.data.message, timestamp: Date.now() });
      break;

    default:
      break;
  }
}
