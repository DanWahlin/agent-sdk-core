import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';

// Claude fast mode. The Claude SDK is replaced by a module mock.

const claudeQueries: any[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (args: any) => {
      claudeQueries.push(args);
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'claude-session' };
        yield { type: 'result', subtype: 'success' };
      })();
    },
  },
});

const { ClaudeProvider } = await import('../src/providers/claude.ts');

const base = { contextId: 'ctx', workingDirectory: '/tmp/work', systemPrompt: 'sys', onEvent: (_e: AgentEvent) => {} };

describe('Claude fast mode', () => {
  async function optionsFor(extra: Record<string, unknown>) {
    claudeQueries.length = 0;
    const session = await new ClaudeProvider().createSession({ ...base, ...extra } as any);
    await session.execute('go');
    return claudeQueries[0].options;
  }

  it('adds the fastMode settings overlay only when asked', async () => {
    assert.deepEqual((await optionsFor({ fastMode: true })).settings, { fastMode: true });
    assert.equal('settings' in (await optionsFor({ fastMode: false })), false);
    assert.equal('settings' in (await optionsFor({})), false);
  });
});
