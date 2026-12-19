import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';

// Claude pass-through context options: settingSources, strictMcpConfig, settings, tools and
// alwaysLoad on MCP servers. The Claude SDK is replaced by a module mock.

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

async function optionsFor(extra: Record<string, unknown>) {
  claudeQueries.length = 0;
  const session = await new ClaudeProvider().createSession({ ...base, ...extra } as any);
  await session.execute('go');
  return claudeQueries[0].options;
}

describe('Claude context options', () => {
  it('passes settingSources, strictMcpConfig, settings, tools and alwaysLoad through', async () => {
    const opts = await optionsFor({
      settingSources: ['project'],
      strictMcpConfig: true,
      settings: { autoMemoryEnabled: false, claudeMdExcludes: ['/home/me/.claude/CLAUDE.md'] },
      tools: ['Read', 'Bash'],
      mcpServers: { host: { type: 'http', url: 'http://h/mcp', alwaysLoad: true } },
    });
    assert.deepEqual(opts.settingSources, ['project']);
    assert.equal(opts.strictMcpConfig, true);
    assert.deepEqual(opts.settings, { autoMemoryEnabled: false, claudeMdExcludes: ['/home/me/.claude/CLAUDE.md'] });
    assert.deepEqual(opts.tools, ['Read', 'Bash']);
    assert.deepEqual(opts.mcpServers, { host: { type: 'http', url: 'http://h/mcp', alwaysLoad: true } });
    assert.deepEqual(opts.allowedTools, ['mcp__host']);
  });

  it('keeps an empty settingSources and tools list (load nothing / no built-in tools)', async () => {
    const opts = await optionsFor({ settingSources: [], tools: [] });
    assert.deepEqual(opts.settingSources, []);
    assert.deepEqual(opts.tools, []);
  });

  it('changes nothing when the options are omitted', async () => {
    const opts = await optionsFor({ settings: {}, strictMcpConfig: false });
    for (const key of ['settingSources', 'strictMcpConfig', 'settings', 'tools', 'mcpServers']) assert.equal(key in opts, false);
  });
});
