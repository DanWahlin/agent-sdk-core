import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';

// Per-session options: model, effort, MCP servers, permissions ('ask' | 'bypass') and the
// permission hook that may answer later. The Claude SDK is replaced by a module mock.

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

const { ClaudeProvider, shellPaths, claudeCanUseTool } = await import('../src/providers/claude.ts');
const { CopilotProvider } = await import('../src/providers/copilot.ts');
const { CodexProvider } = await import('../src/providers/codex.ts');
const { OpenCodeProvider } = await import('../src/providers/opencode.ts');

const base = { contextId: 'ctx', workingDirectory: '/tmp/work', systemPrompt: 'sys', onEvent: (_e: AgentEvent) => {} };

describe('Claude per-session options', () => {
  async function optionsFor(extra: Record<string, unknown>, providerOptions?: any) {
    claudeQueries.length = 0;
    const session = await new ClaudeProvider(providerOptions).createSession({ ...base, ...extra } as any);
    await session.execute('go');
    return claudeQueries[0].options;
  }

  it('passes model, effort and MCP servers (pre-approved by name)', async () => {
    const opts = await optionsFor({
      model: 'claude-x', effort: 'high',
      mcpServers: { host: { type: 'http', url: 'http://127.0.0.1/mcp', headers: { a: 'b' } } },
    }, { model: 'ctor-model' });
    assert.equal(opts.model, 'claude-x');
    assert.equal(opts.effort, 'high');
    assert.deepEqual(opts.mcpServers, { host: { type: 'http', url: 'http://127.0.0.1/mcp', headers: { a: 'b' } } });
    assert.deepEqual(opts.allowedTools, ['mcp__host']);
  });

  it('keeps the provider defaults without session options', async () => {
    const opts = await optionsFor({}, { model: 'ctor-model' });
    assert.equal(opts.model, 'ctor-model');
    assert.equal(opts.permissionMode, 'acceptEdits');
    assert.equal('effort' in opts, false);
    assert.equal('mcpServers' in opts, false);
    assert.equal('allowDangerouslySkipPermissions' in opts, false);
    assert.equal('canUseTool' in opts, false);
  });

  it("maps 'ask' to permissionMode default and 'bypass' to bypassPermissions", async () => {
    const hooks = { onPermissionRequest: () => ({ kind: 'approved' as const }) };
    const ask = await optionsFor({ permissions: 'ask', hooks });
    assert.equal(ask.permissionMode, 'default');
    assert.equal(typeof ask.canUseTool, 'function');
    const bypass = await optionsFor({ permissions: 'bypass', hooks });
    assert.equal(bypass.permissionMode, 'bypassPermissions');
    assert.equal(bypass.allowDangerouslySkipPermissions, true);
    assert.equal('canUseTool' in bypass, false);
  });
});

describe("Claude permissions 'auto'", () => {
  it("maps 'auto' to the SDK auto mode and keeps the hook for undecided calls", async () => {
    claudeQueries.length = 0;
    const hooks = { onPermissionRequest: () => ({ kind: 'approved' as const }) };
    const session = await new ClaudeProvider().createSession({ ...base, permissions: 'auto', hooks });
    await session.execute('go');
    const opts = claudeQueries[0].options;
    assert.equal(opts.permissionMode, 'auto');
    assert.equal(typeof opts.canUseTool, 'function');
    assert.equal('allowDangerouslySkipPermissions' in opts, false);
  });

  it("is ignored by codex (workspace sandbox) and copilot (hook decides)", async () => {
    const threads: any[] = [];
    const codex = new CodexProvider();
    (codex as any).codex = { startThread: (o: any) => { threads.push(o); return { id: 't' }; } };
    await codex.createSession({ ...base, permissions: 'auto' });
    assert.equal(threads[0].sandboxMode, 'workspace-write');
    let handler: any;
    await copilotProvider(c => { handler = c.onPermissionRequest; }).createSession({
      ...base, permissions: 'auto', hooks: { onPermissionRequest: () => ({ kind: 'denied-by-rules' }) },
    });
    assert.equal((await handler({ kind: 'shell' })).kind, 'reject');
  });
});

describe('claudeCanUseTool', () => {
  it('is undefined without a hook', () => {
    assert.equal(claudeCanUseTool(undefined), undefined);
  });

  it('sends Bash as a shell request with the absolute paths it names', async () => {
    const seen: any[] = [];
    const can = claudeCanUseTool(async (req) => { seen.push(req); return { kind: 'approved' }; })!;
    const input = { command: 'cat /etc/hosts > ~/out.txt' };
    const answer = await can('Bash', input, { blockedPath: '/blocked' });
    assert.deepEqual(answer, { behavior: 'allow', updatedInput: input });
    assert.equal(seen[0].kind, 'shell');
    assert.equal(seen[0].fullCommandText, input.command);
    assert.deepEqual(seen[0].possiblePaths, ['/etc/hosts', '~/out.txt', '/blocked']);
  });

  it('maps edits to write and reads to read', async () => {
    const seen: any[] = [];
    const can = claudeCanUseTool((req) => { seen.push(req); return { kind: 'denied-by-rules' }; })!;
    const denied = await can('Edit', { file_path: '/x/a.ts' }, {});
    assert.equal(denied.behavior, 'deny');
    await can('Grep', { path: '/x' }, {});
    await can('WebFetch', {}, { blockedPath: '/y' });
    assert.deepEqual(seen[0], { kind: 'write', toolName: 'Edit', fileName: '/x/a.ts', path: '/x/a.ts' });
    assert.deepEqual(seen[1], { kind: 'read', toolName: 'Grep', path: '/x' });
    assert.deepEqual(seen[2], { kind: 'WebFetch', toolName: 'WebFetch', path: '/y' });
  });

  it('denies when the hook throws', async () => {
    const can = claudeCanUseTool(() => { throw new Error('boom'); })!;
    assert.equal((await can('Bash', { command: 'ls' }, {})).behavior, 'deny');
  });
});

describe('shellPaths', () => {
  it('finds paths in words, assignments and redirections', () => {
    assert.deepEqual(shellPaths('ls /a "/b c" VAR=/d --out=/e >/f'), ['/a', '/b c', '/d', '/e', '/f']);
  });
  it('ignores prose in quotes, comments and heredoc bodies', () => {
    assert.deepEqual(shellPaths('git commit -m "fix a/b and /c later" # /comment'), []);
    assert.deepEqual(shellPaths("cat <<EOF > /out\n/inside/body\nEOF\nls /after"), ['/out', '/after']);
    assert.deepEqual(shellPaths('echo $((1<<2)) /x'), ['/x']);
  });
  it('scans code arguments loosely', () => {
    assert.deepEqual(shellPaths(`sh -c 'rm -rf /tmp/x; cat /etc/y'`), ['/tmp/x', '/etc/y']);
    assert.deepEqual(shellPaths(`awk '{print > "/out"}' f`), ['/out']);
    assert.deepEqual(shellPaths('echo "$(cat /z)"'), ['/z']);
    assert.deepEqual(shellPaths('echo "unterminated /p'), ['/p']);
  });
});

function copilotProvider(onCreate: (cfg: any) => void, failFirst = false) {
  const provider = new CopilotProvider();
  let calls = 0;
  const session = {
    sessionId: 's', on: () => () => {}, sendAndWait: async () => undefined,
    abort: async () => {}, disconnect: async () => {},
  };
  (provider as any).client = {
    createSession: async (cfg: any) => {
      onCreate({ ...cfg });
      if (failFirst && calls++ === 0) throw new Error('reasoningEffort not supported');
      return session;
    },
    resumeSession: async () => session,
  };
  return provider;
}

describe('Copilot per-session options', () => {
  it('passes model, reasoning effort and MCP servers', async () => {
    const seen: any[] = [];
    await copilotProvider(c => seen.push(c)).createSession({
      ...base, model: 'gpt-x', effort: 'low',
      mcpServers: { host: { type: 'http', url: 'http://h/mcp', headers: { k: 'v' } } },
    });
    assert.equal(seen[0].model, 'gpt-x');
    assert.equal(seen[0].reasoningEffort, 'low');
    assert.deepEqual(seen[0].mcpServers, { host: { type: 'http', url: 'http://h/mcp', headers: { k: 'v' }, tools: ['*'] } });
  });

  it('retries once without reasoningEffort when the model rejects it', async () => {
    const seen: any[] = [];
    const warn = console.warn;
    console.warn = () => {};
    try {
      await copilotProvider(c => seen.push(c), true).createSession({ ...base, effort: 'high' });
    } finally { console.warn = warn; }
    assert.equal(seen.length, 2);
    assert.equal(seen[0].reasoningEffort, 'high');
    assert.equal('reasoningEffort' in seen[1], false);
  });

  it('awaits an async hook, and bypass approves without asking it', async () => {
    let handler: any;
    let asked = 0;
    const hooks = { onPermissionRequest: async () => { asked++; return { kind: 'denied-by-rules' as const }; } };
    await copilotProvider(c => { handler = c.onPermissionRequest; }).createSession({ ...base, hooks });
    assert.equal((await handler({ kind: 'shell' })).kind, 'reject');
    await copilotProvider(c => { handler = c.onPermissionRequest; }).createSession({ ...base, hooks, permissions: 'bypass' });
    assert.equal((await handler({ kind: 'shell' })).kind, 'approve-once');
    assert.equal(asked, 1);
  });
});

describe('Codex per-session options', () => {
  function codexProvider() {
    const threads: any[] = [];
    const clients: any[] = [];
    class FakeCodex {
      constructor(public opts?: any) { clients.push(opts); }
      startThread(o: any) { threads.push(o); return { id: 't', runStreamed: async () => ({ events: (async function* () {})() }) }; }
      resumeThread(_id: string, o: any) { return this.startThread(o); }
    }
    const provider = new CodexProvider();
    (provider as any).codex = new FakeCodex();
    (provider as any).CodexClass = FakeCodex;
    clients.length = 0;
    return { provider, threads, clients };
  }

  it('passes model and effort; bypass drops the sandbox and approvals', async () => {
    const { provider, threads } = codexProvider();
    await provider.createSession({ ...base, model: 'gpt-5', effort: 'medium', permissions: 'bypass' });
    assert.equal(threads[0].model, 'gpt-5');
    assert.equal(threads[0].modelReasoningEffort, 'medium');
    assert.equal(threads[0].sandboxMode, 'danger-full-access');
    assert.equal(threads[0].approvalPolicy, 'never');
    await provider.createSession(base);
    assert.equal(threads[1].sandboxMode, 'workspace-write');
    assert.equal('approvalPolicy' in threads[1], false);
  });

  it('opens a dedicated client with pre-approved MCP servers', async () => {
    const { provider, clients } = codexProvider();
    await provider.createSession({ ...base, mcpServers: { host: { type: 'http', url: 'http://h/mcp', headers: { k: 'v' } } } });
    assert.deepEqual(clients[0], { config: { mcp_servers: { host: { url: 'http://h/mcp', http_headers: { k: 'v' }, default_tools_approval_mode: 'approve' } } } });
  });
});

describe('OpenCode per-session options', () => {
  it('splits provider/model, sends effort as variant and adds MCP servers', async () => {
    const prompts: any[] = [];
    const mcp: any[] = [];
    const provider = new OpenCodeProvider({ model: 'anthropic/default' });
    (provider as any).client = {
      mcp: { add: async (p: any) => { mcp.push(p); } },
      session: {
        create: async () => ({ data: { id: 'oc' } }),
        prompt: async (p: any) => { prompts.push(p); return { data: { parts: [] } }; },
        delete: async () => ({}),
      },
      event: { subscribe: async () => { throw new Error('no sse'); } },
    };
    const warn = console.warn;
    console.warn = () => {};
    try {
      const session = await provider.createSession({
        ...base, model: 'openai/gpt/5', effort: 'high',
        mcpServers: { host: { type: 'http', url: 'http://h/mcp' } },
      });
      await session.execute('x');
      await session.send('y');
      await session.destroy();
    } finally { console.warn = warn; }
    assert.deepEqual(mcp, [{ body: { name: 'host', config: { type: 'remote', url: 'http://h/mcp', enabled: true } } }]);
    for (const p of prompts) {
      assert.deepEqual(p.body.model, { providerID: 'openai', modelID: 'gpt/5' });
      assert.equal(p.body.variant, 'high');
    }
  });

  it("answers this session's permission requests 'once' under bypass", async () => {
    const answered: any[] = [];
    const mapped: AgentEvent[] = [];
    const provider = new OpenCodeProvider();
    (provider as any).client = {
      session: {
        create: async () => ({ data: { id: 'oc' } }),
        prompt: async () => ({ data: { parts: [] } }),
        delete: async () => ({}),
      },
      postSessionIdPermissionsPermissionId: async (p: any) => { answered.push(p); },
      event: {
        subscribe: async () => ({
          stream: (async function* () {
            yield { type: 'permission.asked', properties: { id: 'p1', sessionID: 'oc' } };
            yield { type: 'permission.updated', properties: { id: 'p2', sessionID: 'other' } };
            yield { type: 'session.idle', properties: { sessionID: 'oc' } };
          })(),
        }),
      },
    };
    const session = await provider.createSession({ ...base, permissions: 'bypass', onEvent: e => mapped.push(e) });
    await new Promise(r => setTimeout(r, 20));
    await session.destroy();
    assert.deepEqual(answered, [{ path: { id: 'oc', permissionID: 'p1' }, body: { response: 'once' } }]);
    assert.equal(mapped.filter(e => e.type === 'complete').length, 1);
  });
});
