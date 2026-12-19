import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';

// `serializeTurns`: sessions that wait for their follow-ups. `send` rejects when the turn
// fails; codex and copilot run one turn at a time and an abort discards the queued turns.

let claudeScript: () => AsyncGenerator<any> = async function* () {};
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: () => claudeScript() } });

const { ClaudeProvider } = await import('../src/providers/claude.ts');
const { CopilotProvider } = await import('../src/providers/copilot.ts');
const { CodexProvider } = await import('../src/providers/codex.ts');
const { OpenCodeProvider } = await import('../src/providers/opencode.ts');

const quiet = <T>(fn: () => Promise<T>): Promise<T> => {
  const warn = console.warn;
  console.warn = () => {};
  return fn().finally(() => { console.warn = warn; });
};
const base = { contextId: 'ctx', workingDirectory: '/tmp/work', systemPrompt: 'sys' };
const init = { type: 'system', subtype: 'init', session_id: 'cs' };

describe('Claude send with serializeTurns', () => {
  async function started(serializeTurns: boolean) {
    const events: AgentEvent[] = [];
    claudeScript = async function* () { yield init; yield { type: 'result', subtype: 'success' }; };
    const session = await new ClaudeProvider().createSession({ ...base, serializeTurns, onEvent: e => events.push(e) });
    await session.execute('first');
    return { session, events };
  }

  it('rejects with the result text of an is_error success', async () => {
    const { session } = await started(true);
    claudeScript = async function* () { yield { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500' }; };
    await assert.rejects(session.send('next'), /API Error: 500/);
  });

  it('rejects on a failed result, a missing result, and a thrown query', async () => {
    const { session } = await started(true);
    claudeScript = async function* () { yield { type: 'result', subtype: 'error_max_turns', errors: ['too many'] }; };
    await assert.rejects(session.send('a'), /too many/);
    claudeScript = async function* () {};
    await assert.rejects(session.send('b'), /Claude query failed/);
    claudeScript = async function* () { throw new Error('spawn failed'); };
    await assert.rejects(session.send('c'), /spawn failed/);
    claudeScript = async function* () { yield { type: 'result', subtype: 'success' }; };
    await session.send('d');
  });

  it('rejects a send queued after abort without opening a query', async () => {
    const { session } = await started(true);
    let opened = 0;
    claudeScript = async function* () { opened++; yield { type: 'result', subtype: 'success' }; };
    await session.abort();
    await assert.rejects(session.send('x'), /Execution aborted/);
    assert.equal(opened, 0);
  });

  it('resolves after the error event without serializeTurns', async () => {
    const { session, events } = await started(false);
    claudeScript = async function* () { throw new Error('spawn failed'); };
    await session.send('x');
    assert.ok(events.some(e => e.type === 'error' && e.content.includes('spawn failed')));
  });
});

describe('Copilot with serializeTurns', () => {
  function provider(sendAndWait: (o: any) => Promise<unknown>) {
    const p = new CopilotProvider();
    const session = { sessionId: 's', on: () => () => {}, sendAndWait, abort: async () => {}, disconnect: async () => {} };
    (p as any).client = { createSession: async () => session, resumeSession: async () => session };
    return p;
  }

  it('runs one turn at a time and rejects a failed follow-up', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const session = await provider(async (o) => {
      order.push(`start ${o.prompt}`);
      if (o.prompt === 'one') await gate;
      if (o.prompt === 'bad') throw new Error('boom');
      order.push(`end ${o.prompt}`);
    }).createSession({ ...base, serializeTurns: true, onEvent: () => {} });
    const one = session.send('one');
    const two = session.send('two');
    await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(order, ['start one']);
    release();
    await Promise.all([one, two]);
    assert.deepEqual(order, ['start one', 'end one', 'start two', 'end two']);
    await assert.rejects(session.send('bad'), /boom/);
  });

  it('discards turns queued before an abort and refuses sends after destroy', async () => {
    const prompts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const session = await provider(async (o) => {
      prompts.push(o.prompt);
      if (o.prompt === 'one') { await gate; throw new Error('aborted'); }
    }).createSession({ ...base, serializeTurns: true, onEvent: () => {} });
    const one = session.send('one');
    const two = session.send('two');
    await new Promise(r => setTimeout(r, 5));
    await session.abort();
    release();
    await one; // the failure of an aborted turn is swallowed
    await two;
    assert.deepEqual(prompts, ['one']);
    await session.destroy();
    assert.throws(() => session.send('late'), /Copilot session is closed/);
  });
});

describe('Codex with serializeTurns', () => {
  function provider(runStreamed: (input: any, opts: any) => Promise<any>) {
    const p = new CodexProvider();
    const thread = { id: 't', runStreamed };
    (p as any).codex = { startThread: () => thread, resumeThread: () => thread };
    return p;
  }
  const events = (...list: any[]) => (async function* () { for (const e of list) yield e; })();

  it('rejects a failed follow-up and passes the abort signal to the transport', async () => {
    const signals: AbortSignal[] = [];
    const session = await provider(async (input, opts) => {
      signals.push(opts.signal);
      const text = input[input.length - 1].text;
      return { events: text === 'bad' ? events({ type: 'turn.failed', error: { message: 'nope' } }) : events({ type: 'turn.completed' }) };
    }).createSession({ ...base, serializeTurns: true, onEvent: () => {} });
    await session.send('ok');
    await assert.rejects(session.send('bad'), /nope/);
    assert.ok(signals.every(s => s instanceof AbortSignal));
  });

  it('abort ends a turn whose stream never yields, and queued turns never start', async () => {
    let started = 0;
    const session = await provider(async () => {
      started++;
      return { events: (async function* () { await new Promise(() => {}); })() };
    }).createSession({ ...base, serializeTurns: true, onEvent: () => {} });
    const first = session.execute('one');
    const second = session.send('two');
    await new Promise(r => setTimeout(r, 5));
    await session.abort();
    assert.deepEqual(await first, { status: 'failed', error: 'Execution aborted' });
    await second;
    assert.equal(started, 1);
    await session.destroy();
    assert.throws(() => session.send('late'), /Codex session is closed/);
  });
});

describe('OpenCode with serializeTurns', () => {
  function provider(prompt: () => Promise<any>) {
    const p = new OpenCodeProvider();
    (p as any).client = {
      session: { create: async () => ({ data: { id: 'oc' } }), prompt, abort: async () => {}, delete: async () => ({}) },
      event: { subscribe: async () => { throw new Error('no sse'); } },
    };
    return p;
  }

  it('rejects an HTTP error or a failed message only with serializeTurns', async () => {
    const httpError = async () => ({ error: { name: 'BadRequest', data: { message: 'bad body' } }, response: { status: 400 } });
    const failed = async () => ({ data: { info: { error: { name: 'ProviderAuthError' } }, parts: [] } });
    const s1 = await quiet(() => provider(httpError).createSession({ ...base, serializeTurns: true, onEvent: () => {} }));
    await assert.rejects(s1.send('x'), /bad body/);
    const s2 = await quiet(() => provider(failed).createSession({ ...base, serializeTurns: true, onEvent: () => {} }));
    await assert.rejects(s2.send('x'), /ProviderAuthError/);
    const s3 = await quiet(() => provider(httpError).createSession({ ...base, onEvent: () => {} }));
    await s3.send('x');
  });

  it('swallows the failure of a follow-up that was aborted', async () => {
    let fail!: (e: Error) => void;
    const session = await quiet(() => provider(() => new Promise((_r, rej) => { fail = rej; }))
      .createSession({ ...base, serializeTurns: true, onEvent: () => {} }));
    const sending = session.send('x');
    await new Promise(r => setTimeout(r, 5));
    await session.abort();
    fail(new Error('aborted'));
    await sending;
  });
});
