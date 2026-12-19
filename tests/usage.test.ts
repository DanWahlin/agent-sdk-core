import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentUsageReport } from '../src/types/providers.ts';

let script: () => AsyncGenerator<any> = async function* () {};
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: () => script() } });

const { createUsageTracker, sumTokens } = await import('../src/providers/usage.ts');
const { ClaudeProvider } = await import('../src/providers/claude.ts');
const { CodexProvider } = await import('../src/providers/codex.ts');
const { CopilotProvider } = await import('../src/providers/copilot.ts');
const { mapOpenCodeEvent } = await import('../src/providers/opencode.ts');

const base = { contextId: 'ctx', workingDirectory: '/tmp', systemPrompt: '', onEvent: () => {} };

describe('createUsageTracker', () => {
  it('returns null without onUsage', () => {
    assert.equal(createUsageTracker(undefined), null);
  });

  it('sums calls, replaces a repeated key and leaves unreported fields out', () => {
    const reports: AgentUsageReport[] = [];
    const t = createUsageTracker(r => reports.push(r))!;
    t.call('a', { inputTokens: 10, outputTokens: 1 });
    t.call('a', { inputTokens: 12, outputTokens: 2 });
    t.call(undefined, { inputTokens: 5, cacheReadTokens: -1, costUsd: Number.NaN });
    t.model('m1');
    t.model('');
    t.context(100, 0);
    t.context(undefined, 1000);
    t.emit();
    assert.deepEqual(reports.at(-1), { inputTokens: 17, outputTokens: 2, model: 'm1', contextTokens: 100, contextWindow: 1000 });
    t.cost(0.5);
    t.emit();
    assert.equal(reports.at(-1)!.costUsd, 0.5);
  });

  it('never lets a throwing callback reach the session', () => {
    const t = createUsageTracker(() => { throw new Error('x'); })!;
    assert.doesNotThrow(() => t.emit());
  });

  it('sumTokens skips invalid values', () => {
    assert.equal(sumTokens(undefined, null, -1), undefined);
    assert.equal(sumTokens(1, undefined, 2), 3);
  });
});

describe('Claude usage', () => {
  it('dedupes by message id, uses the main loop for context and adds cost per query', async () => {
    const reports: AgentUsageReport[] = [];
    const msg = (id: string, input: number, parent: string | null = null) => ({
      type: 'assistant', parent_tool_use_id: parent,
      message: { id, model: parent ? 'sub' : 'claude-main', content: [], usage: { input_tokens: input, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } },
    });
    let cost = 0.1;
    script = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's' };
      yield msg('m1', 20);
      yield msg('m1', 20);
      yield msg('m2', 1, 'tool-1');
      yield { type: 'result', subtype: 'success', total_cost_usd: cost, modelUsage: { a: { contextWindow: 200000 }, b: { contextWindow: 1000000 } } };
    };
    const session = await new ClaudeProvider().createSession({ ...base, onUsage: r => reports.push(r) });
    await session.execute('one');
    assert.deepEqual(reports.at(-1), {
      inputTokens: 21, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 20,
      costUsd: 0.1, model: 'claude-main', contextTokens: 135, contextWindow: 1000000,
    });
    cost = 0.25; // same running count: only the difference is added
    script = async function* () { yield { type: 'result', subtype: 'success', total_cost_usd: cost }; };
    await session.send('two');
    assert.equal(reports.at(-1)!.costUsd, 0.25);
    cost = 0.05; // lower total: a fresh count, added
    await session.send('three');
    assert.ok(Math.abs(reports.at(-1)!.costUsd! - 0.3) < 1e-9);
  });
});

describe('Codex usage', () => {
  it('moves cached tokens out of input and reports the session model', async () => {
    const reports: AgentUsageReport[] = [];
    const thread = {
      id: 't',
      runStreamed: async () => ({ events: (async function* () {
        yield { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 7, reasoning_output_tokens: 3 } };
      })() }),
    };
    const p = new CodexProvider({ model: 'gpt-5' });
    (p as any).codex = { startThread: () => thread, resumeThread: () => thread };
    const session = await p.createSession({ ...base, onUsage: r => reports.push(r) });
    await session.execute('a');
    await session.send('b');
    assert.deepEqual(reports.at(-1), { inputTokens: 80, outputTokens: 14, cacheReadTokens: 120, reasoningTokens: 6, model: 'gpt-5' });
  });
});

describe('Copilot usage', () => {
  it('tracks assistant.usage per API call and the context window', async () => {
    const reports: AgentUsageReport[] = [];
    let listener: (e: any) => void = () => {};
    const s = {
      sessionId: 's', on: (cb: any) => { listener = cb; return () => {}; },
      sendAndWait: async () => {
        listener({ type: 'assistant.usage', id: 'e1', data: { apiCallId: 'c1', model: 'gpt', inputTokens: 50, cacheReadTokens: 20, outputTokens: 4, cost: 1 } });
        listener({ type: 'assistant.usage', id: 'e2', agentId: 'sub', data: { model: 'sub-model', inputTokens: 5, outputTokens: 1 } });
        listener({ type: 'session.usage_info', data: { currentTokens: 900, tokenLimit: 128000 } });
      },
      abort: async () => {}, disconnect: async () => {},
    };
    const p = new CopilotProvider();
    (p as any).client = { createSession: async () => s };
    const session = await p.createSession({ ...base, onUsage: r => reports.push(r) });
    await session.execute('go');
    assert.deepEqual(reports.at(-1), { inputTokens: 35, outputTokens: 5, cacheReadTokens: 20, model: 'gpt', contextTokens: 900, contextWindow: 128000 });
  });
});

describe('OpenCode usage', () => {
  it('reads step-finish parts and the assistant model', () => {
    const reports: AgentUsageReport[] = [];
    const t = createUsageTracker(r => reports.push(r));
    const step = { type: 'message.part.updated', properties: { part: { id: 'p1', sessionID: 'oc', type: 'step-finish', cost: 0.01, tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 30, write: 4 } } } } };
    mapOpenCodeEvent('oc', { type: 'message.updated', properties: { info: { sessionID: 'oc', role: 'assistant', providerID: 'anthropic', modelID: 'sonnet' } } } as any, 'c', () => {}, t);
    mapOpenCodeEvent('oc', step as any, 'c', () => {}, t);
    mapOpenCodeEvent('oc', step as any, 'c', () => {}, t);
    assert.deepEqual(reports.at(-1), {
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 30, cacheWriteTokens: 4, reasoningTokens: 1, costUsd: 0.01,
      model: 'anthropic/sonnet', contextTokens: 46,
    });
  });
});
