import { spawn as defaultSpawn } from 'child_process';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { AgentSessionConfig, AgentAttachment } from '../types/providers.js';
import { buildAcpPromptBlocks as buildSharedAcpPromptBlocks } from './acp-utils.js';
import { AcpCliProviderBase } from './acp-cli-provider.js';
import type { SpawnAcpProcess } from './acp-cli-provider.js';
import { createSafeChildEnvironment } from './env.js';

export interface GrokProviderOptions {
  /** Grok CLI command or absolute path (default: GROK_COMMAND, GROK_BIN, or "grok"). */
  command?: string;
  /** Model passed to `grok agent --model` (default: GROK_MODEL or "grok-4.5"). */
  model?: string;
  /** Injected process spawner for deterministic tests. */
  spawn?: SpawnAcpProcess;
  /** Extra environment values merged through the safe allowlist. */
  env?: NodeJS.ProcessEnv;
}

const CLIENT_VERSION = '0.7.0';
const DEFAULT_MODEL = 'grok-4.5';

export class GrokProvider extends AcpCliProviderBase {
  constructor(options: GrokProviderOptions = {}) {
    const env = options.env ?? process.env;
    const command = options.command || env.GROK_COMMAND || env.GROK_BIN || 'grok';
    const model = options.model || env.GROK_MODEL || DEFAULT_MODEL;

    super({
      name: 'grok',
      displayName: 'Grok',
      providerLabel: 'Grok',
      diagnosticName: 'grok',
      command,
      model,
      args: buildGrokAcpArgs(model),
      env: createGrokEnvironment(options.env, options.env === undefined),
      spawnProcess: options.spawn ?? defaultSpawn,
      sessionRequest: (config: AgentSessionConfig) => ({
        cwd: config.workingDirectory,
        mcpServers: [],
      }),
      clientVersion: CLIENT_VERSION,
      consolePrefix: 'grok-provider',
      notInitializedMessage: 'Grok ACP client not initialized — call start() first',
      missingSessionMessage: 'Grok ACP did not return a sessionId.',
      destroyedMessage: 'Grok session has been destroyed',
      abortedMessage: 'Grok execution aborted',
      completedMessage: 'Grok completed the task.',
    });
  }
}

export function buildGrokAcpArgs(model: string): string[] {
  return ['agent', '--model', model, 'stdio'];
}

export function createGrokEnvironment(extraEnv?: NodeJS.ProcessEnv, inheritProcessEnv = extraEnv === undefined): NodeJS.ProcessEnv {
  return createSafeChildEnvironment({ prefixes: ['GROK_', 'XAI_'], extraEnv, inheritProcessEnv });
}

export async function buildGrokAcpPromptBlocks(
  prompt: string,
  attachments: AgentAttachment[] | undefined,
  workingDirectory: string,
): Promise<ContentBlock[]> {
  return buildSharedAcpPromptBlocks('Grok', prompt, attachments, workingDirectory);
}
