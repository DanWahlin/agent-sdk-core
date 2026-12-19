import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { v4 as uuid } from 'uuid';
import type { OpencodeClient } from '@opencode-ai/sdk';
import type { Event as OpenCodeEvent, Part as OpenCodePart } from '@opencode-ai/sdk';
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

export interface OpenCodeProviderOptions {
  /** Model in "providerID/modelID" format (e.g., "anthropic/claude-sonnet-4-20250514") */
  model?: string;
  /** Hostname for the OpenCode server (default: '127.0.0.1') */
  hostname?: string;
  /** Port for the OpenCode server (default: auto) */
  port?: number;
  /** Connect to an existing OpenCode server instead of starting one */
  baseUrl?: string;
}

/**
 * Extract a human-readable message from an OpenCode SDK error object.
 */
function extractErrorMessage(error: { name: string; data?: unknown }): string {
  if (error.data && typeof error.data === 'object' && 'message' in error.data) {
    return (error.data as { message: string }).message;
  }
  return error.name;
}

export class OpenCodeProvider implements AgentProvider {
  readonly name: AgentType = 'opencode';
  readonly displayName = 'OpenCode';
  readonly model: string;

  private client: OpencodeClient | null = null;
  private server: { url: string; close(): void | Promise<void> } | null = null;
  private sessions = new Set<AgentSession>();
  private providerID?: string;
  private modelID?: string;
  private baseUrl?: string;
  private hostname: string;
  private port: number;

  constructor(options?: OpenCodeProviderOptions) {
    const configuredModel = options?.model || process.env.OPENCODE_MODEL;
    this.model = configuredModel || 'configured default';
    if (configuredModel) {
      const [providerID, ...rest] = configuredModel.split('/');
      this.providerID = providerID;
      this.modelID = rest.join('/');
    }
    this.baseUrl = options?.baseUrl;
    this.hostname = options?.hostname || '127.0.0.1';
    this.port = options?.port || 0;
  }

  async start(): Promise<void> {
    const { createOpencodeClient } = await importOptionalPeer<typeof import('@opencode-ai/sdk')>('OpenCode', '@opencode-ai/sdk');
    if (this.baseUrl) {
      this.client = createOpencodeClient({ baseUrl: this.baseUrl });
      console.log(`[opencode-provider] connected to existing server at ${this.baseUrl}`);
    } else {
      const server = await startManagedOpenCodeServer(this.hostname, this.port);
      this.client = createOpencodeClient({ baseUrl: server.url });
      this.server = {
        url: server.url,
        close: () => stopManagedOpenCodeServer(server.process),
      };
      console.log(`[opencode-provider] server started at ${server.url} (model: ${this.model})`);
    }
  }

  async stop(): Promise<void> {
    const sessions = [...this.sessions];
    this.sessions.clear();
    await Promise.allSettled(sessions.map(session => session.destroy()));

    if (this.server) {
      await this.server.close();
      this.server = null;
    }
    this.client = null;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    if (!this.client) {
      throw new Error('OpenCode client not initialized — call start() first');
    }

    const client = this.client;
    let model = this.providerID && this.modelID
      ? { providerID: this.providerID, modelID: this.modelID }
      : undefined;
    if (config.model) {
      const [providerID, ...rest] = config.model.split('/');
      model = rest.length ? { providerID, modelID: rest.join('/') } : model;
      if (!rest.length) console.warn(`[opencode-provider] session model '${config.model}' is not 'provider/model'; keeping the default`);
    }
    // OpenCode models expose effort as named variants (e.g. 'low' | 'medium' | 'high').
    const variant = config.effort;
    if (config.mcpServers) {
      for (const [name, server] of Object.entries(config.mcpServers)) {
        try {
          await client.mcp.add({ body: { name, config: { type: 'remote', url: server.url, enabled: true, ...(server.headers ? { headers: server.headers } : {}) } } });
        } catch (err: unknown) {
          console.warn(`[opencode-provider] could not add MCP server '${name}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Create or resume session
    let sessionId: string;
    if (config.resumeSessionId) {
      try {
        const existing = await client.session.get({ path: { id: config.resumeSessionId } });
        if (existing.data) {
          sessionId = existing.data.id;
        } else {
          throw new Error('Session not found');
        }
      } catch {
        console.log('[opencode-provider] resume failed, creating new session');
        const created = await client.session.create({ body: { title: config.contextId } });
        if (!created.data) throw new Error('OpenCode session creation returned no data');
        sessionId = created.data.id;
      }
    } else {
      const created = await client.session.create({ body: { title: config.contextId } });
      if (!created.data) throw new Error('OpenCode session creation returned no data');
      sessionId = created.data.id;
    }

    // Subscribe to SSE for real-time events
    let sseStream: AsyncGenerator<OpenCodeEvent> | null = null;
    let sseLoopDone: Promise<void> | null = null;
    let sseAbortController: AbortController | null = null;
    let hasSse = false;
    let destroyed = false;

    try {
      sseAbortController = new AbortController();
      const sse = await client.event.subscribe({
        signal: sseAbortController.signal,
        sseMaxRetryAttempts: 0,
      });
      sseStream = sse.stream as AsyncGenerator<OpenCodeEvent>;
      hasSse = true;
      sseLoopDone = (async () => {
        try {
          for await (const event of sseStream!) {
            if (destroyed) break;
            // Per-session 'bypass': answer each permission request of this session at once
            // (v1 'permission.updated', v2 'permission.asked'; both carry id + sessionID).
            const raw = event as { type?: string; properties?: { sessionID?: string; id?: string } };
            if (config.permissions === 'bypass' && (raw.type === 'permission.updated' || raw.type === 'permission.asked')
              && raw.properties?.sessionID === sessionId && raw.properties?.id) {
              const permissionID = raw.properties.id;
              client.postSessionIdPermissionsPermissionId({ path: { id: sessionId, permissionID }, body: { response: 'once' } })
                .catch((err: unknown) => console.warn(`[opencode-provider] could not approve permission ${permissionID}: ${err instanceof Error ? err.message : String(err)}`));
              continue;
            }
            mapOpenCodeEvent(sessionId, event, config.contextId, config.onEvent);
          }
        } catch {
          // SSE connection lost — non-critical, prompt() still returns final result
        }
      })();
    } catch {
      // SSE subscription failed — proceed without real-time events
      console.warn('[opencode-provider] SSE subscription failed, real-time events unavailable');
    }

    let isFirstPrompt = true;

    const agentSession: AgentSession = {
      get sessionId() {
        return sessionId;
      },

      async execute(prompt: string, attachments?: AgentAttachment[]): Promise<AgentResult> {
        if (attachments?.length) {
          console.warn('[opencode-provider] attachments are not supported by OpenCode — they will be ignored');
        }
        try {
          const result = await client.session.prompt({
            path: { id: sessionId },
            body: {
              ...(model ? { model } : {}),
              ...(variant ? { variant } : {}),
              parts: [{ type: 'text', text: prompt }],
              ...(isFirstPrompt && config.systemPrompt ? { system: config.systemPrompt } : {}),
            },
          });
          isFirstPrompt = false;

          const info = result.data?.info;
          if (info && 'error' in info && info.error) {
            const errMsg = extractErrorMessage(info.error);
            const diag = formatDiagnostic(diagnoseError('opencode', errMsg, config.workingDirectory));
            config.onEvent({
              id: uuid(), contextId: config.contextId, type: 'error',
              content: `OpenCode SDK error: ${diag}`, timestamp: Date.now(),
            });
            return { status: 'failed', error: diag };
          }

          // Emit events from response parts only when SSE is unavailable
          if (!hasSse && result.data?.parts) {
            emitPartsAsEvents(result.data.parts, sessionId, config.contextId, config.onEvent);
          }

          config.onEvent({
            id: uuid(), contextId: config.contextId, type: 'complete',
            content: 'OpenCode completed the task.', timestamp: Date.now(),
          });
          return { status: 'complete' };
        } catch (err: unknown) {
          isFirstPrompt = false;
          const message = err instanceof Error ? err.message : String(err);
          const diag = formatDiagnostic(diagnoseError('opencode', message, config.workingDirectory));
          config.onEvent({
            id: uuid(), contextId: config.contextId, type: 'error',
            content: `OpenCode SDK error: ${diag}`, timestamp: Date.now(),
          });
          return { status: 'failed', error: diag };
        }
      },

      async send(message: string, attachments?: AgentAttachment[]): Promise<void> {
        if (attachments?.length) {
          console.warn('[opencode-provider] attachments are not supported by OpenCode — they will be ignored');
        }
        try {
          const result = await client.session.prompt({
            path: { id: sessionId },
            body: {
              ...(model ? { model } : {}),
              ...(variant ? { variant } : {}),
              parts: [{ type: 'text', text: message }],
            },
          });
          if (!hasSse && result.data?.parts) {
            emitPartsAsEvents(result.data.parts, sessionId, config.contextId, config.onEvent);
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const diag = formatDiagnostic(diagnoseError('opencode', msg, config.workingDirectory));
          config.onEvent({
            id: uuid(), contextId: config.contextId, type: 'error',
            content: `OpenCode SDK error: ${diag}`, timestamp: Date.now(),
          });
        }
      },

      async abort(): Promise<void> {
        try { await client.session.abort({ path: { id: sessionId } }); } catch { /* ignore */ }
      },

      async destroy(): Promise<void> {
        destroyed = true;
        if (sseAbortController) {
          sseAbortController.abort();
          sseAbortController = null;
        }
        if (sseStream) {
          try { await sseStream.return(undefined as never); } catch { /* ignore */ }
          sseStream = null;
        }
        if (sseLoopDone) {
          try { await sseLoopDone; } catch { /* ignore */ }
        }
        sessions.delete(agentSession);
        try { await client.session.delete({ path: { id: sessionId } }); } catch { /* ignore */ }
      },
    };

    this.sessions.add(agentSession);
    const sessions = this.sessions;
    return agentSession;
  }
}

/**
 * Map an OpenCode SSE event to unified AgentEvent(s).
 * Only processes events belonging to the given session.
 */
export function mapOpenCodeEvent(
  sessionId: string,
  event: OpenCodeEvent,
  contextId: string,
  onEvent: AgentSessionConfig['onEvent'],
): void {
  switch (event.type) {
    case 'message.part.updated': {
      const { part, delta } = event.properties;
      if (part.sessionID !== sessionId) return;

      switch (part.type) {
        case 'text':
          onEvent({
            id: uuid(), contextId, type: 'output',
            content: delta || part.text, timestamp: Date.now(),
          });
          break;
        case 'reasoning':
          onEvent({
            id: uuid(), contextId, type: 'thinking',
            content: delta || part.text, timestamp: Date.now(),
          });
          break;
        case 'tool': {
          const toolName = part.tool;
          const state = part.state;
          if (state.status === 'running') {
            const kind = classifyToolKind(toolName);
            onEvent({
              id: uuid(), contextId, type: kind,
              content: `${toolName}: ${JSON.stringify(state.input)}`,
              timestamp: Date.now(),
              metadata: { command: toolName },
            });
          } else if (state.status === 'completed') {
            onEvent({
              id: uuid(), contextId, type: 'command_output',
              content: state.output || '',
              timestamp: Date.now(),
            });
          } else if (state.status === 'error') {
            onEvent({
              id: uuid(), contextId, type: 'error',
              content: state.error,
              timestamp: Date.now(),
            });
          }
          break;
        }
        case 'step-start':
          onEvent({
            id: uuid(), contextId, type: 'thinking',
            content: 'Starting a new step...', timestamp: Date.now(),
          });
          break;
        case 'patch':
          for (const file of part.files) {
            onEvent({
              id: uuid(), contextId, type: 'file_write',
              content: file, timestamp: Date.now(),
              metadata: { file },
            });
          }
          break;
        default:
          break;
      }
      break;
    }

    case 'session.error': {
      const props = event.properties;
      if (props.sessionID && props.sessionID !== sessionId) return;
      const errMsg = props.error ? extractErrorMessage(props.error) : 'Session error';
      onEvent({ id: uuid(), contextId, type: 'error', content: errMsg, timestamp: Date.now() });
      break;
    }

    case 'session.idle': {
      if (event.properties.sessionID !== sessionId) return;
      onEvent({ id: uuid(), contextId, type: 'complete', content: 'Session idle.', timestamp: Date.now() });
      break;
    }

    default:
      break;
  }
}

/**
 * Start OpenCode in its own process group so stop() can terminate both the
 * Node wrapper and the underlying .opencode child. The upstream SDK only kills
 * the wrapper process, which can leave .opencode listening on port 4096.
 */
async function startManagedOpenCodeServer(hostname: string, port: number): Promise<{
  url: string;
  process: ChildProcessWithoutNullStreams;
}> {
  const args = ['serve', `--hostname=${hostname}`, `--port=${port}`];
  const proc = spawn('opencode', args, {
    detached: true,
    env: process.env,
  });

  const url = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error('Timeout waiting for OpenCode server to start after 5000ms'));
    }, 5000);
    let settled = false;
    let output = '';

    function settle(fn: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      fn();
    }

    proc.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const match = output.match(/opencode server listening on\s+(https?:\/\/[^\s]+)/);
      if (match) {
        settle(() => resolve(match[1]));
      }
    });

    proc.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });

    proc.on('exit', (code) => {
      settle(() => reject(new Error(`OpenCode server exited with code ${code}${output.trim() ? `\nServer output: ${output}` : ''}`)));
    });
    proc.on('error', (error) => {
      settle(() => reject(error));
    });
  });

  return { url, process: proc };
}

async function stopManagedOpenCodeServer(proc: ChildProcessWithoutNullStreams): Promise<void> {
  if (!proc.killed) {
    try { process.kill(-proc.pid!, 'SIGTERM'); } catch { proc.kill(); }
  }
  await Promise.race([
    new Promise<void>((resolve) => proc.once('exit', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
  if (proc.exitCode === null && proc.signalCode === null) {
    try { process.kill(-proc.pid!, 'SIGKILL'); } catch { proc.kill('SIGKILL'); }
  }
}

/**
 * Emit events from response parts (fallback for when SSE is unavailable).
 */
function emitPartsAsEvents(
  parts: OpenCodePart[],
  sessionId: string,
  contextId: string,
  onEvent: AgentSessionConfig['onEvent'],
): void {
  for (const part of parts) {
    if (part.sessionID !== sessionId) continue;
    switch (part.type) {
      case 'text':
        onEvent({ id: uuid(), contextId, type: 'output', content: part.text, timestamp: Date.now() });
        break;
      case 'reasoning':
        onEvent({ id: uuid(), contextId, type: 'thinking', content: part.text, timestamp: Date.now() });
        break;
      case 'tool':
        if (part.state.status === 'completed') {
          const kind = classifyToolKind(part.tool);
          onEvent({
            id: uuid(), contextId, type: kind,
            content: `${part.tool}: ${part.state.title || ''}`,
            timestamp: Date.now(),
            metadata: { command: part.tool },
          });
        }
        break;
      case 'patch':
        for (const file of part.files) {
          onEvent({
            id: uuid(), contextId, type: 'file_write',
            content: file, timestamp: Date.now(),
            metadata: { file },
          });
        }
        break;
      default:
        break;
    }
  }
}
